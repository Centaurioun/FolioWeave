import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { withDurableHostLock } from './durable-host-lock.ts';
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

type PreparedLockedInvocation = Awaited<ReturnType<typeof prepareNativePublishingInvocation>> & {
  readonly request: NativePublishingRequest;
};
type ActiveHostLock = Parameters<Parameters<typeof withDurableHostLock>[1]>[0];

async function runPublishingBranchWithCleanup(params: {
  readonly prepared: PreparedLockedInvocation;
  readonly lock: ActiveHostLock;
  readonly runner: ReturnType<PreparedLockedInvocation['createRunner']>;
  readonly recordPostDispatchBarrier: ReturnType<typeof createPostDispatchBarrierRecorder>;
  readonly nativeDocId: number;
  readonly workingInddPath: string | null;
  readonly effectiveStoryId: string;
  readonly effectiveContext: ReturnType<typeof resolveEffectiveSemanticContext>;
  readonly hostInfo: Awaited<ReturnType<typeof runHostPreflightAndCommitDispatch>>['hostInfo'];
  readonly state: ReturnType<typeof createPublishingStageState>;
}): Promise<{ postCloseCount: number; closeMs: number }> {
  const { prepared, lock, runner, recordPostDispatchBarrier, nativeDocId, workingInddPath, state } = params;
  let pipelineThrew = false;
  let closeResult = { postCloseCount: 0, closeMs: 0 };

  try {
    await runSelectedPublishingBranch({
      prepared,
      lock,
      runner,
      nativeDocId,
      workingInddPath,
      effectiveStoryId: params.effectiveStoryId,
      effectiveContext: params.effectiveContext,
      hostInfo: params.hostInfo,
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
      runner,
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

  return closeResult;
}

async function runLockedNativePublishing(
  prepared: PreparedLockedInvocation,
  lock: ActiveHostLock,
  commitDispatchIntent?: CommitNativeDispatchIntent,
): Promise<NativePublishingEngineReceipt> {
  const { request } = prepared;
  const runner = prepared.createRunner(lock);
  const recordPostDispatchBarrier = createPostDispatchBarrierRecorder({
    jobId: request.jobId,
    lock,
    recoveryStore: prepared.recoveryStore,
    jobLifecycleHooks: prepared.jobLifecycleHooks,
  });

  const { hostInfo, jobDispatchReceipt, preflightMs } = await runHostPreflightAndCommitDispatch({
    request,
    lock,
    runner,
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
      runner,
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
  const closeResult = await runPublishingBranchWithCleanup({
    prepared,
    lock,
    runner,
    recordPostDispatchBarrier,
    nativeDocId,
    workingInddPath,
    effectiveStoryId,
    effectiveContext,
    hostInfo,
    state,
  });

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
      lockFilePath: prepared.effectiveLockFilePath,
    },
    prepared.reservedLockId,
  );
}
