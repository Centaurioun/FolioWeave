import { isAllowedApprovalClaimTransition } from '../../../packages/contracts/src/index.ts';
import type { ApprovalRecord } from '../approval-store.ts';
import type { NativeJobStore } from '../native-job-store.ts';
import {
  ApprovalAdmissionError,
  ZERO_DIGEST,
  buildClaimEventIdentity,
  claimIdempotencyKey,
  cloneClaim,
  type ApprovalClaimEvent,
  type ApprovalClaimEventInput,
  type ApprovalClaimRecord,
} from './claim-journal-codec.ts';

export type AppendClaimEventFn = (input: ApprovalClaimEventInput) => Promise<ApprovalClaimRecord>;

export type ClaimReconciliationResolution =
  | {
      outcome: 'completed';
      hostObservationTrust: 'authenticated-worker-verified' | 'untrusted-host-claim';
      authenticatedWorkerVerified: boolean;
      resultArtifactIds?: string[];
      reason?: string;
    }
  | {
      outcome: 'aborted';
      reason: string;
    };

/**
 * In-memory projection of the hash-chained approval claim journal.
 * Enforces deterministic replay ordering, state transitions, immutable identity,
 * and single-claimant ownership per consumed approval.
 */
export class ClaimJournalProjection {
  private readonly claims = new Map<string, ApprovalClaimRecord>();
  private readonly claimByIdempotency = new Map<string, string>();
  private readonly consumedApprovalToClaim = new Map<string, string>();
  private readonly claimHistories = new Map<string, ApprovalClaimEvent[]>();
  private sequence = 0;
  private lastDigest = ZERO_DIGEST;

  getSequence(): number {
    return this.sequence;
  }

  getLastDigest(): string {
    return this.lastDigest;
  }

  getRawClaim(claimId: string): ApprovalClaimRecord | undefined {
    return this.claims.get(claimId);
  }

  getClaim(claimId: string): ApprovalClaimRecord | null {
    const record = this.claims.get(claimId);
    return record ? cloneClaim(record) : null;
  }

  findClaimIdByIdempotency(projectId: string, key: string): string | undefined {
    return this.claimByIdempotency.get(claimIdempotencyKey(projectId, key));
  }

  findByIdempotency(projectId: string, key: string): ApprovalClaimRecord | null {
    const claimId = this.findClaimIdByIdempotency(projectId, key);
    return claimId ? this.getClaim(claimId) : null;
  }

  hasConsumedApproval(approvalId: string): boolean {
    return this.consumedApprovalToClaim.has(approvalId);
  }

  snapshotClaims(): ApprovalClaimRecord[] {
    return [...this.claims.values()];
  }

  listClaims(): ApprovalClaimRecord[] {
    return [...this.claims.values()].map(cloneClaim);
  }

  getClaimHistory(claimId: string): ApprovalClaimEvent[] {
    const history = this.claimHistories.get(claimId) ?? [];
    return history.map((event) => ({ ...event }));
  }

  applyEvent(event: ApprovalClaimEvent, onCorrupt: (message: string) => Error): void {
    const prior = this.claims.get(event.claimId);
    const idem = claimIdempotencyKey(event.projectId, event.idempotencyKey);
    if (!prior) {
      if (event.state !== 'claim_pending') {
        throw onCorrupt('new claim must start in claim_pending');
      }
      if (this.claimByIdempotency.has(idem)) {
        throw onCorrupt('duplicate idempotency key in claim journal');
      }
    } else {
      if (!isAllowedApprovalClaimTransition(prior.state, event.state)) {
        throw onCorrupt(`illegal claim transition: ${prior.state} -> ${event.state}`);
      }
      if (prior.approvalId !== event.approvalId ||
          prior.actorId !== event.actorId ||
          prior.projectId !== event.projectId ||
          prior.idempotencyKey !== event.idempotencyKey ||
          prior.requestDigest !== event.requestDigest ||
          prior.mode !== event.mode ||
          prior.nativeAuthorityVersion !== event.nativeAuthorityVersion ||
          prior.bindingDigest !== event.bindingDigest ||
          prior.operationDigest !== event.operationDigest ||
          prior.resolvedTargetDigest !== event.resolvedTargetDigest ||
          prior.sourceArtifactId !== event.sourceArtifactId ||
          prior.expiresAt !== event.expiresAt ||
          (prior.jobId !== undefined && event.jobId !== undefined && prior.jobId !== event.jobId)) {
        throw onCorrupt('immutable claim identity or bindingDigest changed across transition');
      }
    }

    if (event.state === 'approval_consumed' || event.state === 'job_admitted') {
      const existingOwner = this.consumedApprovalToClaim.get(event.approvalId);
      if (existingOwner && existingOwner !== event.claimId) {
        throw onCorrupt('approvalId consumed by multiple claims');
      }
      this.consumedApprovalToClaim.set(event.approvalId, event.claimId);
    }

    const updated: ApprovalClaimRecord = {
      claimId: event.claimId,
      approvalId: event.approvalId,
      actorId: event.actorId,
      projectId: event.projectId,
      idempotencyKey: event.idempotencyKey,
      requestDigest: event.requestDigest,
      ...(event.mode !== undefined ? { mode: event.mode } : {}),
      ...(event.nativeAuthorityVersion !== undefined ? { nativeAuthorityVersion: event.nativeAuthorityVersion } : {}),
      bindingDigest: event.bindingDigest,
      operationDigest: event.operationDigest,
      resolvedTargetDigest: event.resolvedTargetDigest,
      sourceArtifactId: event.sourceArtifactId,
      expiresAt: event.expiresAt,
      state: event.state,
      sequence: event.sequence,
      lastDigest: event.digest,
      updatedAt: event.occurredAt,
      ...(event.jobId !== undefined ? { jobId: event.jobId } : prior?.jobId !== undefined ? { jobId: prior.jobId } : {}),
      ...(event.reason !== undefined ? { reason: event.reason } : prior?.reason !== undefined ? { reason: prior.reason } : {}),
      ...(event.approvalStorePath !== undefined
        ? { approvalStorePath: event.approvalStorePath }
        : prior?.approvalStorePath !== undefined
          ? { approvalStorePath: prior.approvalStorePath }
          : {}),
    };
    this.claims.set(event.claimId, updated);
    this.claimByIdempotency.set(idem, event.claimId);
    const history = this.claimHistories.get(event.claimId) ?? [];
    history.push(event);
    this.claimHistories.set(event.claimId, history);
    this.sequence = event.sequence;
    this.lastDigest = event.digest;
  }
}

async function reconcileExistingJobForConsumedClaim(params: {
  claim: ApprovalClaimRecord;
  identity: ReturnType<typeof buildClaimEventIdentity>;
  existingJob: NonNullable<Awaited<ReturnType<NativeJobStore['findIdempotent']>>>;
  conflictMessage: string;
  appendEvent: AppendClaimEventFn;
  onCorrupt: (message: string) => Error;
}): Promise<ApprovalClaimRecord> {
  const { claim, identity, existingJob, conflictMessage, appendEvent, onCorrupt } = params;
  if (existingJob.requestDigest !== claim.requestDigest || existingJob.approvalId !== claim.approvalId) {
    throw onCorrupt(conflictMessage);
  }
  const admitted = await appendEvent({
    ...identity,
    state: 'job_admitted',
    jobId: existingJob.jobId,
  });
  if (existingJob.state === 'unknown-outcome' || existingJob.state === 'reconciliation-required') {
    return appendEvent({
      ...identity,
      state: 'reconciliation_required',
      jobId: existingJob.jobId,
      reason: 'job-requires-reconciliation',
    });
  }
  return admitted;
}

export async function reconcileSingleClaim(params: {
  claim: ApprovalClaimRecord;
  approvalStorePath?: string;
  getApproval: (approvalId: string) => Promise<ApprovalRecord | null>;
  jobStore: NativeJobStore;
  appendEvent: AppendClaimEventFn;
  onCorrupt: (message: string) => Error;
}): Promise<ApprovalClaimRecord | null> {
  const { claim, approvalStorePath, getApproval, jobStore, appendEvent, onCorrupt } = params;
  const identity = buildClaimEventIdentity(claim);

  // INV-R7: Restore-reset boundary invalidates non-terminal pre-restore claims.
  if (approvalStorePath && claim.approvalStorePath && claim.approvalStorePath !== approvalStorePath) {
    if (claim.state === 'claim_pending' || claim.state === 'approval_consumed' || claim.state === 'job_admitted') {
      if (claim.state === 'claim_pending') {
        return appendEvent({
          ...identity,
          state: 'rejected_before_consume',
          reason: 'RESTORE_AUTHORIZATION_RESET_REQUIRED',
        });
      }
      return appendEvent({
        ...identity,
        state: 'reconciled_aborted',
        ...(claim.jobId ? { jobId: claim.jobId } : {}),
        reason: 'RESTORE_AUTHORIZATION_RESET_REQUIRED',
      });
    }
    return null;
  }

  if (claim.state === 'claim_pending') {
    const approval = await getApproval(claim.approvalId);
    const existingJob = await jobStore.findIdempotent(claim.projectId, claim.idempotencyKey);
    if (approval?.consumedAt) {
      // CW-03: consume succeeded before crash; claim never recorded approval_consumed.
      await appendEvent({
        ...identity,
        state: 'approval_consumed',
      });
      if (existingJob) {
        return reconcileExistingJobForConsumedClaim({
          claim,
          identity,
          existingJob,
          conflictMessage: 'reconciled job identity conflicts with consumed approval claim',
          appendEvent,
          onCorrupt,
        });
      }
      return appendEvent({
        ...identity,
        state: 'reconciled_aborted',
        reason: 'crashed-after-consume-before-job-create',
      });
    }
    // CW-02: crashed before approval.consume() persisted.
    return appendEvent({
      ...identity,
      state: 'rejected_before_consume',
      reason: 'crash-before-approval-consume',
    });
  }

  if (claim.state === 'approval_consumed') {
    const existingJob = await jobStore.findIdempotent(claim.projectId, claim.idempotencyKey);
    if (existingJob) {
      // CW-05: job created before crash, backfill job_admitted.
      return reconcileExistingJobForConsumedClaim({
        claim,
        identity,
        existingJob,
        conflictMessage: 'reconciled job identity conflicts with approval_consumed claim',
        appendEvent,
        onCorrupt,
      });
    }
    // CW-04: crashed before NativeJobStore.create(). Never reset approval consumedAt or dispatch blindly.
    return appendEvent({
      ...identity,
      state: 'reconciled_aborted',
      reason: 'crashed-before-job-create',
    });
  }

  if (claim.state === 'job_admitted') {
    const job = claim.jobId ? await jobStore.get(claim.jobId) : null;
    if (job && (job.state === 'unknown-outcome' || job.state === 'reconciliation-required')) {
      return appendEvent({
        ...identity,
        state: 'reconciliation_required',
        jobId: job.jobId,
        reason: 'job-requires-reconciliation',
      });
    }
    return null;
  }

  if (claim.state === 'dispatched' || claim.state === 'unknown_outcome') {
    // CW-10b / CW-11 / INV-R1: ambiguous dispatch must enter reconciliation_required and halt blind retries.
    if (claim.jobId) {
      await transitionAmbiguousJobToReconciliationRequired(jobStore, claim.jobId);
    }
    return appendEvent({
      ...identity,
      state: 'reconciliation_required',
      ...(claim.jobId ? { jobId: claim.jobId } : {}),
      reason: 'ambiguous-dispatch-outcome',
    });
  }

  return null;
}

async function transitionAmbiguousJobToReconciliationRequired(
  jobStore: NativeJobStore,
  jobId: string,
): Promise<void> {
  const job = await jobStore.get(jobId);
  if (!job) return;
  if (job.state === 'running') {
    await jobStore.transition(job.jobId, 'unknown-outcome');
    await jobStore.transition(job.jobId, 'reconciliation-required');
  } else if (job.state === 'unknown-outcome') {
    await jobStore.transition(job.jobId, 'reconciliation-required');
  }
}

export async function transitionClaimToDispatched(params: {
  claim: ApprovalClaimRecord | undefined;
  jobStore: NativeJobStore;
  appendEvent: AppendClaimEventFn;
}): Promise<ApprovalClaimRecord> {
  const { claim, jobStore, appendEvent } = params;
  if (!claim || !claim.jobId || claim.state !== 'job_admitted') {
    throw new ApprovalAdmissionError(
      'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
      409,
      'INVALID_CLAIM_DISPATCH_STATE',
    );
  }
  if (jobStore.isPoisoned()) {
    throw new ApprovalAdmissionError('JOURNAL_CORRUPT_RECONCILIATION_REQUIRED', 503, 'NATIVE_JOB_STORE_POISONED');
  }
  await jobStore.reload();
  const job = await jobStore.get(claim.jobId);
  if (!job || job.state !== 'queued') {
    throw new ApprovalAdmissionError(
      'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
      409,
      'JOB_NOT_QUEUED_FOR_DISPATCH',
    );
  }
  await jobStore.transition(job.jobId, 'running');
  return appendEvent({
    ...buildClaimEventIdentity(claim),
    state: 'dispatched',
    jobId: claim.jobId,
  });
}

export async function transitionClaimToUnknownOutcome(params: {
  claim: ApprovalClaimRecord | undefined;
  jobStore: NativeJobStore;
  reason: string;
  appendEvent: AppendClaimEventFn;
}): Promise<ApprovalClaimRecord> {
  const { claim, jobStore, reason, appendEvent } = params;
  if (!claim || !claim.jobId || claim.state !== 'dispatched') {
    throw new ApprovalAdmissionError(
      'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
      409,
      'INVALID_CLAIM_UNKNOWN_OUTCOME_STATE',
    );
  }
  await jobStore.reload();
  await transitionAmbiguousJobToReconciliationRequired(jobStore, claim.jobId);
  const identity = buildClaimEventIdentity(claim);
  await appendEvent({
    ...identity,
    state: 'unknown_outcome',
    jobId: claim.jobId,
    reason,
  });
  return appendEvent({
    ...identity,
    state: 'reconciliation_required',
    jobId: claim.jobId,
    reason,
  });
}

export async function resolveClaimReconciliationOutcome(params: {
  claim: ApprovalClaimRecord | undefined;
  resolution: ClaimReconciliationResolution;
  jobStore: NativeJobStore;
  appendEvent: AppendClaimEventFn;
}): Promise<ApprovalClaimRecord> {
  const { claim, resolution, jobStore, appendEvent } = params;
  if (!claim || claim.state !== 'reconciliation_required') {
    throw new ApprovalAdmissionError(
      'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
      409,
      'CLAIM_NOT_IN_RECONCILIATION_REQUIRED',
    );
  }
  const identity = buildClaimEventIdentity(claim);
  if (resolution.outcome === 'completed') {
    if (resolution.hostObservationTrust !== 'authenticated-worker-verified' ||
        resolution.authenticatedWorkerVerified !== true) {
      throw new ApprovalAdmissionError(
        'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
        409,
        'UNAUTHENTICATED_HOST_CLAIM_REFUSED',
      );
    }
    if (claim.jobId) {
      await jobStore.reload();
      const job = await jobStore.get(claim.jobId);
      if (job && (job.state === 'reconciliation-required' || job.state === 'unknown-outcome')) {
        await jobStore.transition(job.jobId, 'succeeded', {
          ...(resolution.resultArtifactIds ? { resultArtifactIds: resolution.resultArtifactIds } : {}),
        });
      }
    }
    return appendEvent({
      ...identity,
      state: 'reconciled_completed',
      ...(claim.jobId ? { jobId: claim.jobId } : {}),
      ...(resolution.reason ? { reason: resolution.reason } : {}),
    });
  }
  if (claim.jobId) {
    await jobStore.reload();
    const job = await jobStore.get(claim.jobId);
    if (job && (job.state === 'reconciliation-required' || job.state === 'unknown-outcome')) {
      await jobStore.transition(job.jobId, 'failed', { failureCode: resolution.reason });
    }
  }
  return appendEvent({
    ...identity,
    state: 'reconciled_aborted',
    ...(claim.jobId ? { jobId: claim.jobId } : {}),
    reason: resolution.reason,
  });
}
