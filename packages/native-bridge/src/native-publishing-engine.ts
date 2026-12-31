import { realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  COORDINATED_HOST_LOCK_PATH,
  resolveMachineWideLockFilePath,
  withDurableHostLock,
} from './durable-host-lock.ts';
import {
  createPostDispatchBarrierRecorder,
  type NativePublishingRequest,
  type VerifyNativePublishingApproval,
} from './native-publishing-admission.ts';
import {
  assembleProvenanceReceiptAndFinalize,
  runSafeCloseCleanupStage,
  verifyPostCloseSourceImmutabilityAndCleanup,
  type NativePublishingEngineReceipt,
} from './native-publishing-finalize.ts';
import {
  createPublishingStageState,
  prepareNativePublishingInvocation,
  prepareWorkingDocumentStage,
  runHostPreflightAndCommitDispatch,
  type CommitNativeDispatchIntent,
  type PrepareNativeHostLock,
} from './native-publishing-stages.ts';
import {
  hasForbiddenLiveOptions,
  isValidCoordinatedDispatchArgs,
  resolveEffectiveSemanticContext,
  runSelectedPublishingBranch,
} from './r13/engine-runner-helpers.ts';
import { DurableRecoveryStore } from './recovery-engine.ts';

export {
  APPROVED_PDF_EXPORT_PRESETS,
  DEFAULT_PDF_EXPORT_PRESET,
  MAX_APPROVAL_LIFETIME_MS,
  assertApprovedPdfExportPreset,
  signNativePublishingApproval,
  verifyNativePublishingApprovalWithKey,
  type AdmissionClaimBinding,
  type AdmissionClaimVerificationContext,
  type AdmissionClaimVerifier,
  type NativeJobDispatchTransitionReceipt,
  type NativeJobLifecycleHooks,
  type NativePublishingApproval,
  type NativePublishingEngineOptions,
  type NativePublishingRequest,
  type PostDispatchBarrierDiagnostics,
  type VerifyNativePublishingApproval,
} from './native-publishing-admission.ts';
export { ensureSafePublishingDirectory } from './native-publishing-confinement.ts';
export {
  type ComposedIdmlQualificationSummary,
  type NativePublishingEngineReceipt,
} from './native-publishing-finalize.ts';
export {
  type CommitNativeDispatchIntent,
  type PrepareNativeHostLock,
} from './native-publishing-stages.ts';
export {
  SyntheticPilotError,
  runSyntheticNativePublishingPilot,
  type SyntheticHostObservationClaim,
  type SyntheticNativePublishingPilotEvidence,
  type SyntheticNativePublishingPilotInput,
  type SyntheticPilotApprovalRecord,
  type SyntheticPilotClaimHooks,
  type SyntheticPilotErrorCode,
} from './native-publishing-synthetic-pilot.ts';
export type {
  ExhaustivePlacementGuardFields,
  PlacementGuardFields,
} from './placement-guard-builder.ts';
export {
  buildDirectDocxPlacementRequest,
  buildPlacementGuardFields,
} from './placement-guard-builder.ts';

// Direct callers have no authority to dispatch a native operation.
export async function executeNativePublishingPipeline(
  _request: NativePublishingRequest,
): Promise<NativePublishingEngineReceipt> {
  throw new Error('ERR_COORDINATED_NATIVE_DISPATCH_REQUIRED: use the server coordinator');
}

export async function executeCoordinatedNativePublishingPipeline(
  request: NativePublishingRequest,
  commitDispatchIntent: CommitNativeDispatchIntent,
  trustedDataRoot: string,
  prepareHostLock: PrepareNativeHostLock,
  assertDispatchFresh: () => void,
  verifyApproval?: VerifyNativePublishingApproval,
): Promise<NativePublishingEngineReceipt> {
  if (
    !path.isAbsolute(trustedDataRoot) ||
    !isValidCoordinatedDispatchArgs({ commitDispatchIntent, prepareHostLock, assertDispatchFresh, trustedDataRoot, verifyApproval })
  ) {
    throw new Error('ERR_TRUSTED_NATIVE_COORDINATOR_REQUIRED');
  }
  if (process.env.FOLIOWEAVE_HOST_LOCK_PATH !== undefined || hasForbiddenLiveOptions(request.options)) {
    throw new Error('ERR_LIVE_NATIVE_OVERRIDE_FORBIDDEN');
  }
  const canonicalRoot = await realpath(trustedDataRoot);
  if (canonicalRoot !== path.resolve(trustedDataRoot)) throw new Error('ERR_NONCANONICAL_NATIVE_DATA_ROOT');
  return executeNativePublishingPipelineInternal(
    { ...request, options: { ...request.options, recoveryStore: new DurableRecoveryStore(canonicalRoot) } },
    { commitDispatchIntent, prepareHostLock, assertDispatchFresh, verifyApproval },
  );
}

// Test-only entry. A supplied runner is mandatory, so this path can never
// fall back to the AppleEvent runner.
export async function executeSyntheticNativePublishingPipeline(
  request: NativePublishingRequest,
  verifyApproval?: VerifyNativePublishingApproval,
): Promise<NativePublishingEngineReceipt> {
  if (!process.env.NODE_TEST_CONTEXT || typeof request.options?.runner !== 'function') {
    throw new Error('ERR_SYNTHETIC_NATIVE_TEST_RUNNER_REQUIRED');
  }
  return executeNativePublishingPipelineInternal(request, { verifyApproval });
}

interface InternalPipelineHooks {
  readonly commitDispatchIntent?: CommitNativeDispatchIntent;
  readonly prepareHostLock?: PrepareNativeHostLock;
  readonly assertDispatchFresh?: () => void;
  readonly verifyApproval?: VerifyNativePublishingApproval;
}

async function runLockedNativePublishing(
  prepared: Awaited<ReturnType<typeof prepareNativePublishingInvocation>> & { readonly request: NativePublishingRequest },
  lock: Parameters<Parameters<typeof withDurableHostLock>[1]>[0],
  commitDispatchIntent?: CommitNativeDispatchIntent,
): Promise<NativePublishingEngineReceipt> {
  const { request } = prepared;
  const recordPostDispatchBarrier = createPostDispatchBarrierRecorder({
    jobId: request.jobId,
    lock,
    recoveryStore: prepared.recoveryStore,
    jobLifecycleHooks: prepared.jobLifecycleHooks,
  });

  const { hostInfo, jobDispatchReceipt, preflightMs } = await runHostPreflightAndCommitDispatch({
    request,
    lock,
    runner: prepared.runner,
    recoveryStore: prepared.recoveryStore,
    jobLifecycleHooks: prepared.jobLifecycleHooks,
    recordPostDispatchBarrier,
    commitDispatchIntent,
    runId: prepared.runId,
    runDir: prepared.runDir,
    composedIdmlMode: Boolean(prepared.composedIdmlStatBefore),
    plannedWorkingInddPath: prepared.plannedWorkingInddPath,
    plannedWorkingIdmlPath: prepared.plannedWorkingIdmlPath,
    plannedDerivativeInddPath: prepared.plannedDerivativeInddPath,
    plannedProofPdfPath: prepared.plannedProofPdfPath,
  });

  const { nativeDocId, workingInddPath, workingIdmlCopyStat, effectiveStoryId, fixtureMs } =
    await prepareWorkingDocumentStage({
      request,
      runner: prepared.runner,
      recoveryStore: prepared.recoveryStore,
      recordPostDispatchBarrier,
      runDir: prepared.runDir,
      composedIdmlStatBefore: prepared.composedIdmlStatBefore,
      templateStatBefore: prepared.templateStatBefore,
      plannedWorkingInddPath: prepared.plannedWorkingInddPath,
      plannedWorkingIdmlPath: prepared.plannedWorkingIdmlPath,
      plannedDerivativeInddPath: prepared.plannedDerivativeInddPath,
      plannedProofPdfPath: prepared.plannedProofPdfPath,
    });

  const effectiveContext = resolveEffectiveSemanticContext(request, effectiveStoryId, prepared.approvedSet);
  await lock.heartbeat({ step: prepared.composedIdmlStatBefore ? 'inspecting-composed-pre-save' : 'placing-docx' });

  const state = createPublishingStageState();
  let pipelineThrew = false;
  let closeResult = { postCloseCount: 0, closeMs: 0 };

  try {
    await runSelectedPublishingBranch({
      prepared,
      lock,
      nativeDocId,
      workingInddPath,
      effectiveStoryId,
      effectiveContext,
      hostInfo,
      state,
    });
  } catch (pipelineErr) {
    pipelineThrew = true;
    await recordPostDispatchBarrier({
      primaryError: pipelineErr,
      reason: String(pipelineErr),
      stage: 'publishing-pipeline',
      recordMetadata: {
        workingInddPath: prepared.composedIdmlStatBefore ? prepared.plannedWorkingIdmlPath : prepared.plannedWorkingInddPath,
        destinationInddPath: state.derivativeReceipt?.derivativeInddPath ?? prepared.plannedDerivativeInddPath,
        destinationPdfPath: state.pdfReceipt?.pdfPath ?? prepared.plannedProofPdfPath,
        details: { error: String(pipelineErr) },
      },
    });
    throw pipelineErr;
  } finally {
    closeResult = await runSafeCloseCleanupStage({
      lock,
      runner: prepared.runner,
      recordPostDispatchBarrier,
      runDir: prepared.runDir,
      nativeDocId,
      workingInddPath,
      plannedWorkingIdmlPath: prepared.plannedWorkingIdmlPath,
      composedIdmlMode: Boolean(prepared.composedIdmlStatBefore),
      state,
      pipelineThrew,
    });
  }

  const { docxStatAfter, composedStatAfter } = await verifyPostCloseSourceImmutabilityAndCleanup({
    request,
    recordPostDispatchBarrier,
    nativeDocId,
    workingInddPath,
    plannedWorkingInddPath: prepared.plannedWorkingInddPath,
    plannedWorkingIdmlPath: prepared.plannedWorkingIdmlPath,
    destinationInddPath: state.derivativeReceipt?.derivativeInddPath,
    destinationPdfPath: state.pdfReceipt?.pdfPath,
    docxStat: prepared.docxStat,
    templateStatBefore: prepared.templateStatBefore,
    composedIdmlStatBefore: prepared.composedIdmlStatBefore,
    postCloseCount: closeResult.postCloseCount,
  });

  return assembleProvenanceReceiptAndFinalize({
    request,
    lock,
    recoveryStore: prepared.recoveryStore,
    jobLifecycleHooks: prepared.jobLifecycleHooks,
    runId: prepared.runId,
    runDir: prepared.runDir,
    startTotalMs: prepared.startTotalMs,
    hostInfo,
    jobDispatchReceipt,
    preflightMs,
    fixtureMs,
    closeMs: closeResult.closeMs,
    postCloseCount: closeResult.postCloseCount,
    effectiveStoryId,
    workingInddPath,
    plannedWorkingIdmlPath: prepared.plannedWorkingIdmlPath,
    workingIdmlCopyStat,
    docxStat: prepared.docxStat,
    composedIdmlStatBefore: prepared.composedIdmlStatBefore,
    composedPreDispatch: prepared.composedPreDispatch,
    composedMode: prepared.composedMode,
    docxStatAfter,
    composedStatAfter,
    state,
  });
}

async function executeNativePublishingPipelineInternal(
  request: NativePublishingRequest,
  hooks: InternalPipelineHooks = {},
): Promise<NativePublishingEngineReceipt> {
  const prepared = await prepareNativePublishingInvocation({
    request,
    commitDispatchIntent: hooks.commitDispatchIntent,
    prepareHostLock: hooks.prepareHostLock,
    assertDispatchFresh: hooks.assertDispatchFresh,
    verifyApproval: hooks.verifyApproval,
  });

  return withDurableHostLock(
    request.jobId,
    (lock) => runLockedNativePublishing({ ...prepared, request }, lock, hooks.commitDispatchIntent),
    {
      ...request.options?.durableLockOptions,
      workspaceRoot: prepared.workspaceRoot,
      lockFilePath: hooks.commitDispatchIntent
        ? COORDINATED_HOST_LOCK_PATH
        : (request.options?.durableLockOptions?.lockFilePath ?? resolveMachineWideLockFilePath()),
    },
    prepared.reservedLockId,
  );
}
