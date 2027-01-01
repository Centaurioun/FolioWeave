import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';
import { READ_BOUNDARY, boundedReadJson } from './read-boundary.ts';
import {
  type BoundaryId,
  type RequestCheck,
  buildHostResponse,
  errorReply,
  hasAllowedEnvelopeKeys,
  invalidBoundaryError,
  isValidId,
  knownMethods,
  toolErrorReply,
  validateHostRequest,
} from './host-boundary-codec.ts';

export interface HostMcpBoundaryOptions {
  allowedTools: ReadonlySet<string>;
  serverName?: string;
  maxInputBytes?: number;
  maxOutputBytes?: number;
}

interface HostBoundaryState {
  readonly serverName: string;
  readonly maxInputBytes: number;
  readonly maxOutputBytes: number;
  readonly allowedTools: ReadonlySet<string>;
  readonly active: Map<BoundaryId, JSONRPCMessage>;
  readonly canceled: Set<BoundaryId>;
  readonly retired: Set<BoundaryId>;
  readonly privateIds: Set<BoundaryId>;
  readonly listOffsets: Map<BoundaryId, number>;
  readonly timers: Map<BoundaryId, ReturnType<typeof setTimeout>>;
  readonly writes: Set<() => void>;
  zeroInternal: BoundaryId | undefined;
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

interface InboundValidation {
  envelopeOk: boolean;
  reqCheck: RequestCheck;
}

interface OutboundMatch {
  id: BoundaryId;
  mapped: JSONRPCMessage;
  request: JSONRPCMessage;
  offset: number;
}

function extractOwnId(value: unknown): { hasId: boolean; id: unknown } {
  if (!value || typeof value !== 'object') return { hasId: false, id: undefined };
  const descriptor = Object.getOwnPropertyDescriptor(value, 'id');
  if (!descriptor || !('value' in descriptor)) return { hasId: false, id: undefined };
  return { hasId: true, id: descriptor.value };
}

function isCandidateIdTaken(state: HostBoundaryState, candidate: number): boolean {
  if (state.active.has(candidate)) return true;
  if (state.retired.has(candidate)) return true;
  return state.privateIds.has(candidate);
}

function allocateZeroInternalId(state: HostBoundaryState): number {
  let candidate = -1;
  while (isCandidateIdTaken(state, candidate)) {
    candidate--;
  }
  return candidate;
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

function releaseRequestState(state: HostBoundaryState, id: BoundaryId): void {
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

function getMessageId(message: JSONRPCMessage): BoundaryId | undefined {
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

function normalizeToolsListInbound(
  state: HostBoundaryState,
  message: JSONRPCMessage,
  id: BoundaryId,
): JSONRPCMessage {
  if (!('method' in message) || message.method !== 'tools/list') return message;
  const cursor = (message.params as { cursor?: string } | undefined)?.cursor;
  state.listOffsets.set(id, cursor ? Number.parseInt(cursor, 10) : 0);
  return { jsonrpc: '2.0', id, method: 'tools/list', params: {} };
}

function remapZeroIdInbound(
  state: HostBoundaryState,
  outbound: JSONRPCMessage,
  id: BoundaryId,
): JSONRPCMessage {
  if (id !== 0) return outbound;
  const candidate = allocateZeroInternalId(state);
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
  const params = 'params' in message ? (message.params as { requestId: BoundaryId }) : undefined;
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
  id: BoundaryId,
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
  validation: InboundValidation,
): boolean {
  if (!validation.envelopeOk || validation.reqCheck === 'invalid') return false;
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

  const validation: InboundValidation = {
    envelopeOk: hasAllowedEnvelopeKeys(message),
    reqCheck: validateHostRequest(message, state.allowedTools),
  };
  if (!isInboundInputAllowed(state, message, value, validation)) {
    rejectInvalidInbound(callbacks, message, validation.envelopeOk);
    return;
  }
  dispatchValidatedInbound(state, callbacks, message, validation.reqCheck);
}

function remapOutboundMessage(state: HostBoundaryState, value: JSONRPCMessage): JSONRPCMessage | 'ignore' {
  const { hasId, id: rawId } = extractOwnId(value);
  if (!hasId) return value;
  if (state.zeroInternal !== undefined && rawId === state.zeroInternal) {
    return { ...value, id: 0 } as JSONRPCMessage;
  }
  if (state.privateIds.has(rawId as BoundaryId)) return 'ignore';
  return value;
}

function requireValidOutboundId(callbacks: BoundaryCallbacks, mapped: JSONRPCMessage): BoundaryId {
  const id = 'method' in mapped ? undefined : getMessageId(mapped);
  if (id === undefined) {
    callbacks.fail();
    throw invalidBoundaryError();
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
  if (!request) { callbacks.fail(); throw invalidBoundaryError(); }
  const offset = state.listOffsets.get(id) ?? 0;
  releaseRequestState(state, id);
  state.retired.add(id);
  if (id === 0) state.zeroInternal = undefined;
  return { id, mapped, request, offset };
}

async function deliverBoundedResponse(
  state: HostBoundaryState,
  callbacks: BoundaryCallbacks,
  id: BoundaryId,
  response: JSONRPCMessage,
): Promise<void> {
  const limit = 'error' in response ? READ_BOUNDARY.errorBytes : state.maxOutputBytes;
  const outbound = boundedReadJson(response, limit, true) ? response : errorReply(id, -32603);
  try {
    await callbacks.sendRaw(outbound);
  } catch {
    callbacks.fail();
    throw invalidBoundaryError();
  }
}

function isSuccessfulInitialize(request: JSONRPCMessage, response: JSONRPCMessage): boolean {
  if ('error' in response) return false;
  return 'method' in request && request.method === 'initialize';
}

async function handleOutboundSend(
  state: HostBoundaryState,
  callbacks: BoundaryCallbacks,
  value: JSONRPCMessage,
): Promise<void> {
  if (state.closed || !state.started) throw invalidBoundaryError();
  const match = resolveOutboundMatch(state, callbacks, value);
  if (match === 'ignore') return;
  const response = buildHostResponse(match.id, match.request, match.mapped, {
    allowedTools: state.allowedTools,
    serverName: state.serverName,
    offset: match.offset,
    maxOutputBytes: state.maxOutputBytes,
  });
  if (isSuccessfulInitialize(match.request, response)) {
    state.negotiated = true;
  }
  await deliverBoundedResponse(state, callbacks, match.id, response);
}

function sendRawMessage(
  state: HostBoundaryState,
  raw: Transport,
  fail: () => void,
  message: JSONRPCMessage,
): Promise<void> {
  if (state.closed || state.writes.size >= READ_BOUNDARY.pending) {
    fail();
    return Promise.reject(invalidBoundaryError());
  }
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); state.writes.delete(cancel); };
    const cancel = () => { cleanup(); reject(invalidBoundaryError()); };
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
    transport.onerror?.(invalidBoundaryError());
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
      if (state.started || state.closed) throw invalidBoundaryError();
      state.started = true;
      raw.onclose = finish;
      raw.onerror = fail;
      raw.onmessage = value => handleInboundValue(state, callbacks, value);
      try { await raw.start(); } catch { fail(); throw invalidBoundaryError(); }
    },
    async send(value) {
      await handleOutboundSend(state, callbacks, value);
    },
    async close() { finish(); },
  };
  return transport;
}
