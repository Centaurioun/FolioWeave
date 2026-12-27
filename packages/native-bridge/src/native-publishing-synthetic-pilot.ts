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

async function validateSyntheticPilotPreconditions(
  input: SyntheticNativePublishingPilotInput,
  nowMs: number,
): Promise<{
  readonly validatedHostIdentity: string;
  readonly recoveryStore: DurableRecoveryStore;
}> {
  // 1. Refuse any attempt to promote unauthenticated/host-observed claims to native-app-verified.
  if (input.hostClaim) {
    const wantsNativeVerified = input.hostClaim.requestedProofClassification === 'native-app-verified';
    const isUnauthenticatedHostObserved =
      input.hostClaim.trust === 'host-observed' && input.hostClaim.authenticatedWorkerVerified !== true;
    if (wantsNativeVerified || isUnauthenticatedHostObserved) {
      throw new SyntheticPilotError(
        'ERR_UNAUTHENTICATED_HOST_CLAIM_PROMOTION',
        'Unauthenticated or synthetic host-observed claims cannot be promoted to native-app-verified.',
        {
          trust: input.hostClaim.trust,
          requestedProofClassification: input.hostClaim.requestedProofClassification ?? null,
          authenticatedWorkerVerified: Boolean(input.hostClaim.authenticatedWorkerVerified),
        },
      );
    }
  }

  // 2. Validate approval status, expiration, actor, and scope (fail closed).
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

  // 3. Validate host identity against approved allowlist (when provided).
  let validatedHostIdentity: string;
  try {
    validatedHostIdentity = validateHostIdentity(input.hostIdentity, input.allowedHostIdentities);
  } catch (err) {
    throw new SyntheticPilotError(
      'ERR_HOST_IDENTITY_NOT_ALLOWLISTED',
      err instanceof Error ? err.message : String(err),
    );
  }

  // 4. Refuse blind retry if a prior recovery barrier exists for this job.
  const recoveryStore = input.recoveryStore ?? new DurableRecoveryStore(input.workspaceRoot);
  const existingRecord = await recoveryStore.getJobRecord(input.jobId);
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
      `Job ${input.jobId} already has a durable recovery record in state ${existingRecord.state}; replay is forbidden.`,
    );
  }

  return { validatedHostIdentity, recoveryStore };
}

type SyntheticBarrierRecorder = (params: {
  readonly primaryError: unknown;
  readonly reason: string;
  readonly stage: string;
  readonly extraRecordDetails?: Record<string, unknown>;
}) => Promise<PostDispatchBarrierDiagnostics>;

function createSyntheticBarrierRecorder(context: {
  readonly input: SyntheticNativePublishingPilotInput;
  readonly lock: AcquiredDurableHostLock;
  readonly recoveryStore: DurableRecoveryStore;
  readonly markPreserveLock: () => void;
}): SyntheticBarrierRecorder {
  const { input, lock, recoveryStore, markPreserveLock } = context;

  return async (params) => {
    markPreserveLock();
    let recoveryBarrierPersisted = false;
    let recoveryBarrierError: string | undefined;
    try {
      await recoveryStore.recordTransition(input.jobId, 'UNKNOWN_RECOVERY_BARRIER', {
        details: {
          error: params.reason,
          step: params.stage,
          ...params.extraRecordDetails,
        },
      });
      recoveryBarrierPersisted = true;
    } catch (storeErr) {
      recoveryBarrierError = storeErr instanceof Error ? storeErr.message : String(storeErr);
    }

    let unknownOutcomeNotified = false;
    let unknownOutcomeHookError: string | undefined;
    if (input.claimHooks?.onUnknownOutcome) {
      try {
        await input.claimHooks.onUnknownOutcome(params.reason);
        unknownOutcomeNotified = true;
      } catch (hookErr) {
        unknownOutcomeHookError = hookErr instanceof Error ? hookErr.message : String(hookErr);
      }
    }

    let hostLockEscalated = false;
    let hostLockEscalationError: string | undefined;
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
      hostLockEscalated = lock.state === 'reconciliation-required';
    } catch (escErr) {
      hostLockEscalationError = escErr instanceof Error ? escErr.message : String(escErr);
    }

    const diagnostics: PostDispatchBarrierDiagnostics = {
      stage: params.stage,
      recoveryBarrierPersisted,
      ...(recoveryBarrierError ? { recoveryBarrierError } : {}),
      unknownOutcomeNotified,
      ...(unknownOutcomeHookError ? { unknownOutcomeHookError } : {}),
      hostLockEscalated,
      hostLockStateAfter: lock.state,
      ...(hostLockEscalationError ? { hostLockEscalationError } : {}),
    };
    attachBarrierDiagnostics(params.primaryError, diagnostics);
    return diagnostics;
  };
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

  let materializationAfter: FileDigestAndStat;
  try {
    materializationAfter = await verifyAndHashRegularFile(input.materializationPath);
  } catch (verifyErr) {
    await recordSyntheticBarrier({
      primaryError: verifyErr,
      reason: verifyErr instanceof Error ? verifyErr.message : String(verifyErr),
      stage: 'source-integrity-check-failed',
    });
    throw verifyErr;
  }
  if (materializationAfter.sha256 !== materializationBefore.sha256) {
    const reason = `Materialization byte tampering detected: before=${materializationBefore.sha256}, after=${materializationAfter.sha256}`;
    const pilotErr = new SyntheticPilotError('ERR_SOURCE_TAMPERED', reason, {
      sha256Before: materializationBefore.sha256,
      sha256After: materializationAfter.sha256,
    });
    await recordSyntheticBarrier({
      primaryError: pilotErr,
      reason,
      stage: 'source-integrity-check-failed',
    });
    throw pilotErr;
  }

  let sourceDocxAfter: FileDigestAndStat | null = null;
  if (input.sourceDocxPath) {
    try {
      sourceDocxAfter = await verifyAndHashRegularFile(input.sourceDocxPath);
    } catch (verifyErr) {
      await recordSyntheticBarrier({
        primaryError: verifyErr,
        reason: verifyErr instanceof Error ? verifyErr.message : String(verifyErr),
        stage: 'source-docx-integrity-check-failed',
      });
      throw verifyErr;
    }
  }
  if (sourceDocxBefore && sourceDocxAfter && sourceDocxAfter.sha256 !== sourceDocxBefore.sha256) {
    const reason = `Source DOCX byte tampering detected: before=${sourceDocxBefore.sha256}, after=${sourceDocxAfter.sha256}`;
    const pilotErr = new SyntheticPilotError('ERR_SOURCE_TAMPERED', reason, {
      sha256Before: sourceDocxBefore.sha256,
      sha256After: sourceDocxAfter.sha256,
    });
    await recordSyntheticBarrier({
      primaryError: pilotErr,
      reason,
      stage: 'source-docx-integrity-check-failed',
    });
    throw pilotErr;
  }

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

  const catalogRequestDigest = createHash('sha256')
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

  // 6. Acquire durable host lock (fails closed on contention, symlink, multi-link, corrupt, or dead-PID barrier).
  let lock: AcquiredDurableHostLock;
  try {
    lock = await acquireDurableHostLock(input.jobId, {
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
    let workerReceipt: SyntheticReadinessReceipt;
    try {
      workerReceipt = await runSyntheticReadinessWorker(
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
    const digestPayload = {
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
      workerRequestDigest: workerReceipt.requestDigest,
    };
    const evidenceDigest = createHash('sha256')
      .update(JSON.stringify(digestPayload), 'utf8')
      .digest('hex');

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
    if (!preserveLock && lock.state !== 'dispatched' && lock.state !== 'unknown-outcome' && lock.state !== 'reconciliation-required') {
      await lock.release('synthetic-pilot-complete');
    }
  }
}
