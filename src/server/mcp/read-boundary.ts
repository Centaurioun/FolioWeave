import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { JSONRPCMessageSchema, InitializeRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { ReadId, ReadResultSchema } from './read-contract.ts';

export const READ_BOUNDARY = {
  frameBytes: 40_960, inputBytes: 2_048, outputBytes: 32_768,
  errorBytes: 512, depth: 16, items: 2_048, pending: 16, idBytes: 128,
} as const;

export interface ReadBoundaryOptions {
  readonly mode?: 'read-only-strict' | 'stdio-service';
  readonly allowedTools?: ReadonlySet<string>;
  readonly serverName?: string;
  readonly serverVersion?: string;
  readonly frameBytes?: number;
  readonly inputBytes?: number;
  readonly outputBytes?: number;
  readonly maxItems?: number;
  readonly maxDepth?: number;
  readonly requestTimeoutMs?: number;
}

export interface BoundedJsonLimits {
  readonly items?: number;
  readonly depth?: number;
}

interface BoundaryConfig {
  readonly mode: 'read-only-strict' | 'stdio-service';
  readonly allowedTools?: ReadonlySet<string>;
  readonly expectedServerName: string;
  readonly expectedServerVersion: string;
  readonly frameBytes: number;
  readonly inputBytes: number;
  readonly outputBytes: number;
  readonly requestTimeoutMs: number;
  readonly jsonLimits: BoundedJsonLimits;
}

type Id = string | number;
const invalid = () => new Error('Invalid read boundary message');

// Check structure before JSON.stringify or SDK schema traversal. Accessors and
// non-JSON values are never evaluated. Final encoding accounts for escaping.
export function boundedReadJson(
  value: unknown,
  maxBytes: number,
  allowOptionalUndefined = false,
  limits: BoundedJsonLimits = {},
): boolean {
  const maxItems = limits.items ?? READ_BOUNDARY.items;
  const maxDepth = limits.depth ?? READ_BOUNDARY.depth;
  let items = 0, bytes = 0;
  const seen = new Set<object>();
  function visit(v: unknown, depth: number): boolean {
    if (++items > maxItems || depth > maxDepth) return false;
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
    if (keys.length > maxItems || (Array.isArray(v) && v.length !== keys.length)) return false;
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
const pagedList = z.object({ cursor: z.string().max(128).optional() }).strict();
const methods = new Set(['initialize', 'ping', 'tools/list', 'tools/call',
  'notifications/initialized', 'notifications/cancelled']);

function validRequest(
  message: JSONRPCMessage,
  mode: 'read-only-strict' | 'stdio-service',
  allowedTools?: ReadonlySet<string>,
): boolean {
  if (!('method' in message)) return false;
  const params = message.params;
  switch (message.method) {
    case 'initialize': return 'id' in message && InitializeRequestSchema.safeParse(message).success;
    case 'ping': return 'id' in message && list.safeParse(params ?? {}).success;
    case 'tools/list': return 'id' in message && (mode === 'stdio-service' ? pagedList : list).safeParse(params ?? {}).success;
    case 'tools/call': {
      if (!('id' in message)) return false;
      const parsed = call.safeParse(params);
      if (!parsed.success) return false;
      if (mode === 'stdio-service') {
        const args = parsed.data.arguments;
        return Boolean(allowedTools?.has(parsed.data.name)) &&
          (args === undefined || (typeof args === 'object' && args !== null && !Array.isArray(args)));
      }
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

function matchDisallowedStdioToolCall(
  value: unknown,
  message: JSONRPCMessage,
  config: BoundaryConfig,
): Id | null {
  if (config.mode !== 'stdio-service') return null;
  if (!('id' in message) || !('method' in message) || message.method !== 'tools/call') return null;
  if (!boundedReadJson(value, config.inputBytes, false, config.jsonLimits)) return null;
  const parsed = call.safeParse(message.params);
  if (!parsed.success) return null;
  if (config.allowedTools?.has(parsed.data.name)) return null;
  return message.id;
}

function sanitizeStdioToolCallResponse(id: Id, result: Record<string, unknown> | undefined): JSONRPCMessage {
  const content = result?.content;
  if (!Array.isArray(content)) return errorReply(id, -32603);
  const blocks: Array<{ type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string }> = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') return errorReply(id, -32603);
    const block = item as { type?: unknown; text?: unknown; mimeType?: unknown; data?: unknown };
    if (block.type === 'text' && typeof block.text === 'string') {
      blocks.push({ type: 'text', text: block.text });
    } else if (block.type === 'image' && typeof block.mimeType === 'string' && typeof block.data === 'string') {
      blocks.push({ type: 'image', mimeType: block.mimeType, data: block.data });
    } else {
      return errorReply(id, -32603);
    }
  }
  return {
    jsonrpc: '2.0',
    id,
    result: {
      content: blocks,
      ...(result?.isError === true ? { isError: true } : {}),
    },
  };
}

function sanitizeStrictToolCallResponse(
  id: Id,
  request: JSONRPCMessage,
  result: Record<string, unknown> | undefined,
): JSONRPCMessage {
  const structured = result?.structuredContent as { result?: unknown } | undefined;
  const parsed = ReadResultSchema.safeParse(structured?.result);
  const reqParams = 'params' in request ? request.params as { name?: string; arguments?: Record<string, unknown> } | undefined : undefined;
  const content = result?.content as Array<{ type?: string; text?: string }> | undefined;
  const projection = parsed.success ? parsed.data : undefined;
  const matches = projection && (projection.status === 'ERROR' || (projection.kind === reqParams?.name &&
    (projection.kind !== 'get_project_overview' || projection.data.projectId === reqParams?.arguments?.projectId) &&
    (projection.kind !== 'get_job_status' || projection.data.jobId === reqParams?.arguments?.jobId)));
  if (!matches || !Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text' ||
    content[0].text !== JSON.stringify(projection) || !!result?.isError !== (projection?.status === 'ERROR')) {
    return errorReply(id, -32603);
  }
  // Only the parsed domain projection crosses the boundary. Never
  // forward SDK envelope, content or structuredContent extensions.
  return {
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: JSON.stringify(projection) }],
      structuredContent: { result: projection },
      ...(projection?.status === 'ERROR' ? { isError: true } : {}),
    },
  };
}

function sanitizeStdioToolsListResponse(
  id: Id,
  entries: unknown,
  allowedTools: ReadonlySet<string>,
): JSONRPCMessage {
  if (!Array.isArray(entries)) return errorReply(id, -32603);
  const seen = new Set<string>();
  const sanitized: Record<string, unknown>[] = [];
  for (const rawTool of entries) {
    if (!rawTool || typeof rawTool !== 'object') return errorReply(id, -32603);
    const tool = rawTool as Record<string, unknown>;
    if (typeof tool.name !== 'string' || !allowedTools.has(tool.name) || seen.has(tool.name)) return errorReply(id, -32603);
    if (typeof tool.description !== 'string' || !tool.inputSchema || typeof tool.inputSchema !== 'object') return errorReply(id, -32603);
    seen.add(tool.name);
    sanitized.push({
      name: tool.name,
      ...(typeof tool.title === 'string' ? { title: tool.title } : {}),
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...(tool.outputSchema && typeof tool.outputSchema === 'object' ? { outputSchema: tool.outputSchema } : {}),
      ...(tool.annotations && typeof tool.annotations === 'object' ? { annotations: tool.annotations } : {}),
    });
  }
  return { jsonrpc: '2.0', id, result: { tools: sanitized } };
}

function sanitizeStrictToolsListResponse(id: Id, entries: unknown): JSONRPCMessage {
  if (!Array.isArray(entries) || entries.length !== tools.size ||
    !entries.every(tool => tool && typeof tool.name === 'string' && tools.has(tool.name) &&
      typeof tool.title === 'string' && typeof tool.description === 'string' && tool.inputSchema && tool.outputSchema) ||
    new Set(entries.map(tool => tool.name)).size !== tools.size) {
    return errorReply(id, -32603);
  }
  return {
    jsonrpc: '2.0',
    id,
    result: {
      tools: entries.map(tool => ({
        name: tool.name, title: tool.title, description: tool.description,
        inputSchema: tool.inputSchema, outputSchema: tool.outputSchema,
      })),
    },
  };
}

function sanitizeInitializeResponse(
  id: Id,
  result: Record<string, unknown>,
  config: BoundaryConfig,
): JSONRPCMessage {
  const info = result.serverInfo as { name?: unknown; version?: unknown } | undefined;
  const caps = result.capabilities as { tools?: { listChanged?: unknown } } | undefined;
  if (typeof result.protocolVersion !== 'string' || info?.name !== config.expectedServerName ||
    info.version !== config.expectedServerVersion || caps?.tools?.listChanged !== true) {
    return errorReply(id, -32603);
  }
  return {
    jsonrpc: '2.0',
    id,
    result: {
      protocolVersion: result.protocolVersion,
      serverInfo: { name: info.name, version: info.version },
      capabilities: { tools: { listChanged: true } },
    },
  };
}

function buildBoundaryResponse(
  id: Id,
  request: JSONRPCMessage,
  value: JSONRPCMessage,
  config: BoundaryConfig,
): JSONRPCMessage {
  if ('error' in value) {
    const code = [-32601, -32602].includes(value.error.code) ? value.error.code : -32603;
    return errorReply(id, code);
  }
  if (!('result' in value) || !('method' in request)) return errorReply(id, -32603);
  const result = value.result as Record<string, unknown>;
  switch (request.method) {
    case 'tools/call':
      return config.mode === 'stdio-service'
        ? sanitizeStdioToolCallResponse(id, result)
        : sanitizeStrictToolCallResponse(id, request, result);
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'initialize':
      return sanitizeInitializeResponse(id, result, config);
    case 'tools/list':
      if (config.mode !== 'stdio-service') return sanitizeStrictToolsListResponse(id, result.tools);
      return config.allowedTools ? sanitizeStdioToolsListResponse(id, result.tools, config.allowedTools) : errorReply(id, -32603);
    default:
      return errorReply(id, -32603);
  }
}

function resolveBoundaryConfig(options: ReadBoundaryOptions): BoundaryConfig {
  return {
    mode: options.mode ?? 'read-only-strict',
    allowedTools: options.allowedTools,
    expectedServerName: options.serverName ?? 'folioweave-read-only',
    expectedServerVersion: options.serverVersion ?? '1.0.0',
    frameBytes: options.frameBytes ?? READ_BOUNDARY.frameBytes,
    inputBytes: options.inputBytes ?? READ_BOUNDARY.inputBytes,
    outputBytes: options.outputBytes ?? READ_BOUNDARY.outputBytes,
    requestTimeoutMs: options.requestTimeoutMs ?? 5_000,
    jsonLimits: { items: options.maxItems, depth: options.maxDepth },
  };
}

/** Wrap the host transport before the SDK sees requests. Only bounded,
 * correlated responses can leave it. A malformed uncorrelatable frame closes
 * the connection. The query service remains responsible for authorization. */
export function createReadBoundaryTransport(raw: Transport, options: ReadBoundaryOptions = {}): Transport {
  const config = resolveBoundaryConfig(options);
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
  function rejectDisallowedTool(id: Id) {
    if (rejecting >= READ_BOUNDARY.pending) { fail(); return; }
    rejecting++;
    retired.add(id);
    void sendRaw({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'TOOL_NOT_ALLOWED' }] } })
      .catch(fail).finally(() => { rejecting--; });
  }
  function registerActiveRequest(message: JSONRPCMessage & { id: Id }): boolean {
    if (active.size >= READ_BOUNDARY.pending || retired.size + active.size >= READ_BOUNDARY.pending * 16) {
      reject(message.id, -32603);
      return false;
    }
    active.set(message.id, message);
    timers.set(message.id, setTimeout(fail, config.requestTimeoutMs));
    if (message.id === 0) {
      let candidate = -1;
      while (active.has(candidate) || retired.has(candidate) || privateIds.has(candidate)) candidate--;
      zeroInternal = candidate;
      privateIds.add(candidate);
      transport.onmessage?.({ ...message, id: candidate });
      return false;
    }
    return true;
  }
  function handleCancelNotification(message: JSONRPCMessage & { params?: unknown }): boolean {
    const id = (message.params as { requestId: Id }).requestId;
    if (!active.has(id)) return false;
    release(id);
    retired.add(id);
    if (canceled.size >= READ_BOUNDARY.pending * 16) { fail(); return false; }
    canceled.add(id);
    if (id === 0 && zeroInternal !== undefined) {
      const internal = zeroInternal;
      zeroInternal = undefined;
      transport.onmessage?.({ ...message, params: { ...(message.params as Record<string, unknown>), requestId: internal } });
      return false;
    }
    return true;
  }
  const transport: Transport = {
    async start() {
      if (started || closed) throw invalid();
      started = true;
      raw.onclose = finish;
      raw.onerror = fail;
      raw.onmessage = value => {
        if (closed) return;
        if (!boundedReadJson(value, config.frameBytes, false, config.jsonLimits)) { fail(); return; }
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
        const disallowedId = envelope && !badPhase && initialized ? matchDisallowedStdioToolCall(value, message, config) : null;
        if (disallowedId !== null) { rejectDisallowedTool(disallowedId); return; }
        if (!envelope || badPhase || (needsInit && !initialized) || !boundedReadJson(value, config.inputBytes, false, config.jsonLimits) || !validRequest(message, config.mode, config.allowedTools)) {
          if ('id' in message) reject(message.id, envelope && !methods.has(message.method) ? -32601 : -32602);
          else fail();
          return;
        }
        if ('id' in message) {
          if (!registerActiveRequest(message)) return;
        } else if (message.method === 'notifications/initialized') {
          initialized = true;
        } else if (message.method === 'notifications/cancelled') {
          if (!handleCancelNotification(message)) return;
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
        if (boundedReadJson(value, config.outputBytes, true, config.jsonLimits)) value = { ...value, id: 0 };
        else {
          if (canceled.has(0)) return;
          if (!active.has(0)) { fail(); throw invalid(); }
          release(0); retired.add(0); zeroInternal = undefined;
          try { await sendRaw(errorReply(0, -32603)); } catch { fail(); throw invalid(); }
          return;
        }
      }
      if (!boundedReadJson(value, config.outputBytes, true, config.jsonLimits)) {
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
      const response = buildBoundaryResponse(id, request, value, config);
      if ('method' in request && request.method === 'initialize' && !('error' in response)) negotiated = true;
      if (!boundedReadJson(response, 'error' in response ? READ_BOUNDARY.errorBytes : config.outputBytes, true, config.jsonLimits)) {
        fail(); throw invalid();
      }
      try { await sendRaw(response); } catch { fail(); throw invalid(); }
    },
    async close() { finish(); },
  };
  return transport;
}
