import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { InitializeRequestSchema, JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { READ_BOUNDARY, boundedReadJson } from './read-boundary.ts';

type Id = string | number;
type RequestCheck = 'ok' | 'tool-denied' | 'invalid';

export interface HostMcpBoundaryOptions {
  allowedTools: ReadonlySet<string>;
  serverName?: string;
  maxInputBytes?: number;
  maxOutputBytes?: number;
}

const emptyParams = z.object({}).strict();
const toolCallParams = z.object({ name: z.string(), arguments: z.unknown().optional() }).strict();
const promptGetParams = z.object({
  name: z.string().min(1).max(128),
  arguments: z.record(z.string(), z.string()).optional(),
}).strict();
const hostListParams = z.object({ cursor: z.string().regex(/^\d{1,6}$/).optional() }).strict();
const cancelParams = z.object({
  requestId: z.union([z.string(), z.number()]),
  reason: z.string().max(128).optional(),
}).strict();
const knownMethods = new Set([
  'initialize',
  'ping',
  'tools/list',
  'tools/call',
  'prompts/list',
  'prompts/get',
  'notifications/initialized',
  'notifications/cancelled',
]);
const envelopeKeys = new Set(['jsonrpc', 'id', 'method', 'params']);

function invalid(): Error {
  return new Error('Invalid read boundary message');
}

function isValidId(id: unknown): id is Id {
  if (typeof id === 'number') return Number.isSafeInteger(id);
  if (typeof id === 'string') return Buffer.byteLength(id) <= READ_BOUNDARY.idBytes;
  return false;
}

function errorReply(id: Id, code: number): JSONRPCMessage {
  return { jsonrpc: '2.0', id, error: { code, message: 'Request rejected' } };
}

function toolErrorReply(id: Id, payload: Record<string, unknown>): JSONRPCMessage {
  return {
    jsonrpc: '2.0',
    id,
    result: { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }] },
  };
}

function hasAllowedEnvelopeKeys(message: JSONRPCMessage): boolean {
  return Object.keys(message).every(key => envelopeKeys.has(key));
}

function validateSchemaWithId(message: JSONRPCMessage, schema: z.ZodTypeAny): RequestCheck {
  if (!('id' in message)) return 'invalid';
  const params = 'params' in message ? (message.params ?? {}) : {};
  return schema.safeParse(params).success ? 'ok' : 'invalid';
}

function validateInitializeRequest(message: JSONRPCMessage): RequestCheck {
  if (!('id' in message)) return 'invalid';
  return InitializeRequestSchema.safeParse(message).success ? 'ok' : 'invalid';
}

function validateInitializedNotification(message: JSONRPCMessage): RequestCheck {
  if ('id' in message) return 'invalid';
  const params = 'params' in message ? (message.params ?? {}) : {};
  return emptyParams.safeParse(params).success ? 'ok' : 'invalid';
}

function validateToolCallRequest(message: JSONRPCMessage, allowedTools: ReadonlySet<string>): RequestCheck {
  if (!('id' in message) || !('params' in message)) return 'invalid';
  const parsed = toolCallParams.safeParse(message.params);
  if (!parsed.success) return 'invalid';
  return allowedTools.has(parsed.data.name) ? 'ok' : 'tool-denied';
}

function validateCancelNotification(message: JSONRPCMessage): RequestCheck {
  if ('id' in message || !('params' in message)) return 'invalid';
  const parsed = cancelParams.safeParse(message.params);
  if (!parsed.success) return 'invalid';
  if (parsed.data.requestId === '' || !isValidId(parsed.data.requestId)) return 'invalid';
  return 'ok';
}

function validateHostRequest(message: JSONRPCMessage, allowedTools: ReadonlySet<string>): RequestCheck {
  if (!('method' in message)) return 'invalid';
  switch (message.method) {
    case 'initialize': return validateInitializeRequest(message);
    case 'ping': return validateSchemaWithId(message, emptyParams);
    case 'tools/list': return validateSchemaWithId(message, hostListParams);
    case 'tools/call': return validateToolCallRequest(message, allowedTools);
    case 'prompts/list': return validateSchemaWithId(message, hostListParams);
    case 'prompts/get': return validateSchemaWithId(message, promptGetParams);
    case 'notifications/initialized': return validateInitializedNotification(message);
    case 'notifications/cancelled': return validateCancelNotification(message);
    default: return 'invalid';
  }
}

function buildToolPageEnvelope(id: Id, tools: unknown[], nextCursor?: string): JSONRPCMessage {
  return {
    jsonrpc: '2.0',
    id,
    result: nextCursor !== undefined ? { tools, nextCursor } : { tools },
  };
}

function paginateToolEntries(id: Id, entries: unknown[], offset: number, maxOutputBytes: number): JSONRPCMessage {
  const safeOffset = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
  if (safeOffset >= entries.length) return buildToolPageEnvelope(id, []);
  const page: unknown[] = [];
  for (let i = safeOffset; i < entries.length; i++) {
    const nextCursor = i + 1 < entries.length ? String(i + 1) : undefined;
    const envelope = buildToolPageEnvelope(id, [...page, entries[i]], nextCursor);
    if (!boundedReadJson(envelope, maxOutputBytes, true)) {
      return page.length === 0 ? errorReply(id, -32603) : buildToolPageEnvelope(id, page, String(i));
    }
    page.push(entries[i]);
  }
  return buildToolPageEnvelope(id, page);
}

function isAllowedToolEntry(tool: unknown, allowedTools: ReadonlySet<string>): tool is Record<string, unknown> {
  if (!tool || typeof tool !== 'object') return false;
  const name = (tool as { name?: unknown }).name;
  return typeof name === 'string' && allowedTools.has(name);
}

function sanitizeToolEntry(tool: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = { name: tool.name };
  if (typeof tool.title === 'string') clean.title = tool.title;
  if (typeof tool.description === 'string') clean.description = tool.description;
  if (tool.inputSchema) clean.inputSchema = tool.inputSchema;
  if (tool.outputSchema) clean.outputSchema = tool.outputSchema;
  if (tool.annotations) clean.annotations = tool.annotations;
  return clean;
}

function formatToolsListResponse(
  id: Id,
  result: Record<string, unknown>,
  allowedTools: ReadonlySet<string>,
  offset: number,
  maxOutputBytes: number,
): JSONRPCMessage {
  const entries = result.tools;
  if (!Array.isArray(entries)) return errorReply(id, -32603);
  if (!entries.every(tool => isAllowedToolEntry(tool, allowedTools))) return errorReply(id, -32603);
  const sanitized = entries.map(tool => sanitizeToolEntry(tool as Record<string, unknown>));
  return paginateToolEntries(id, sanitized, offset, maxOutputBytes);
}

function formatInitializeResponse(id: Id, result: Record<string, unknown>, serverName: string): JSONRPCMessage {
  const info = result.serverInfo as { name?: unknown; version?: unknown } | undefined;
  const caps = result.capabilities as {
    tools?: { listChanged?: unknown };
    prompts?: { listChanged?: unknown };
  } | undefined;
  if (typeof result.protocolVersion !== 'string') return errorReply(id, -32603);
  if (info?.name !== serverName || typeof info.version !== 'string') return errorReply(id, -32603);
  return {
    jsonrpc: '2.0',
    id,
    result: {
      protocolVersion: result.protocolVersion,
      serverInfo: { name: info.name, version: info.version },
      capabilities: {
        tools: { listChanged: Boolean(caps?.tools?.listChanged) },
        ...(caps?.prompts ? { prompts: { listChanged: Boolean(caps.prompts.listChanged) } } : {}),
      },
    },
  };
}

function formatPromptsListResponse(id: Id, value: JSONRPCMessage, maxOutputBytes: number): JSONRPCMessage {
  if (!boundedReadJson(value, maxOutputBytes, true)) return errorReply(id, -32603);
  const result = 'result' in value ? (value.result as Record<string, unknown> | undefined) : undefined;
  if (!Array.isArray(result?.prompts)) return errorReply(id, -32603);
  return { jsonrpc: '2.0', id, result: { prompts: result.prompts } };
}

function formatPromptGetResponse(id: Id, value: JSONRPCMessage, maxOutputBytes: number): JSONRPCMessage {
  if (!boundedReadJson(value, maxOutputBytes, true)) return errorReply(id, -32603);
  const result = 'result' in value ? (value.result as Record<string, unknown> | undefined) : undefined;
  if (!Array.isArray(result?.messages)) return errorReply(id, -32603);
  return {
    jsonrpc: '2.0',
    id,
    result: {
      ...(typeof result.description === 'string' ? { description: result.description } : {}),
      messages: result.messages,
    },
  };
}

function formatToolCallResponse(id: Id, value: JSONRPCMessage, maxOutputBytes: number): JSONRPCMessage {
  if (!boundedReadJson(value, maxOutputBytes, true)) {
    return toolErrorReply(id, { error: 'RESULT_TOO_LARGE', maxBytes: maxOutputBytes });
  }
  const result = 'result' in value ? (value.result as Record<string, unknown> | undefined) : undefined;
  if (!Array.isArray(result?.content)) return errorReply(id, -32603);
  return {
    jsonrpc: '2.0',
    id,
    result: {
      content: result.content,
      ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
      ...(result.isError ? { isError: true } : {}),
    },
  };
}

function buildResultResponse(
  id: Id,
  method: string,
  value: JSONRPCMessage,
  result: Record<string, unknown>,
  ctx: { allowedTools: ReadonlySet<string>; serverName: string; offset: number; maxOutputBytes: number },
): JSONRPCMessage {
  switch (method) {
    case 'tools/list': return formatToolsListResponse(id, result, ctx.allowedTools, ctx.offset, ctx.maxOutputBytes);
    case 'ping': return { jsonrpc: '2.0', id, result: {} };
    case 'initialize': return formatInitializeResponse(id, result, ctx.serverName);
    case 'tools/call': return formatToolCallResponse(id, value, ctx.maxOutputBytes);
    case 'prompts/list': return formatPromptsListResponse(id, value, ctx.maxOutputBytes);
    case 'prompts/get': return formatPromptGetResponse(id, value, ctx.maxOutputBytes);
    default: return errorReply(id, -32603);
  }
}

function buildHostResponse(
  id: Id,
  request: JSONRPCMessage,
  value: JSONRPCMessage,
  ctx: { allowedTools: ReadonlySet<string>; serverName: string; offset: number; maxOutputBytes: number },
): JSONRPCMessage {
  if ('error' in value) {
    const code = [-32601, -32602].includes(value.error.code) ? value.error.code : -32603;
    return errorReply(id, code);
  }
  if (!('result' in value) || !('method' in request)) return errorReply(id, -32603);
  return buildResultResponse(id, request.method, value, value.result as Record<string, unknown>, ctx);
}

function extractOwnId(value: unknown): { hasId: boolean; id: unknown } {
  if (!value || typeof value !== 'object') return { hasId: false, id: undefined };
  const descriptor = Object.getOwnPropertyDescriptor(value, 'id');
  if (!descriptor || !('value' in descriptor)) return { hasId: false, id: undefined };
  return { hasId: true, id: descriptor.value };
}

function allocateZeroInternalId(
  active: Map<Id, JSONRPCMessage>,
  retired: Set<Id>,
  privateIds: Set<Id>,
): number {
  let candidate = -1;
  while (active.has(candidate) || retired.has(candidate) || privateIds.has(candidate)) {
    candidate--;
  }
  return candidate;
}

interface HostBoundaryState {
  readonly serverName: string;
  readonly maxInputBytes: number;
  readonly maxOutputBytes: number;
  readonly allowedTools: ReadonlySet<string>;
  readonly active: Map<Id, JSONRPCMessage>;
  readonly canceled: Set<Id>;
  readonly retired: Set<Id>;
  readonly privateIds: Set<Id>;
  readonly listOffsets: Map<Id, number>;
  readonly timers: Map<Id, ReturnType<typeof setTimeout>>;
  readonly writes: Set<() => void>;
  zeroInternal: Id | undefined;
  negotiated: boolean;
  initialized: boolean;
  rejecting: number;
  closed: boolean;
  started: boolean;
}

interface BoundaryCallbacks {
  fail: () => void;
  queueRejection: (reply: JSONRPCMessage) => void;
  emitMessage: (message: JSONRPCMessage) => void;
  sendRaw: (message: JSONRPCMessage) => Promise<void>;
}

function createBoundaryState(options: HostMcpBoundaryOptions): HostBoundaryState {
  return {
    serverName: options.serverName ?? 'folioweave-services',
    maxInputBytes: Math.min(options.maxInputBytes ?? READ_BOUNDARY.outputBytes, READ_BOUNDARY.frameBytes),
    maxOutputBytes: Math.min(options.maxOutputBytes ?? READ_BOUNDARY.outputBytes, READ_BOUNDARY.frameBytes),
    allowedTools: options.allowedTools,
    active: new Map(),
    canceled: new Set(),
    retired: new Set(),
    privateIds: new Set(),
    listOffsets: new Map(),
    timers: new Map(),
    writes: new Set(),
    zeroInternal: undefined,
    negotiated: false,
    initialized: false,
    rejecting: 0,
    closed: false,
    started: false,
  };
}

function releaseRequestState(state: HostBoundaryState, id: Id): void {
  const timer = state.timers.get(id);
  if (timer) clearTimeout(timer);
  state.timers.delete(id);
  state.active.delete(id);
  state.listOffsets.delete(id);
}

function clearAllState(state: HostBoundaryState): void {
  for (const timer of state.timers.values()) clearTimeout(timer);
  for (const cancel of state.writes) cancel();
  state.writes.clear();
  state.timers.clear();
  state.active.clear();
  state.canceled.clear();
  state.retired.clear();
  state.privateIds.clear();
  state.listOffsets.clear();
  state.zeroInternal = undefined;
}

const postInitMethods = new Set(['tools/call', 'tools/list', 'prompts/list', 'prompts/get']);

function isBadProtocolPhase(state: HostBoundaryState, method: string): boolean {
  if (method === 'initialize') {
    const pendingInit = [...state.active.values()].some(m => 'method' in m && m.method === 'initialize');
    return state.negotiated || pendingInit;
  }
  if (method === 'notifications/initialized') return !state.negotiated || state.initialized;
  if (postInitMethods.has(method)) return !state.initialized;
  return false;
}

function getMessageId(message: JSONRPCMessage): Id | undefined {
  if (!('id' in message)) return undefined;
  return isValidId(message.id) ? message.id : undefined;
}

function checkInboundId(state: HostBoundaryState, message: JSONRPCMessage): 'private' | 'duplicate' | 'ok' {
  const id = getMessageId(message);
  if (id === undefined) return 'ok';
  if (state.privateIds.has(id)) return 'private';
  if (state.active.has(id) || state.retired.has(id)) return 'duplicate';
  return 'ok';
}

function normalizeToolsListInbound(state: HostBoundaryState, message: JSONRPCMessage, id: Id): JSONRPCMessage {
  if (!('method' in message) || message.method !== 'tools/list') return message;
  const cursor = (message.params as { cursor?: string } | undefined)?.cursor;
  state.listOffsets.set(id, cursor ? Number.parseInt(cursor, 10) : 0);
  return { jsonrpc: '2.0', id, method: 'tools/list', params: {} };
}

function remapZeroIdInbound(state: HostBoundaryState, outbound: JSONRPCMessage, id: Id): JSONRPCMessage {
  if (id !== 0) return outbound;
  const candidate = allocateZeroInternalId(state.active, state.retired, state.privateIds);
  state.zeroInternal = candidate;
  state.privateIds.add(candidate);
  return { ...outbound, id: candidate } as JSONRPCMessage;
}

function parseInboundEnvelope(value: unknown): (JSONRPCMessage & { method: string }) | null {
  if (!boundedReadJson(value, READ_BOUNDARY.frameBytes)) return null;
  if (!JSONRPCMessageSchema.safeParse(value).success) return null;
  const message = value as JSONRPCMessage;
  if (!('method' in message)) return null;
  if ('id' in message && !isValidId(message.id)) return null;
  return message;
}

function handleCancelNotification(
  state: HostBoundaryState,
  callbacks: BoundaryCallbacks,
  message: JSONRPCMessage,
): void {
  const params = 'params' in message ? (message.params as { requestId: Id }) : undefined;
  if (!params) return;
  const id = params.requestId;
  if (!state.active.has(id)) return;
  releaseRequestState(state, id);
  state.retired.add(id);
  if (state.canceled.size >= READ_BOUNDARY.pending * 16) { callbacks.fail(); return; }
  state.canceled.add(id);
  if (id !== 0 || state.zeroInternal === undefined) {
    callbacks.emitMessage(message);
    return;
  }
  const internal = state.zeroInternal;
  state.zeroInternal = undefined;
  const remapped = { ...message, params: { ...params, requestId: internal } };
  callbacks.emitMessage(remapped as JSONRPCMessage);
}

function forwardInboundRequest(
  state: HostBoundaryState,
  callbacks: BoundaryCallbacks,
  message: JSONRPCMessage,
  id: Id,
): void {
  const totalSeen = state.retired.size + state.active.size;
  if (state.active.size >= READ_BOUNDARY.pending || totalSeen >= READ_BOUNDARY.pending * 16) {
    callbacks.queueRejection(errorReply(id, -32603));
    return;
  }
  state.active.set(id, message);
  state.timers.set(id, setTimeout(callbacks.fail, 5_000));
  const normalized = normalizeToolsListInbound(state, message, id);
  callbacks.emitMessage(remapZeroIdInbound(state, normalized, id));
}

function dispatchValidatedInbound(
  state: HostBoundaryState,
  callbacks: BoundaryCallbacks,
  message: JSONRPCMessage & { method: string },
  reqCheck: RequestCheck,
): void {
  const id = getMessageId(message);
  if (reqCheck === 'tool-denied' && id !== undefined) {
    state.retired.add(id);
    callbacks.queueRejection(toolErrorReply(id, { error: 'TOOL_NOT_ALLOWED' }));
    return;
  }
  if (id !== undefined) { forwardInboundRequest(state, callbacks, message, id); return; }
  if (message.method === 'notifications/initialized') { state.initialized = true; callbacks.emitMessage(message); return; }
  if (message.method === 'notifications/cancelled') { handleCancelNotification(state, callbacks, message); return; }
  callbacks.emitMessage(message);
}

function rejectInvalidInbound(
  callbacks: BoundaryCallbacks,
  message: JSONRPCMessage & { method: string },
  envelopeOk: boolean,
): void {
  const id = getMessageId(message);
  if (id === undefined) { callbacks.fail(); return; }
  const code = envelopeOk && !knownMethods.has(message.method) ? -32601 : -32602;
  callbacks.queueRejection(errorReply(id, code));
}

function isInboundInputAllowed(
  state: HostBoundaryState,
  message: JSONRPCMessage & { method: string },
  value: unknown,
  envelopeOk: boolean,
  reqCheck: RequestCheck,
): boolean {
  if (!envelopeOk || reqCheck === 'invalid') return false;
  if (isBadProtocolPhase(state, message.method)) return false;
  return boundedReadJson(value, state.maxInputBytes);
}

function handleInboundValue(state: HostBoundaryState, callbacks: BoundaryCallbacks, value: unknown): void {
  if (state.closed) return;
  const message = parseInboundEnvelope(value);
  if (!message) { callbacks.fail(); return; }

  const idCheck = checkInboundId(state, message);
  const id = getMessageId(message);
  if (idCheck === 'private' && id !== undefined) { callbacks.queueRejection(errorReply(id, -32602)); return; }
  if (idCheck === 'duplicate') { callbacks.fail(); return; }

  const envelopeOk = hasAllowedEnvelopeKeys(message);
  const reqCheck = validateHostRequest(message, state.allowedTools);
  if (!isInboundInputAllowed(state, message, value, envelopeOk, reqCheck)) {
    rejectInvalidInbound(callbacks, message, envelopeOk);
    return;
  }
  dispatchValidatedInbound(state, callbacks, message, reqCheck);
}

function remapOutboundMessage(state: HostBoundaryState, value: JSONRPCMessage): JSONRPCMessage | 'ignore' {
  const { hasId, id: rawId } = extractOwnId(value);
  if (hasId && state.privateIds.has(rawId as Id) && rawId !== state.zeroInternal) return 'ignore';
  if (hasId && state.zeroInternal !== undefined && rawId === state.zeroInternal) {
    return { ...value, id: 0 } as JSONRPCMessage;
  }
  return value;
}

interface OutboundMatch {
  id: Id;
  mapped: JSONRPCMessage;
  request: JSONRPCMessage;
  offset: number;
}

function requireValidOutboundId(callbacks: BoundaryCallbacks, mapped: JSONRPCMessage): Id {
  const id = 'method' in mapped ? undefined : getMessageId(mapped);
  if (id === undefined) {
    callbacks.fail();
    throw invalid();
  }
  return id;
}

function resolveOutboundMatch(
  state: HostBoundaryState,
  callbacks: BoundaryCallbacks,
  value: JSONRPCMessage,
): OutboundMatch | 'ignore' {
  const mapped = remapOutboundMessage(state, value);
  if (mapped === 'ignore') return 'ignore';
  const id = requireValidOutboundId(callbacks, mapped);
  if (state.canceled.has(id)) return 'ignore';
  const request = state.active.get(id);
  if (!request) { callbacks.fail(); throw invalid(); }
  const offset = state.listOffsets.get(id) ?? 0;
  releaseRequestState(state, id);
  state.retired.add(id);
  if (id === 0) state.zeroInternal = undefined;
  return { id, mapped, request, offset };
}

async function deliverBoundedResponse(
  state: HostBoundaryState,
  callbacks: BoundaryCallbacks,
  id: Id,
  response: JSONRPCMessage,
): Promise<void> {
  const limit = 'error' in response ? READ_BOUNDARY.errorBytes : state.maxOutputBytes;
  const outbound = boundedReadJson(response, limit, true) ? response : errorReply(id, -32603);
  try {
    await callbacks.sendRaw(outbound);
  } catch {
    callbacks.fail();
    throw invalid();
  }
}

async function handleOutboundSend(
  state: HostBoundaryState,
  callbacks: BoundaryCallbacks,
  value: JSONRPCMessage,
): Promise<void> {
  if (state.closed || !state.started) throw invalid();
  const match = resolveOutboundMatch(state, callbacks, value);
  if (match === 'ignore') return;
  const response = buildHostResponse(match.id, match.request, match.mapped, {
    allowedTools: state.allowedTools,
    serverName: state.serverName,
    offset: match.offset,
    maxOutputBytes: state.maxOutputBytes,
  });
  if ('method' in match.request && match.request.method === 'initialize' && !('error' in response)) {
    state.negotiated = true;
  }
  await deliverBoundedResponse(state, callbacks, match.id, response);
}

function sendRawMessage(state: HostBoundaryState, raw: Transport, fail: () => void, message: JSONRPCMessage): Promise<void> {
  if (state.closed || state.writes.size >= READ_BOUNDARY.pending) {
    fail();
    return Promise.reject(invalid());
  }
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); state.writes.delete(cancel); };
    const cancel = () => { cleanup(); reject(invalid()); };
    const timer = setTimeout(fail, 5_000);
    state.writes.add(cancel);
    try {
      void raw.send(message).then(() => { cleanup(); resolve(); }, () => { cancel(); fail(); });
    } catch {
      cancel();
      fail();
    }
  });
}

/** Bounded boundary transport for the host-contained MCP server covering all
 * registered suites. Enforces READ_BOUNDARY frame, depth, item, correlation,
 * cancellation, deadline, and output byte limits while paginating tools/list. */
export function createHostMcpBoundaryTransport(raw: Transport, options: HostMcpBoundaryOptions): Transport {
  const state = createBoundaryState(options);

  function finish(): void {
    if (state.closed) return;
    state.closed = true;
    clearAllState(state);
    void raw.close().catch(() => {});
    transport.onclose?.();
  }

  function fail(): void {
    if (state.closed) return;
    transport.onerror?.(invalid());
    finish();
  }

  const sendRaw = (message: JSONRPCMessage) => sendRawMessage(state, raw, fail, message);
  const callbacks: BoundaryCallbacks = {
    fail,
    sendRaw,
    emitMessage: message => transport.onmessage?.(message),
    queueRejection: reply => {
      if (state.rejecting >= READ_BOUNDARY.pending) { fail(); return; }
      state.rejecting++;
      void sendRaw(reply).catch(fail).finally(() => { state.rejecting--; });
    },
  };

  const transport: Transport = {
    async start() {
      if (state.started || state.closed) throw invalid();
      state.started = true;
      raw.onclose = finish;
      raw.onerror = fail;
      raw.onmessage = value => handleInboundValue(state, callbacks, value);
      try { await raw.start(); } catch { fail(); throw invalid(); }
    },
    async send(value) {
      await handleOutboundSend(state, callbacks, value);
    },
    async close() { finish(); },
  };
  return transport;
}
