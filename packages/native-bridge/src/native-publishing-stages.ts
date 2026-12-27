import { createHash, randomUUID } from 'node:crypto';
import { copyFile, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  canonicalizeUtf8NfcJson,
  type SemanticDocumentContext,
} from '../../contracts/src/index.ts';
import {
  createOsascriptAppleEventRunner,
  DEFAULT_HOST_RUNTIME_JSX_PATH,
  DEFAULT_WORKSPACE_ROOT,
  verifyAndHashRegularFile,
  type AppleEventScriptRunner,
  type FileDigestAndStat,
} from './appleevent-runner.ts';
import {
  buildAndVerifyIdmlToNativeIdentityMapping,
  ComposedIdmlVerificationError,
  inspectComposedNativeDocument,
  verifyComposedNativeTypographyAndFonts,
  verifyNativeStoryTextFidelity,
  type ComposedNativeTypographyVerificationResult,
  type IdmlToNativeIdentityMapping,
  type NativeStoryTextFidelityResult,
} from './composed-idml-verification.ts';
import {
  runComposedIdmlPreDispatchGate,
  type ComposedIdmlPreDispatchResult,
} from './composed-idml-pre-dispatch.ts';
import { COORDINATED_HOST_LOCK_PATH, type acquireDurableHostLock } from './durable-host-lock.ts';
import {
  produceEditableInddDerivative,
  type InddDerivativeReceipt,
} from './indd-derivative-service.ts';
import { createFirstDocumentSpawnFence } from './native-dispatch-fence.ts';
import {
  assertApprovedPdfExportPreset,
  assertValidDispatchTransitionReceipt,
  assertValidJobLifecycleHooks,
  verifyAdmissionClaimBinding,
  verifyNativePublishingApproval,
  type NativeJobDispatchTransitionReceipt,
  type NativeJobLifecycleHooks,
  type NativePublishingRequest,
  type PostDispatchBarrierRecorder,
  type VerifyNativePublishingApproval,
} from './native-publishing-admission.ts';
import {
  claimDurableNativeInvocation,
  ensureSafePublishingDirectory,
  resolveConfinedOutputPath,
} from './native-publishing-confinement.ts';
import {
  assertLivePdfQualificationAcceptance,
  exportNativePdfProof,
  PdfProofExportError,
  type NativePdfProofReceipt,
} from './pdf-proof-service.ts';
import {
  buildDirectDocxPlacementRequest,
  buildPlacementGuardFields,
  type ExhaustivePlacementGuardFields,
} from './placement-guard-builder.ts';
import { assertHostIdleAndClean } from './preflight.ts';
import { DurableRecoveryStore } from './recovery-engine.ts';
import {
  placeDocxIntoNativeStory,
  validateDirectDocxOverflowPreDispatch,
  type NativeDocxPlacementReceipt,
} from './story-placement-service.ts';

export type AcquiredDurableHostLock = Awaited<ReturnType<typeof acquireDurableHostLock>>;

export type CommitNativeDispatchIntent = (info: {
  jobId: string; hostLockId: string; runDir: string;
}) => NativeJobDispatchTransitionReceipt;

export type PrepareNativeHostLock = (info: {
  jobId: string; hostLockId: string; runDir: string;
}) => void;

export interface PreparedNativePublishingInvocation {
  readonly composedMode: 'live-qualification' | 'synthetic-harness';
  readonly approvedPdfExportPreset: string;
  readonly startTotalMs: number;
  readonly workspaceRoot: string;
  readonly runId: string;
  readonly runDir: string;
  readonly docxStat: FileDigestAndStat;
  readonly docxBuffer: Buffer;
  readonly templateStatBefore: FileDigestAndStat | null;
  readonly composedIdmlStatBefore: FileDigestAndStat | null;
  readonly composedPreDispatch: ComposedIdmlPreDispatchResult | null;
  readonly placementGuards: ExhaustivePlacementGuardFields;
  readonly approvedSet: ReadonlySet<string>;
  readonly plannedWorkingInddPath: string;
  readonly plannedWorkingIdmlPath: string;
  readonly plannedDerivativeInddPath: string;
  readonly plannedProofPdfPath: string;
  readonly effectiveLockFilePath: string;
  readonly createRunner: (lock: AcquiredDurableHostLock) => AppleEventScriptRunner;
  readonly recoveryStore: DurableRecoveryStore;
  readonly jobLifecycleHooks: NativeJobLifecycleHooks;
  readonly reservedLockId: string | undefined;
}

function validatePipelineEntryInputs(request: NativePublishingRequest): 'live-qualification' | 'synthetic-harness' {
  if (request.composedIdmlPath && request.templateInddPath) {
    throw new Error(
      'ERR_CONFLICTING_DOCUMENT_INPUTS: composedIdmlPath and templateInddPath are mutually exclusive.',
    );
  }
  if (request.composedIdmlPath && request.targetStoryId === 'auto') {
    throw new Error(
      'ERR_EXPLICIT_STORY_REQUIRED: targetStoryId cannot be "auto" when composedIdmlPath is supplied.',
    );
  }
  const composedMode: 'live-qualification' | 'synthetic-harness' =
    request.options?.composedVerificationMode ?? 'live-qualification';
  if (request.composedIdmlPath) {
    if (composedMode !== 'live-qualification' && composedMode !== 'synthetic-harness') {
      throw new Error(
        `ERR_INVALID_COMPOSED_VERIFICATION_MODE: unsupported composedVerificationMode "${String(composedMode)}".`,
      );
    }
    if (composedMode === 'live-qualification') {
      if (request.options?.pdfInspector !== undefined || request.options?.popplerSearchDirs !== undefined) {
        throw new PdfProofExportError(
          'PDF_INSPECTOR_INJECTION_FORBIDDEN',
          'Live composed-IDML qualification prohibits external pdfInspector or custom popplerSearchDirs injection.',
        );
      }
      if (request.options?.allowDiagnosticFallback === true) {
        throw new PdfProofExportError(
          'PDF_FALLBACK_DISALLOWED_FOR_QUALIFICATION',
          'Live composed-IDML qualification prohibits diagnostic PDF fallback.',
        );
      }
    } else if (request.options?.runner === undefined) {
      throw new Error(
        'ERR_SYNTHETIC_HARNESS_REQUIRES_MOCK_RUNNER: composedVerificationMode="synthetic-harness" is prohibited with the live AppleEvent runner.',
      );
    }
  }
  if (!request.approval) {
    throw new Error('ONAY_GEREKLI: missing, unverifiable, expired, or scope-mismatched native publishing approval');
  }
  return composedMode;
}

export async function prepareNativePublishingInvocation(params: {
  readonly request: NativePublishingRequest;
  readonly commitDispatchIntent?: CommitNativeDispatchIntent;
  readonly prepareHostLock?: PrepareNativeHostLock;
  readonly assertDispatchFresh?: () => void;
  readonly verifyApproval?: VerifyNativePublishingApproval;
}): Promise<PreparedNativePublishingInvocation> {
  const { request, commitDispatchIntent, prepareHostLock, assertDispatchFresh, verifyApproval } = params;
  const composedMode = validatePipelineEntryInputs(request);
  const approval = request.approval!;
  const approvedPdfExportPreset = assertApprovedPdfExportPreset(request.options?.pdfExportPreset);
  const startTotalMs = performance.now();
  const workspaceRoot = await realpath(path.resolve(request.options?.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT));
  const runId = request.options?.runId ?? `pub-${Date.now().toString(16)}-${randomUUID().slice(0, 8)}`;
  const { targetDir: expectedOutputScope } = await resolveConfinedOutputPath(
    workspaceRoot,
    request.options?.outputDir,
    runId,
    request.options?.authorizedOutputRoot,
  );

  // 1. Verify and hash source DOCX (and optional template INDD or composed IDML) BEFORE approval verification
  const docxStat = await verifyAndHashRegularFile(request.docxPath);
  const templateStatBefore: FileDigestAndStat | null = request.templateInddPath
    ? await verifyAndHashRegularFile(request.templateInddPath)
    : null;
  const templateInddSha256 = templateStatBefore ? templateStatBefore.sha256 : null;

  const composedIdmlStatBefore: FileDigestAndStat | null = request.composedIdmlPath
    ? await verifyAndHashRegularFile(request.composedIdmlPath)
    : null;
  const composedIdmlSha256 = composedIdmlStatBefore ? composedIdmlStatBefore.sha256 : null;

  const effectiveVerifyApproval = verifyApproval ?? verifyNativePublishingApproval;
  if (effectiveVerifyApproval(approval, request, docxStat.sha256, templateInddSha256, expectedOutputScope, approvedPdfExportPreset, composedIdmlSha256) !== true) {
    throw new Error('ONAY_GEREKLI: missing, unverifiable, expired, or scope-mismatched native publishing approval');
  }

  const fingerprint = request.expectedDocumentFingerprint ?? request.semanticContext.fingerprint;
  await verifyAdmissionClaimBinding(request.admissionClaim, request.options?.admissionClaimVerifier, {
    jobId: request.jobId,
    actorId: approval.actorId,
    operationId: approval.operationId,
    sourceDocxSha256: docxStat.sha256,
    templateInddSha256,
    ...(composedIdmlSha256 !== null ? { composedIdmlSha256 } : {}),
    documentFingerprint: fingerprint,
    targetStoryId: request.targetStoryId,
    expectedVersion: request.expectedVersion,
    planVersion: request.currentPlanVersion,
    outputScope: expectedOutputScope,
  }, approval);

  // R07: Refuse execution before creating directories, claiming invocation, or dispatching
  // to the host when mandatory durable job lifecycle hooks are absent or incomplete.
  assertValidJobLifecycleHooks(request.options?.jobLifecycleHooks);
  const jobLifecycleHooks = request.options.jobLifecycleHooks;

  const docxBuffer = await readFile(docxStat.canonicalPath);
  const approvedSet = new Set(request.semanticContext.approvedOperationIds);
  // This ID is admitted only after the signed, exact-scope approval passed
  // verification at pipeline entry above.
  approvedSet.add(approval.operationId);

  const placementGuards = buildPlacementGuardFields(request);

  let composedPreDispatch: ComposedIdmlPreDispatchResult | null = null;
  if (composedIdmlStatBefore) {
    const composedIdmlBuffer = await readFile(composedIdmlStatBefore.canonicalPath);
    const actualComposedSha = createHash('sha256').update(composedIdmlBuffer).digest('hex');
    if (actualComposedSha !== composedIdmlStatBefore.sha256) {
      throw new Error('COMPOSED_IDML_READ_HASH_MISMATCH: composed IDML changed during read.');
    }
    composedPreDispatch = await runComposedIdmlPreDispatchGate({
      request,
      guards: placementGuards,
      docxBuffer,
      docxStat,
      composedIdmlBuffer,
      composedIdmlStat: composedIdmlStatBefore,
      fingerprint,
      effectiveContext: { ...request.semanticContext, approvedOperationIds: approvedSet },
    });
  } else if (placementGuards.overflowLayout !== undefined) {
    await validateDirectDocxOverflowPreDispatch({
      docxBuffer,
      docxSha256: docxStat.sha256,
      targetStoryId: request.targetStoryId,
      guards: placementGuards,
    });
  }

  const runDir = await ensureSafePublishingDirectory(
    workspaceRoot,
    request.options?.outputDir,
    runId,
    request.options?.authorizedOutputRoot,
  );
  const plannedWorkingInddPath = path.join(runDir, request.templateInddPath ? `template-working-${runId}.indd` : `fixture-${runId}.indd`);
  const plannedWorkingIdmlPath = path.join(runDir, `composed-working-${runId}.idml`);
  const plannedDerivativeInddPath = path.join(runDir, `derivative-${runId}.indd`);
  const plannedProofPdfPath = path.join(runDir, `proof-${runId}.pdf`);

  const effectiveLockFilePath = commitDispatchIntent
    ? COORDINATED_HOST_LOCK_PATH
    : (request.options?.durableLockOptions?.lockFilePath ?? COORDINATED_HOST_LOCK_PATH);
  const hostRuntimeJsxPath = path.resolve(request.options?.hostRuntimeJsxPath ?? DEFAULT_HOST_RUNTIME_JSX_PATH);
  const runnerAppName = request.options?.durableLockOptions?.hostIdentity;
  const createRunner = (lock: AcquiredDurableHostLock): AppleEventScriptRunner =>
    request.options?.runner ?? createOsascriptAppleEventRunner({
      durableLock: lock,
      expectedLockFilePath: effectiveLockFilePath,
      hostRuntimeJsxPath,
      ...(runnerAppName ? { appName: runnerAppName } : {}),
      ...(assertDispatchFresh ? { beforeSpawn: createFirstDocumentSpawnFence(assertDispatchFresh) } : {}),
    });

  const recoveryStore = request.options?.recoveryStore ?? new DurableRecoveryStore(workspaceRoot);
  if (await recoveryStore.getJobRecord(request.jobId)) {
    throw new Error('NATIVE_JOB_REPLAY_REFUSED: this job ID already has a durable recovery record');
  }
  const invocationDigest = createHash('sha256').update(canonicalizeUtf8NfcJson({
    jobId: request.jobId,
    actorId: approval.actorId,
    operationId: approval.operationId,
    operation: approval.operation,
    sourceDocxSha256: docxStat.sha256,
    templateInddSha256,
    templateInddPath: request.templateInddPath ?? null,
    ...(composedIdmlSha256 !== null ? { composedIdmlSha256 } : {}),
    targetStoryId: request.targetStoryId,
    expectedVersion: request.expectedVersion,
    planVersion: request.currentPlanVersion,
    documentFingerprint: approval.documentFingerprint,
    outputScope: expectedOutputScope,
    expiresAt: approval.expiresAt,
    approvalSignature: approval.signature,
    claimId: request.admissionClaim!.claimId,
  }), 'utf8').digest('hex');
  // Coordinated executions are uniquely claimed by the transactional authority.
  // Legacy filesystem claims would strand an operation if retirement wins before intent.
  if (!commitDispatchIntent) await claimDurableNativeInvocation(request.jobId, approval.operationId, invocationDigest, effectiveLockFilePath);
  await recoveryStore.recordTransition(request.jobId, 'PENDING', {
    runId,
    runDir,
    workingInddPath: composedIdmlStatBefore ? plannedWorkingIdmlPath : plannedWorkingInddPath,
    destinationInddPath: plannedDerivativeInddPath,
    destinationPdfPath: plannedProofPdfPath,
    targetStoryId: request.targetStoryId,
    docxSha256: docxStat.sha256,
    expectedVersion: request.expectedVersion,
    details: { requestDigest: invocationDigest, operationId: approval.operationId, claimId: request.admissionClaim!.claimId },
  });

  // Persist the intended lock identity before creating its file. If acquisition
  // is interrupted, only the explicit stopped-owner recovery path may retire it.
  const reservedLockId = commitDispatchIntent ? randomUUID() : undefined;
  if (commitDispatchIntent) {
    if (!prepareHostLock || !reservedLockId) throw new Error('ERR_NATIVE_HOST_PREBIND_REQUIRED');
    prepareHostLock({ jobId: request.jobId, hostLockId: reservedLockId, runDir });
  }

  return {
    composedMode,
    approvedPdfExportPreset,
    startTotalMs,
    workspaceRoot,
    runId,
    runDir,
    docxStat,
    docxBuffer,
    templateStatBefore,
    composedIdmlStatBefore,
    composedPreDispatch,
    placementGuards,
    approvedSet,
    plannedWorkingInddPath,
    plannedWorkingIdmlPath,
    plannedDerivativeInddPath,
    plannedProofPdfPath,
    effectiveLockFilePath,
    createRunner,
    recoveryStore,
    jobLifecycleHooks,
    reservedLockId,
  };
}

export interface HostPreflightSummary {
  readonly name: string;
  readonly version: string;
  readonly modalState: boolean;
  readonly documentCount: number;
}

export interface HostPreflightAndDispatchResult {
  readonly hostInfo: HostPreflightSummary;
  readonly jobDispatchReceipt: NativeJobDispatchTransitionReceipt;
  readonly preflightMs: number;
}

export interface WorkingDocumentStageResult {
  readonly nativeDocId: number;
  readonly workingInddPath: string | null;
  readonly workingIdmlCopyStat: FileDigestAndStat | null;
  readonly effectiveStoryId: string;
  readonly fixtureMs: number;
}

export interface PublishingStageMutableState {
  placementReceipt: NativeDocxPlacementReceipt | null;
  derivativeReceipt: InddDerivativeReceipt | null;
  pdfReceipt: NativePdfProofReceipt | null;
  preSaveMapping: IdmlToNativeIdentityMapping | null;
  postReopenMapping: IdmlToNativeIdentityMapping | null;
  preSaveTextFidelity: NativeStoryTextFidelityResult | null;
  postReopenTextFidelity: NativeStoryTextFidelityResult | null;
  preSaveTypography: ComposedNativeTypographyVerificationResult | null;
  postReopenTypography: ComposedNativeTypographyVerificationResult | null;
  readonly reopenedHandleRef: { current: { nativeDocumentId: number; filePath: string } | null };
  placementMs: number;
  derivativeSaveMs: number;
  pdfExportMs: number;
}

export function createPublishingStageState(): PublishingStageMutableState {
  return {
    placementReceipt: null,
    derivativeReceipt: null,
    pdfReceipt: null,
    preSaveMapping: null,
    postReopenMapping: null,
    preSaveTextFidelity: null,
    postReopenTextFidelity: null,
    preSaveTypography: null,
    postReopenTypography: null,
    reopenedHandleRef: { current: null },
    placementMs: 0,
    derivativeSaveMs: 0,
    pdfExportMs: 0,
  };
}

export async function runHostPreflightAndCommitDispatch(params: {
  readonly request: NativePublishingRequest;
  readonly lock: AcquiredDurableHostLock;
  readonly runner: AppleEventScriptRunner;
  readonly recoveryStore: DurableRecoveryStore;
  readonly jobLifecycleHooks: NativeJobLifecycleHooks;
  readonly recordPostDispatchBarrier: PostDispatchBarrierRecorder;
  readonly commitDispatchIntent?: CommitNativeDispatchIntent;
  readonly runId: string;
  readonly runDir: string;
  readonly composedIdmlMode: boolean;
  readonly plannedWorkingInddPath: string;
  readonly plannedWorkingIdmlPath: string;
  readonly plannedDerivativeInddPath: string;
  readonly plannedProofPdfPath: string;
}): Promise<HostPreflightAndDispatchResult> {
  const {
    request,
    lock,
    runner,
    recoveryStore,
    jobLifecycleHooks,
    recordPostDispatchBarrier,
    commitDispatchIntent,
    runId,
    runDir,
    composedIdmlMode,
    plannedWorkingInddPath,
    plannedWorkingIdmlPath,
    plannedDerivativeInddPath,
    plannedProofPdfPath,
  } = params;

  await recoveryStore.recordTransition(request.jobId, 'ACQUIRED', {
    runId,
    hostLockId: lock.payload.lockId,
  });

  // A read-only host event can still outlive its caller. Keep the
  // machine-wide lease if its outcome is unknown, just as for a mutation.
  const observeHost = async (stepName: 'preflight-idle-check' | 'preflight-dispatch-check') => {
    const trackedRunner: AppleEventScriptRunner = async (input) => {
      await lock.transitionState('dispatched', { step: stepName, operation: 'preflight-host' });
      const response = await runner(input);
      await lock.transitionState('response-received', { step: stepName });
      return response;
    };
    return await assertHostIdleAndClean(trackedRunner, { runDir, timeoutMs: 10_000, stepName });
  };
  const recordObservationFailure = async (error: unknown, stage: string) => {
    if (lock.state === 'dispatched') {
      await recordPostDispatchBarrier({
        primaryError: error,
        reason: String(error),
        stage,
        recordMetadata: {
          details: { dispatchEvidence: 'host-preflight-outcome-unknown', hostIdentity: lock.payload.hostIdentity, step: stage, error: String(error) },
        },
      });
    } else {
      await recoveryStore.recordTransition(request.jobId, 'FAILED', {
        details: { dispatchEvidence: 'no-native-document-command-dispatched', step: stage, error: String(error) },
      });
      await jobLifecycleHooks.onFailed({ jobId: request.jobId, error: String(error), stage });
      if (lock.state === 'response-received' || lock.state === 'reserved') {
        try {
          await lock.release('pre-dispatch-refused');
        } catch {
          // Preserve primary pre-dispatch refusal error; fail closed if lock release fails.
        }
      }
    }
  };

  // The coordinator commits its durable intent synchronously while the
  // canonical machine-wide lock is held, before even a read-only host event.
  let coordinatedReceipt: NativeJobDispatchTransitionReceipt | undefined;
  if (commitDispatchIntent) {
    try {
      coordinatedReceipt = assertValidDispatchTransitionReceipt(
        commitDispatchIntent({ jobId: request.jobId, hostLockId: lock.payload.lockId, runDir }),
        request.jobId,
        lock.payload.lockId,
      );
    } catch (error) {
      await recoveryStore.recordTransition(request.jobId, 'FAILED', {
        details: { dispatchEvidence: 'no-native-command-dispatched', step: 'commit-dispatch-intent', error: String(error) },
      });
      throw error;
    }
  }

  // Step A: Host Preflight (verify idle, responsive, modalState === false, documentCount === 0)
  const startPreflight = performance.now();
  let hostCheck: Awaited<ReturnType<typeof assertHostIdleAndClean>>;
  try {
    hostCheck = await observeHost('preflight-idle-check');
  } catch (error) {
    await recordObservationFailure(error, 'host-preflight');
    throw error;
  }
  const preflightMs = Math.round((performance.now() - startPreflight) * 100) / 100;
  const hostInfo: HostPreflightSummary = {
    name: hostCheck.hostName,
    version: hostCheck.hostVersion,
    modalState: hostCheck.modalState,
    documentCount: hostCheck.openDocCount,
  };

  // R07: Transition durable job state (queued -> running) inside the host lock BEFORE first dispatch
  // and strictly validate the returned durable transition receipt.
  let jobDispatchReceipt: NativeJobDispatchTransitionReceipt;
  try {
    const rawDispatchReceipt = coordinatedReceipt ?? await jobLifecycleHooks.onBeforeDispatch({
      jobId: request.jobId,
      hostLockId: lock.payload.lockId,
      runDir,
    });
    jobDispatchReceipt = assertValidDispatchTransitionReceipt(
      rawDispatchReceipt,
      request.jobId,
      lock.payload.lockId,
    );
  } catch (error) {
    await recoveryStore.recordTransition(request.jobId, 'FAILED', {
      details: { dispatchEvidence: 'no-native-command-dispatched', step: 'before-dispatch-hook', error: String(error) },
    });
    if (lock.state === 'response-received' || lock.state === 'reserved') {
      try {
        await lock.release('pre-dispatch-refused');
      } catch {
        // Preserve primary pre-dispatch error; fail closed if lock release fails.
      }
    }
    throw error;
  }

  // Hooks may take time. Re-observe under the held host lock immediately
  // before dispatch, and preserve a pre-dispatch failure as such.
  try {
    const fresh = await observeHost('preflight-dispatch-check');
    if (fresh.hostName !== hostCheck.hostName || fresh.hostVersion !== hostCheck.hostVersion) {
      throw new Error('HOST_IDENTITY_CHANGED: host changed before dispatch');
    }
  } catch (error) {
    await recordObservationFailure(error, 'dispatch-preflight');
    throw error;
  }

  // Transition lock state to dispatched and record EXECUTING state
  const initialStepLabel = composedIdmlMode ? 'opening-composed-idml' : 'creating-fixture';
  await lock.transitionState('dispatched', { runId, step: initialStepLabel });
  await recoveryStore.recordTransition(request.jobId, 'EXECUTING', {
    runId,
    workingInddPath: composedIdmlMode ? plannedWorkingIdmlPath : plannedWorkingInddPath,
    destinationInddPath: plannedDerivativeInddPath,
    destinationPdfPath: plannedProofPdfPath,
    details: { step: initialStepLabel, host: hostInfo },
  });

  return { hostInfo, jobDispatchReceipt, preflightMs };
}

export async function prepareWorkingDocumentStage(params: {
  readonly request: NativePublishingRequest;
  readonly runner: AppleEventScriptRunner;
  readonly recoveryStore: DurableRecoveryStore;
  readonly recordPostDispatchBarrier: PostDispatchBarrierRecorder;
  readonly runDir: string;
  readonly composedIdmlStatBefore: FileDigestAndStat | null;
  readonly templateStatBefore: FileDigestAndStat | null;
  readonly plannedWorkingInddPath: string;
  readonly plannedWorkingIdmlPath: string;
  readonly plannedDerivativeInddPath: string;
  readonly plannedProofPdfPath: string;
}): Promise<WorkingDocumentStageResult> {
  const {
    request,
    runner,
    recoveryStore,
    recordPostDispatchBarrier,
    runDir,
    composedIdmlStatBefore,
    templateStatBefore,
    plannedWorkingInddPath,
    plannedWorkingIdmlPath,
    plannedDerivativeInddPath,
    plannedProofPdfPath,
  } = params;

  // Step B: Create isolated working fixture in runDir (or copy template / composed IDML and open copy)
  const startFixture = performance.now();
  let nativeDocId: number;
  let workingInddPath: string | null = null;
  let workingIdmlCopyStat: FileDigestAndStat | null = null;
  let effectiveStoryId = request.targetStoryId;

  try {
    if (composedIdmlStatBefore) {
      await copyFile(composedIdmlStatBefore.canonicalPath, plannedWorkingIdmlPath);
      workingIdmlCopyStat = await verifyAndHashRegularFile(plannedWorkingIdmlPath);
      if (workingIdmlCopyStat.sha256 !== composedIdmlStatBefore.sha256) {
        throw new Error(
          `COMPOSED_IDML_COPY_MISMATCH: working copy SHA-256 (${workingIdmlCopyStat.sha256}) does not match source (${composedIdmlStatBefore.sha256}).`,
        );
      }
      const openDispatch = await runner({
        runDir,
        stepName: '02-open-composed-idml',
        params: {
          operation: 'open-target-document',
          filePath: workingIdmlCopyStat.canonicalPath,
          allowedFolder: runDir,
          allowUnsaved: true,
        },
        timeoutMs: request.options?.timeoutMs ?? 15_000,
      });
      if (!openDispatch.parsedResult || !openDispatch.parsedResult.ok) {
        throw new Error(`Composed IDML opening failed: ${String(openDispatch.parsedResult?.error ?? 'unknown')}`);
      }
      nativeDocId = Number(openDispatch.parsedResult.documentId);
      if (!Number.isFinite(nativeDocId)) {
        throw new Error('Composed IDML opening failed: host did not return a valid numeric documentId.');
      }
      workingInddPath = null;
    } else if (request.templateInddPath && templateStatBefore) {
      // Source Immutability: template was hashed before approval verification; copy to runDir so source template is never opened for write
      const templateWorkingCopy = plannedWorkingInddPath;
      await copyFile(templateStatBefore.canonicalPath, templateWorkingCopy);

      // Open isolated working copy
      const openDispatch = await runner({
        runDir,
        stepName: '02-open-template-copy',
        params: {
          operation: 'open-target-document',
          filePath: templateWorkingCopy,
          allowedFolder: runDir,
        },
        timeoutMs: request.options?.timeoutMs ?? 15_000,
      });
      if (!openDispatch.parsedResult || !openDispatch.parsedResult.ok) {
        throw new Error(`Template opening failed: ${String(openDispatch.parsedResult?.error ?? 'unknown')}`);
      }
      nativeDocId = Number(openDispatch.parsedResult.documentId);
      workingInddPath = String(openDispatch.parsedResult.filePath);
    } else {
      // Create disposable synthetic fixture
      const fixturePath = plannedWorkingInddPath;
      const createDispatch = await runner({
        runDir,
        stepName: '02-create-fixture',
        params: {
          operation: 'create-synthetic-fixture',
          expectedOutputDir: runDir,
          expectedOutputPath: fixturePath,
        },
        timeoutMs: request.options?.timeoutMs ?? 15_000,
      });
      if (!createDispatch.parsedResult.ok) {
        throw new Error(`Synthetic fixture creation failed: ${String(createDispatch.parsedResult.error ?? 'unknown')}`);
      }
      const createReceipt = createDispatch.parsedResult.receipt as { documentId?: string; fullName?: string; storyId?: string } | undefined;
      nativeDocId = Number(createReceipt?.documentId ?? createDispatch.parsedResult.documentId);
      workingInddPath = String(createReceipt?.fullName ?? createDispatch.parsedResult.savedPath);

      if (createReceipt?.storyId && request.targetStoryId === 'auto') {
        effectiveStoryId = createReceipt.storyId;
      }
    }
  } catch (fixtureError) {
    // Dispatch may have created/opened a document before returning an
    // error or losing its response. Persist the barrier before unwinding.
    await recordPostDispatchBarrier({
      primaryError: fixtureError,
      reason: String(fixtureError),
      stage: 'fixture-dispatch-outcome-ambiguous',
      recordMetadata: {
        workingInddPath: composedIdmlStatBefore ? plannedWorkingIdmlPath : plannedWorkingInddPath,
        destinationInddPath: plannedDerivativeInddPath,
        destinationPdfPath: plannedProofPdfPath,
        details: { error: String(fixtureError), step: 'fixture-dispatch-outcome-ambiguous' },
      },
    });
    throw fixtureError;
  }
  const fixtureMs = Math.round((performance.now() - startFixture) * 100) / 100;

  await recoveryStore.recordTransition(request.jobId, 'EXECUTING', {
    nativeDocId,
    workingInddPath: workingInddPath ?? plannedWorkingIdmlPath,
    details: { step: composedIdmlStatBefore ? 'composed-idml-ready' : 'fixture-ready' },
  });

  return { nativeDocId, workingInddPath, workingIdmlCopyStat, effectiveStoryId, fixtureMs };
}

export async function runComposedIdmlPublishingStage(params: {
  readonly request: NativePublishingRequest;
  readonly lock: AcquiredDurableHostLock;
  readonly runner: AppleEventScriptRunner;
  readonly derivativeRunner: AppleEventScriptRunner;
  readonly runDir: string;
  readonly nativeDocId: number;
  readonly effectiveStoryId: string;
  readonly docxStat: FileDigestAndStat;
  readonly composedIdmlStatBefore: FileDigestAndStat;
  readonly composedPreDispatch: ComposedIdmlPreDispatchResult;
  readonly composedMode: 'live-qualification' | 'synthetic-harness';
  readonly hostInfo: HostPreflightSummary;
  readonly approvedPdfExportPreset: string;
  readonly plannedDerivativeInddPath: string;
  readonly plannedProofPdfPath: string;
  readonly state: PublishingStageMutableState;
}): Promise<void> {
  const {
    request,
    lock,
    runner,
    derivativeRunner,
    runDir,
    nativeDocId,
    effectiveStoryId,
    docxStat,
    composedIdmlStatBefore,
    composedPreDispatch,
    composedMode,
    hostInfo,
    approvedPdfExportPreset,
    plannedDerivativeInddPath,
    plannedProofPdfPath,
    state,
  } = params;

  // Step C (composed-IDML mode): Pre-save inspection & verification (NEVER call placeDocxIntoNativeStory)
  const startPreSaveInspect = performance.now();
  const preSaveReport = await inspectComposedNativeDocument({
    runDir,
    stepName: '03-inspect-composed-pre-save',
    targetDocument: {
      nativeDocumentId: nativeDocId,
      filePath: null,
    },
    allowUnsaved: true,
    includeStoryContents: true,
    runner,
    timeoutMs: request.options?.timeoutMs,
  });
  if (preSaveReport.document.pageCount < 2) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_COMPOSED_INSPECTION_FAILED',
      `Pre-save native document must have >= 2 pages, got ${preSaveReport.document.pageCount}.`,
    );
  }
  state.preSaveMapping = buildAndVerifyIdmlToNativeIdentityMapping({
    idmlReport: composedPreDispatch.composedReport,
    nativeReport: preSaveReport,
    expectedStoryId: effectiveStoryId,
    expectedOrderedFrameIds: composedPreDispatch.expectedOrderedFrameIds,
    expectedBlocks: composedPreDispatch.expectedBlocks,
    stage: 'pre-save',
  });
  const preSaveNativeStory = preSaveReport.stories.find((s) => s.id === state.preSaveMapping!.nativeStoryId);
  state.preSaveTextFidelity = verifyNativeStoryTextFidelity({
    expectedBlocks: composedPreDispatch.expectedBlocks,
    nativeStoryContents: preSaveNativeStory?.contents ?? null,
  });
  state.preSaveTypography = verifyComposedNativeTypographyAndFonts({
    nativeReport: preSaveReport,
    targetNativeStoryId: state.preSaveMapping.nativeStoryId,
    mappedNativeFrameIds: state.preSaveMapping.frameMappings.map((m) => m.nativeFrameId),
    expectedBlocks: composedPreDispatch.expectedBlocks,
    expectedFontFamilies: composedPreDispatch.effectiveExpectedFontFamilies,
    expectedStyleMetrics: composedPreDispatch.effectiveExpectedStyleMetrics,
  });
  state.placementMs = Math.round((performance.now() - startPreSaveInspect) * 100) / 100;

  await lock.heartbeat({ step: 'saving-derivative-indd' });

  // Step D: Save + close + reopen derivative INDD, then post-reopen inspection & verification
  const startDerivative = performance.now();
  state.derivativeReceipt = await produceEditableInddDerivative({
    runDir,
    targetDocument: {
      nativeDocumentId: nativeDocId,
      filePath: null,
    },
    allowUnsavedTarget: true,
    destinationInddPath: plannedDerivativeInddPath,
    allowedFolder: runDir,
    sourceFilesToProtect: [docxStat.canonicalPath, composedIdmlStatBefore.canonicalPath],
    runner: derivativeRunner,
    timeoutMs: request.options?.timeoutMs,
    verifyReopen: true,
  });
  const activeDocHandle = {
    nativeDocumentId: state.derivativeReceipt.reopenedNativeDocumentId ?? nativeDocId,
    filePath: state.derivativeReceipt.derivativeInddPath,
  };
  state.reopenedHandleRef.current = activeDocHandle;

  await lock.heartbeat({ step: 'inspecting-composed-post-reopen' });

  const postReopenReport = await inspectComposedNativeDocument({
    runDir,
    stepName: '06-inspect-composed-post-reopen',
    targetDocument: activeDocHandle,
    allowUnsaved: false,
    includeStoryContents: true,
    runner,
    timeoutMs: request.options?.timeoutMs,
  });
  if (postReopenReport.document.pageCount < 2) {
    throw new ComposedIdmlVerificationError(
      'NATIVE_COMPOSED_INSPECTION_FAILED',
      `Post-reopen native document must have >= 2 pages, got ${postReopenReport.document.pageCount}.`,
    );
  }
  state.postReopenMapping = buildAndVerifyIdmlToNativeIdentityMapping({
    idmlReport: composedPreDispatch.composedReport,
    nativeReport: postReopenReport,
    expectedStoryId: effectiveStoryId,
    expectedOrderedFrameIds: composedPreDispatch.expectedOrderedFrameIds,
    expectedBlocks: composedPreDispatch.expectedBlocks,
    stage: 'post-reopen',
  });
  const postReopenNativeStory = postReopenReport.stories.find((s) => s.id === state.postReopenMapping!.nativeStoryId);
  state.postReopenTextFidelity = verifyNativeStoryTextFidelity({
    expectedBlocks: composedPreDispatch.expectedBlocks,
    nativeStoryContents: postReopenNativeStory?.contents ?? null,
  });
  state.postReopenTypography = verifyComposedNativeTypographyAndFonts({
    nativeReport: postReopenReport,
    targetNativeStoryId: state.postReopenMapping.nativeStoryId,
    mappedNativeFrameIds: state.postReopenMapping.frameMappings.map((m) => m.nativeFrameId),
    expectedBlocks: composedPreDispatch.expectedBlocks,
    expectedFontFamilies: composedPreDispatch.effectiveExpectedFontFamilies,
    expectedStyleMetrics: composedPreDispatch.effectiveExpectedStyleMetrics,
  });
  state.derivativeSaveMs = Math.round((performance.now() - startDerivative) * 100) / 100;

  await lock.heartbeat({ step: 'exporting-pdf-proof' });

  // Step E: Export & inspect multi-page PDF proof
  const startPdf = performance.now();
  const expectedParagraphs = composedPreDispatch.expectedBlocks.map((b) => b.text);
  if (composedMode === 'live-qualification') {
    state.pdfReceipt = await exportNativePdfProof({
      runDir,
      targetDocument: activeDocHandle,
      destinationPdfPath: plannedProofPdfPath,
      allowedFolder: runDir,
      pdfExportPreset: approvedPdfExportPreset,
      jobId: request.jobId,
      sourceSha256: docxStat.sha256,
      derivativeSha256: state.derivativeReceipt.derivativeSha256,
      hostVersion: `${hostInfo.name} ${hostInfo.version}`,
      runner,
      timeoutMs: request.options?.timeoutMs,
      minPageCount: 2,
      expectedTextParagraphs: expectedParagraphs,
      prohibitCustomInspector: true,
      allowDiagnosticFallback: false,
      requireFullCapabilityExtractor: true,
      rejectUnexpectedText: true,
    });
    assertLivePdfQualificationAcceptance(state.pdfReceipt, expectedParagraphs);
  } else {
    state.pdfReceipt = await exportNativePdfProof({
      runDir,
      targetDocument: activeDocHandle,
      destinationPdfPath: plannedProofPdfPath,
      allowedFolder: runDir,
      pdfExportPreset: approvedPdfExportPreset,
      jobId: request.jobId,
      sourceSha256: docxStat.sha256,
      derivativeSha256: state.derivativeReceipt.derivativeSha256,
      hostVersion: `${hostInfo.name} ${hostInfo.version}`,
      runner,
      timeoutMs: request.options?.timeoutMs,
      minPageCount: 2,
      expectedTextParagraphs: expectedParagraphs,
      prohibitCustomInspector: false,
      allowDiagnosticFallback: Boolean(request.options?.allowDiagnosticFallback),
      requireFullCapabilityExtractor: false,
      rejectUnexpectedText: true,
      pdfInspector: request.options?.pdfInspector,
      ...(request.options?.popplerSearchDirs !== undefined
        ? { popplerSearchDirs: request.options.popplerSearchDirs }
        : {}),
    });
  }
  state.pdfExportMs = Math.round((performance.now() - startPdf) * 100) / 100;
}

export async function runDocxPlacementPublishingStage(params: {
  readonly request: NativePublishingRequest;
  readonly lock: AcquiredDurableHostLock;
  readonly runner: AppleEventScriptRunner;
  readonly derivativeRunner: AppleEventScriptRunner;
  readonly runDir: string;
  readonly docxBuffer: Buffer;
  readonly docxStat: FileDigestAndStat;
  readonly nativeDocId: number;
  readonly workingInddPath: string;
  readonly effectiveStoryId: string;
  readonly effectiveContext: SemanticDocumentContext;
  readonly placementGuards: ExhaustivePlacementGuardFields;
  readonly hostInfo: HostPreflightSummary;
  readonly approvedPdfExportPreset: string;
  readonly verifyReopen: boolean;
  readonly plannedDerivativeInddPath: string;
  readonly plannedProofPdfPath: string;
  readonly state: PublishingStageMutableState;
}): Promise<void> {
  const {
    request,
    lock,
    runner,
    derivativeRunner,
    runDir,
    docxBuffer,
    docxStat,
    nativeDocId,
    workingInddPath,
    effectiveStoryId,
    effectiveContext,
    placementGuards,
    hostInfo,
    approvedPdfExportPreset,
    verifyReopen,
    plannedDerivativeInddPath,
    plannedProofPdfPath,
    state,
  } = params;

  // Step C: Roadmap Task #06 — Native DOCX placement into authorized Story
  const startPlacement = performance.now();
  state.placementReceipt = await placeDocxIntoNativeStory(
    buildDirectDocxPlacementRequest(
      {
        runDir,
        docxBuffer,
        docxSha256: docxStat.sha256,
        targetDocument: {
          nativeDocumentId: nativeDocId,
          filePath: workingInddPath,
        },
        targetStoryId: effectiveStoryId,
        semanticContext: effectiveContext,
        operationId: request.approvedOperationId,
        runner,
        timeoutMs: request.options?.timeoutMs,
      },
      placementGuards,
    ),
  );
  state.placementMs = Math.round((performance.now() - startPlacement) * 100) / 100;

  await lock.heartbeat({ step: 'saving-derivative-indd' });

  // Step D: Roadmap Task #07 — Editable INDD derivative production
  const startDerivative = performance.now();
  state.derivativeReceipt = await produceEditableInddDerivative({
    runDir,
    targetDocument: {
      nativeDocumentId: nativeDocId,
      filePath: workingInddPath,
    },
    destinationInddPath: plannedDerivativeInddPath,
    allowedFolder: runDir,
    sourceFilesToProtect: request.templateInddPath
      ? [docxStat.canonicalPath, request.templateInddPath]
      : [docxStat.canonicalPath],
    runner: derivativeRunner,
    timeoutMs: request.options?.timeoutMs,
    verifyReopen,
  });
  state.derivativeSaveMs = Math.round((performance.now() - startDerivative) * 100) / 100;

  await lock.heartbeat({ step: 'exporting-pdf-proof' });

  // Step E: Roadmap Task #08 — Native PDF proof export
  const startPdf = performance.now();
  const activeDocHandle = {
    nativeDocumentId: state.derivativeReceipt.reopenedNativeDocumentId ?? nativeDocId,
    filePath: state.derivativeReceipt.derivativeInddPath,
  };
  state.pdfReceipt = await exportNativePdfProof({
    runDir,
    targetDocument: activeDocHandle,
    destinationPdfPath: plannedProofPdfPath,
    allowedFolder: runDir,
    pdfExportPreset: approvedPdfExportPreset,
    jobId: request.jobId,
    sourceSha256: docxStat.sha256,
    derivativeSha256: state.derivativeReceipt.derivativeSha256,
    hostVersion: `${hostInfo.name} ${hostInfo.version}`,
    runner,
    timeoutMs: request.options?.timeoutMs,
  });
  state.pdfExportMs = Math.round((performance.now() - startPdf) * 100) / 100;
}
