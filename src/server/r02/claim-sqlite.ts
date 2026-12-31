import { randomUUID } from 'node:crypto';
import {
  APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
  NATIVE_AUTHORITY_CONTRACT_ID,
  NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  buildAdmissionBindingDigestPayload,
  isAllowedNativeJobTransition,
  isValidNativeProducerAuthority,
  NativeJobRecordSchema,
  type NativeJobRecord,
} from '../../../packages/contracts/src/index.ts';
import type { ApprovalRecord, ApprovalScope, LocalApprovalStore } from '../approval-store.ts';
import { IdempotencyConflictError, type NativeJobStore } from '../native-job-store.ts';
import type { UnifiedSqliteLedger } from '../sqlite-ledger.ts';
import type {
  AdmissionFaultPoint,
  AdmitApprovedNativeOperationInput,
  AdmitApprovedNativeOperationResult,
} from '../approval-claim-journal.ts';
import {
  ApprovalAdmissionError,
  cloneClaim,
  sha256Utf8NfcJson,
  type ApprovalClaimEvent,
  type ApprovalClaimRecord,
} from './claim-journal-codec.ts';
import type { ClaimReconciliationResolution } from './claim-transitions.ts';

export type ClaimEventIdentity = Omit<
  ApprovalClaimEvent,
  'schemaVersion' | 'sequence' | 'eventId' | 'occurredAt' | 'previousDigest' | 'digest' | 'state'
>;

export interface SqliteAdmissionParams {
  readonly ledger: UnifiedSqliteLedger;
  readonly now: () => number;
  readonly approvalStorePath?: string;
  readonly approvalStore: LocalApprovalStore;
  readonly jobStore: NativeJobStore;
  readonly projectId: string;
  readonly idempotencyKey: string;
  readonly approvalId: string;
  readonly actorId: string;
  readonly mode: 'mutate' | 'inspect' | 'compose-idml';
  readonly documentId: string;
  readonly sourceArtifactId: string;
  readonly sourceSha256: string;
  readonly documentFingerprint: string;
  readonly planId: string;
  readonly planVersion: number;
  readonly capabilities: string[];
  readonly operationDigest: string;
  readonly resolvedTargetDigest: string;
  readonly requestDigest: string;
  readonly expectedBindingDigest?: unknown;
  readonly nativePublish?: boolean;
  readonly nativePublishScope?: AdmitApprovedNativeOperationInput['nativePublishScope'];
  readonly fault?: (point: AdmissionFaultPoint) => void | Promise<void>;
}

export interface SqliteReconcileClaimsContext {
  readonly ledger: UnifiedSqliteLedger;
  readonly now: () => number;
  readonly approvalStorePath?: string;
  readonly corrupt: (reason: string) => Error;
}

export interface SqliteDispatchContext {
  readonly ledger: UnifiedSqliteLedger;
  readonly claimId: string;
  readonly now: () => number;
}

export interface SqliteUnknownOutcomeContext {
  readonly ledger: UnifiedSqliteLedger;
  readonly claimId: string;
  readonly reason: string;
  readonly now: () => number;
}

export interface SqliteOutcomeResolutionContext {
  readonly ledger: UnifiedSqliteLedger;
  readonly claimId: string;
  readonly resolution: ClaimReconciliationResolution;
  readonly now: () => number;
}

interface PreparedSqliteAdmission {
  readonly kind: 'proceed';
  readonly bindingDigest: string;
  readonly expiresAt: string;
  readonly claimIdentity: ClaimEventIdentity;
  readonly expectedScope: ApprovalScope;
}

type SqliteAdmissionDecision =
  | { readonly kind: 'early-return'; readonly result: AdmitApprovedNativeOperationResult }
  | PreparedSqliteAdmission;

function buildClaimEventIdentity(claim: ApprovalClaimRecord): ClaimEventIdentity {
  return {
    claimId: claim.claimId,
    approvalId: claim.approvalId,
    actorId: claim.actorId,
    projectId: claim.projectId,
    idempotencyKey: claim.idempotencyKey,
    requestDigest: claim.requestDigest,
    ...(claim.mode !== undefined ? { mode: claim.mode } : {}),
    ...(claim.nativeAuthorityVersion !== undefined ? { nativeAuthorityVersion: claim.nativeAuthorityVersion } : {}),
    bindingDigest: claim.bindingDigest,
    operationDigest: claim.operationDigest,
    resolvedTargetDigest: claim.resolvedTargetDigest,
    sourceArtifactId: claim.sourceArtifactId,
    expiresAt: claim.expiresAt,
    ...(claim.approvalStorePath ? { approvalStorePath: claim.approvalStorePath } : {}),
  };
}

function isJobReconciliationState(state: NativeJobRecord['state']): boolean {
  return state === 'unknown-outcome' || state === 'reconciliation-required';
}

function recoverJobToReconciliationRequired(ctx: {
  readonly ledger: UnifiedSqliteLedger;
  readonly job: NativeJobRecord;
  readonly nowIso: string;
}): void {
  const { ledger, job, nowIso } = ctx;
  if (job.state === 'running') {
    const unknownJob = NativeJobRecordSchema.parse({
      ...job,
      state: 'unknown-outcome',
      jobVersion: job.jobVersion + 1,
      updatedAt: nowIso,
    });
    ledger.appendJobEventInTx('job-recovered', unknownJob);
    const reconJob = NativeJobRecordSchema.parse({
      ...unknownJob,
      state: 'reconciliation-required',
      jobVersion: unknownJob.jobVersion + 1,
      updatedAt: nowIso,
    });
    ledger.appendJobEventInTx('job-recovered', reconJob);
    return;
  }
  if (job.state === 'unknown-outcome') {
    const reconJob = NativeJobRecordSchema.parse({
      ...job,
      state: 'reconciliation-required',
      jobVersion: job.jobVersion + 1,
      updatedAt: nowIso,
    });
    ledger.appendJobEventInTx('job-recovered', reconJob);
  }
}

export function markDispatchedInSqlite(ctx: SqliteDispatchContext): ApprovalClaimRecord {
  const { ledger, claimId, now } = ctx;
  return ledger.transaction(() => {
    const claim = ledger.getClaim(claimId);
    if (!claim || !claim.jobId) {
      throw new ApprovalAdmissionError('ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED', 409, 'INVALID_CLAIM_DISPATCH_STATE');
    }
    if (claim.state !== 'job_admitted') {
      throw new ApprovalAdmissionError('ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED', 409, 'INVALID_CLAIM_DISPATCH_STATE');
    }
    const job = ledger.getJob(claim.jobId);
    if (!job || job.state !== 'queued') {
      throw new ApprovalAdmissionError('ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED', 409, 'JOB_NOT_QUEUED_FOR_DISPATCH');
    }
    const nowIso = new Date(now()).toISOString();
    const runningJob = NativeJobRecordSchema.parse({
      ...job,
      state: 'running',
      jobVersion: job.jobVersion + 1,
      updatedAt: nowIso,
    });
    ledger.appendJobEventInTx('job-transitioned', runningJob);
    return ledger.appendClaimEventInTx(
      { ...buildClaimEventIdentity(claim), state: 'dispatched', jobId: claim.jobId },
      nowIso,
    );
  });
}

export function markUnknownOutcomeInSqlite(ctx: SqliteUnknownOutcomeContext): ApprovalClaimRecord {
  const { ledger, claimId, reason, now } = ctx;
  return ledger.transaction(() => {
    const claim = ledger.getClaim(claimId);
    if (!claim || !claim.jobId) {
      throw new ApprovalAdmissionError('ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED', 409, 'INVALID_CLAIM_UNKNOWN_OUTCOME_STATE');
    }
    if (claim.state !== 'dispatched') {
      throw new ApprovalAdmissionError('ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED', 409, 'INVALID_CLAIM_UNKNOWN_OUTCOME_STATE');
    }
    const nowIso = new Date(now()).toISOString();
    const job = ledger.getJob(claim.jobId);
    if (job) {
      recoverJobToReconciliationRequired({ ledger, job, nowIso });
    }
    const identity = buildClaimEventIdentity(claim);
    ledger.appendClaimEventInTx({ ...identity, state: 'unknown_outcome', jobId: claim.jobId, reason }, nowIso);
    return ledger.appendClaimEventInTx({ ...identity, state: 'reconciliation_required', jobId: claim.jobId, reason }, nowIso);
  });
}

function assertAuthenticatedCompletedResolution(resolution: ClaimReconciliationResolution): void {
  if (resolution.outcome !== 'completed') return;
  if (resolution.hostObservationTrust !== 'authenticated-worker-verified') {
    throw new ApprovalAdmissionError('ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED', 409, 'UNAUTHENTICATED_HOST_CLAIM_REFUSED');
  }
  if (resolution.authenticatedWorkerVerified !== true) {
    throw new ApprovalAdmissionError('ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED', 409, 'UNAUTHENTICATED_HOST_CLAIM_REFUSED');
  }
}

function buildReconciledJobUpdate(ctx: {
  readonly job: NativeJobRecord;
  readonly resolution: ClaimReconciliationResolution;
  readonly targetState: 'succeeded' | 'failed';
  readonly nowIso: string;
}): NativeJobRecord {
  const { job, resolution, targetState, nowIso } = ctx;
  const extraFields =
    resolution.outcome === 'completed'
      ? (resolution.resultArtifactIds ? { resultArtifactIds: resolution.resultArtifactIds } : {})
      : { failureCode: resolution.reason };
  return NativeJobRecordSchema.parse({
    ...job,
    ...extraFields,
    state: targetState,
    jobVersion: job.jobVersion + 1,
    updatedAt: nowIso,
  });
}

function transitionJobForReconciledOutcome(ctx: {
  readonly ledger: UnifiedSqliteLedger;
  readonly claim: ApprovalClaimRecord;
  readonly resolution: ClaimReconciliationResolution;
  readonly nowIso: string;
}): void {
  const { ledger, claim, resolution, nowIso } = ctx;
  if (!claim.jobId) return;
  const job = ledger.getJob(claim.jobId);
  if (!job || !isJobReconciliationState(job.state)) return;
  const targetState = resolution.outcome === 'completed' ? 'succeeded' : 'failed';
  if (!isAllowedNativeJobTransition(job.state, targetState)) return;
  const updatedJob = buildReconciledJobUpdate({ job, resolution, targetState, nowIso });
  ledger.appendJobEventInTx('job-transitioned', updatedJob);
}

export function reconcileClaimOutcomeInSqlite(ctx: SqliteOutcomeResolutionContext): ApprovalClaimRecord {
  const { ledger, claimId, resolution, now } = ctx;
  return ledger.transaction(() => {
    const claim = ledger.getClaim(claimId);
    if (!claim || claim.state !== 'reconciliation_required') {
      throw new ApprovalAdmissionError('ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED', 409, 'CLAIM_NOT_IN_RECONCILIATION_REQUIRED');
    }
    assertAuthenticatedCompletedResolution(resolution);
    const nowIso = new Date(now()).toISOString();
    transitionJobForReconciledOutcome({ ledger, claim, resolution, nowIso });
    const nextState = resolution.outcome === 'completed' ? 'reconciled_completed' : 'reconciled_aborted';
    return ledger.appendClaimEventInTx(
      {
        ...buildClaimEventIdentity(claim),
        state: nextState,
        ...(claim.jobId ? { jobId: claim.jobId } : {}),
        ...(resolution.reason ? { reason: resolution.reason } : {}),
      },
      nowIso,
    );
  });
}

function isRestoredStoreMismatch(ctx: {
  readonly approvalStorePath?: string;
  readonly claim: ApprovalClaimRecord;
}): boolean {
  if (!ctx.approvalStorePath || !ctx.claim.approvalStorePath) return false;
  return ctx.claim.approvalStorePath !== ctx.approvalStorePath;
}

function reconcileRestoredStoreMismatch(ctx: {
  readonly ledger: UnifiedSqliteLedger;
  readonly claim: ApprovalClaimRecord;
  readonly nowIso: string;
}): ApprovalClaimRecord | null {
  const { ledger, claim, nowIso } = ctx;
  if (claim.state === 'claim_pending') {
    return ledger.appendClaimEventInTx(
      { ...buildClaimEventIdentity(claim), state: 'rejected_before_consume', reason: 'RESTORE_AUTHORIZATION_RESET_REQUIRED' },
      nowIso,
    );
  }
  if (claim.state === 'approval_consumed' || claim.state === 'job_admitted') {
    return ledger.appendClaimEventInTx(
      {
        ...buildClaimEventIdentity(claim),
        state: 'reconciled_aborted',
        ...(claim.jobId ? { jobId: claim.jobId } : {}),
        reason: 'RESTORE_AUTHORIZATION_RESET_REQUIRED',
      },
      nowIso,
    );
  }
  return null;
}

function reconcileConsumedClaimWithJob(ctx: {
  readonly ledger: UnifiedSqliteLedger;
  readonly claim: ApprovalClaimRecord;
  readonly existingJob: NativeJobRecord | null;
  readonly nowIso: string;
  readonly abortReason: string;
  readonly conflictMessage: string;
  readonly corrupt: (reason: string) => Error;
}): ApprovalClaimRecord {
  const { ledger, claim, existingJob, nowIso, abortReason, conflictMessage, corrupt } = ctx;
  const identity = buildClaimEventIdentity(claim);
  if (!existingJob) {
    return ledger.appendClaimEventInTx({ ...identity, state: 'reconciled_aborted', reason: abortReason }, nowIso);
  }
  if (existingJob.requestDigest !== claim.requestDigest || existingJob.approvalId !== claim.approvalId) {
    throw corrupt(conflictMessage);
  }
  const admitted = ledger.appendClaimEventInTx({ ...identity, state: 'job_admitted', jobId: existingJob.jobId }, nowIso);
  if (!isJobReconciliationState(existingJob.state)) {
    return admitted;
  }
  return ledger.appendClaimEventInTx(
    { ...identity, state: 'reconciliation_required', jobId: existingJob.jobId, reason: 'job-requires-reconciliation' },
    nowIso,
  );
}

function reconcilePendingClaimInSqlite(ctx: {
  readonly ledger: UnifiedSqliteLedger;
  readonly claim: ApprovalClaimRecord;
  readonly nowIso: string;
  readonly corrupt: (reason: string) => Error;
}): ApprovalClaimRecord {
  const { ledger, claim, nowIso, corrupt } = ctx;
  const approval = ledger.getApproval(claim.approvalId);
  if (!approval?.consumedAt) {
    return ledger.appendClaimEventInTx(
      { ...buildClaimEventIdentity(claim), state: 'rejected_before_consume', reason: 'crash-before-approval-consume' },
      nowIso,
    );
  }
  ledger.appendClaimEventInTx({ ...buildClaimEventIdentity(claim), state: 'approval_consumed' }, nowIso);
  const existingJob = ledger.findJobByIdempotency({ projectId: claim.projectId, idempotencyKey: claim.idempotencyKey });
  return reconcileConsumedClaimWithJob({
    ledger,
    claim,
    existingJob,
    nowIso,
    abortReason: 'crashed-after-consume-before-job-create',
    conflictMessage: 'reconciled job identity conflicts with consumed approval claim',
    corrupt,
  });
}

function reconcileDispatchedClaimInSqlite(ctx: {
  readonly ledger: UnifiedSqliteLedger;
  readonly claim: ApprovalClaimRecord;
  readonly nowIso: string;
}): ApprovalClaimRecord {
  const { ledger, claim, nowIso } = ctx;
  const job = claim.jobId ? ledger.getJob(claim.jobId) : null;
  if (job) {
    recoverJobToReconciliationRequired({ ledger, job, nowIso });
  }
  return ledger.appendClaimEventInTx(
    {
      ...buildClaimEventIdentity(claim),
      state: 'reconciliation_required',
      ...(claim.jobId ? { jobId: claim.jobId } : {}),
      reason: 'ambiguous-dispatch-outcome',
    },
    nowIso,
  );
}

function reconcileJobAdmittedInSqlite(ctx: {
  readonly ledger: UnifiedSqliteLedger;
  readonly claim: ApprovalClaimRecord;
  readonly nowIso: string;
}): ApprovalClaimRecord | null {
  const { ledger, claim, nowIso } = ctx;
  const job = claim.jobId ? ledger.getJob(claim.jobId) : null;
  if (!job || !isJobReconciliationState(job.state)) return null;
  return ledger.appendClaimEventInTx(
    { ...buildClaimEventIdentity(claim), state: 'reconciliation_required', jobId: job.jobId, reason: 'job-requires-reconciliation' },
    nowIso,
  );
}

function reconcileSingleClaimRowInSqlite(ctx: {
  readonly ledger: UnifiedSqliteLedger;
  readonly claim: ApprovalClaimRecord;
  readonly nowIso: string;
  readonly approvalStorePath?: string;
  readonly corrupt: (reason: string) => Error;
}): ApprovalClaimRecord | null {
  const { ledger, claim, nowIso, approvalStorePath, corrupt } = ctx;
  if (isRestoredStoreMismatch({ approvalStorePath, claim })) {
    return reconcileRestoredStoreMismatch({ ledger, claim, nowIso });
  }
  switch (claim.state) {
    case 'claim_pending':
      return reconcilePendingClaimInSqlite({ ledger, claim, nowIso, corrupt });
    case 'approval_consumed':
      return reconcileConsumedClaimWithJob({
        ledger,
        claim,
        existingJob: ledger.findJobByIdempotency({ projectId: claim.projectId, idempotencyKey: claim.idempotencyKey }),
        nowIso,
        abortReason: 'crashed-before-job-create',
        conflictMessage: 'reconciled job identity conflicts with approval_consumed claim',
        corrupt,
      });
    case 'job_admitted':
      return reconcileJobAdmittedInSqlite({ ledger, claim, nowIso });
    case 'dispatched':
    case 'unknown_outcome':
      return reconcileDispatchedClaimInSqlite({ ledger, claim, nowIso });
    default:
      return null;
  }
}

export function reconcileApprovalClaimsInSqlite(ctx: SqliteReconcileClaimsContext): ApprovalClaimRecord[] {
  const { ledger, now, approvalStorePath, corrupt } = ctx;
  return ledger.transaction(() => {
    const reconciled: ApprovalClaimRecord[] = [];
    for (const claim of ledger.listClaims()) {
      const nowIso = new Date(now()).toISOString();
      const updated = reconcileSingleClaimRowInSqlite({ ledger, claim, nowIso, approvalStorePath, corrupt });
      if (updated) reconciled.push(updated);
    }
    return reconciled;
  });
}

function buildDigestsSummary(claim: {
  readonly operationDigest: string;
  readonly resolvedTargetDigest: string;
  readonly requestDigest: string;
  readonly bindingDigest: string;
}) {
  return {
    schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
    operationDigest: claim.operationDigest,
    resolvedTargetDigest: claim.resolvedTargetDigest,
    requestDigest: claim.requestDigest,
    bindingDigest: claim.bindingDigest,
  };
}

function assertExistingClaimMatchesRequest(ctx: {
  readonly existingClaim: ApprovalClaimRecord;
  readonly params: SqliteAdmissionParams;
}): void {
  const { existingClaim, params } = ctx;
  if (isRestoredStoreMismatch({ approvalStorePath: params.approvalStorePath, claim: existingClaim })) {
    throw new ApprovalAdmissionError('RESTORE_AUTHORIZATION_RESET_REQUIRED', 409, 'RESTORE_AUTHORIZATION_RESET_REQUIRED');
  }
  if (existingClaim.actorId !== params.actorId) {
    throw new ApprovalAdmissionError('ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', 403, 'APPROVAL_ACTOR_MISMATCH');
  }
  if (existingClaim.requestDigest !== params.requestDigest) {
    throw new IdempotencyConflictError();
  }
  if (params.expectedBindingDigest !== undefined && params.expectedBindingDigest !== existingClaim.bindingDigest) {
    throw new ApprovalAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', 422, 'BINDING_DIGEST_MISMATCH');
  }
}

function assertExistingClaimStateAdmissible(existingClaim: ApprovalClaimRecord): void {
  if (existingClaim.state === 'unknown_outcome' || existingClaim.state === 'reconciliation_required') {
    throw new ApprovalAdmissionError('ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED', 409, 'RECONCILIATION_REQUIRED');
  }
  if (existingClaim.state === 'rejected_before_consume') {
    throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 409, 'CLAIM_REJECTED_BEFORE_CONSUME');
  }
  if (existingClaim.state === 'claim_pending' || existingClaim.state === 'approval_consumed') {
    throw new ApprovalAdmissionError('ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED', 409, 'CLAIM_REQUIRES_RECONCILIATION');
  }
}

function resolveExistingClaimSqlite(ctx: {
  readonly existingClaim: ApprovalClaimRecord;
  readonly params: SqliteAdmissionParams;
}): AdmitApprovedNativeOperationResult {
  const { existingClaim, params } = ctx;
  assertExistingClaimMatchesRequest({ existingClaim, params });
  if (existingClaim.state === 'reconciled_aborted') {
    return { outcome: 'reconciled-aborted', claim: cloneClaim(existingClaim), digests: buildDigestsSummary(existingClaim) };
  }
  assertExistingClaimStateAdmissible(existingClaim);
  const existingJob = existingClaim.jobId ? params.ledger.getJob(existingClaim.jobId) : null;
  if (!existingJob) {
    throw new ApprovalAdmissionError('ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED', 409, 'ADMITTED_JOB_MISSING_RECONCILIATION_REQUIRED');
  }
  if (isJobReconciliationState(existingJob.state)) {
    throw new ApprovalAdmissionError('ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED', 409, 'RECONCILIATION_REQUIRED');
  }
  return {
    outcome: 'existing-job',
    job: structuredClone(existingJob),
    claim: cloneClaim(existingClaim),
    digests: buildDigestsSummary(existingClaim),
  };
}

function assertExistingIdempotentJobHealthy(params: SqliteAdmissionParams): void {
  const existingJob = params.ledger.findJobByIdempotency({ projectId: params.projectId, idempotencyKey: params.idempotencyKey });
  if (!existingJob) return;
  if (existingJob.requestDigest !== params.requestDigest) {
    throw new IdempotencyConflictError();
  }
  if (isJobReconciliationState(existingJob.state)) {
    throw new ApprovalAdmissionError('ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED', 409, 'RECONCILIATION_REQUIRED');
  }
}

function loadActiveApprovalRecord(params: SqliteAdmissionParams): ApprovalRecord {
  const approvalRecord = params.ledger.getApproval(params.approvalId);
  if (!approvalRecord) {
    throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_NOT_FOUND');
  }
  if (approvalRecord.actorId !== params.actorId) {
    throw new ApprovalAdmissionError('ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', 403, 'APPROVAL_ACTOR_MISMATCH');
  }
  if (approvalRecord.revokedAt !== null) {
    throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_REVOKED');
  }
  if (approvalRecord.consumedAt !== null || params.ledger.findConsumedClaimByApproval(params.approvalId)) {
    throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_ALREADY_CONSUMED');
  }
  if (Date.parse(approvalRecord.expiresAt) <= params.now()) {
    throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_EXPIRED');
  }
  return approvalRecord;
}

function assertApprovalSourceIdentityMatches(ctx: {
  readonly scope: ApprovalScope;
  readonly params: SqliteAdmissionParams;
}): void {
  const { scope, params } = ctx;
  const pairs: ReadonlyArray<readonly [unknown, unknown]> = [
    [scope.projectId, params.projectId],
    [scope.documentId, params.documentId],
    [scope.sourceSha256, params.sourceSha256],
    [scope.documentFingerprint, params.documentFingerprint],
    [scope.planId, params.planId],
    [scope.planVersion, params.planVersion],
    [scope.sourceArtifactId, params.sourceArtifactId],
  ];
  for (const [actual, expected] of pairs) {
    if (actual !== expected) {
      throw new ApprovalAdmissionError('ERR_STALE_SOURCE_OR_PLAN_IDENTITY', 409, 'APPROVAL_SOURCE_OR_PLAN_SCOPE_MISMATCH');
    }
  }
}

function assertApprovalOperationScopeMatches(ctx: {
  readonly scope: ApprovalScope;
  readonly params: SqliteAdmissionParams;
}): void {
  const { scope, params } = ctx;
  if (scope.operationDigest !== params.operationDigest || scope.resolvedTargetDigest !== params.resolvedTargetDigest) {
    throw new ApprovalAdmissionError('ERR_TARGET_BINDING_OR_RESOLUTION_FAILED', 422, 'APPROVAL_TARGET_OR_OPERATION_SCOPE_MISMATCH');
  }
  if (scope.capabilities.length !== params.capabilities.length) {
    throw new ApprovalAdmissionError('ERR_TARGET_BINDING_OR_RESOLUTION_FAILED', 422, 'APPROVAL_TARGET_OR_OPERATION_SCOPE_MISMATCH');
  }
  if (scope.capabilities.some((cap, idx) => cap !== params.capabilities[idx])) {
    throw new ApprovalAdmissionError('ERR_TARGET_BINDING_OR_RESOLUTION_FAILED', 422, 'APPROVAL_TARGET_OR_OPERATION_SCOPE_MISMATCH');
  }
}

function hasValidV2NativeContract(nativeScope: NonNullable<SqliteAdmissionParams['nativePublishScope']>): boolean {
  if (nativeScope.producer === undefined) return true;
  const contract = nativeScope.nativeAuthorityContract;
  if (!contract) return false;
  if (contract.contractId !== NATIVE_AUTHORITY_CONTRACT_ID) return false;
  if (contract.contractVersion !== 2) return false;
  return contract.schemaFingerprint === NATIVE_AUTHORITY_SCHEMA_FINGERPRINT;
}

function assertNativeScopeFieldPairsMatch(ctx: {
  readonly scope: ApprovalScope;
  readonly nativeScope: NonNullable<SqliteAdmissionParams['nativePublishScope']>;
}): void {
  const { scope, nativeScope } = ctx;
  const pairs: ReadonlyArray<readonly [unknown, unknown]> = [
    [scope.nativeCompositionId, nativeScope.compositionId],
    [scope.nativeSourceDocxSha256, nativeScope.sourceDocxSha256],
    [scope.nativeComposedIdmlSha256, nativeScope.composedIdmlSha256],
    [scope.nativeRunId, nativeScope.runId],
    [scope.nativePdfExportPreset, nativeScope.pdfExportPreset],
    [scope.nativeProducerBindingSha256 ?? null, nativeScope.producerBindingSha256 ?? null],
  ];
  for (const [actual, expected] of pairs) {
    if (actual !== expected) {
      throw new ApprovalAdmissionError('ERR_TARGET_BINDING_OR_RESOLUTION_FAILED', 422, 'NATIVE_PUBLISH_SCOPE_MISMATCH');
    }
  }
}

function assertNativePublishScopeMatches(ctx: {
  readonly scope: ApprovalScope;
  readonly params: SqliteAdmissionParams;
}): void {
  const { scope, params } = ctx;
  if (params.nativePublish !== true) return;
  const nativeScope = params.nativePublishScope;
  if (!nativeScope || scope.nativePublish !== true) {
    throw new ApprovalAdmissionError('ERR_TARGET_BINDING_OR_RESOLUTION_FAILED', 422, 'NATIVE_PUBLISH_SCOPE_MISMATCH');
  }
  assertNativeScopeFieldPairsMatch({ scope, nativeScope });
  const producerOk = isValidNativeProducerAuthority({
    contract: nativeScope.nativeAuthorityContract,
    producer: nativeScope.producer,
    producerBindingSha256: nativeScope.producerBindingSha256,
    allowLegacyV1: true,
  });
  if (!producerOk || !hasValidV2NativeContract(nativeScope)) {
    throw new ApprovalAdmissionError('ERR_TARGET_BINDING_OR_RESOLUTION_FAILED', 422, 'NATIVE_PUBLISH_SCOPE_MISMATCH');
  }
}

function buildExpectedApprovalScope(params: SqliteAdmissionParams): ApprovalScope {
  const nativeScope = params.nativePublish === true ? params.nativePublishScope : undefined;
  return {
    projectId: params.projectId,
    documentId: params.documentId,
    sourceSha256: params.sourceSha256,
    documentFingerprint: params.documentFingerprint,
    operationDigest: params.operationDigest,
    planId: params.planId,
    planVersion: params.planVersion,
    capabilities: [...params.capabilities],
    sourceArtifactId: params.sourceArtifactId,
    resolvedTargetDigest: params.resolvedTargetDigest,
    ...(nativeScope ? {
      nativePublish: true,
      nativeCompositionId: nativeScope.compositionId,
      nativeSourceDocxSha256: nativeScope.sourceDocxSha256,
      nativeComposedIdmlSha256: nativeScope.composedIdmlSha256,
      ...(nativeScope.producerBindingSha256 ? { nativeProducerBindingSha256: nativeScope.producerBindingSha256 } : {}),
      nativeRunId: nativeScope.runId,
      nativePdfExportPreset: nativeScope.pdfExportPreset,
    } : {}),
  };
}

function buildPreparedClaimIdentity(ctx: {
  readonly params: SqliteAdmissionParams;
  readonly bindingDigest: string;
  readonly expiresAt: string;
}): ClaimEventIdentity {
  const { params, bindingDigest, expiresAt } = ctx;
  const nativeVersion = params.nativePublishScope?.nativeAuthorityContract?.contractVersion === 2 ? (2 as const) : (1 as const);
  return {
    claimId: `claim_${randomUUID()}`,
    approvalId: params.approvalId,
    actorId: params.actorId,
    projectId: params.projectId,
    idempotencyKey: params.idempotencyKey,
    requestDigest: params.requestDigest,
    mode: params.mode,
    ...(params.nativePublish === true ? { nativeAuthorityVersion: nativeVersion } : {}),
    bindingDigest,
    operationDigest: params.operationDigest,
    resolvedTargetDigest: params.resolvedTargetDigest,
    sourceArtifactId: params.sourceArtifactId,
    expiresAt,
    ...(params.approvalStorePath ? { approvalStorePath: params.approvalStorePath } : {}),
  };
}

function validateAndPrepareSqliteAdmission(params: SqliteAdmissionParams): SqliteAdmissionDecision {
  const existingClaim = params.ledger.findClaimByIdempotency({ projectId: params.projectId, idempotencyKey: params.idempotencyKey });
  if (existingClaim) {
    return { kind: 'early-return', result: resolveExistingClaimSqlite({ existingClaim, params }) };
  }
  assertExistingIdempotentJobHealthy(params);
  const approvalRecord = loadActiveApprovalRecord(params);
  assertApprovalSourceIdentityMatches({ scope: approvalRecord.scope, params });
  assertApprovalOperationScopeMatches({ scope: approvalRecord.scope, params });
  assertNativePublishScopeMatches({ scope: approvalRecord.scope, params });

  const bindingDigest = sha256Utf8NfcJson(
    buildAdmissionBindingDigestPayload({
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      approvalId: params.approvalId,
      actorId: params.actorId,
      projectId: params.projectId,
      documentId: params.documentId,
      sourceArtifactId: params.sourceArtifactId,
      sourceSha256: params.sourceSha256,
      documentFingerprint: params.documentFingerprint,
      planId: params.planId,
      planVersion: params.planVersion,
      capabilities: params.capabilities,
      operationDigest: params.operationDigest,
      resolvedTargetDigest: params.resolvedTargetDigest,
      idempotencyKey: params.idempotencyKey,
      requestDigest: params.requestDigest,
      expiresAt: approvalRecord.expiresAt,
    }),
  );
  if (params.expectedBindingDigest !== undefined && params.expectedBindingDigest !== bindingDigest) {
    throw new ApprovalAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', 422, 'BINDING_DIGEST_MISMATCH');
  }
  return {
    kind: 'proceed',
    bindingDigest,
    expiresAt: approvalRecord.expiresAt,
    claimIdentity: buildPreparedClaimIdentity({ params, bindingDigest, expiresAt: approvalRecord.expiresAt }),
    expectedScope: buildExpectedApprovalScope(params),
  };
}

function buildAdmittedJobRecord(ctx: {
  readonly params: SqliteAdmissionParams;
  readonly nowIso: string;
}): NativeJobRecord {
  const { params, nowIso } = ctx;
  return NativeJobRecordSchema.parse({
    schemaVersion: 1,
    jobId: randomUUID(),
    projectId: params.projectId,
    idempotencyKey: params.idempotencyKey,
    requestDigest: params.requestDigest,
    mode: params.mode,
    documentId: params.documentId,
    sourceArtifactId: params.sourceArtifactId,
    sourceSha256: params.sourceSha256,
    issuePlanId: params.planId,
    issuePlanVersion: params.planVersion,
    operationDigest: params.operationDigest,
    approvalId: params.approvalId,
    state: 'queued',
    jobVersion: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
}

function executeAtomicSqliteAdmission(params: SqliteAdmissionParams): AdmitApprovedNativeOperationResult {
  const { ledger, now } = params;
  return ledger.transaction(() => {
    const decision = validateAndPrepareSqliteAdmission(params);
    if (decision.kind === 'early-return') return decision.result;
    const { bindingDigest, claimIdentity } = decision;
    const nowIso = new Date(now()).toISOString();

    ledger.appendClaimEventInTx({ ...claimIdentity, state: 'claim_pending' }, nowIso);
    if (!ledger.markApprovalConsumed({ approvalId: params.approvalId, at: nowIso })) {
      throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_ALREADY_CONSUMED');
    }
    ledger.appendClaimEventInTx({ ...claimIdentity, state: 'approval_consumed' }, nowIso);

    const job = buildAdmittedJobRecord({ params, nowIso });
    ledger.appendJobEventInTx('job-created', job);
    const admittedClaim = ledger.appendClaimEventInTx({ ...claimIdentity, state: 'job_admitted', jobId: job.jobId }, nowIso);

    return {
      outcome: 'admitted',
      job: structuredClone(job),
      claim: cloneClaim(admittedClaim),
      digests: buildDigestsSummary({ ...params, bindingDigest }),
    };
  });
}

function mapConsumeFailureToAdmissionError(error: unknown): ApprovalAdmissionError {
  const message = error instanceof Error ? error.message : 'APPROVAL_CONSUME_FAILED';
  if (message.includes('APPROVAL_ACTOR_MISMATCH')) {
    return new ApprovalAdmissionError('ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', 403, message);
  }
  if (message.includes('APPROVAL_SCOPE_MISMATCH')) {
    return new ApprovalAdmissionError('ERR_TARGET_BINDING_OR_RESOLUTION_FAILED', 422, message);
  }
  return new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, message);
}

async function consumeApprovalOrRejectClaim(ctx: {
  readonly params: SqliteAdmissionParams;
  readonly claimIdentity: ClaimEventIdentity;
  readonly expectedScope: ApprovalScope;
}): Promise<void> {
  const { params, claimIdentity, expectedScope } = ctx;
  try {
    await params.approvalStore.consume(params.approvalId, expectedScope, params.actorId);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'APPROVAL_CONSUME_FAILED';
    try {
      params.ledger.transaction(() => {
        params.ledger.appendClaimEventInTx(
          { ...claimIdentity, state: 'rejected_before_consume', reason: message },
          new Date(params.now()).toISOString(),
        );
      });
    } catch {
      // ignore secondary claim rejection write failure
    }
    throw mapConsumeFailureToAdmissionError(error);
  }
}

async function executeFaultedSqliteAdmission(params: SqliteAdmissionParams): Promise<AdmitApprovedNativeOperationResult> {
  const { ledger, now } = params;
  const fault = params.fault!;
  const decision = ledger.readTransaction(() => validateAndPrepareSqliteAdmission(params));
  if (decision.kind === 'early-return') return decision.result;
  const { bindingDigest, claimIdentity, expectedScope } = decision;

  await fault('before-claim-intent');
  ledger.transaction(() => {
    ledger.appendClaimEventInTx({ ...claimIdentity, state: 'claim_pending' }, new Date(now()).toISOString());
  });

  await fault('after-claim-intent-before-consume');
  await consumeApprovalOrRejectClaim({ params, claimIdentity, expectedScope });

  await fault('after-consume-before-claim-consumed');
  ledger.transaction(() => {
    ledger.appendClaimEventInTx({ ...claimIdentity, state: 'approval_consumed' }, new Date(now()).toISOString());
  });

  await fault('after-claim-consumed-before-job-create');
  const job = await params.jobStore.create({
    projectId: params.projectId,
    idempotencyKey: params.idempotencyKey,
    requestDigest: params.requestDigest,
    mode: params.mode,
    documentId: params.documentId,
    sourceArtifactId: params.sourceArtifactId,
    sourceSha256: params.sourceSha256,
    issuePlanId: params.planId,
    issuePlanVersion: params.planVersion,
    operationDigest: params.operationDigest,
    approvalId: params.approvalId,
  });

  await fault('after-job-create-before-job-admitted');
  const admittedClaim = ledger.transaction(() =>
    ledger.appendClaimEventInTx({ ...claimIdentity, state: 'job_admitted', jobId: job.jobId }, new Date(now()).toISOString()),
  );

  await fault('after-job-admitted-before-ack');
  return {
    outcome: 'admitted',
    job,
    claim: cloneClaim(admittedClaim),
    digests: buildDigestsSummary({ ...params, bindingDigest }),
  };
}

export async function executeSqliteAdmissionFlow(params: SqliteAdmissionParams): Promise<AdmitApprovedNativeOperationResult> {
  if (!params.fault) {
    return executeAtomicSqliteAdmission(params);
  }
  return executeFaultedSqliteAdmission(params);
}
