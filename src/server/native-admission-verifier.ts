import { createHash } from 'node:crypto';
import path from 'node:path';
import { canonicalizeUtf8NfcJson } from '../../packages/contracts/src/index.ts';
import type {
  AdmissionClaimBinding,
  AdmissionClaimVerificationContext,
  NativeJobDispatchTransitionReceipt,
  NativeJobLifecycleHooks,
} from '../../packages/native-bridge/src/native-publishing-engine.ts';
import type { ApprovalClaimJournal } from './approval-claim-journal.ts';
import type { LocalApprovalStore } from './approval-store.ts';
import type { NativeJobStore } from './native-job-store.ts';

export type DurableAdmissionErrorCode =
  | 'ERR_DURABLE_CLAIM_NOT_FOUND'
  | 'ERR_DURABLE_CLAIM_STATE_INVALID'
  | 'ERR_DURABLE_CLAIM_EXPIRED'
  | 'ERR_DURABLE_APPROVAL_MISMATCH'
  | 'ERR_DURABLE_JOB_MISMATCH'
  | 'ERR_DURABLE_JOB_NOT_ADMITTED'
  | 'ERR_OUTPUT_POLICY_VIOLATION';

export class DurableAdmissionVerificationError extends Error {
  constructor(
    readonly code: DurableAdmissionErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'DurableAdmissionVerificationError';
  }
}

export interface DurableAdmissionClaimVerifierOptions {
  readonly claimJournal: ApprovalClaimJournal;
  readonly approvalStore: LocalApprovalStore;
  readonly jobStore: NativeJobStore;
  readonly authorizedOutputRoot?: string;
  readonly now?: () => number;
}

function assertOutputScopeAuthorized(
  bindingScope: string,
  contextScope: string,
  authorizedOutputRoot?: string,
): void {
  if (
    typeof bindingScope !== 'string' ||
    typeof contextScope !== 'string' ||
    !path.isAbsolute(bindingScope) ||
    !path.isAbsolute(contextScope)
  ) {
    throw new DurableAdmissionVerificationError(
      'ERR_OUTPUT_POLICY_VIOLATION',
      'outputScope must be a non-empty absolute path',
    );
  }
  const normalizedBinding = path.resolve(bindingScope);
  const normalizedContext = path.resolve(contextScope);
  if (
    normalizedBinding !== bindingScope ||
    normalizedContext !== contextScope ||
    normalizedBinding !== normalizedContext
  ) {
    throw new DurableAdmissionVerificationError(
      'ERR_OUTPUT_POLICY_VIOLATION',
      'outputScope must be normalized and match between claim binding and execution context',
    );
  }
  if (authorizedOutputRoot !== undefined) {
    const normalizedRoot = path.resolve(authorizedOutputRoot);
    const rel = path.relative(normalizedRoot, normalizedContext);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new DurableAdmissionVerificationError(
        'ERR_OUTPUT_POLICY_VIOLATION',
        `outputScope (${normalizedContext}) is outside authorized publishing root (${normalizedRoot})`,
      );
    }
  }
}

/**
 * Creates a production-backed `AdmissionClaimVerifier` that validates an invocation's
 * `AdmissionClaimBinding` directly against the server-owned durable `ApprovalClaimJournal`,
 * `LocalApprovalStore`, and `NativeJobStore` before native dispatch.
 *
 * Enforces fail-closed validation and at-most-once execution across restarts:
 * only a durable claim in `job_admitted` state backed by a consumed, non-revoked,
 * non-expired approval and a matching durable job still in `queued` state is accepted.
 */
export function createDurableAdmissionClaimVerifier(
  options: DurableAdmissionClaimVerifierOptions,
): (
  binding: AdmissionClaimBinding,
  context: AdmissionClaimVerificationContext,
) => Promise<void> {
  const { claimJournal, approvalStore, jobStore, authorizedOutputRoot } = options;
  const now = options.now ?? Date.now;

  return async (
    binding: AdmissionClaimBinding,
    context: AdmissionClaimVerificationContext,
  ): Promise<void> => {
    const nowMs = now();

    // 1. Validate output scope policy before inspecting or trusting execution paths.
    assertOutputScopeAuthorized(binding.outputScope, context.outputScope, authorizedOutputRoot);

    // 2. Validate durable claim record in ApprovalClaimJournal.
    if (claimJournal.isPoisoned()) {
      throw new DurableAdmissionVerificationError(
        'ERR_DURABLE_CLAIM_STATE_INVALID',
        'approval claim journal is poisoned and requires reconciliation',
      );
    }
    const claim = await claimJournal.getClaim(binding.claimId);
    if (!claim) {
      throw new DurableAdmissionVerificationError(
        'ERR_DURABLE_CLAIM_NOT_FOUND',
        `durable admission claim ${binding.claimId} does not exist`,
      );
    }
    if (claim.state !== 'job_admitted') {
      throw new DurableAdmissionVerificationError(
        'ERR_DURABLE_CLAIM_STATE_INVALID',
        `durable admission claim ${binding.claimId} is in state "${claim.state}", expected "job_admitted"`,
      );
    }
    if (
      claim.jobId !== binding.jobId ||
      binding.jobId !== context.jobId ||
      claim.approvalId !== binding.approvalId ||
      claim.actorId !== binding.actorId ||
      binding.actorId !== context.actorId ||
      claim.requestDigest !== binding.requestDigest ||
      claim.bindingDigest !== binding.bindingDigest ||
      claim.operationDigest !== binding.operationDigest ||
      claim.resolvedTargetDigest !== binding.resolvedTargetDigest ||
      claim.sourceArtifactId !== binding.sourceArtifactId
    ) {
      throw new DurableAdmissionVerificationError(
        'ERR_DURABLE_CLAIM_STATE_INVALID',
        `durable admission claim ${binding.claimId} does not match binding digests or execution identity`,
      );
    }
    if (
      context.composedIdmlSha256 !== undefined &&
      context.composedIdmlSha256 !== null &&
      binding.composedIdmlSha256 !== context.composedIdmlSha256
    ) {
      throw new DurableAdmissionVerificationError(
        'ERR_DURABLE_CLAIM_STATE_INVALID',
        `durable admission claim ${binding.claimId} composedIdmlSha256 (${binding.composedIdmlSha256}) does not match composedIdmlSha256 (${context.composedIdmlSha256})`,
      );
    }
    const claimExpiresMs = Date.parse(claim.expiresAt);
    if (!Number.isFinite(claimExpiresMs) || nowMs >= claimExpiresMs) {
      throw new DurableAdmissionVerificationError(
        'ERR_DURABLE_CLAIM_EXPIRED',
        `durable admission claim ${binding.claimId} expired at ${claim.expiresAt}`,
      );
    }

    // 3. Validate consumed single-use approval record in LocalApprovalStore.
    if (approvalStore.isPoisoned()) {
      throw new DurableAdmissionVerificationError(
        'ERR_DURABLE_APPROVAL_MISMATCH',
        'approval store is poisoned and cannot be trusted for dispatch',
      );
    }
    await approvalStore.reload();
    const approval = await approvalStore.get(binding.approvalId);
    if (!approval) {
      throw new DurableAdmissionVerificationError(
        'ERR_DURABLE_APPROVAL_MISMATCH',
        `durable approval ${binding.approvalId} does not exist`,
      );
    }
    if (
      approval.approvalId !== claim.approvalId ||
      approval.actorId !== claim.actorId ||
      approval.actorId !== context.actorId ||
      approval.revokedAt !== null ||
      approval.consumedAt === null
    ) {
      throw new DurableAdmissionVerificationError(
        'ERR_DURABLE_APPROVAL_MISMATCH',
        `durable approval ${binding.approvalId} is not a consumed active single-use approval for actor ${context.actorId}`,
      );
    }
    const approvalCreatedMs = Date.parse(approval.createdAt);
    const approvalConsumedMs = Date.parse(approval.consumedAt);
    const approvalExpiresMs = Date.parse(approval.expiresAt);
    if (
      !Number.isFinite(approvalCreatedMs) ||
      !Number.isFinite(approvalConsumedMs) ||
      !Number.isFinite(approvalExpiresMs) ||
      approvalConsumedMs < approvalCreatedMs ||
      approvalConsumedMs >= approvalExpiresMs ||
      nowMs >= approvalExpiresMs
    ) {
      throw new DurableAdmissionVerificationError(
        'ERR_DURABLE_APPROVAL_MISMATCH',
        `durable approval ${binding.approvalId} timestamps are invalid or expired`,
      );
    }
    if (
      approval.scope.projectId !== claim.projectId ||
      approval.scope.sourceSha256 !== binding.sourceSha256 ||
      (binding.sourceDocxSha256 !== undefined && binding.sourceDocxSha256 !== context.sourceDocxSha256) ||
      approval.scope.documentFingerprint !== binding.documentFingerprint ||
      approval.scope.documentFingerprint !== context.documentFingerprint ||
      approval.scope.operationDigest !== claim.operationDigest ||
      approval.scope.planVersion !== binding.planVersion ||
      approval.scope.planVersion !== context.planVersion ||
      approval.scope.sourceArtifactId !== claim.sourceArtifactId ||
      approval.scope.resolvedTargetDigest !== claim.resolvedTargetDigest
    ) {
      throw new DurableAdmissionVerificationError(
        'ERR_DURABLE_APPROVAL_MISMATCH',
        `durable approval ${binding.approvalId} scope does not match durable claim and execution context`,
      );
    }

    // 4. Validate durable job record in NativeJobStore (at-most-once across restarts).
    if (jobStore.isPoisoned()) {
      throw new DurableAdmissionVerificationError(
        'ERR_DURABLE_JOB_NOT_ADMITTED',
        'native job store is poisoned and requires reconciliation',
      );
    }
    await jobStore.reload();
    const job = await jobStore.get(binding.jobId);
    if (!job) {
      throw new DurableAdmissionVerificationError(
        'ERR_DURABLE_JOB_MISMATCH',
        `durable native job ${binding.jobId} does not exist`,
      );
    }
    if (job.state !== 'queued') {
      throw new DurableAdmissionVerificationError(
        'ERR_DURABLE_JOB_NOT_ADMITTED',
        `durable native job ${binding.jobId} is in state "${job.state}", expected "queued" (replay refused)`,
      );
    }
    if (
      job.jobId !== claim.jobId ||
      job.approvalId !== claim.approvalId ||
      job.projectId !== claim.projectId ||
      job.requestDigest !== claim.requestDigest ||
      job.operationDigest !== claim.operationDigest ||
      job.sourceArtifactId !== claim.sourceArtifactId ||
      job.sourceSha256 !== binding.sourceSha256 ||
      job.issuePlanVersion !== binding.planVersion ||
      job.issuePlanVersion !== context.planVersion
    ) {
      throw new DurableAdmissionVerificationError(
        'ERR_DURABLE_JOB_MISMATCH',
        `durable native job ${binding.jobId} identity does not match durable claim and execution context`,
      );
    }
  };
}

/**
 * Creates durable `NativeJobLifecycleHooks` backed by `NativeJobStore`.
 * Transitions:
 * - `onBeforeDispatch`: `queued -> running` (inside host lock before first host dispatch)
 * - `onSucceeded`: `running -> succeeded`
 * - `onFailed`: `queued -> failed` (pre-dispatch failure after admission)
 * - `onUnknownOutcome`: `running -> unknown-outcome` (post-dispatch error/ambiguous outcome)
 */
export function createDurableJobLifecycleHooks(jobStore: NativeJobStore): NativeJobLifecycleHooks {
  return {
    async onBeforeDispatch({ jobId, hostLockId }): Promise<NativeJobDispatchTransitionReceipt> {
      await jobStore.reload();
      const job = await jobStore.get(jobId);
      if (!job || job.state !== 'queued') {
        throw new DurableAdmissionVerificationError(
          'ERR_DURABLE_JOB_NOT_ADMITTED',
          `durable native job ${jobId} is in state "${job?.state ?? 'missing'}", expected "queued" before dispatch`,
        );
      }
      const updated = await jobStore.transition(jobId, 'running');
      const transitionDigest = createHash('sha256')
        .update(
          canonicalizeUtf8NfcJson({
            jobId: updated.jobId,
            previousState: job.state,
            nextState: updated.state,
            jobVersion: updated.jobVersion,
            requestDigest: updated.requestDigest,
            hostLockId,
            committedAt: updated.updatedAt,
          }),
          'utf8',
        )
        .digest('hex');
      return {
        jobId: updated.jobId,
        previousState: 'queued',
        nextState: 'running',
        jobVersion: updated.jobVersion,
        transitionDigest,
        hostLockId,
        committedAt: updated.updatedAt,
      };
    },
    async onSucceeded({ jobId }) {
      await jobStore.reload();
      const job = await jobStore.get(jobId);
      if (job && job.state === 'running') {
        await jobStore.transition(jobId, 'succeeded');
      }
    },
    async onFailed({ jobId, stage }) {
      await jobStore.reload();
      const job = await jobStore.get(jobId);
      if (job && job.state === 'queued') {
        await jobStore.transition(jobId, 'failed', { failureCode: stage });
      }
    },
    async onUnknownOutcome({ jobId, stage }) {
      await jobStore.reload();
      const job = await jobStore.get(jobId);
      if (job && job.state === 'running') {
        await jobStore.transition(jobId, 'unknown-outcome', { failureCode: stage });
      }
    },
  };
}
