import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  boundedReadJson,
  buildBoundaryResponse,
  errorReply,
  isSupportedBoundaryMethod,
  matchDisallowedStdioToolCall,
  normalizeBoundaryConfig,
  paginateToolEntries,
  READ_BOUNDARY,
  validBoundaryId,
  validBoundaryRequest,
  type BoundaryId,
  type BoundedJsonLimits,
  type NormalizedBoundaryConfig,
  type ReadBoundaryOptions,
} from './read-boundary-helpers.ts';

export { boundedReadJson, paginateToolEntries, READ_BOUNDARY };
export type { BoundedJsonLimits, ReadBoundaryOptions };

const invalid = () => new Error('Invalid read boundary message');

interface BoundaryState {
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

function createBoundaryState(): BoundaryState {
  return {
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

function releasePendingId(state: BoundaryState, id: BoundaryId): void {
  const timer = state.timers.get(id);
  if (timer) clearTimeout(timer);
  state.timers.delete(id);
  state.active.delete(id);
  state.listOffsets.delete(id);
}

function allocateZeroInternalId(state: BoundaryState): BoundaryId {
  let candidate = -1;
  while (state.active.has(candidate) || state.retired.has(candidate) || state.privateIds.has(candidate)) {
    candidate -= 1;
  }
  state.zeroInternal = candidate;
  state.privateIds.add(candidate);
  return candidate;
}

function hasPendingInitialize(state: BoundaryState): boolean {
  for (const pending of state.active.values()) {
    if ('method' in pending && pending.method === 'initialize') return true;
  }
  return false;
}

function isBadLifecyclePhase(state: BoundaryState, message: JSONRPCMessage & { method: string }): boolean {
  if (message.method === 'initialize') return state.negotiated || hasPendingInitialize(state);
  if (message.method === 'notifications/initialized') return !state.negotiated || state.initialized;
  if (message.method === 'tools/call') return !state.initialized;
  if (message.method === 'tools/list') return !state.initialized;
  return false;
}

function readWireDescriptorId(value: unknown): unknown {
  if (!value || typeof value !== 'object') return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, 'id');
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

function parseInboundEnvelope(
  value: unknown,
  config: NormalizedBoundaryConfig,
): (JSONRPCMessage & { method: string }) | null {
  if (!boundedReadJson(value, config.frameBytes, false, config.jsonLimits)) return null;
  if (!JSONRPCMessageSchema.safeParse(value).success) return null;
  const message = value as JSONRPCMessage;
  if (!('method' in message)) return null;
  if ('id' in message && !validBoundaryId(message.id)) return null;
  return message;
}

function isValidWireEnvelopeKeys(message: JSONRPCMessage): boolean {
  return Object.keys(message).every((key) => ['jsonrpc', 'id', 'method', 'params'].includes(key));
}

function isValidSdkEnvelope(value: JSONRPCMessage & { id: BoundaryId }): boolean {
  const envelope = 'error' in value
    ? { jsonrpc: '2.0', id: value.id, error: value.error }
    : 'result' in value
      ? { jsonrpc: '2.0', id: value.id, result: value.result }
      : null;
  return JSONRPCMessageSchema.safeParse(envelope).success;
}

type InboundMethodMsg = JSONRPCMessage & { method: string; params?: Record<string, unknown> };

function resolveCursorListMessage(
  state: BoundaryState,
  message: InboundMethodMsg & { id: BoundaryId },
  config: NormalizedBoundaryConfig,
): JSONRPCMessage {
  if (message.method !== 'tools/list' || config.mode !== 'stdio-service') return message;
  const cursor = (message.params as { cursor?: string } | undefined)?.cursor;
  if (cursor !== undefined) state.listOffsets.set(message.id, Number.parseInt(cursor, 10));
  return { jsonrpc: '2.0', id: message.id, method: 'tools/list', params: {} };
}

/** Wrap the host transport before the SDK sees requests. Only bounded,
 * correlated responses can leave it. A malformed uncorrelatable frame closes
 * the connection. The query service remains responsible for authorization. */
export function createReadBoundaryTransport(raw: Transport, options: ReadBoundaryOptions = {}): Transport {
  const config = normalizeBoundaryConfig(options);
  const state = createBoundaryState();

  function finish() {
    if (state.closed) return;
    state.closed = true;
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
    void raw.close().catch(() => {});
    transport.onclose?.();
  }

  function fail() {
    if (state.closed) return;
    transport.onerror?.(invalid());
    finish();
  }

  function sendRaw(message: JSONRPCMessage): Promise<void> {
    if (state.closed || state.writes.size >= READ_BOUNDARY.pending) {
      fail();
      return Promise.reject(invalid());
    }
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        state.writes.delete(cancel);
      };
      const cancel = () => {
        cleanup();
        reject(invalid());
      };
      const timer = setTimeout(fail, config.requestTimeoutMs);
      state.writes.add(cancel);
      try {
        void raw.send(message).then(
          () => { cleanup(); resolve(); },
          () => { cancel(); fail(); },
        );
      } catch {
        cancel();
        fail();
      }
    });
  }

  function sendGuardedReply(reply: JSONRPCMessage) {
    if (state.rejecting >= READ_BOUNDARY.pending) {
      fail();
      return;
    }
    state.rejecting += 1;
    void sendRaw(reply).catch(fail).finally(() => {
      state.rejecting -= 1;
    });
  }

  function sendDeniedToolError(id: BoundaryId, errorCode: string) {
    sendGuardedReply({
      jsonrpc: '2.0',
      id,
      result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: errorCode }) }] },
    });
  }

  function handleCancelledNotification(message: InboundMethodMsg) {
    const id = (message.params as { requestId: BoundaryId }).requestId;
    if (!state.active.has(id)) return;
    releasePendingId(state, id);
    state.retired.add(id);
    if (state.canceled.size >= READ_BOUNDARY.pending * 16) {
      fail();
      return;
    }
    state.canceled.add(id);
    if (id !== 0 || state.zeroInternal === undefined) {
      transport.onmessage?.(message);
      return;
    }
    const internal = state.zeroInternal;
    state.zeroInternal = undefined;
    transport.onmessage?.({ ...message, params: { ...message.params, requestId: internal } } as JSONRPCMessage);
  }

  function dispatchWithId(message: JSONRPCMessage & { method: string; id: BoundaryId }) {
    const maxTracked = READ_BOUNDARY.pending * 16;
    if (state.active.size >= READ_BOUNDARY.pending || state.retired.size + state.active.size >= maxTracked) {
      sendGuardedReply(errorReply(message.id, -32603));
      return;
    }
    state.active.set(message.id, message);
    state.timers.set(message.id, setTimeout(fail, config.requestTimeoutMs));
    const outbound = resolveCursorListMessage(state, message, config);
    if (message.id === 0) {
      transport.onmessage?.({ ...outbound, id: allocateZeroInternalId(state) });
      return;
    }
    transport.onmessage?.(outbound);
  }

  function dispatchAcceptedMessage(message: JSONRPCMessage & { method: string }) {
    if ('id' in message && message.id !== undefined) {
      dispatchWithId(message as JSONRPCMessage & { method: string; id: BoundaryId });
      return;
    }
    if (message.method === 'notifications/initialized') {
      state.initialized = true;
      transport.onmessage?.(message);
      return;
    }
    if (message.method === 'notifications/cancelled') {
      handleCancelledNotification(message);
      return;
    }
    transport.onmessage?.(message);
  }

  function checkInboundIdConflict(message: JSONRPCMessage & { method: string }): boolean {
    if (!('id' in message) || message.id === undefined) return true;
    if (state.privateIds.has(message.id)) {
      sendGuardedReply(errorReply(message.id, -32602));
      return false;
    }
    if (state.active.has(message.id) || state.retired.has(message.id)) {
      fail();
      return false;
    }
    return true;
  }

  function rejectInvalidInbound(message: JSONRPCMessage & { method: string }, envelopeOk: boolean) {
    if (!('id' in message) || message.id === undefined) {
      fail();
      return;
    }
    const code = envelopeOk && !isSupportedBoundaryMethod(message.method) ? -32601 : -32602;
    sendGuardedReply(errorReply(message.id, code));
  }

  function handleIncomingValue(value: unknown) {
    if (state.closed) return;
    const message = parseInboundEnvelope(value, config);
    if (!message) { fail(); return; }
    if (!checkInboundIdConflict(message)) return;
    const deniedToolId = matchDisallowedStdioToolCall(value, message, config);
    if (deniedToolId !== null) {
      state.retired.add(deniedToolId);
      sendDeniedToolError(deniedToolId, 'TOOL_NOT_ALLOWED');
      return;
    }
    const envelopeOk = isValidWireEnvelopeKeys(message);
    const inputOk = boundedReadJson(value, config.inputBytes, false, config.jsonLimits);
    const valid = envelopeOk && !isBadLifecyclePhase(state, message) && inputOk && validBoundaryRequest(message, config);
    if (valid) dispatchAcceptedMessage(message);
    else rejectInvalidInbound(message, envelopeOk);
  }

  async function sendUnboundedFallbackError(wireId: unknown): Promise<void> {
    if (validBoundaryId(wireId) && state.canceled.has(wireId)) return;
    if (!validBoundaryId(wireId) || !state.active.has(wireId)) {
      fail();
      throw invalid();
    }
    releasePendingId(state, wireId);
    state.retired.add(wireId);
    if (wireId === 0) state.zeroInternal = undefined;
    try {
      await sendRaw(errorReply(wireId, -32603));
    } catch {
      fail();
      throw invalid();
    }
  }

  function resolveOutboundValue(rawValue: JSONRPCMessage): { ok: true; value: JSONRPCMessage } | { ok: false; skip: boolean; wireId: unknown } {
    const wireId = readWireDescriptorId(rawValue);
    if (wireId !== undefined && state.privateIds.has(wireId as BoundaryId) && wireId !== state.zeroInternal) {
      return { ok: false, skip: true, wireId };
    }
    const isZeroReply = state.zeroInternal !== undefined && wireId === state.zeroInternal;
    const remapped = isZeroReply ? { ...rawValue, id: 0 } : rawValue;
    if (!boundedReadJson(remapped, config.outputBytes, true, config.jsonLimits)) {
      return { ok: false, skip: false, wireId: isZeroReply ? 0 : wireId };
    }
    return { ok: true, value: remapped };
  }

  async function sendCheckedResponse(response: JSONRPCMessage) {
    const outLimit = 'error' in response ? READ_BOUNDARY.errorBytes : config.outputBytes;
    if (!boundedReadJson(response, outLimit, true, config.jsonLimits)) {
      fail();
      throw invalid();
    }
    try { await sendRaw(response); } catch { fail(); throw invalid(); }
  }

  async function sendValidatedResponse(id: BoundaryId, request: JSONRPCMessage, value: JSONRPCMessage & { id: BoundaryId }, cursorOffset: number | undefined) {
    if (!isValidSdkEnvelope(value)) {
      try { await sendRaw(errorReply(id, -32603)); } catch { fail(); throw invalid(); }
      return;
    }
    const response = buildBoundaryResponse({ id, request, value, config, cursorOffset });
    if ('method' in request && request.method === 'initialize' && !('error' in response)) {
      state.negotiated = true;
    }
    await sendCheckedResponse(response);
  }

  function claimOutboundRequest(value: JSONRPCMessage): { id: BoundaryId; request: JSONRPCMessage; cursorOffset: number | undefined } | null {
    if (!('id' in value) || 'method' in value || !validBoundaryId(value.id)) {
      fail();
      throw invalid();
    }
    const id = value.id;
    if (state.canceled.has(id)) return null;
    const request = state.active.get(id);
    if (!request) {
      fail();
      throw invalid();
    }
    const cursorOffset = state.listOffsets.get(id);
    releasePendingId(state, id);
    state.retired.add(id);
    if (id === 0) state.zeroInternal = undefined;
    return { id, request, cursorOffset };
  }

  const transport: Transport = {
    async start() {
      if (state.started || state.closed) throw invalid();
      state.started = true;
      raw.onclose = finish;
      raw.onerror = fail;
      raw.onmessage = handleIncomingValue;
      try { await raw.start(); } catch { fail(); throw invalid(); }
    },
    async send(rawValue) {
      if (state.closed || !state.started) throw invalid();
      const resolved = resolveOutboundValue(rawValue);
      if (!resolved.ok) {
        if (!resolved.skip) await sendUnboundedFallbackError(resolved.wireId);
        return;
      }
      const claimed = claimOutboundRequest(resolved.value);
      if (!claimed) return;
      await sendValidatedResponse(claimed.id, claimed.request, resolved.value as JSONRPCMessage & { id: BoundaryId }, claimed.cursorOffset);
    },
    async close() {
      finish();
    },
  };
  return transport;
}

export function createHostMcpBoundaryTransport(
  raw: Transport,
  options: Omit<ReadBoundaryOptions, 'mode' | 'paginateToolsList'> & { allowedTools: ReadonlySet<string> },
): Transport {
  return createReadBoundaryTransport(raw, {
    ...options,
    mode: 'stdio-service',
    paginateToolsList: true,
    outputBytes: Math.max(options.outputBytes ?? READ_BOUNDARY.outputBytes, READ_BOUNDARY.outputBytes),
    toolsListPageBytes: READ_BOUNDARY.outputBytes,
  });
}
