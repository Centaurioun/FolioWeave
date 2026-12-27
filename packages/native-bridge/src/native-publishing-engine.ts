import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type { SemanticDocumentContext } from '../../contracts/src/index.ts';
import type { AppleEventScriptRunner } from './appleevent-runner.ts';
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
  runComposedIdmlPublishingStage,
  runDocxPlacementPublishingStage,
  runHostPreflightAndCommitDispatch,
  type CommitNativeDispatchIntent,
  type PrepareNativeHostLock,
} from './native-publishing-stages.ts';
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
  if (typeof commitDispatchIntent !== 'function' || typeof prepareHostLock !== 'function' ||
      typeof assertDispatchFresh !== 'function' || !trustedDataRoot || !path.isAbsolute(trustedDataRoot) ||
      (verifyApproval !== undefined && typeof verifyApproval !== 'function')) {
    throw new Error('ERR_TRUSTED_NATIVE_COORDINATOR_REQUIRED');
  }
  const options = request.options;
  if (options && (
    'verifyApproval' in options ||
    Object.keys(options).some((key) => ![
      'workspaceRoot', 'runId', 'pdfExportPreset', 'admissionClaimVerifier', 'jobLifecycleHooks',
    ].includes(key))
  )) throw new Error('ERR_LIVE_NATIVE_OVERRIDE_FORBIDDEN');
  if (process.env.FOLIOWEAVE_HOST_LOCK_PATH !== undefined ||
      options?.runner !== undefined || options?.recoveryStore !== undefined ||
      options?.hostRuntimeJsxPath !== undefined || options?.durableLockOptions?.lockFilePath !== undefined ||
      options?.durableLockOptions?.workspaceRoot !== undefined ||
      options?.durableLockOptions?.reconcileStaleLock !== undefined ||
      options?.durableLockOptions?.heartbeatIntervalMs !== undefined ||
      options?.durableLockOptions?.staleTimeoutMs !== undefined ||
      options?.pdfInspector !== undefined || options?.popplerSearchDirs !== undefined ||
      options?.composedVerificationMode === 'synthetic-harness') {
    throw new Error('ERR_LIVE_NATIVE_OVERRIDE_FORBIDDEN');
  }
  const canonicalRoot = await realpath(trustedDataRoot);
  if (canonicalRoot !== path.resolve(trustedDataRoot)) throw new Error('ERR_NONCANONICAL_NATIVE_DATA_ROOT');
  return await executeNativePublishingPipelineInternal({
    ...request,
    options: { ...options, recoveryStore: new DurableRecoveryStore(canonicalRoot) },
  }, commitDispatchIntent, prepareHostLock, assertDispatchFresh, verifyApproval);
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
  return await executeNativePublishingPipelineInternal(request, undefined, undefined, undefined, verifyApproval);
}

async function executeNativePublishingPipelineInternal(
  request: NativePublishingRequest,
  commitDispatchIntent?: CommitNativeDispatchIntent,
  prepareHostLock?: PrepareNativeHostLock,
  assertDispatchFresh?: () => void,
  verifyApproval?: VerifyNativePublishingApproval,
): Promise<NativePublishingEngineReceipt> {
  const prepared = await prepareNativePublishingInvocation({
    request,
    commitDispatchIntent,
    prepareHostLock,
    assertDispatchFresh,
    verifyApproval,
  });
  const {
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
    runner,
    recoveryStore,
    jobLifecycleHooks,
    reservedLockId,
  } = prepared;

  // 2. Wrap execution inside durable cross-process host lock
  return await withDurableHostLock(
    request.jobId,
    async (lock) => {
      const recordPostDispatchBarrier = createPostDispatchBarrierRecorder({
        jobId: request.jobId,
        lock,
        recoveryStore,
        jobLifecycleHooks,
      });

      const { hostInfo, jobDispatchReceipt, preflightMs } = await runHostPreflightAndCommitDispatch({
        request,
        lock,
        runner,
        recoveryStore,
        jobLifecycleHooks,
        recordPostDispatchBarrier,
        commitDispatchIntent,
        runId,
        runDir,
        composedIdmlMode: Boolean(composedIdmlStatBefore),
        plannedWorkingInddPath,
        plannedWorkingIdmlPath,
        plannedDerivativeInddPath,
        plannedProofPdfPath,
      });

      const { nativeDocId, workingInddPath, workingIdmlCopyStat, effectiveStoryId, fixtureMs } =
        await prepareWorkingDocumentStage({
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
        });

      const activeStories = request.targetStoryId === 'auto'
        ? new Set([...request.semanticContext.activeStoryIds, effectiveStoryId])
        : request.semanticContext.activeStoryIds;
      const effectiveContext: SemanticDocumentContext = {
        ...request.semanticContext,
        activeStoryIds: activeStories,
        approvedOperationIds: approvedSet,
      };

      await lock.heartbeat({ step: composedIdmlStatBefore ? 'inspecting-composed-pre-save' : 'placing-docx' });

      const state = createPublishingStageState();
      const verifyReopen = composedIdmlStatBefore ? true : (request.options?.verifyReopen ?? true);
      const derivativeRunner: AppleEventScriptRunner = async (input) => {
        const result = await runner(input);
        if (input.stepName === 'reopen-indd-derivative' && result.parsedResult?.ok) {
          const docId = Number(result.parsedResult.documentId);
          if (Number.isFinite(docId)) {
            state.reopenedHandleRef.current = {
              nativeDocumentId: docId,
              filePath: String(result.parsedResult.filePath ?? plannedDerivativeInddPath),
            };
          }
        }
        return result;
      };

      let pipelineThrew = false;
      let postCloseCount = 0;
      let closeMs = 0;
      try {
        if (composedIdmlStatBefore && composedPreDispatch) {
          await runComposedIdmlPublishingStage({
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
          });
        } else {
          await runDocxPlacementPublishingStage({
            request,
            lock,
            runner,
            derivativeRunner,
            runDir,
            docxBuffer,
            docxStat,
            nativeDocId,
            workingInddPath: workingInddPath!,
            effectiveStoryId,
            effectiveContext,
            placementGuards,
            hostInfo,
            approvedPdfExportPreset,
            verifyReopen,
            plannedDerivativeInddPath,
            plannedProofPdfPath,
            state,
          });
        }
      } catch (pipelineErr) {
        pipelineThrew = true;
        await recordPostDispatchBarrier({
          primaryError: pipelineErr,
          reason: String(pipelineErr),
          stage: 'publishing-pipeline',
          recordMetadata: {
            workingInddPath: composedIdmlStatBefore ? plannedWorkingIdmlPath : plannedWorkingInddPath,
            destinationInddPath: state.derivativeReceipt?.derivativeInddPath ?? plannedDerivativeInddPath,
            destinationPdfPath: state.pdfReceipt?.pdfPath ?? plannedProofPdfPath,
            details: { error: String(pipelineErr) },
          },
        });
        throw pipelineErr;
      } finally {
        const closeResult = await runSafeCloseCleanupStage({
          lock,
          runner,
          recordPostDispatchBarrier,
          runDir,
          nativeDocId,
          workingInddPath,
          plannedWorkingIdmlPath,
          composedIdmlMode: Boolean(composedIdmlStatBefore),
          state,
          pipelineThrew,
        });
        postCloseCount = closeResult.postCloseCount;
        closeMs = closeResult.closeMs;
      }

      const { docxStatAfter, composedStatAfter } = await verifyPostCloseSourceImmutabilityAndCleanup({
        request,
        recordPostDispatchBarrier,
        nativeDocId,
        workingInddPath,
        plannedWorkingInddPath,
        plannedWorkingIdmlPath,
        destinationInddPath: state.derivativeReceipt?.derivativeInddPath,
        destinationPdfPath: state.pdfReceipt?.pdfPath,
        docxStat,
        templateStatBefore,
        composedIdmlStatBefore,
        postCloseCount,
      });

      return await assembleProvenanceReceiptAndFinalize({
        request,
        lock,
        recoveryStore,
        jobLifecycleHooks,
        runId,
        runDir,
        startTotalMs,
        hostInfo,
        jobDispatchReceipt,
        preflightMs,
        fixtureMs,
        closeMs,
        postCloseCount,
        effectiveStoryId,
        workingInddPath,
        plannedWorkingIdmlPath,
        workingIdmlCopyStat,
        docxStat,
        composedIdmlStatBefore,
        composedPreDispatch,
        composedMode,
        docxStatAfter,
        composedStatAfter,
        state,
      });
    },
    {
      ...request.options?.durableLockOptions,
      workspaceRoot,
      lockFilePath: commitDispatchIntent
        ? COORDINATED_HOST_LOCK_PATH
        : (request.options?.durableLockOptions?.lockFilePath ?? resolveMachineWideLockFilePath()),
    },
    reservedLockId,
  );
}
