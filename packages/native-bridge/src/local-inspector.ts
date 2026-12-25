import { types as nodeTypes } from 'node:util';
import { SCHEMA_VERSION } from '../../contracts/src/common.ts';
import {
  NativeInspectionErrorSchema,
  NativeInspectionRequestSchema,
  safeParseNativeInspectionEnvelope,
  type NativeInspectionError,
  type NativeInspectionRequest,
  type NativeTarget,
} from '../../contracts/src/native-authority.ts';
import { consumeTrustedResolvedNativeTarget, isTrustedResolvedNativeTarget, type ResolvedNativeTarget } from './target-resolver.ts';

/**
 * Target identity issued by the trusted local target resolver. This is a
 * transport boundary value, not an HTTP request shape. The host adapter only
 * receives this exact derivative path and the already validated inspect
 * request; it has no generic command, filesystem, or mutation API.
 */
export type LocalInspectionTransportOutcome =
  | { readonly kind: 'response'; readonly payload: unknown }
  | { readonly kind: 'disconnected' };

/** Narrow capability: implementations may inspect the selected document only. */
export interface LocalReadOnlyInspectionTransport {
  inspect(
    target: ResolvedNativeTarget,
    request: NativeInspectionRequest,
    signal: AbortSignal,
  ): Promise<LocalInspectionTransportOutcome>;
}

export type LocalInspectionResult = { readonly ok: false; readonly error: NativeInspectionError };

const UNAVAILABLE = 'No trusted local native inspection transport is configured.';
const TIMEOUT = 'Local native inspection timed out; worker outcome is unknown. Reconcile before another request.';
const CANCELLED_BEFORE_DISPATCH = 'Local native inspection was cancelled before transport dispatch.';
const CANCELLED_OUTCOME_UNKNOWN = 'Local native inspection was cancelled; cancellation does not confirm worker termination. Worker outcome is unknown. Reconcile before another request.';
const DISCONNECTED = 'Local native inspection transport disconnected; worker outcome is unknown. Reconcile before another request.';
const MALFORMED_RESPONSE = 'Local native inspection response is malformed, non-JSON, or exceeds the inspection envelope limit.';
const UNEXPECTED_RESPONSE = 'Local native inspection response has an unsupported provenance kind.';
const RESPONSE_MISMATCH = 'Local native inspection response does not match the resolved target and request.';
const UNAUTHENTICATED = 'No authenticated local worker can attest this host observation.';

function inspectionError(
  code: NativeInspectionError['code'],
  message: string,
  requestId?: string,
  retryable = false,
): NativeInspectionError {
  return NativeInspectionErrorSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    code,
    message,
    retryable,
    ...(requestId ? { requestId } : {}),
  });
}

function sameIdentity(request: NativeInspectionRequest, other: NativeInspectionRequest): boolean {
  const keys: ReadonlyArray<keyof NativeInspectionRequest> = [
    'schemaVersion', 'projectId', 'sourceArtifactId', 'sourceSha256',
    'derivativeArtifactId', 'derivativeSha256', 'expectedIssuePlanId',
    'expectedIssuePlanVersion', 'requestId', 'opaqueTargetId',
    'nativeDocumentId', 'mode',
  ];
  return keys.every((key) => request[key] === other[key]) &&
    request.capabilities.length === other.capabilities.length &&
    request.capabilities.every((capability, index) => capability === other.capabilities[index]);
}

function sameTargetIdentity(request: NativeInspectionRequest, other: NativeTarget): boolean {
  const keys: ReadonlyArray<keyof NativeTarget> = [
    'schemaVersion', 'projectId', 'sourceArtifactId', 'sourceSha256',
    'derivativeArtifactId', 'derivativeSha256', 'expectedIssuePlanId',
    'expectedIssuePlanVersion', 'requestId', 'opaqueTargetId', 'nativeDocumentId',
  ];
  return keys.every((key) => request[key] === other[key]);
}

function validResolvedTarget(value: ResolvedNativeTarget): boolean {
  return isTrustedResolvedNativeTarget(value) &&
    typeof value.canonicalDerivativePath === 'string' &&
    value.canonicalDerivativePath.length > 0 &&
    NativeInspectionRequestSchema.safeParse(value.request).success &&
    value.request.nativeDocumentId === value.nativeDocumentId;
}

/**
 * Exercise the transport seam with one bounded inspect request. No authenticated
 * worker is configured in this repository, so the default path is unavailable
 * and even a schema-valid host-observed response cannot become inspection success.
 */
export async function inspectResolvedNativeTarget(
  target: ResolvedNativeTarget,
  transport?: LocalReadOnlyInspectionTransport,
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
): Promise<LocalInspectionResult> {
  const request = target?.request;
  const requestId = request && typeof request.requestId === 'string' ? request.requestId : undefined;
  if (!target || !validResolvedTarget(target)) {
    return { ok: false, error: inspectionError('TARGET_UNAVAILABLE', 'A trusted, explicitly resolved native target is required.', requestId) };
  }
  const parsedRequest = NativeInspectionRequestSchema.safeParse(request);
  if (!parsedRequest.success) {
    return { ok: false, error: inspectionError('INVALID_REQUEST', 'Request must match the inspect-only contract.', requestId) };
  }
  if (!transport) {
    return { ok: false, error: inspectionError('INSPECTION_UNAVAILABLE', UNAVAILABLE, requestId) };
  }
  if (options.signal?.aborted) {
    return { ok: false, error: inspectionError('INSPECTION_UNAVAILABLE', CANCELLED_BEFORE_DISPATCH, requestId) };
  }
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 120_000) {
    return { ok: false, error: inspectionError('INVALID_REQUEST', 'Inspection timeout must be between 1 and 120000 milliseconds.', requestId) };
  }
  if (!consumeTrustedResolvedNativeTarget(target)) {
    return { ok: false, error: inspectionError('TARGET_UNAVAILABLE', 'Resolved target capability is stale or already consumed.', requestId) };
  }
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let cancelled = false;
  let rejectCancellation: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new Error('timeout'));
    }, timeoutMs);
  });
  const cancellation = new Promise<never>((_, reject) => {
    if (!options.signal) return;
    rejectCancellation = () => {
      cancelled = true;
      controller.abort();
      reject(new Error('cancelled'));
    };
    options.signal.addEventListener('abort', rejectCancellation, { once: true });
  });

  try {
    const outcome = await Promise.race([transport.inspect(target, parsedRequest.data, controller.signal), timeout, cancellation]);
    if (outcome.kind === 'disconnected') {
      return { ok: false, error: inspectionError('INSPECTION_UNAVAILABLE', DISCONNECTED, requestId) };
    }
    const parsed = safeParseNativeInspectionEnvelope(outcome.payload, {
      rejectObject: (value) => nodeTypes.isProxy(value),
    });
    if (!parsed.success) {
      return { ok: false, error: inspectionError('INVALID_REQUEST', MALFORMED_RESPONSE, requestId) };
    }
    if (!sameIdentity(request, parsed.data.request) || !sameTargetIdentity(request, parsed.data.target)) {
      return { ok: false, error: inspectionError('IDENTITY_MISMATCH', RESPONSE_MISMATCH, requestId) };
    }
    if (parsed.data.provenance.kind !== 'host-observed') {
      return { ok: false, error: inspectionError('INVALID_REQUEST', UNEXPECTED_RESPONSE, requestId) };
    }
    // The repository has no authenticated worker/pairing verifier. A schema-valid
    // `host-observed` payload is only a claim and must never be promoted to success.
    return { ok: false, error: inspectionError('INSPECTION_UNAVAILABLE', UNAUTHENTICATED, requestId) };
  } catch {
    if (timedOut) {
      return { ok: false, error: inspectionError('INSPECTION_UNAVAILABLE', TIMEOUT, requestId) };
    }
    if (cancelled || options.signal?.aborted) {
      return { ok: false, error: inspectionError('INSPECTION_UNAVAILABLE', CANCELLED_OUTCOME_UNKNOWN, requestId) };
    }
    return { ok: false, error: inspectionError('INSPECTION_UNAVAILABLE', DISCONNECTED, requestId) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
    if (rejectCancellation) options.signal?.removeEventListener('abort', rejectCancellation);
  }
}
