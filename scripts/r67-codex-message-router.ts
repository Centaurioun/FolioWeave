import type { Readable } from 'node:stream';
import { classifyRemoteControlStatus, type R68ContractDecision } from './r68-codex-protocol-contract.ts';
import { classifyMcpServerStartupStatus, denyMcpServerStartupStatus, type R67StartupStatusContractDecision } from './r67-codex-protocol-contract.ts';
import { ProbeFailure, R67DiagnosticSchema, classifyR67Method, type R67Diagnostic, type ProbeCode, type ProbeStage } from './r67-codex-probe-diagnostics.ts';

type ObjectValue = Record<string, unknown>;
const object = (v: unknown): v is ObjectValue => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonempty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const MAX_FRAME = 1024 * 1024;
const MAX_NOTIFICATIONS = 32;
const MAX_FRAME_FRAGMENTS = 4096;
const MAX_TOTAL_BYTES = 8 * MAX_FRAME;
type Pending = {
  stage: ProbeStage; method: string; params: ObjectValue; id: number; started: number; timeoutMs: number;
  resolve(value: ObjectValue): void; reject(error: ProbeFailure): void;
  cleanup(): void;
};

/**
 * Protocol evidence for the pinned Codex binary
 * f1216cc853fff4bb8a82febef6aa2b6f5569741df1d35fd69c778127b9e1e268:
 * generated ts/ServerNotification.ts identifies thread/started and
 * thread/status/changed. ts/v2/ThreadStartedNotification.ts carries Thread,
 * ts/v2/ThreadStatusChangedNotification.ts carries threadId and status, and
 * ts/v2/ThreadStatus.ts defines idle, active, notLoaded and systemError.
 * The generated types do not specify event ordering. The restrictions below
 * are the probe's conservative policy for an ephemeral read-only thread.
 *
 * One reader for the entire process lifetime. Only the probe's lifecycle events
 * are accepted. Peer strings and payloads never enter errors or diagnostics. */
export function createMessageRouter(input: Readable, send: (message: ObjectValue) => void,
  onDiagnostic?: (record: R67Diagnostic) => void) {
  let pending: Pending | null = null;
  let failure: ProbeFailure | null = null;
  let stage: ProbeStage = 'process_start';
  let nextId = 0;
  // Grow geometrically so fragmented input copies each byte only a bounded
  // number of times. The fragment cap also bounds per-frame event overhead.
  let frame = Buffer.alloc(4096);
  let frameLength = 0;
  let frameFragments = 0;
  let totalBytes = 0;
  let notifications = 0;
  let threadId: string | null = null;
  let startedSeen = false;
  let idleSeen = false;
  let remoteStatusSeen = false;
  let activeStartupStatus: R67StartupStatusContractDecision | undefined;
  let ended = false;
  let closing = false;
  let finishResolve: (() => void) | undefined;
  let finishReject: ((error: ProbeFailure) => void) | undefined;
  type FrameInfo = Pick<R67Diagnostic, 'messageClass'|'method'|'lifecycle'|'allowedInLifecycle'|'parameterShape'|'encodedBytes'|'correlation'|'requestId'>;
  const emptyFrame = (encodedBytes = 0): FrameInfo => ({
    messageClass:'invalid', method:'NONE', lifecycle:'none', allowedInLifecycle:false, parameterShape:'missing',
    encodedBytes, correlation:'none', requestId:null,
  });
  let activeFrame: FrameInfo | null = null;
  let activeContract: R68ContractDecision | undefined;
  function describeFrame(message: unknown, encodedBytes: number): FrameInfo {
    const info = emptyFrame(encodedBytes);
    if (!object(message)) return info;
    const hasMethod = 'method' in message;
    const hasId = 'id' in message;
    info.messageClass = hasMethod ? hasId ? 'server_request' : 'notification' : hasId ? 'response' : 'invalid';
    info.method = hasMethod ? classifyR67Method(message.method) : 'NONE';
    info.lifecycle = info.method === 'thread/started' ? 'thread_started' :
      info.method === 'thread/status/changed' ? 'thread_status_changed' :
      info.method === 'remoteControl/status/changed' ? 'remote_control_status_changed' :
      info.method === 'mcpServer/startupStatus/updated' ? 'startup_status_updated' : 'none';
    // This describes the method's lifecycle permission independently of its
    // parameter shape. A malformed payload can still name a permitted method.
    if (!hasId && info.lifecycle === 'thread_started') {
      const thread = object(message.params) && object(message.params.thread) ? message.params.thread : null;
      info.allowedInLifecycle = !closing && !startedSeen && pending?.stage === 'thread' &&
        (!threadId || !thread || typeof thread.id !== 'string' || thread.id === threadId);
    } else if (!hasId && info.lifecycle === 'remote_control_status_changed') {
      info.allowedInLifecycle = !closing && !remoteStatusSeen &&
        pending?.stage === 'config' && pending.method === 'config/read';
    } else if (!hasId && info.lifecycle === 'thread_status_changed') {
      const params = object(message.params) ? message.params : null;
      info.allowedInLifecycle = !closing && !idleSeen && !!threadId &&
        ['thread','discovery','status','projects','overview','job','denial'].includes(stage) &&
        (!params || typeof params.threadId !== 'string' || params.threadId === threadId);
    } else if (!hasId && info.lifecycle === 'startup_status_updated') {
      const params = object(message.params) ? message.params : null;
      const requested = pending?.params;
      info.allowedInLifecycle = !closing && pending?.stage === 'discovery' && pending.method === 'mcpServerStatus/list' &&
        !!threadId && !!requested && requested.threadId === threadId && !!params &&
        params.name === requested.serverName && params.threadId === threadId;
    }
    info.parameterShape = !('params' in message) ? 'missing' : message.params === null ? 'null' :
      Array.isArray(message.params) ? 'array' : object(message.params) ? 'object' : 'scalar';
    if (hasId && Number.isSafeInteger(message.id) && (message.id as number) >= 1 && (message.id as number) <= 9) {
      info.requestId = message.id as number;
    }
    if (info.messageClass === 'response') {
      info.correlation = info.requestId === null ? 'unusable' :
        pending && pending.id === info.requestId ? 'matched' : 'mismatched';
    }
    return info;
  }
  const fail = (code: ProbeCode, reason?: R67Diagnostic['validation']): ProbeFailure => {
    if (!failure) {
      const elapsed = pending ? Math.min(60_000, Math.round(performance.now() - pending.started)) : 0;
      failure = new ProbeFailure(pending?.stage ?? stage, code, pending?.id ?? null, elapsed);
      if (onDiagnostic) {
        const frame = activeFrame ?? { ...emptyFrame(), messageClass:'none' as const };
        const validation: R67Diagnostic['validation'] = reason ??
          (code === 'frame_limit' || code === 'notification_limit' ? 'limit' :
           code === 'invalid_utf8' || code === 'invalid_json' ? 'invalid_encoding' :
           code === 'id_mismatch' ? 'identity_mismatch' :
           code === 'unexpected_notification' && frame.method === 'UNKNOWN' ? 'unknown_method' :
           code === 'unexpected_notification' || code === 'unexpected_request' ? 'disallowed' :
           code === 'result_mismatch' ? 'invalid_params' :
           code === 'invalid_frame' ? 'invalid_envelope' : 'other');
        // Only bounded values assembled above reach the callback. A failing
        // observer cannot change the refusal or authorize a frame.
        const record = R67DiagnosticSchema.parse({stage:pending?.stage ?? stage, category:code, ...frame, validation,
          ...(activeContract ? {contract:activeContract} : {}),
          ...(activeStartupStatus ? {startupStatus:activeStartupStatus} : {})});
        try { onDiagnostic(record); } catch { /* diagnostic delivery is best effort */ }
      }
      if (pending) {
        const p = pending; pending = null; p.cleanup(); p.reject(failure);
      }
      finishReject?.(failure);
    }
    return failure;
  };
  function receive(message: unknown, durationMsSourceToken?: string) {
    if (failure) return;
    // Timers can run late when the event loop is blocked. A response that
    // arrives after its monotonic deadline must never win that race.
    if (pending && performance.now() - pending.started >= pending.timeoutMs) { fail('timeout'); return; }
    if (!object(message)) { fail('invalid_frame'); return; }
    // A method with an id is a server request, even when the id matches ours.
    if ('method' in message) {
      if ('id' in message) { fail('unexpected_request'); return; }
      if (++notifications > MAX_NOTIFICATIONS) { fail('notification_limit'); return; }
      if (message.method === 'remoteControl/status/changed') {
        if (closing || remoteStatusSeen || pending?.stage !== 'config' || pending.method !== 'config/read') {
          fail('unexpected_notification'); return;
        }
        activeContract = Object.keys(message).length !== 2 || !('params' in message)
          ? {classification:'INVALID_PROTOCOL_SHAPE',field:'envelope',reason:'invalid_envelope',unknownFieldCount:0}
          : classifyRemoteControlStatus(message.params);
        if (activeContract.classification !== 'VALID_PROTOCOL_POLICY_ALLOWED') {
          fail('unexpected_notification', 'invalid_params'); return;
        }
        activeContract = undefined;
        remoteStatusSeen = true;
        return;
      }
      if (message.method === 'mcpServer/startupStatus/updated') {
        const request = pending;
        const params = message.params;
        const expectedName = request?.params.serverName;
        const expectedThreadId = request?.params.threadId;
        if (typeof expectedName !== 'string' || typeof expectedThreadId !== 'string') {
          activeStartupStatus = classifyMcpServerStartupStatus(params,{expectedName:'',expectedThreadId:''},durationMsSourceToken);
        } else {
          activeStartupStatus = classifyMcpServerStartupStatus(params,{expectedName,expectedThreadId},durationMsSourceToken);
        }
        const topLevelKeys = Object.keys(message);
        const envelopeValid = topLevelKeys.every(key => key === 'method' || key === 'params' || key === 'jsonrpc') &&
          (!Object.hasOwn(message,'jsonrpc') || message.jsonrpc === '2.0');
        if (!envelopeValid) activeStartupStatus = {...activeStartupStatus,classification:'INVALID_PROTOCOL_SHAPE',field:'envelope',reason:'invalid_envelope'};
        else if (!request || request.stage !== 'discovery' || request.method !== 'mcpServerStatus/list') {
          if (activeStartupStatus.classification !== 'INVALID_PROTOCOL_SHAPE') {
            activeStartupStatus = denyMcpServerStartupStatus(activeStartupStatus,'lifecycle','lifecycle');
          }
        }
        if (activeStartupStatus.classification !== 'VALID_PROTOCOL_POLICY_ALLOWED') {
          const sourceInvalid = activeStartupStatus.classification === 'INVALID_PROTOCOL_SHAPE';
          fail('unexpected_notification', sourceInvalid ? 'invalid_params' : 'disallowed'); return;
        }
        if (!request) { fail('unexpected_notification','disallowed'); return; }
        // A bounded diagnostic receipt is the only effect of this notification.
        // Its status never changes readiness, request timers, discovery, or results.
        if (onDiagnostic) {
          const frame = activeFrame ?? emptyFrame();
          const record = R67DiagnosticSchema.parse({stage:request.stage,category:'startup_status_diagnostic',...frame,
            validation:'diagnostic_only',startupStatus:activeStartupStatus});
          try { onDiagnostic(record); } catch { /* diagnostic delivery is best effort */ }
        }
        activeStartupStatus = undefined;
        return;
      }
      if (message.method !== 'thread/started' && message.method !== 'thread/status/changed') {
        fail('unexpected_notification'); return;
      }
      if (!object(message.params)) { fail('invalid_frame'); return; }
      if (message.method === 'thread/started') {
        const thread = message.params.thread;
        // ThreadStartedNotification wraps Thread in the pinned schema. The
        // probe permits it once, only while thread/start is outstanding.
        // A late start is ambiguous and cannot establish lifecycle ordering.
        const starting = pending?.stage === 'thread';
        if (startedSeen || !starting || !object(thread) ||
            !nonempty(thread.id) || !nonempty(thread.sessionId) || thread.ephemeral !== true ||
            !nonempty(thread.cwd) || !Array.isArray(thread.turns) || thread.turns.length !== 0 ||
            (threadId !== null && threadId !== thread.id)) {
          fail('result_mismatch', threadId !== null && object(thread) && thread.id !== threadId ? 'identity_mismatch' : 'invalid_params'); return;
        }
        startedSeen = true; threadId = thread.id; return;
      }
      if (message.method === 'thread/status/changed') {
        // ThreadStatusChangedNotification has threadId and ThreadStatus.
        // This probe never starts a turn or requests approval/user input.
        // Permit one idle transition for the established thread only during
        // the thread stage or a subsequent read operation. The schema also
        // defines active, notLoaded and systemError, which are outside this
        // probe's lifecycle policy.
        const allowedStage = ['thread','discovery','status','projects','overview','job','denial'].includes(stage);
        const status = message.params.status;
        if (threadId && message.params.threadId !== threadId) {
          fail('unexpected_notification', 'identity_mismatch'); return;
        }
        if (!allowedStage || closing || idleSeen || !threadId || !object(status) || status.type !== 'idle') {
          fail('unexpected_notification'); return;
        }
        idleSeen = true;
        return;
      }
      fail('unexpected_notification'); return;
    }
    if (!('id' in message) || ('result' in message) === ('error' in message)) {
      fail('invalid_frame'); return;
    }
    if (!pending || message.id !== pending.id) { fail('id_mismatch'); return; }
    if ('error' in message) { fail('rpc_error'); return; }
    if (!object(message.result)) { fail('result_mismatch'); return; }
    if (pending.stage === 'thread') {
      const thread = message.result.thread;
      if (!object(thread) || !nonempty(thread.id) || (threadId !== null && thread.id !== threadId)) {
        fail('result_mismatch', threadId !== null && object(thread) && thread.id !== threadId ? 'identity_mismatch' : 'invalid_params'); return;
      }
      threadId = thread.id;
    }
    const p = pending; pending = null; p.cleanup(); p.resolve(message.result);
  }
  input.on('data', (chunk: Buffer | string) => {
    if (failure) return;
    if (!Buffer.isBuffer(chunk) && typeof chunk !== 'string') { fail('invalid_frame'); return; }
    if (typeof chunk === 'string' &&
        (chunk.length > MAX_TOTAL_BYTES - totalBytes ||
         Buffer.byteLength(chunk, 'utf8') > MAX_TOTAL_BYTES - totalBytes)) {
      fail('frame_limit'); return;
    }
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += bytes.length;
    if (totalBytes > MAX_TOTAL_BYTES) { fail('frame_limit'); return; }
    let offset = 0;
    while (offset < bytes.length && !failure) {
      const end = bytes.indexOf(10, offset);
      const stop = end < 0 ? bytes.length : end;
      const count = stop - offset;
      const required = frameLength + count;
      if (required > MAX_FRAME || (count > 0 && ++frameFragments > MAX_FRAME_FRAGMENTS)) {
        activeFrame = emptyFrame(Math.min(required, MAX_FRAME));
        fail('frame_limit'); return;
      }
      if (required > frame.length) {
        let capacity = frame.length;
        while (capacity < required) capacity = Math.min(MAX_FRAME, capacity * 2);
        const grown = Buffer.alloc(capacity);
        frame.copy(grown, 0, 0, frameLength);
        frame = grown;
      }
      bytes.copy(frame, frameLength, offset, stop);
      frameLength = required;
      if (end < 0) break;
      const encodedBytes = frameLength;
      activeFrame = emptyFrame(encodedBytes);
      let decoded: string;
      try { decoded = new TextDecoder('utf-8', {fatal:true}).decode(frame.subarray(0, frameLength)); }
      catch { fail('invalid_utf8'); return; }
      finally { frame.fill(0, 0, frameLength); }
      frameLength = 0;
      frameFragments = 0;
      let parsed: unknown;
      const durationTokens = new WeakMap<object,string>();
      try {
        parsed = JSON.parse(decoded, function(this: unknown, key: string, value: unknown, context?: {source?:string}) {
          if (key === 'durationMs' && typeof value === 'number' && object(this) && typeof context?.source === 'string') durationTokens.set(this,context.source);
          return value;
        } as Parameters<typeof JSON.parse>[1]);
      } catch { fail('invalid_json'); return; }
      activeFrame = describeFrame(parsed, encodedBytes);
      // Preserve the source token only for classification of this frame's
      // startup-status params. The token itself is never placed in diagnostics.
      const sourceToken = object(parsed) && object(parsed.params) ? durationTokens.get(parsed.params) : undefined;
      receive(parsed,sourceToken);
      activeFrame = null;
      offset = end + 1;
    }
  });
  input.on('error', () => fail('process_error'));
  input.on('end', () => {
    ended = true;
    if (failure) return;
    if (frameLength) { fail('invalid_frame'); return; }
    if (pending || !closing) { fail('eof'); return; }
    finishResolve?.();
  });
  input.on('close', () => { if (!ended && !failure) fail('eof'); });
  function assertHealthy() { if (failure) throw failure; }
  function request(next: ProbeStage, method: string, params: ObjectValue, timeoutMs: number, signal?: AbortSignal): Promise<ObjectValue> {
    try {
      assertHealthy();
      if (pending || closing || ended || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
        throw fail('invalid_frame');
      }
      stage = next;
      if (signal?.aborted) throw fail('cancelled');
      const id = ++nextId;
      if (id > 9) throw fail('invalid_frame');
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => fail('timeout'), timeoutMs);
        const abort = () => fail('cancelled');
        pending = {stage:next,method,params,id,started:performance.now(),timeoutMs,resolve,reject,
          cleanup() { clearTimeout(timer); signal?.removeEventListener('abort',abort); }};
        signal?.addEventListener('abort',abort,{once:true});
        try { send({id,method,params}); } catch { fail('process_error'); }
      });
    } catch (error) { return Promise.reject(error); }
  }
  /** Keep reading until EOF, including frames delivered after the last response. */
  function finish(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    try { assertHealthy(); } catch (error) { return Promise.reject(error); }
    if (pending || ended || closing) return Promise.reject(fail('invalid_frame'));
    stage = 'shutdown'; closing = true;
    if (signal?.aborted) return Promise.reject(fail('cancelled'));
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs > 60_000) return Promise.reject(fail('invalid_frame'));
    if (timeoutMs <= 0) return Promise.reject(fail('timeout'));
    const deadline = performance.now() + timeoutMs;
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => fail('timeout'),timeoutMs);
      const abort = () => fail('cancelled');
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort',abort);
        finishResolve = undefined; finishReject = undefined;
      };
      finishResolve = () => {
        if (performance.now() >= deadline) { fail('timeout'); return; }
        cleanup(); resolve();
      };
      finishReject = error => { cleanup(); reject(error); };
      signal?.addEventListener('abort',abort,{once:true});
    });
  }
  return {request, assertHealthy, finish,
    notifyInitialized() {
      assertHealthy();
      try { send({method:'initialized'}); } catch { throw fail('process_error'); }
    }};
}
