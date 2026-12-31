import {
  IdmlInddLineageRecordSchema,
  type IdmlInddLineageRecord,
  type NativeJobRecord,
} from '../../packages/contracts/src/index.ts';
import {
  evaluateIdmlInddLineage,
  idmlInddLineageApprovalScopeDigest,
  idmlInddLineageScopeDigest,
} from '../../packages/native-bridge/src/idml-indd-lineage.ts';
import type { LocalApprovalStore } from './approval-store.ts';

const WORKER_PHASE_TRANSITIONS: Readonly<
  Record<
    NonNullable<NativeJobRecord['workerSession']>['phase'],
    readonly NonNullable<NativeJobRecord['workerSession']>['phase'][]
  >
> = {
  starting: ['ready', 'dispatched', 'worker-exited-unexpectedly', 'unknown-outcome', 'reconciliation-required'],
  ready: ['dispatched', 'cancellation-requested', 'worker-exited', 'worker-exited-unexpectedly', 'unknown-outcome', 'reconciliation-required'],
  dispatched: ['cancellation-requested', 'termination-acknowledged', 'worker-exited', 'worker-exited-unexpectedly', 'response-received', 'unknown-outcome', 'reconciliation-required'],
  'cancellation-requested': ['termination-acknowledged', 'worker-exited-unexpectedly', 'unknown-outcome', 'reconciliation-required'],
  'termination-acknowledged': ['worker-exited', 'worker-exited-unexpectedly', 'unknown-outcome', 'reconciliation-required'],
  'worker-exited': ['response-received', 'unknown-outcome', 'reconciliation-required'],
  'worker-exited-unexpectedly': ['unknown-outcome', 'reconciliation-required'],
  'response-received': ['worker-exited', 'cancellation-requested', 'unknown-outcome', 'reconciliation-required'],
  'unknown-outcome': ['reconciliation-required'],
  'reconciliation-required': [],
};

const HOST_CHANNEL_PHASE_TRANSITIONS: Readonly<
  Record<
    NonNullable<NativeJobRecord['hostChannelSession']>['phase'],
    readonly NonNullable<NativeJobRecord['hostChannelSession']>['phase'][]
  >
> = {
  'pairing-active': ['request-dispatched', 'revoked', 'expired', 'refused', 'reconciliation-required'],
  'request-dispatched': ['response-received', 'refused', 'unknown-outcome', 'reconciliation-required'],
  'response-received': [],
  revoked: [],
  expired: [],
  refused: [],
  'unknown-outcome': ['reconciliation-required'],
  'reconciliation-required': [],
};

const TERMINATION_ACKNOWLEDGED_PHASES: ReadonlySet<NonNullable<NativeJobRecord['workerSession']>['phase']> = new Set([
  'termination-acknowledged',
  'worker-exited',
  'worker-exited-unexpectedly',
  'unknown-outcome',
  'reconciliation-required',
]);

const WORKER_IMMUTABLE_KEYS = ['sessionId', 'requestDigest', 'nonceDigest', 'deadlineAt'] as const;
const WORKER_MONOTONIC_OPT_KEYS = ['childPid', 'responseDigest'] as const;
const WORKER_MONOTONIC_DEF_KEYS = ['exitCode', 'exitSignal'] as const;
const HOST_CHANNEL_IMMUTABLE_KEYS = [
  'sessionId', 'requestId', 'credentialDigest', 'nonceDigest', 'targetScopeDigest',
  'activationScopeDigest', 'expectedHostVersion', 'expectedUxpVersion', 'pluginSha256', 'issuedAt', 'expiresAt',
] as const;

export async function verifyNewJobLineageRecord(params: {
  current: NativeJobRecord | undefined;
  lineageInput: IdmlInddLineageRecord;
  currentPlan: { issuePlanId: string; issuePlanVersion: number; issuePlanDigest: string };
  nowMs: number;
  approvalStore?: LocalApprovalStore;
}): Promise<IdmlInddLineageRecord> {
  const { current, lineageInput, currentPlan, nowMs, approvalStore } = params;
  if (!current || current.state !== 'succeeded') throw new Error('IDML-to-INDD lineage requires a succeeded native job');
  if (current.idmlInddLineage) throw new Error('IDML-to-INDD lineage is already attached and immutable');
  const lineage = IdmlInddLineageRecordSchema.parse(lineageInput);
  assertLineageMatchesJobAndScope(current, lineage);
  await assertConsumedLineageApproval(current, lineage, approvalStore);
  const validation = evaluateIdmlInddLineage(lineage, {
    now: nowMs,
    currentIssuePlanId: currentPlan.issuePlanId,
    currentIssuePlanVersion: currentPlan.issuePlanVersion,
    currentIssuePlanDigest: currentPlan.issuePlanDigest,
  });
  if (validation.status !== 'valid-untrusted-lineage') throw new Error(`IDML-to-INDD lineage is invalid: ${validation.reason}`);
  return lineage;
}

function assertLineageMatchesJobAndScope(current: NativeJobRecord, lineage: IdmlInddLineageRecord): void {
  if (!matchesJobLineageIdentity(current, lineage)) {
    throw new Error('IDML-to-INDD lineage does not match immutable job identity or approval');
  }
  const lineageScopeDigest = idmlInddLineageScopeDigest(lineage.scope);
  if (lineage.approval.approvalScopeDigest !== idmlInddLineageApprovalScopeDigest(lineage.approval.scope)) {
    throw new Error('IDML-to-INDD lineage approval scope digest mismatch');
  }
  if (!matchesJobLineageApprovalScope(current, lineage, lineageScopeDigest)) {
    throw new Error('IDML-to-INDD lineage approval scope does not match the immutable job and lineage');
  }
}

async function assertConsumedLineageApproval(
  current: NativeJobRecord,
  lineage: IdmlInddLineageRecord,
  approvalStore?: LocalApprovalStore,
): Promise<void> {
  const verified = approvalStore && current.approvalId && current.operationDigest &&
    await approvalStore.verifyConsumedLineageApproval({
      approvalId: lineage.approval.approvalId,
      actorId: lineage.approval.actorId,
      approvedAt: lineage.approval.approvedAt,
      expiresAt: lineage.approval.expiresAt,
      consumedAt: lineage.approval.consumedAt,
      scope: lineage.approval.scope,
    });
  if (!verified) {
    throw new Error('Persisted consumed lineage approval is missing or does not match the job and lineage scope');
  }
}

function matchesJobLineageIdentity(job: NativeJobRecord, lineage: IdmlInddLineageRecord): boolean {
  return lineage.jobId === job.jobId &&
    lineage.scope.projectId === job.projectId &&
    lineage.scope.sourceArtifactId === job.sourceArtifactId &&
    lineage.scope.sourceSha256 === job.sourceSha256 &&
    lineage.scope.issuePlanId === job.issuePlanId &&
    lineage.scope.issuePlanVersion === job.issuePlanVersion &&
    lineage.scope.operationDigest === job.operationDigest &&
    lineage.approval.approvalId === job.approvalId;
}

function matchesJobLineageApprovalScope(
  job: NativeJobRecord,
  lineage: IdmlInddLineageRecord,
  lineageScopeDigest: string,
): boolean {
  const approvalScope = lineage.approval.scope;
  return approvalScope.projectId === job.projectId &&
    approvalScope.documentId === job.documentId &&
    approvalScope.sourceSha256 === job.sourceSha256 &&
    approvalScope.operationDigest === job.operationDigest &&
    approvalScope.planId === job.issuePlanId &&
    approvalScope.planVersion === job.issuePlanVersion &&
    approvalScope.idmlInddLineageScopeDigest === lineageScopeDigest &&
    lineage.approval.scopeDigest === lineageScopeDigest;
}

export function isValidLineageAttachmentEvent(
  prior: NativeJobRecord,
  lineage: NativeJobRecord['idmlInddLineage'],
): boolean {
  if (prior.state !== 'succeeded' || prior.idmlInddLineage || !lineage) return false;
  if (!matchesJobLineageIdentity(prior, lineage)) return false;
  if (lineage.approval.approvalScopeDigest !== idmlInddLineageApprovalScopeDigest(lineage.approval.scope)) return false;
  return matchesJobLineageApprovalScope(prior, lineage, idmlInddLineageScopeDigest(lineage.scope));
}

export function immutableIdentity(job: NativeJobRecord): string {
  return JSON.stringify({
    projectId: job.projectId,
    idempotencyKey: job.idempotencyKey,
    requestDigest: job.requestDigest,
    mode: job.mode,
    documentId: job.documentId,
    sourceArtifactId: job.sourceArtifactId,
    sourceSha256: job.sourceSha256,
    issuePlanId: job.issuePlanId,
    issuePlanVersion: job.issuePlanVersion,
    operationDigest: job.operationDigest,
    approvalId: job.approvalId,
    createdAt: job.createdAt,
  });
}

function matchesImmutableFields<T extends object>(before: T, after: T, keys: readonly (keyof T)[]): boolean {
  return keys.every((key) => before[key] === after[key]);
}

function isValidWorkerTerminationState(after: NonNullable<NativeJobRecord['workerSession']>): boolean {
  const hasExitEvidence = after.exitCode != null || after.exitSignal !== undefined;
  if (after.phase === 'termination-acknowledged') return after.terminationAcknowledged === true && hasExitEvidence;
  return after.terminationAcknowledged !== true || (hasExitEvidence && TERMINATION_ACKNOWLEDGED_PHASES.has(after.phase));
}

function preservesMonotonicWorkerFields(
  before: NonNullable<NativeJobRecord['workerSession']>,
  after: NonNullable<NativeJobRecord['workerSession']>,
): boolean {
  const optOk = WORKER_MONOTONIC_OPT_KEYS.every((k) => !before[k] || before[k] === after[k]);
  const defOk = WORKER_MONOTONIC_DEF_KEYS.every((k) => before[k] === undefined || before[k] === after[k]);
  const ackOk = before.terminationAcknowledged !== true || after.terminationAcknowledged === true;
  return optOk && defOk && ackOk;
}

export function isValidWorkerSessionUpdate(
  before: NativeJobRecord['workerSession'],
  after: NonNullable<NativeJobRecord['workerSession']>,
): boolean {
  if (after.hostContacted !== false || !isValidWorkerTerminationState(after)) return false;
  if (!before) {
    return after.phase === 'starting' && after.terminationAcknowledged !== true && after.exitCode === undefined && after.responseDigest === undefined;
  }
  return matchesImmutableFields(before, after, WORKER_IMMUTABLE_KEYS) &&
    preservesMonotonicWorkerFields(before, after) &&
    WORKER_PHASE_TRANSITIONS[before.phase].includes(after.phase);
}

export function isValidHostChannelSessionUpdate(
  before: NativeJobRecord['hostChannelSession'],
  after: NonNullable<NativeJobRecord['hostChannelSession']>,
): boolean {
  if (!after) return false;
  if (after.phase === 'response-received' && after.responseDigest === undefined) return false;
  if (before === undefined) return after.phase === 'pairing-active' && after.responseDigest === undefined;
  const responsePreserved = before.responseDigest === undefined || before.responseDigest === after.responseDigest;
  return matchesImmutableFields(before, after, HOST_CHANNEL_IMMUTABLE_KEYS) &&
    responsePreserved &&
    HOST_CHANNEL_PHASE_TRANSITIONS[before.phase].includes(after.phase);
}

export function canonicalJobs(jobs: NativeJobRecord[]): string {
  return JSON.stringify([...jobs].sort((a, b) => a.jobId.localeCompare(b.jobId)));
}
