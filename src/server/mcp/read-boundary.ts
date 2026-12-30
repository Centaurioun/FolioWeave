import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { JSONRPCMessageSchema, InitializeRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { ReadId, ReadResultSchema } from './read-contract.ts';

export const READ_BOUNDARY = {
  frameBytes: 40_960, inputBytes: 2_048, outputBytes: 32_768,
  errorBytes: 512, depth: 16, items: 2_048, pending: 16, idBytes: 128,
} as const;

type Id = string | number;
const invalid = () => new Error('Invalid read boundary message');

// Check structure before JSON.stringify or SDK schema traversal. Accessors and
// non-JSON values are never evaluated. Final encoding accounts for escaping.
export function boundedReadJson(value: unknown, maxBytes: number, allowOptionalUndefined = false): boolean {
  let items = 0, bytes = 0;
  const seen = new Set<object>();
  function visit(v: unknown, depth: number): boolean {
    if (++items > READ_BOUNDARY.items || depth > READ_BOUNDARY.depth) return false;
    if (v === null || typeof v === 'boolean') return true;
    if (typeof v === 'number') return Number.isFinite(v);
    if (typeof v === 'string') {
      if (v.length > maxBytes) return false;
      bytes += Buffer.byteLength(v);
      return bytes <= maxBytes;
    }
    if (typeof v !== 'object' || seen.has(v)) return false;
    const proto = Object.getPrototypeOf(v);
    if (Array.isArray(v) ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return false;
    seen.add(v);
    const keys = Object.keys(v);
    if (keys.length > READ_BOUNDARY.items || (Array.isArray(v) && v.length !== keys.length)) return false;
    for (const key of keys) {
      bytes += Buffer.byteLength(key);
      if (bytes > maxBytes) return false;
      const descriptor = Object.getOwnPropertyDescriptor(v, key);
      if (!descriptor || !('value' in descriptor)) return false;
      if (allowOptionalUndefined && !Array.isArray(v) && descriptor.value === undefined) continue;
      if (!visit(descriptor.value, depth + 1)) return false;
    }
    seen.delete(v);
    return true;
  }
  try {
    return visit(value, 0) && Buffer.byteLength(JSON.stringify(value)) <= maxBytes;
  } catch { return false; }
}

function validId(id: unknown): id is Id {
  return typeof id === 'number' ? Number.isSafeInteger(id) :
    typeof id === 'string' && Buffer.byteLength(id) <= READ_BOUNDARY.idBytes;
}
const empty = z.object({}).strict();
const tools = new Map<string, z.ZodTypeAny>([
  ['system_status', empty], ['list_projects', empty],
  ['get_project_overview', z.object({ projectId: ReadId }).strict()],
  ['get_job_status', z.object({ jobId: ReadId }).strict()],
]);
const call = z.object({ name: z.string(), arguments: z.unknown().optional() }).strict();
const list = z.object({}).strict();
const methods = new Set(['initialize', 'ping', 'tools/list', 'tools/call',
  'notifications/initialized', 'notifications/cancelled']);

function validRequest(message: JSONRPCMessage): boolean {
  if (!('method' in message)) return false;
  const params = message.params;
  switch (message.method) {
    case 'initialize': return 'id' in message && InitializeRequestSchema.safeParse(message).success;
    case 'ping':
    case 'tools/list': return 'id' in message && list.safeParse(params ?? {}).success;
    case 'tools/call': {
      if (!('id' in message)) return false;
      const parsed = call.safeParse(params);
      if (!parsed.success) return false;
      const schema = tools.get(parsed.data.name);
      return !!schema && schema.safeParse(parsed.data.arguments === undefined ? {} : parsed.data.arguments).success;
    }
    case 'notifications/initialized': return !('id' in message) && list.safeParse(params ?? {}).success;
    case 'notifications/cancelled': {
      if ('id' in message) return false;
      const parsed = z.object({ requestId: z.union([z.string(), z.number()]), reason: z.string().max(128).optional() }).strict().safeParse(params);
      return parsed.success && parsed.data.requestId !== '' && validId(parsed.data.requestId);
    }
    default: return false;
  }
}

function errorReply(id: Id, code: number): JSONRPCMessage {
  return { jsonrpc: '2.0', id, error: { code, message: code === -32601 ? 'Method not found' :
    code === -32602 ? 'Invalid params' : 'Internal error' } };
}

/** Wrap the host transport before the SDK sees requests. Only bounded,
 * correlated responses can leave it. A malformed uncorrelatable frame closes
 * the connection. The query service remains responsible for authorization. */
export function createReadBoundaryTransport(raw: Transport): Transport {
  const active = new Map<Id, JSONRPCMessage>(), canceled = new Set<Id>();
  // A completed wire ID or a private SDK ID must never identify a later
  // request: a delayed duplicate SDK response could otherwise match it.
  const retired = new Set<Id>(), privateIds = new Set<Id>();
  // The SDK treats cancellation ID 0 as absent. Translate that one wire ID
  // to a nonzero private ID while it is active, and restore it on responses.
  let zeroInternal: Id | undefined;
  let negotiated = false, initialized = false;
  const timers = new Map<Id, ReturnType<typeof setTimeout>>();
  const writes = new Set<() => void>();
  let rejecting = 0;
  function release(id: Id) {
    const timer = timers.get(id);
    if (timer) clearTimeout(timer);
    timers.delete(id);
    active.delete(id);
  }
  let closed = false, started = false;
  function finish() {
    if (closed) return;
    closed = true;
    for (const timer of timers.values()) clearTimeout(timer);
    for (const cancel of writes) cancel();
    writes.clear();
    timers.clear(); active.clear(); canceled.clear(); retired.clear(); privateIds.clear(); zeroInternal = undefined;
    void raw.close().catch(() => {});
    transport.onclose?.();
  }
  function fail() { if (closed) return; transport.onerror?.(invalid()); finish(); }
  function sendRaw(message: JSONRPCMessage): Promise<void> {
    if (closed || writes.size >= READ_BOUNDARY.pending) {
      fail();
      return Promise.reject(invalid());
    }
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); writes.delete(cancel); };
      const cancel = () => { cleanup(); reject(invalid()); };
      const timer = setTimeout(fail, 5_000);
      writes.add(cancel);
      try {
        void raw.send(message).then(() => { cleanup(); resolve(); }, () => { cancel(); fail(); });
      } catch { cancel(); fail(); }
    });
  }
  function reject(id: Id, code: number) {
    if (rejecting >= READ_BOUNDARY.pending) { fail(); return; }
    rejecting++;
    void sendRaw(errorReply(id, code)).catch(fail).finally(() => { rejecting--; });
  }
  const transport: Transport = {
    async start() {
      if (started || closed) throw invalid();
      started = true;
      raw.onclose = finish;
      raw.onerror = fail;
      raw.onmessage = value => {
        if (closed) return;
        if (!boundedReadJson(value, READ_BOUNDARY.frameBytes)) { fail(); return; }
        const parsed = JSONRPCMessageSchema.safeParse(value);
        if (!parsed.success) { fail(); return; }
        const message = value as JSONRPCMessage;
        if (!('method' in message) || ('id' in message && !validId(message.id))) { fail(); return; }
        if ('id' in message && privateIds.has(message.id)) { reject(message.id, -32602); return; }
        if ('id' in message && (active.has(message.id) || retired.has(message.id))) { fail(); return; }
        const keys = Object.keys(message);
        const envelope = keys.every(key => ['jsonrpc', 'id', 'method', 'params'].includes(key));
        const needsInit = message.method === 'tools/call' || message.method === 'tools/list';
        const badPhase = (message.method === 'initialize' && (negotiated || [...active.values()].some(m => 'method' in m && m.method === 'initialize'))) ||
          (message.method === 'notifications/initialized' && (!negotiated || initialized));
        if (!envelope || badPhase || (needsInit && !initialized) || !boundedReadJson(value, READ_BOUNDARY.inputBytes) || !validRequest(message)) {
          if ('id' in message) reject(message.id, envelope && !methods.has(message.method) ? -32601 : -32602);
          else fail();
          return;
        }
        if ('id' in message) {
          if (active.size >= READ_BOUNDARY.pending || retired.size + active.size >= READ_BOUNDARY.pending * 16) {
            reject(message.id, -32603); return;
          }
          active.set(message.id, message);
          timers.set(message.id, setTimeout(fail, 5_000));
          if (message.id === 0) {
            let candidate = -1;
            while (active.has(candidate) || retired.has(candidate) || privateIds.has(candidate)) candidate--;
            zeroInternal = candidate;
            privateIds.add(candidate);
            transport.onmessage?.({ ...message, id: candidate });
            return;
          }
        } else if (message.method === 'notifications/initialized') {
          initialized = true;
        } else if (message.method === 'notifications/cancelled') {
          const id = (message.params as { requestId: Id }).requestId;
          if (!active.has(id)) return;
          release(id);
          retired.add(id);
          if (canceled.size >= READ_BOUNDARY.pending * 16) { fail(); return; }
          canceled.add(id);
          if (id === 0 && zeroInternal !== undefined) {
            const internal = zeroInternal;
            zeroInternal = undefined;
            transport.onmessage?.({ ...message, params: { ...message.params, requestId: internal } });
            return;
          }
        }
        transport.onmessage?.(message);
      };
      try { await raw.start(); } catch { fail(); throw invalid(); }
    },
    async send(value) {
      if (closed || !started) throw invalid();
      const descriptor = value && typeof value === 'object' ? Object.getOwnPropertyDescriptor(value, 'id') : undefined;
      if (descriptor && 'value' in descriptor && privateIds.has(descriptor.value) && descriptor.value !== zeroInternal) return;
      if (zeroInternal !== undefined && descriptor && 'value' in descriptor && descriptor.value === zeroInternal) {
        // Preserve the original size checks without invoking untrusted accessors.
        if (boundedReadJson(value, READ_BOUNDARY.outputBytes, true)) value = { ...value, id: 0 };
        else {
          if (canceled.has(0)) return;
          if (!active.has(0)) { fail(); throw invalid(); }
          release(0); retired.add(0); zeroInternal = undefined;
          try { await sendRaw(errorReply(0, -32603)); } catch { fail(); throw invalid(); }
          return;
        }
      }
      if (!boundedReadJson(value, READ_BOUNDARY.outputBytes, true)) {
        const descriptor = value && typeof value === 'object' ? Object.getOwnPropertyDescriptor(value, 'id') : undefined;
        const id = descriptor && 'value' in descriptor ? descriptor.value : undefined;
        if (validId(id) && canceled.has(id)) return;
        if (!validId(id) || !active.has(id)) { fail(); throw invalid(); }
        release(id); retired.add(id);
        try { await sendRaw(errorReply(id, -32603)); } catch { fail(); throw invalid(); }
        return;
      }
      if (!('id' in value) || 'method' in value || !validId(value.id)) { fail(); throw invalid(); }
      const id = value.id;
      if (canceled.has(id)) return;
      const request = active.get(id);
      if (!request) { fail(); throw invalid(); }
      release(id);
      retired.add(id);
      if (id === 0) zeroInternal = undefined;
      const envelope = 'error' in value ? { jsonrpc: '2.0', id, error: value.error } :
        'result' in value ? { jsonrpc: '2.0', id, result: value.result } : null;
      if (!JSONRPCMessageSchema.safeParse(envelope).success) {
        try { await sendRaw(errorReply(id, -32603)); } catch { fail(); throw invalid(); }
        return;
      }
      let response: JSONRPCMessage = value;
      if (value && !('error' in value) && request && 'method' in request && request.method === 'tools/call') {
        const result = 'result' in value ? value.result : undefined;
        const structured = result?.structuredContent as { result?: unknown } | undefined;
        const parsed = ReadResultSchema.safeParse(structured?.result);
        const name = (request.params as { name?: string } | undefined)?.name;
        const content = result?.content as Array<{ type?: string; text?: string }> | undefined;
        const args = (request.params as { arguments?: Record<string, unknown> } | undefined)?.arguments;
        const projection = parsed.success ? parsed.data : undefined;
        const matches = projection && (projection.status === 'ERROR' || (projection.kind === name &&
          (projection.kind !== 'get_project_overview' || projection.data.projectId === args?.projectId) &&
          (projection.kind !== 'get_job_status' || projection.data.jobId === args?.jobId)));
        if (!matches || !Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text' ||
          content[0].text !== JSON.stringify(projection) || !!result?.isError !== (projection?.status === 'ERROR')) {
          response = errorReply(id, -32603);
        } else {
          // Only the parsed domain projection crosses the boundary. Never
          // forward SDK envelope, content or structuredContent extensions.
          response = { jsonrpc: '2.0', id, result: {
            content: [{ type: 'text', text: JSON.stringify(projection) }],
            structuredContent: { result: projection },
            ...(projection?.status === 'ERROR' ? { isError: true } : {}),
          } };
        }
      } else if ('error' in value) {
        const code = [-32601, -32602].includes(value.error.code) ? value.error.code : -32603;
        response = errorReply(id, code);
      } else if ('method' in request && request.method === 'ping') {
        response = { jsonrpc: '2.0', id, result: {} };
      } else if ('result' in value && 'method' in request && request.method === 'initialize') {
        const result = value.result;
        const info = result.serverInfo as { name?: unknown; version?: unknown } | undefined;
        const caps = result.capabilities as { tools?: { listChanged?: unknown } } | undefined;
        if (typeof result.protocolVersion !== 'string' || info?.name !== 'folioweave-read-only' ||
          info.version !== '1.0.0' || caps?.tools?.listChanged !== true) response = errorReply(id, -32603);
        else response = { jsonrpc: '2.0', id, result: {
          protocolVersion: result.protocolVersion, serverInfo: { name: info.name, version: info.version },
          capabilities: { tools: { listChanged: true } },
        } };
      } else if ('result' in value && 'method' in request && request.method === 'tools/list') {
        const entries = value.result.tools;
        if (!Array.isArray(entries) || entries.length !== tools.size ||
          !entries.every(tool => tool && typeof tool.name === 'string' && tools.has(tool.name) &&
            typeof tool.title === 'string' && typeof tool.description === 'string' && tool.inputSchema && tool.outputSchema) ||
          new Set(entries.map(tool => tool.name)).size !== tools.size) response = errorReply(id, -32603);
        else response = { jsonrpc: '2.0', id, result: { tools: entries.map(tool => ({
          name: tool.name, title: tool.title, description: tool.description,
          inputSchema: tool.inputSchema, outputSchema: tool.outputSchema,
        })) } };
      } else {
        response = errorReply(id, -32603);
      }
      if ('method' in request && request.method === 'initialize' && !('error' in response)) negotiated = true;
      if (!boundedReadJson(response, 'error' in response ? READ_BOUNDARY.errorBytes : READ_BOUNDARY.outputBytes, true)) {
        fail(); throw invalid();
      }
      try { await sendRaw(response); } catch { fail(); throw invalid(); }
    },
    async close() { finish(); },
  };
  return transport;
}

export interface HostMcpBoundaryOptions {
  allowedTools: ReadonlySet<string>;
  serverName?: string;
  maxInputBytes?: number;
  maxOutputBytes?: number;
}

const hostListParams = z.object({ cursor: z.string().regex(/^\d{1,6}$/).optional() }).strict();

function paginateToolEntries(id: Id, entries: unknown[], offset: number, maxOutputBytes: number): JSONRPCMessage {
  const safeOffset = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
  if (safeOffset >= entries.length) {
    return { jsonrpc: '2.0', id, result: { tools: [] } };
  }
  const page: unknown[] = [];
  for (let i = safeOffset; i < entries.length; i++) {
    const candidate = entries[i];
    const hasMore = i + 1 < entries.length;
    const nextPage = [...page, candidate];
    const envelope: JSONRPCMessage = {
      jsonrpc: '2.0',
      id,
      result: {
        tools: nextPage,
        ...(hasMore ? { nextCursor: String(i + 1) } : {}),
      },
    };
    if (!boundedReadJson(envelope, maxOutputBytes, true)) {
      if (page.length === 0) return errorReply(id, -32603);
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: page, nextCursor: String(i) },
      };
    }
    page.push(candidate);
  }
  return { jsonrpc: '2.0', id, result: { tools: page } };
}

/** Bounded boundary transport for the host-contained MCP server covering all
 * registered suites. Enforces READ_BOUNDARY frame, depth, item, correlation,
 * cancellation, deadline, and output byte limits while paginating tools/list. */
export function createHostMcpBoundaryTransport(raw: Transport, options: HostMcpBoundaryOptions): Transport {
  const serverName = options.serverName ?? 'folioweave-services';
  const maxInputBytes = Math.min(options.maxInputBytes ?? READ_BOUNDARY.outputBytes, READ_BOUNDARY.frameBytes);
  const maxOutputBytes = Math.min(options.maxOutputBytes ?? READ_BOUNDARY.outputBytes, READ_BOUNDARY.frameBytes);
  const active = new Map<Id, JSONRPCMessage>(), canceled = new Set<Id>();
  const retired = new Set<Id>(), privateIds = new Set<Id>();
  const listOffsets = new Map<Id, number>();
  let zeroInternal: Id | undefined;
  let negotiated = false, initialized = false;
  const timers = new Map<Id, ReturnType<typeof setTimeout>>();
  const writes = new Set<() => void>();
  let rejecting = 0;

  function release(id: Id) {
    const timer = timers.get(id);
    if (timer) clearTimeout(timer);
    timers.delete(id);
    active.delete(id);
    listOffsets.delete(id);
  }
  let closed = false, started = false;
  function finish() {
    if (closed) return;
    closed = true;
    for (const timer of timers.values()) clearTimeout(timer);
    for (const cancel of writes) cancel();
    writes.clear();
    timers.clear(); active.clear(); canceled.clear(); retired.clear(); privateIds.clear(); listOffsets.clear(); zeroInternal = undefined;
    void raw.close().catch(() => {});
    transport.onclose?.();
  }
  function fail() { if (closed) return; transport.onerror?.(invalid()); finish(); }
  function sendRaw(message: JSONRPCMessage): Promise<void> {
    if (closed || writes.size >= READ_BOUNDARY.pending) {
      fail();
      return Promise.reject(invalid());
    }
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); writes.delete(cancel); };
      const cancel = () => { cleanup(); reject(invalid()); };
      const timer = setTimeout(fail, 5_000);
      writes.add(cancel);
      try {
        void raw.send(message).then(() => { cleanup(); resolve(); }, () => { cancel(); fail(); });
      } catch { cancel(); fail(); }
    });
  }
  function reject(id: Id, code: number) {
    if (rejecting >= READ_BOUNDARY.pending) { fail(); return; }
    rejecting++;
    void sendRaw(errorReply(id, code)).catch(fail).finally(() => { rejecting--; });
  }
  function rejectToolError(id: Id, errorCode: string) {
    if (rejecting >= READ_BOUNDARY.pending) { fail(); return; }
    rejecting++;
    const reply: JSONRPCMessage = {
      jsonrpc: '2.0',
      id,
      result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: errorCode }) }] },
    };
    void sendRaw(reply).catch(fail).finally(() => { rejecting--; });
  }

  function validHostRequest(message: JSONRPCMessage): 'ok' | 'tool-denied' | 'invalid' {
    if (!('method' in message)) return 'invalid';
    const params = message.params;
    switch (message.method) {
      case 'initialize': return 'id' in message && InitializeRequestSchema.safeParse(message).success ? 'ok' : 'invalid';
      case 'ping': return 'id' in message && list.safeParse(params ?? {}).success ? 'ok' : 'invalid';
      case 'tools/list': return 'id' in message && hostListParams.safeParse(params ?? {}).success ? 'ok' : 'invalid';
      case 'tools/call': {
        if (!('id' in message)) return 'invalid';
        const parsed = call.safeParse(params);
        if (!parsed.success) return 'invalid';
        if (!options.allowedTools.has(parsed.data.name)) return 'tool-denied';
        return 'ok';
      }
      case 'notifications/initialized': return !('id' in message) && list.safeParse(params ?? {}).success ? 'ok' : 'invalid';
      case 'notifications/cancelled': {
        if ('id' in message) return 'invalid';
        const parsed = z.object({ requestId: z.union([z.string(), z.number()]), reason: z.string().max(128).optional() }).strict().safeParse(params);
        return parsed.success && parsed.data.requestId !== '' && validId(parsed.data.requestId) ? 'ok' : 'invalid';
      }
      default: return 'invalid';
    }
  }

  const transport: Transport = {
    async start() {
      if (started || closed) throw invalid();
      started = true;
      raw.onclose = finish;
      raw.onerror = fail;
      raw.onmessage = value => {
        if (closed) return;
        if (!boundedReadJson(value, READ_BOUNDARY.frameBytes)) { fail(); return; }
        const parsed = JSONRPCMessageSchema.safeParse(value);
        if (!parsed.success) { fail(); return; }
        const message = value as JSONRPCMessage;
        if (!('method' in message) || ('id' in message && !validId(message.id))) { fail(); return; }
        if ('id' in message && privateIds.has(message.id)) { reject(message.id, -32602); return; }
        if ('id' in message && (active.has(message.id) || retired.has(message.id))) { fail(); return; }
        const keys = Object.keys(message);
        const envelope = keys.every(key => ['jsonrpc', 'id', 'method', 'params'].includes(key));
        const needsInit = message.method === 'tools/call' || message.method === 'tools/list';
        const badPhase = (message.method === 'initialize' && (negotiated || [...active.values()].some(m => 'method' in m && m.method === 'initialize'))) ||
          (message.method === 'notifications/initialized' && (!negotiated || initialized));
        const reqCheck = validHostRequest(message);
        if (!envelope || badPhase || (needsInit && !initialized) || !boundedReadJson(value, maxInputBytes) || reqCheck === 'invalid') {
          if ('id' in message) reject(message.id, envelope && !methods.has(message.method) ? -32601 : -32602);
          else fail();
          return;
        }
        if (reqCheck === 'tool-denied' && 'id' in message) {
          retired.add(message.id);
          rejectToolError(message.id, 'TOOL_NOT_ALLOWED');
          return;
        }
        let outbound: JSONRPCMessage = message;
        if ('id' in message) {
          if (active.size >= READ_BOUNDARY.pending || retired.size + active.size >= READ_BOUNDARY.pending * 16) {
            reject(message.id, -32603); return;
          }
          active.set(message.id, message);
          timers.set(message.id, setTimeout(fail, 5_000));
          if (message.method === 'tools/list') {
            const cursor = (message.params as { cursor?: string } | undefined)?.cursor;
            listOffsets.set(message.id, cursor ? Number.parseInt(cursor, 10) : 0);
            outbound = { jsonrpc: '2.0', id: message.id, method: 'tools/list', params: {} };
          }
          if (message.id === 0) {
            let candidate = -1;
            while (active.has(candidate) || retired.has(candidate) || privateIds.has(candidate)) candidate--;
            zeroInternal = candidate;
            privateIds.add(candidate);
            transport.onmessage?.({ ...outbound, id: candidate });
            return;
          }
        } else if (message.method === 'notifications/initialized') {
          initialized = true;
        } else if (message.method === 'notifications/cancelled') {
          const id = (message.params as { requestId: Id }).requestId;
          if (!active.has(id)) return;
          release(id);
          retired.add(id);
          if (canceled.size >= READ_BOUNDARY.pending * 16) { fail(); return; }
          canceled.add(id);
          if (id === 0 && zeroInternal !== undefined) {
            const internal = zeroInternal;
            zeroInternal = undefined;
            transport.onmessage?.({ ...message, params: { ...message.params, requestId: internal } });
            return;
          }
        }
        transport.onmessage?.(outbound);
      };
      try { await raw.start(); } catch { fail(); throw invalid(); }
    },
    async send(value) {
      if (closed || !started) throw invalid();
      const descriptor = value && typeof value === 'object' ? Object.getOwnPropertyDescriptor(value, 'id') : undefined;
      if (descriptor && 'value' in descriptor && privateIds.has(descriptor.value) && descriptor.value !== zeroInternal) return;
      if (zeroInternal !== undefined && descriptor && 'value' in descriptor && descriptor.value === zeroInternal) {
        value = { ...value, id: 0 };
      }
      if (!('id' in value) || 'method' in value || !validId(value.id)) { fail(); throw invalid(); }
      const id = value.id;
      if (canceled.has(id)) return;
      const request = active.get(id);
      if (!request) { fail(); throw invalid(); }
      const offset = listOffsets.get(id) ?? 0;
      release(id);
      retired.add(id);
      if (id === 0) zeroInternal = undefined;

      let response: JSONRPCMessage;
      if ('error' in value) {
        const code = [-32601, -32602].includes(value.error.code) ? value.error.code : -32603;
        response = errorReply(id, code);
      } else if ('result' in value && 'method' in request && request.method === 'tools/list') {
        const entries = value.result.tools;
        if (!Array.isArray(entries) ||
          !entries.every(tool => tool && typeof tool.name === 'string' && options.allowedTools.has(tool.name))) {
          response = errorReply(id, -32603);
        } else {
          const sanitized = entries.map(tool => ({
            name: tool.name,
            ...(typeof tool.title === 'string' ? { title: tool.title } : {}),
            ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
            ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
            ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
            ...(tool.annotations ? { annotations: tool.annotations } : {}),
          }));
          response = paginateToolEntries(id, sanitized, offset, maxOutputBytes);
        }
      } else if ('result' in value && 'method' in request && request.method === 'ping') {
        response = { jsonrpc: '2.0', id, result: {} };
      } else if ('result' in value && 'method' in request && request.method === 'initialize') {
        const result = value.result;
        const info = result.serverInfo as { name?: unknown; version?: unknown } | undefined;
        const caps = result.capabilities as { tools?: { listChanged?: unknown } } | undefined;
        if (typeof result.protocolVersion !== 'string' || info?.name !== serverName ||
          typeof info?.version !== 'string') {
          response = errorReply(id, -32603);
        } else {
          response = { jsonrpc: '2.0', id, result: {
            protocolVersion: result.protocolVersion,
            serverInfo: { name: info.name, version: info.version },
            capabilities: { tools: { listChanged: Boolean(caps?.tools?.listChanged) } },
          } };
        }
      } else if ('result' in value && 'method' in request && request.method === 'tools/call') {
        if (!boundedReadJson(value, maxOutputBytes, true)) {
          response = {
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: 'RESULT_TOO_LARGE', maxBytes: maxOutputBytes }) }] },
          };
        } else {
          const result = value.result;
          const content = result?.content;
          if (!Array.isArray(content)) {
            response = errorReply(id, -32603);
          } else {
            response = {
              jsonrpc: '2.0',
              id,
              result: {
                content,
                ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
                ...(result.isError ? { isError: true } : {}),
              },
            };
          }
        }
      } else {
        response = errorReply(id, -32603);
      }

      if ('method' in request && request.method === 'initialize' && !('error' in response)) negotiated = true;
      if (!boundedReadJson(response, 'error' in response ? READ_BOUNDARY.errorBytes : maxOutputBytes, true)) {
        try { await sendRaw(errorReply(id, -32603)); } catch { fail(); throw invalid(); }
        return;
      }
      try { await sendRaw(response); } catch { fail(); throw invalid(); }
    },
    async close() { finish(); },
  };
  return transport;
}
