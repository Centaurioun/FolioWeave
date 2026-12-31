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

const IMMUTABLE_CLAIM_FIELDS = [
  'approvalId',
  'actorId',
  'projectId',
  'idempotencyKey',
  'requestDigest',
  'mode',
  'nativeAuthorityVersion',
  'bindingDigest',
  'operationDigest',
  'resolvedTargetDigest',
  'sourceArtifactId',
  'expiresAt',
] as const;

function hasImmutableIdentityMismatch(
  prior: ApprovalClaimRecord,
  event: ApprovalClaimEvent,
): boolean {
  for (const field of IMMUTABLE_CLAIM_FIELDS) {
    if (prior[field] !== event[field]) {
      return true;
    }
  }
  return prior.jobId !== undefined && event.jobId !== undefined && prior.jobId !== event.jobId;
}

function buildProjectedClaimRecord(
  event: ApprovalClaimEvent,
  prior: ApprovalClaimRecord | undefined,
): ApprovalClaimRecord {
  const jobId = event.jobId ?? prior?.jobId;
  const reason = event.reason ?? prior?.reason;
  const approvalStorePath = event.approvalStorePath ?? prior?.approvalStorePath;
  return {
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
    ...(jobId !== undefined ? { jobId } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(approvalStorePath !== undefined ? { approvalStorePath } : {}),
  };
}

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
  private readonly maxCachedClaimHistories: number;
  private sequence = 0;
  private lastDigest = ZERO_DIGEST;

  constructor(maxCachedClaimHistories = 256) {
    if (!Number.isSafeInteger(maxCachedClaimHistories) || maxCachedClaimHistories < 0) {
      throw new Error('maxCachedClaimHistories must be a non-negative safe integer');
    }
    this.maxCachedClaimHistories = maxCachedClaimHistories;
  }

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

  getCachedClaimHistory(claimId: string): ApprovalClaimEvent[] | null {
    const cached = this.claimHistories.get(claimId);
    if (!cached) return null;
    this.claimHistories.delete(claimId);
    this.claimHistories.set(claimId, cached);
    return cached.map((event) => ({ ...event }));
  }

  setCachedClaimHistory(claimId: string, history: ApprovalClaimEvent[]): void {
    if (this.maxCachedClaimHistories <= 0) return;
    this.claimHistories.delete(claimId);
    this.claimHistories.set(claimId, history);
    while (this.claimHistories.size > this.maxCachedClaimHistories) {
      const oldest = this.claimHistories.keys().next().value;
      if (oldest === undefined) break;
      this.claimHistories.delete(oldest);
    }
  }

  getClaimHistory(claimId: string): ApprovalClaimEvent[] {
    return this.getCachedClaimHistory(claimId) ?? [];
  }

  private validateEventAgainstPrior(
    prior: ApprovalClaimRecord | undefined,
    event: ApprovalClaimEvent,
    idem: string,
    onCorrupt: (message: string) => Error,
  ): void {
    if (!prior) {
      if (event.state !== 'claim_pending') {
        throw onCorrupt('new claim must start in claim_pending');
      }
      if (this.claimByIdempotency.has(idem)) {
        throw onCorrupt('duplicate idempotency key in claim journal');
      }
      return;
    }
    if (!isAllowedApprovalClaimTransition(prior.state, event.state)) {
      throw onCorrupt(`illegal claim transition: ${prior.state} -> ${event.state}`);
    }
    if (hasImmutableIdentityMismatch(prior, event)) {
      throw onCorrupt('immutable claim identity or bindingDigest changed across transition');
    }
  }

  private recordConsumedApprovalOwnership(
    event: ApprovalClaimEvent,
    onCorrupt: (message: string) => Error,
  ): void {
    if (event.state !== 'approval_consumed' && event.state !== 'job_admitted') {
      return;
    }
    const existingOwner = this.consumedApprovalToClaim.get(event.approvalId);
    if (existingOwner && existingOwner !== event.claimId) {
      throw onCorrupt('approvalId consumed by multiple claims');
    }
    this.consumedApprovalToClaim.set(event.approvalId, event.claimId);
  }

  applyEvent(event: ApprovalClaimEvent, onCorrupt: (message: string) => Error): void {
    const prior = this.claims.get(event.claimId);
    const idem = claimIdempotencyKey(event.projectId, event.idempotencyKey);
    this.validateEventAgainstPrior(prior, event, idem, onCorrupt);
    this.recordConsumedApprovalOwnership(event, onCorrupt);

    this.claims.set(event.claimId, buildProjectedClaimRecord(event, prior));
    this.claimByIdempotency.set(idem, event.claimId);
    const existingHistory = this.claimHistories.get(event.claimId);
    if (existingHistory) {
      existingHistory.push(event);
      this.setCachedClaimHistory(event.claimId, existingHistory);
    } else if (!prior && this.maxCachedClaimHistories > 0) {
      this.setCachedClaimHistory(event.claimId, [event]);
    }
    this.sequence = event.sequence;
    this.lastDigest = event.digest;
  }
}

interface ReconcileSingleClaimParams {
  claim: ApprovalClaimRecord;
  approvalStorePath?: string;
  getApproval: (approvalId: string) => Promise<ApprovalRecord | null>;
  jobStore: NativeJobStore;
  appendEvent: AppendClaimEventFn;
  onCorrupt: (message: string) => Error;
}

type ClaimEventIdentity = ReturnType<typeof buildClaimEventIdentity>;

async function reconcileExistingJobForConsumedClaim(params: {
  claim: ApprovalClaimRecord;
  identity: ClaimEventIdentity;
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

async function reconcileRestoreResetMismatch(
  claim: ApprovalClaimRecord,
  identity: ClaimEventIdentity,
  appendEvent: AppendClaimEventFn,
): Promise<ApprovalClaimRecord | null> {
  if (claim.state === 'claim_pending') {
    return appendEvent({
      ...identity,
      state: 'rejected_before_consume',
      reason: 'RESTORE_AUTHORIZATION_RESET_REQUIRED',
    });
  }
  if (claim.state === 'approval_consumed' || claim.state === 'job_admitted') {
    return appendEvent({
      ...identity,
      state: 'reconciled_aborted',
      ...(claim.jobId ? { jobId: claim.jobId } : {}),
      reason: 'RESTORE_AUTHORIZATION_RESET_REQUIRED',
    });
  }
  return null;
}

async function reconcilePendingClaim(
  params: ReconcileSingleClaimParams,
  identity: ClaimEventIdentity,
): Promise<ApprovalClaimRecord> {
  const { claim, getApproval, jobStore, appendEvent, onCorrupt } = params;
  const approval = await getApproval(claim.approvalId);
  const existingJob = await jobStore.findIdempotent(claim.projectId, claim.idempotencyKey);
  if (!approval?.consumedAt) {
    return appendEvent({
      ...identity,
      state: 'rejected_before_consume',
      reason: 'crash-before-approval-consume',
    });
  }
  await appendEvent({ ...identity, state: 'approval_consumed' });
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

async function reconcileConsumedClaim(
  params: ReconcileSingleClaimParams,
  identity: ClaimEventIdentity,
): Promise<ApprovalClaimRecord> {
  const { claim, jobStore, appendEvent, onCorrupt } = params;
  const existingJob = await jobStore.findIdempotent(claim.projectId, claim.idempotencyKey);
  if (existingJob) {
    return reconcileExistingJobForConsumedClaim({
      claim,
      identity,
      existingJob,
      conflictMessage: 'reconciled job identity conflicts with approval_consumed claim',
      appendEvent,
      onCorrupt,
    });
  }
  return appendEvent({
    ...identity,
    state: 'reconciled_aborted',
    reason: 'crashed-before-job-create',
  });
}

async function reconcileAdmittedClaim(
  claim: ApprovalClaimRecord,
  identity: ClaimEventIdentity,
  jobStore: NativeJobStore,
  appendEvent: AppendClaimEventFn,
): Promise<ApprovalClaimRecord | null> {
  const job = claim.jobId ? await jobStore.get(claim.jobId) : null;
  if (!job || (job.state !== 'unknown-outcome' && job.state !== 'reconciliation-required')) {
    return null;
  }
  return appendEvent({
    ...identity,
    state: 'reconciliation_required',
    jobId: job.jobId,
    reason: 'job-requires-reconciliation',
  });
}

async function reconcileAmbiguousDispatchedClaim(
  claim: ApprovalClaimRecord,
  identity: ClaimEventIdentity,
  jobStore: NativeJobStore,
  appendEvent: AppendClaimEventFn,
): Promise<ApprovalClaimRecord> {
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

export async function reconcileSingleClaim(
  params: ReconcileSingleClaimParams,
): Promise<ApprovalClaimRecord | null> {
  const { claim, approvalStorePath, jobStore, appendEvent } = params;
  const identity = buildClaimEventIdentity(claim);

  if (approvalStorePath && claim.approvalStorePath && claim.approvalStorePath !== approvalStorePath) {
    return reconcileRestoreResetMismatch(claim, identity, appendEvent);
  }
  if (claim.state === 'claim_pending') {
    return reconcilePendingClaim(params, identity);
  }
  if (claim.state === 'approval_consumed') {
    return reconcileConsumedClaim(params, identity);
  }
  if (claim.state === 'job_admitted') {
    return reconcileAdmittedClaim(claim, identity, jobStore, appendEvent);
  }
  if (claim.state === 'dispatched' || claim.state === 'unknown_outcome') {
    return reconcileAmbiguousDispatchedClaim(claim, identity, jobStore, appendEvent);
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
  await jobStore.syncTail();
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
  await jobStore.syncTail();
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

async function finalizeReconcilingJob(
  jobStore: NativeJobStore,
  jobId: string | undefined,
  nextState: 'succeeded' | 'failed',
  details: { resultArtifactIds?: string[]; failureCode?: string },
): Promise<void> {
  if (!jobId) return;
  await jobStore.syncTail();
  const job = await jobStore.get(jobId);
  if (job && (job.state === 'reconciliation-required' || job.state === 'unknown-outcome')) {
    await jobStore.transition(job.jobId, nextState, details);
  }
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
  const jobField = claim.jobId ? { jobId: claim.jobId } : {};

  if (resolution.outcome === 'completed') {
    if (resolution.hostObservationTrust !== 'authenticated-worker-verified' ||
        resolution.authenticatedWorkerVerified !== true) {
      throw new ApprovalAdmissionError(
        'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
        409,
        'UNAUTHENTICATED_HOST_CLAIM_REFUSED',
      );
    }
    await finalizeReconcilingJob(jobStore, claim.jobId, 'succeeded', {
      ...(resolution.resultArtifactIds ? { resultArtifactIds: resolution.resultArtifactIds } : {}),
    });
    return appendEvent({
      ...identity,
      state: 'reconciled_completed',
      ...jobField,
      ...(resolution.reason ? { reason: resolution.reason } : {}),
    });
  }

  await finalizeReconcilingJob(jobStore, claim.jobId, 'failed', {
    failureCode: resolution.reason,
  });
  return appendEvent({
    ...identity,
    state: 'reconciled_aborted',
    ...jobField,
    reason: resolution.reason,
  });
}
