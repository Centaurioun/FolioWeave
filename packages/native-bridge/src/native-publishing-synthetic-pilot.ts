import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  verifyAndHashRegularFile,
  type FileDigestAndStat,
} from './appleevent-runner.ts';
import {
  acquireDurableHostLock,
  validateHostIdentity,
} from './durable-host-lock.ts';
import {
  attachBarrierDiagnostics,
  type PostDispatchBarrierDiagnostics,
} from './native-publishing-admission.ts';
import { assertNoAutoRetryAllowed, DurableRecoveryStore } from './recovery-engine.ts';
import {
  runSyntheticReadinessWorker,
  type SyntheticLifecycleEvent,
  type SyntheticReadinessReceipt,
  type SyntheticWorkerOptions,
} from './synthetic-readiness-worker.ts';

// =============================================================================
// FW-1.5.1: Fail-Closed Synthetic End-to-End Native Publishing Pilot
// NEVER launches, attaches to, sends AppleEvents to, or mutates Adobe InDesign.
// =============================================================================

export type SyntheticPilotErrorCode =
  | 'ERR_APPROVAL_NOT_ACTIVE'
  | 'ERR_ACTOR_MISMATCH'
  | 'ERR_SCOPE_MISMATCH'
  | 'ERR_HOST_IDENTITY_NOT_ALLOWLISTED'
  | 'ERR_HOST_LOCK_UNAVAILABLE'
  | 'ERR_AUTO_RETRY_FORBIDDEN'
  | 'ERR_SYNTHETIC_WORKER_UNKNOWN_OUTCOME'
  | 'ERR_SOURCE_TAMPERED'
  | 'ERR_UNAUTHENTICATED_HOST_CLAIM_PROMOTION';

export class SyntheticPilotError extends Error {
  readonly code: SyntheticPilotErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: SyntheticPilotErrorCode, message: string, details?: Record<string, unknown>) {
    super(`${code}: ${message}`);
    this.name = 'SyntheticPilotError';
    this.code = code;
    this.details = details;
  }
}

export interface SyntheticPilotApprovalRecord {
  readonly approvalId: string;
  readonly status: 'approved' | 'pending' | 'revoked' | 'expired';
  readonly actorId: string;
  readonly expiresAt: string;
  readonly projectId: string;
  readonly documentId: string;
  readonly targetStoryId: string;
  readonly expectedVersion: number;
  readonly documentFingerprint: string;
}

export interface SyntheticHostObservationClaim {
  readonly trust: 'synthetic-mock' | 'host-observed' | 'authenticated-worker-verified';
  readonly requestedProofClassification?: string;
  readonly authenticatedWorkerVerified?: boolean;
  readonly hostReportedName?: string;
  readonly hostReportedVersion?: string;
}

export interface SyntheticPilotClaimHooks {
  readonly claimId: string;
  readonly onAdmitted?: () => void | Promise<void>;
  readonly onDispatched?: () => void | Promise<void>;
  readonly onUnknownOutcome?: (reason: string) => void | Promise<void>;
  readonly onCompleted?: (evidenceDigest: string) => void | Promise<void>;
}

export interface SyntheticNativePublishingPilotInput {
  readonly jobId: string;
  readonly runId?: string;
  readonly workspaceRoot: string;
  readonly materializationPath: string;
  readonly materializationId: string;
  readonly sourceDocxPath?: string;
  readonly projectId: string;
  readonly documentId: string;
  readonly targetStoryId: string;
  readonly issuePlanId: string;
  readonly issuePlanVersion: number;
  readonly documentFingerprint: string;
  readonly actorId: string;
  readonly hostIdentity: string;
  readonly allowedHostIdentities?: readonly string[];
  readonly approval: SyntheticPilotApprovalRecord;
  readonly hostLockPath: string;
  readonly workerLockPath: string;
  readonly recoveryStore?: DurableRecoveryStore;
  readonly claimHooks?: SyntheticPilotClaimHooks;
  readonly hostClaim?: SyntheticHostObservationClaim;
  readonly deadlineMs?: number;
  readonly workerOptions?: Pick<SyntheticWorkerOptions, 'spawn' | 'timeoutMs' | 'signal' | 'onLifecycle' | 'sessionId' | 'nonce' | 'now'>;
  /** Optional seam invoked after worker returns and before final hash check (for tamper tests). */
  readonly afterWorkerHook?: () => void | Promise<void>;
  readonly now?: () => number;
}

export interface SyntheticNativePublishingPilotEvidence {
  readonly ok: true;
  readonly jobId: string;
  readonly runId: string;
  readonly claimId: string | null;
  readonly evidenceMode: 'synthetic-pilot-only';
  readonly proofClassification: 'synthetic-mock-receipt';
  readonly nativeMutationEnabled: false;
  readonly nativeCommandDispatches: 0;
  readonly nativeLayoutVerified: false;
  readonly hostContacted: false;
  readonly hostIdentity: string;
  readonly actorId: string;
  readonly approvalId: string;
  readonly targetStoryId: string;
  readonly materialization: {
    readonly path: string;
    readonly sha256Before: string;
    readonly sha256After: string;
    readonly integrityVerified: true;
    readonly sizeBytes: number;
  };
  readonly sourceDocx: {
    readonly path: string;
    readonly sha256Before: string;
    readonly sha256After: string;
    readonly integrityVerified: true;
    readonly sizeBytes: number;
  } | null;
  readonly workerReceipt: SyntheticReadinessReceipt;
  readonly lifecycleEvents: readonly SyntheticLifecycleEvent[];
  readonly evidenceDigest: string;
  readonly capturedAt: string;
}

type AcquiredDurableHostLock = Awaited<ReturnType<typeof acquireDurableHostLock>>;

function assertNoUnauthenticatedHostClaimPromotion(
  hostClaim: SyntheticHostObservationClaim | undefined,
): void {
  if (!hostClaim) return;

  const wantsNativeVerified = hostClaim.requestedProofClassification === 'native-app-verified';
  const isUnauthenticatedHostObserved =
    hostClaim.trust === 'host-observed' && hostClaim.authenticatedWorkerVerified !== true;
  if (wantsNativeVerified || isUnauthenticatedHostObserved) {
    throw new SyntheticPilotError(
      'ERR_UNAUTHENTICATED_HOST_CLAIM_PROMOTION',
      'Unauthenticated or synthetic host-observed claims cannot be promoted to native-app-verified.',
      {
        trust: hostClaim.trust,
        requestedProofClassification: hostClaim.requestedProofClassification ?? null,
        authenticatedWorkerVerified: Boolean(hostClaim.authenticatedWorkerVerified),
      },
    );
  }
}

function assertValidSyntheticPilotApproval(
  input: SyntheticNativePublishingPilotInput,
  nowMs: number,
): void {
  const { approval } = input;
  if (!approval || approval.status !== 'approved') {
    throw new SyntheticPilotError(
      'ERR_APPROVAL_NOT_ACTIVE',
      `Approval is not active (status=${String(approval?.status ?? 'missing')}).`,
    );
  }
  const expiresAtMs = Date.parse(approval.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    throw new SyntheticPilotError(
      'ERR_APPROVAL_NOT_ACTIVE',
      `Approval expired or has invalid expiry (${approval.expiresAt}).`,
    );
  }
  if (!input.actorId || approval.actorId !== input.actorId) {
    throw new SyntheticPilotError(
      'ERR_ACTOR_MISMATCH',
      `Actor mismatch: approval bound to "${approval.actorId}", caller supplied "${input.actorId}".`,
    );
  }
  if (
    approval.projectId !== input.projectId ||
    approval.documentId !== input.documentId ||
    approval.targetStoryId !== input.targetStoryId ||
    approval.expectedVersion !== input.issuePlanVersion ||
    approval.documentFingerprint !== input.documentFingerprint
  ) {
    throw new SyntheticPilotError(
      'ERR_SCOPE_MISMATCH',
      'Approval scope does not match the requested project, document, story, version, or fingerprint.',
    );
  }
}

function assertAllowedPilotHostIdentity(
  hostIdentity: string,
  allowedHostIdentities?: readonly string[],
): string {
  try {
    return validateHostIdentity(hostIdentity, allowedHostIdentities);
  } catch (err) {
    throw new SyntheticPilotError(
      'ERR_HOST_IDENTITY_NOT_ALLOWLISTED',
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function assertNoPriorRecoveryRecord(
  jobId: string,
  recoveryStore: DurableRecoveryStore,
): Promise<void> {
  const existingRecord = await recoveryStore.getJobRecord(jobId);
  try {
    assertNoAutoRetryAllowed(existingRecord);
  } catch (err) {
    throw new SyntheticPilotError(
      'ERR_AUTO_RETRY_FORBIDDEN',
      err instanceof Error ? err.message : String(err),
    );
  }
  if (existingRecord) {
    throw new SyntheticPilotError(
      'ERR_AUTO_RETRY_FORBIDDEN',
      `Job ${jobId} already has a durable recovery record in state ${existingRecord.state}; replay is forbidden.`,
    );
  }
}

async function validateSyntheticPilotPreconditions(
  input: SyntheticNativePublishingPilotInput,
  nowMs: number,
): Promise<{
  readonly validatedHostIdentity: string;
  readonly recoveryStore: DurableRecoveryStore;
}> {
  // 1. Refuse any attempt to promote unauthenticated/host-observed claims to native-app-verified.
  assertNoUnauthenticatedHostClaimPromotion(input.hostClaim);

  // 2. Validate approval status, expiration, actor, and scope (fail closed).
  assertValidSyntheticPilotApproval(input, nowMs);

  // 3. Validate host identity against approved allowlist (when provided).
  const validatedHostIdentity = assertAllowedPilotHostIdentity(
    input.hostIdentity,
    input.allowedHostIdentities,
  );

  // 4. Refuse blind retry if a prior recovery barrier exists for this job.
  const recoveryStore = input.recoveryStore ?? new DurableRecoveryStore(input.workspaceRoot);
  await assertNoPriorRecoveryRecord(input.jobId, recoveryStore);

  return { validatedHostIdentity, recoveryStore };
}

type SyntheticBarrierParams = {
  readonly primaryError: unknown;
  readonly reason: string;
  readonly stage: string;
  readonly extraRecordDetails?: Record<string, unknown>;
};

type SyntheticBarrierRecorder = (params: SyntheticBarrierParams) => Promise<PostDispatchBarrierDiagnostics>;

async function persistRecoveryBarrier(
  recoveryStore: DurableRecoveryStore,
  jobId: string,
  params: SyntheticBarrierParams,
): Promise<{ readonly persisted: boolean; readonly error?: string }> {
  try {
    await recoveryStore.recordTransition(jobId, 'UNKNOWN_RECOVERY_BARRIER', {
      details: {
        error: params.reason,
        step: params.stage,
        ...params.extraRecordDetails,
      },
    });
    return { persisted: true };
  } catch (storeErr) {
    return {
      persisted: false,
      error: storeErr instanceof Error ? storeErr.message : String(storeErr),
    };
  }
}

async function notifyUnknownOutcomeHook(
  claimHooks: SyntheticPilotClaimHooks | undefined,
  reason: string,
): Promise<{ readonly notified: boolean; readonly error?: string }> {
  if (!claimHooks?.onUnknownOutcome) {
    return { notified: false };
  }
  try {
    await claimHooks.onUnknownOutcome(reason);
    return { notified: true };
  } catch (hookErr) {
    return {
      notified: false,
      error: hookErr instanceof Error ? hookErr.message : String(hookErr),
    };
  }
}

async function escalateSyntheticHostLock(
  lock: AcquiredDurableHostLock,
  params: SyntheticBarrierParams,
  recoveryBarrierPersisted: boolean,
  recoveryBarrierError?: string,
  unknownOutcomeHookError?: string,
): Promise<{ readonly escalated: boolean; readonly error?: string }> {
  try {
    const lockDetails: Record<string, unknown> = {
      error: params.reason,
      step: params.stage,
      recoveryBarrierPersisted,
      ...(recoveryBarrierError ? { recoveryBarrierError } : {}),
      ...(unknownOutcomeHookError ? { unknownOutcomeHookError } : {}),
    };
    if (lock.state === 'dispatched' || lock.state === 'response-received') {
      await lock.transitionState('unknown-outcome', lockDetails);
    }
    if (lock.state === 'unknown-outcome') {
      await lock.transitionState('reconciliation-required', lockDetails);
    }
    return { escalated: lock.state === 'reconciliation-required' };
  } catch (escErr) {
    return {
      escalated: false,
      error: escErr instanceof Error ? escErr.message : String(escErr),
    };
  }
}

function createSyntheticBarrierRecorder(context: {
  readonly input: SyntheticNativePublishingPilotInput;
  readonly lock: AcquiredDurableHostLock;
  readonly recoveryStore: DurableRecoveryStore;
  readonly markPreserveLock: () => void;
}): SyntheticBarrierRecorder {
  const { input, lock, recoveryStore, markPreserveLock } = context;

  return async (params) => {
    markPreserveLock();
    const barrier = await persistRecoveryBarrier(recoveryStore, input.jobId, params);
    const notification = await notifyUnknownOutcomeHook(input.claimHooks, params.reason);
    const escalation = await escalateSyntheticHostLock(
      lock,
      params,
      barrier.persisted,
      barrier.error,
      notification.error,
    );

    const diagnostics: PostDispatchBarrierDiagnostics = {
      stage: params.stage,
      recoveryBarrierPersisted: barrier.persisted,
      ...(barrier.error ? { recoveryBarrierError: barrier.error } : {}),
      unknownOutcomeNotified: notification.notified,
      ...(notification.error ? { unknownOutcomeHookError: notification.error } : {}),
      hostLockEscalated: escalation.escalated,
      hostLockStateAfter: lock.state,
      ...(escalation.error ? { hostLockEscalationError: escalation.error } : {}),
    };
    attachBarrierDiagnostics(params.primaryError, diagnostics);
    return diagnostics;
  };
}

async function verifySingleFileImmutability(params: {
  readonly filePath: string;
  readonly before: FileDigestAndStat;
  readonly label: 'Materialization' | 'Source DOCX';
  readonly stage: string;
  readonly recordSyntheticBarrier: SyntheticBarrierRecorder;
}): Promise<FileDigestAndStat> {
  const { filePath, before, label, stage, recordSyntheticBarrier } = params;
  let after: FileDigestAndStat;
  try {
    after = await verifyAndHashRegularFile(filePath);
  } catch (verifyErr) {
    await recordSyntheticBarrier({
      primaryError: verifyErr,
      reason: verifyErr instanceof Error ? verifyErr.message : String(verifyErr),
      stage,
    });
    throw verifyErr;
  }
  if (after.sha256 !== before.sha256) {
    const reason = `${label} byte tampering detected: before=${before.sha256}, after=${after.sha256}`;
    const pilotErr = new SyntheticPilotError('ERR_SOURCE_TAMPERED', reason, {
      sha256Before: before.sha256,
      sha256After: after.sha256,
    });
    await recordSyntheticBarrier({
      primaryError: pilotErr,
      reason,
      stage,
    });
    throw pilotErr;
  }
  return after;
}

async function verifySyntheticPilotSourceImmutability(params: {
  readonly input: SyntheticNativePublishingPilotInput;
  readonly materializationBefore: FileDigestAndStat;
  readonly sourceDocxBefore: FileDigestAndStat | null;
  readonly recordSyntheticBarrier: SyntheticBarrierRecorder;
}): Promise<{
  readonly materializationAfter: FileDigestAndStat;
  readonly sourceDocxAfter: FileDigestAndStat | null;
}> {
  const { input, materializationBefore, sourceDocxBefore, recordSyntheticBarrier } = params;

  const materializationAfter = await verifySingleFileImmutability({
    filePath: input.materializationPath,
    before: materializationBefore,
    label: 'Materialization',
    stage: 'source-integrity-check-failed',
    recordSyntheticBarrier,
  });

  const sourceDocxAfter =
    input.sourceDocxPath && sourceDocxBefore
      ? await verifySingleFileImmutability({
          filePath: input.sourceDocxPath,
          before: sourceDocxBefore,
          label: 'Source DOCX',
          stage: 'source-docx-integrity-check-failed',
          recordSyntheticBarrier,
        })
      : null;

  return { materializationAfter, sourceDocxAfter };
}

function buildSyntheticPilotEvidence(params: {
  readonly input: SyntheticNativePublishingPilotInput;
  readonly runId: string;
  readonly validatedHostIdentity: string;
  readonly materializationBefore: FileDigestAndStat;
  readonly materializationAfter: FileDigestAndStat;
  readonly sourceDocxBefore: FileDigestAndStat | null;
  readonly sourceDocxAfter: FileDigestAndStat | null;
  readonly workerReceipt: SyntheticReadinessReceipt;
  readonly lifecycleEvents: readonly SyntheticLifecycleEvent[];
  readonly evidenceDigest: string;
  readonly capturedAt: string;
}): SyntheticNativePublishingPilotEvidence {
  const {
    input,
    runId,
    validatedHostIdentity,
    materializationBefore,
    materializationAfter,
    sourceDocxBefore,
    sourceDocxAfter,
    workerReceipt,
    lifecycleEvents,
    evidenceDigest,
    capturedAt,
  } = params;

  return Object.freeze({
    ok: true as const,
    jobId: input.jobId,
    runId,
    claimId: input.claimHooks?.claimId ?? null,
    evidenceMode: 'synthetic-pilot-only' as const,
    proofClassification: 'synthetic-mock-receipt' as const,
    nativeMutationEnabled: false as const,
    nativeCommandDispatches: 0 as const,
    nativeLayoutVerified: false as const,
    hostContacted: false as const,
    hostIdentity: validatedHostIdentity,
    actorId: input.actorId,
    approvalId: input.approval.approvalId,
    targetStoryId: input.targetStoryId,
    materialization: Object.freeze({
      path: materializationBefore.canonicalPath,
      sha256Before: materializationBefore.sha256,
      sha256After: materializationAfter.sha256,
      integrityVerified: true as const,
      sizeBytes: materializationBefore.sizeBytes,
    }),
    sourceDocx: sourceDocxBefore && sourceDocxAfter
      ? Object.freeze({
          path: sourceDocxBefore.canonicalPath,
          sha256Before: sourceDocxBefore.sha256,
          sha256After: sourceDocxAfter.sha256,
          integrityVerified: true as const,
          sizeBytes: sourceDocxBefore.sizeBytes,
        })
      : null,
    workerReceipt,
    lifecycleEvents: Object.freeze([...lifecycleEvents]),
    evidenceDigest,
    capturedAt,
  });
}

function computeCatalogRequestDigest(params: {
  readonly input: SyntheticNativePublishingPilotInput;
  readonly runId: string;
  readonly materializationBefore: FileDigestAndStat;
  readonly sourceDocxBefore: FileDigestAndStat | null;
}): string {
  const { input, runId, materializationBefore, sourceDocxBefore } = params;
  return createHash('sha256')
    .update(JSON.stringify({
      jobId: input.jobId,
      runId,
      approvalId: input.approval.approvalId,
      actorId: input.actorId,
      projectId: input.projectId,
      documentId: input.documentId,
      targetStoryId: input.targetStoryId,
      issuePlanId: input.issuePlanId,
      issuePlanVersion: input.issuePlanVersion,
      materializationSha256: materializationBefore.sha256,
      sourceDocxSha256: sourceDocxBefore?.sha256 ?? null,
    }), 'utf8')
    .digest('hex');
}

function computeSyntheticEvidenceDigest(params: {
  readonly input: SyntheticNativePublishingPilotInput;
  readonly runId: string;
  readonly validatedHostIdentity: string;
  readonly materializationBefore: FileDigestAndStat;
  readonly sourceDocxBefore: FileDigestAndStat | null;
  readonly workerRequestDigest: string;
}): string {
  const {
    input,
    runId,
    validatedHostIdentity,
    materializationBefore,
    sourceDocxBefore,
    workerRequestDigest,
  } = params;
  return createHash('sha256')
    .update(JSON.stringify({
      jobId: input.jobId,
      runId,
      claimId: input.claimHooks?.claimId ?? null,
      evidenceMode: 'synthetic-pilot-only',
      proofClassification: 'synthetic-mock-receipt',
      nativeMutationEnabled: false,
      nativeCommandDispatches: 0,
      nativeLayoutVerified: false,
      hostContacted: false,
      hostIdentity: validatedHostIdentity,
      actorId: input.actorId,
      approvalId: input.approval.approvalId,
      targetStoryId: input.targetStoryId,
      materializationSha256: materializationBefore.sha256,
      sourceDocxSha256: sourceDocxBefore?.sha256 ?? null,
      workerRequestDigest,
    }), 'utf8')
    .digest('hex');
}

async function acquirePilotHostLock(params: {
  readonly input: SyntheticNativePublishingPilotInput;
  readonly workspaceRealRoot: string;
  readonly validatedHostIdentity: string;
}): Promise<AcquiredDurableHostLock> {
  const { input, workspaceRealRoot, validatedHostIdentity } = params;
  try {
    return await acquireDurableHostLock(input.jobId, {
      workspaceRoot: workspaceRealRoot,
      lockFilePath: input.hostLockPath,
      hostIdentity: validatedHostIdentity,
      allowedHostIdentities: input.allowedHostIdentities,
      heartbeatIntervalMs: 0,
    });
  } catch (err) {
    throw new SyntheticPilotError(
      'ERR_HOST_LOCK_UNAVAILABLE',
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function executeSyntheticReadinessWorkerWithBarrier(params: {
  readonly input: SyntheticNativePublishingPilotInput;
  readonly runId: string;
  readonly workspaceRealRoot: string;
  readonly materializationBefore: FileDigestAndStat;
  readonly sourceDocxBefore: FileDigestAndStat | null;
  readonly catalogRequestDigest: string;
  readonly lifecycleEvents: SyntheticLifecycleEvent[];
  readonly recordSyntheticBarrier: SyntheticBarrierRecorder;
}): Promise<SyntheticReadinessReceipt> {
  const {
    input,
    runId,
    workspaceRealRoot,
    materializationBefore,
    sourceDocxBefore,
    catalogRequestDigest,
    lifecycleEvents,
    recordSyntheticBarrier,
  } = params;

  try {
    return await runSyntheticReadinessWorker(
      {
        jobId: input.jobId,
        scope: {
          projectId: input.projectId,
          documentId: input.documentId,
          sourceArtifactId: sourceDocxBefore ? `src-${input.jobId}` : `mat-${input.jobId}`,
          sourceSha256: sourceDocxBefore?.sha256 ?? materializationBefore.sha256,
          derivativeArtifactId: input.materializationId,
          issuePlanId: input.issuePlanId,
          issuePlanVersion: input.issuePlanVersion,
          catalogRequestDigest,
        },
        materialization: {
          materializationId: input.materializationId,
          fileName: path.basename(materializationBefore.canonicalPath),
          sha256: materializationBefore.sha256,
          sizeBytes: materializationBefore.sizeBytes,
          device: materializationBefore.device,
          inode: materializationBefore.inode,
          linkCount: 1,
          workspaceRoot: workspaceRealRoot,
          absolutePath: materializationBefore.canonicalPath,
        },
        deadlineMs: input.deadlineMs ?? 10_000,
      },
      {
        lockPath: input.workerLockPath,
        spawn: input.workerOptions?.spawn,
        timeoutMs: input.workerOptions?.timeoutMs,
        signal: input.workerOptions?.signal,
        sessionId: input.workerOptions?.sessionId,
        nonce: input.workerOptions?.nonce,
        now: input.workerOptions?.now,
        onLifecycle: async (ev) => {
          lifecycleEvents.push(ev);
          await input.workerOptions?.onLifecycle?.(ev);
        },
      },
    );
  } catch (workerErr) {
    const reason = workerErr instanceof Error ? workerErr.message : String(workerErr);
    const diagnostics = await recordSyntheticBarrier({
      primaryError: workerErr,
      reason,
      stage: 'synthetic-worker-unknown-outcome',
      extraRecordDetails: { nativeCommandDispatches: 0 },
    });
    const barrierPhrase = diagnostics.recoveryBarrierPersisted
      ? 'lock preserved and recovery barrier recorded'
      : 'lock preserved (recovery barrier persistence failed; see diagnostics)';
    const pilotErr = new SyntheticPilotError(
      'ERR_SYNTHETIC_WORKER_UNKNOWN_OUTCOME',
      `Synthetic worker failed or timed out after dispatch; ${barrierPhrase} (no auto-retry): ${reason}`,
      { jobId: input.jobId, runId, barrierDiagnostics: diagnostics },
    );
    attachBarrierDiagnostics(pilotErr, diagnostics);
    throw pilotErr;
  }
}

function shouldReleasePilotHostLock(
  preserveLock: boolean,
  lockState: AcquiredDurableHostLock['state'],
): boolean {
  return (
    !preserveLock &&
    lockState !== 'dispatched' &&
    lockState !== 'unknown-outcome' &&
    lockState !== 'reconciliation-required'
  );
}

/**
 * Runs a fail-closed synthetic end-to-end publishing pilot:
 * approval -> claim admission -> host allowlist -> recovery barrier check ->
 * durable host lock -> isolated synthetic readiness worker -> byte integrity check ->
 * honestly labeled non-native evidence.
 *
 * Strictly guarantees `nativeMutationEnabled: false`, `nativeCommandDispatches: 0`,
 * `hostContacted: false`, and `nativeLayoutVerified: false`.
 */
export async function runSyntheticNativePublishingPilot(
  input: SyntheticNativePublishingPilotInput,
): Promise<SyntheticNativePublishingPilotEvidence> {
  const nowMs = (input.now ?? Date.now)();
  const runId = input.runId ?? `syn-pilot-${nowMs.toString(16)}-${randomUUID().slice(0, 8)}`;

  const { validatedHostIdentity, recoveryStore } = await validateSyntheticPilotPreconditions(input, nowMs);

  // 5. Verify and hash materialization (and optional source DOCX) BEFORE acquiring lock / dispatching.
  const materializationBefore = await verifyAndHashRegularFile(input.materializationPath);
  const sourceDocxBefore = input.sourceDocxPath
    ? await verifyAndHashRegularFile(input.sourceDocxPath)
    : null;
  const workspaceRealRoot = await realpath(path.resolve(input.workspaceRoot));

  const catalogRequestDigest = computeCatalogRequestDigest({
    input,
    runId,
    materializationBefore,
    sourceDocxBefore,
  });

  // 6. Acquire durable host lock (fails closed on contention, symlink, multi-link, corrupt, or dead-PID barrier).
  const lock = await acquirePilotHostLock({
    input,
    workspaceRealRoot,
    validatedHostIdentity,
  });

  let preserveLock = false;
  const lifecycleEvents: SyntheticLifecycleEvent[] = [];

  try {
    await input.claimHooks?.onAdmitted?.();
    await recoveryStore.recordTransition(input.jobId, 'PENDING', {
      runId,
      runDir: workspaceRealRoot,
      targetStoryId: input.targetStoryId,
      docxSha256: sourceDocxBefore?.sha256 ?? materializationBefore.sha256,
      expectedVersion: input.issuePlanVersion,
      details: { mode: 'synthetic-pilot-only', hostIdentity: validatedHostIdentity },
    });
    await recoveryStore.recordTransition(input.jobId, 'ACQUIRED', {
      runId,
      hostLockId: lock.payload.lockId,
    });

    await lock.transitionState('dispatched', {
      runId,
      mode: 'synthetic-pilot-only',
      nativeCommandDispatches: 0,
    });
    await recoveryStore.recordTransition(input.jobId, 'EXECUTING', {
      runId,
      details: {
        mode: 'synthetic-pilot-only',
        host: { name: validatedHostIdentity, version: 'synthetic-only' },
        nativeCommandDispatches: 0,
      },
    });
    await input.claimHooks?.onDispatched?.();

    const recordSyntheticBarrier = createSyntheticBarrierRecorder({
      input,
      lock,
      recoveryStore,
      markPreserveLock: () => {
        preserveLock = true;
      },
    });

    // 7. Run isolated synthetic readiness worker (hostContacted: false).
    const workerReceipt = await executeSyntheticReadinessWorkerWithBarrier({
      input,
      runId,
      workspaceRealRoot,
      materializationBefore,
      sourceDocxBefore,
      catalogRequestDigest,
      lifecycleEvents,
      recordSyntheticBarrier,
    });

    try {
      await input.afterWorkerHook?.();
    } catch (hookErr) {
      await recordSyntheticBarrier({
        primaryError: hookErr,
        reason: hookErr instanceof Error ? hookErr.message : String(hookErr),
        stage: 'post-worker-verification',
      });
      throw hookErr;
    }

    // 8. Re-verify source/materialization byte immutability (sha256_before === sha256_after).
    const { materializationAfter, sourceDocxAfter } = await verifySyntheticPilotSourceImmutability({
      input,
      materializationBefore,
      sourceDocxBefore,
      recordSyntheticBarrier,
    });

    // 9. Build honestly labeled, deterministic synthetic evidence.
    const capturedAt = new Date((input.now ?? Date.now)()).toISOString();
    const evidenceDigest = computeSyntheticEvidenceDigest({
      input,
      runId,
      validatedHostIdentity,
      materializationBefore,
      sourceDocxBefore,
      workerRequestDigest: workerReceipt.requestDigest,
    });

    await recoveryStore.recordTransition(input.jobId, 'COMPLETED', {
      details: {
        status: 'synthetic-pilot-complete',
        evidenceMode: 'synthetic-pilot-only',
        nativeLayoutVerified: false,
        nativeCommandDispatches: 0,
        evidenceDigest,
      },
    });
    await lock.transitionState('response-received', {
      runId,
      status: 'synthetic-pilot-complete',
      evidenceDigest,
    });
    await input.claimHooks?.onCompleted?.(evidenceDigest);

    return buildSyntheticPilotEvidence({
      input,
      runId,
      validatedHostIdentity,
      materializationBefore,
      materializationAfter,
      sourceDocxBefore,
      sourceDocxAfter,
      workerReceipt,
      lifecycleEvents,
      evidenceDigest,
      capturedAt,
    });
  } finally {
    if (shouldReleasePilotHostLock(preserveLock, lock.state)) {
      await lock.release('synthetic-pilot-complete');
    }
  }
}
