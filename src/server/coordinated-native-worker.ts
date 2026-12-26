import { createHash } from 'node:crypto';
import {
  executeCoordinatedNativePublishingPipeline,
  verifyNativePublishingApprovalWithKey,
  type NativePublishingRequest,
  type NativeJobDispatchTransitionReceipt,
  type VerifyNativePublishingApproval,
} from '../../packages/native-bridge/src/native-publishing-engine.ts';
import type { TrustedExecutionInput, TrustedExecutionWorker } from './execution-coordinator.ts';

/**
 * Server-owned resolver contract. The resolver must load the admitted job and
 * immutable source/approval from trusted storage, verify every request field
 * against the supplied scope and its digest, and reject stale or ambiguous
 * mappings. The binding is returned only after that verification. No HTTP
 * request may supply the resolver or its result.
 */
export interface ResolvedCoordinatedNativeRequest {
  readonly request: NativePublishingRequest;
  /** Synchronous fence over the application-owned state used by resolution. */
  readonly assertFresh: () => void;
  readonly binding: {
    readonly runId: string;
    readonly actorId: string;
    readonly admissionId: string;
    readonly reservationId: string;
    readonly scopeDigest: string;
    readonly jobId: string;
  };
}

export interface CoordinatedNativeWorkerOptions<Scope> {
  readonly trustedDataRoot: string;
  readonly approvalHmacKey?: string;
  readonly resolveRequest: (input: TrustedExecutionInput<Scope>) => Promise<ResolvedCoordinatedNativeRequest>;
  readonly verifyApproval?: VerifyNativePublishingApproval;
}

/** Construct once in trusted server configuration. The engine owns the host
 * lease and calls the gate immediately before dispatch. Errors propagate to
 * the coordinator, which records an unknown outcome after committed intent.
 */
export function createCoordinatedNativeWorker<Scope>(
  options: CoordinatedNativeWorkerOptions<Scope>,
): TrustedExecutionWorker<Scope> {
  const { trustedDataRoot, approvalHmacKey, resolveRequest, verifyApproval } = options;
  const effectiveVerifyApproval: VerifyNativePublishingApproval | undefined =
    verifyApproval ?? (approvalHmacKey !== undefined
      ? (
          approval,
          request,
          sourceDocxSha256,
          templateInddSha256,
          outputScope,
          approvedPdfExportPreset,
          composedIdmlSha256,
        ) => verifyNativePublishingApprovalWithKey(
          approval,
          request,
          sourceDocxSha256,
          templateInddSha256,
          outputScope,
          approvedPdfExportPreset,
          composedIdmlSha256,
          approvalHmacKey,
        )
      : undefined);
  return async (input) => {
    const { request, binding, assertFresh } = await resolveRequest(input);
    if (binding.runId !== input.runId || binding.actorId !== input.actorId ||
        binding.admissionId !== input.admissionId || binding.reservationId !== input.reservationId ||
        binding.scopeDigest !== input.scopeDigest || binding.jobId !== request.jobId ||
        request.approval?.actorId !== input.actorId || request.approval.jobId !== request.jobId) {
      throw new Error('COORDINATED_NATIVE_REQUEST_BINDING_MISMATCH');
    }
    let dispatched = false;
    const receipt = await executeCoordinatedNativePublishingPipeline(request, (info): NativeJobDispatchTransitionReceipt => {
      if (dispatched || info.jobId !== binding.jobId || !info.hostLockId || !info.runDir) {
        throw new Error('COORDINATED_NATIVE_DISPATCH_BINDING_MISMATCH');
      }
      assertFresh();
      input.commitDispatchIntent({ jobId: info.jobId, hostLockId: info.hostLockId, runDir: info.runDir });
      dispatched = true;
      const committedAt = new Date().toISOString();
      // The coordinator persists the intent and reservation. This receipt binds
      // the observed lease to that intent in-process. The legacy engine requires
      // a jobVersion; 2 denotes this adapter's queued-to-running transition and
      // does not assert a separately persisted NativeJobStore version.
      const transitionDigest = createHash('sha256').update(JSON.stringify([
        input.runId, input.actorId, input.admissionId, input.reservationId,
        input.scopeDigest, info.jobId, info.hostLockId, info.runDir, committedAt,
      ])).digest('hex');
      return {
        jobId: info.jobId, previousState: 'queued', nextState: 'running',
        jobVersion: 2, transitionDigest, hostLockId: info.hostLockId, committedAt,
      };
    }, trustedDataRoot, (info) => input.prepareHostLock(info), assertFresh, effectiveVerifyApproval);
    if (!dispatched || receipt.ok !== true || receipt.jobId !== binding.jobId) {
      throw new Error('COORDINATED_NATIVE_RESULT_BINDING_MISMATCH');
    }
    return 'succeeded' as const;
  };
}
