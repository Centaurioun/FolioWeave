import type { SemanticDocumentContext } from '../../../contracts/src/r14/edit-operations.ts';
import type { AppleEventScriptRunner } from '../appleevent-runner.ts';
import type { withDurableHostLock } from '../durable-host-lock.ts';
import type { NativePublishingRequest } from '../native-publishing-admission.ts';
import {
  createPublishingStageState,
  prepareNativePublishingInvocation,
  runComposedIdmlPublishingStage,
  runDocxPlacementPublishingStage,
  runHostPreflightAndCommitDispatch,
} from '../native-publishing-stages.ts';

const ALLOWED_COORDINATED_OPTION_KEYS = new Set([
  'workspaceRoot',
  'runId',
  'pdfExportPreset',
  'admissionClaimVerifier',
  'jobLifecycleHooks',
]);

const FORBIDDEN_LIVE_OPTION_KEYS = [
  'runner',
  'recoveryStore',
  'hostRuntimeJsxPath',
  'pdfInspector',
  'popplerSearchDirs',
] as const;

const FORBIDDEN_DURABLE_LOCK_OPTION_KEYS = [
  'lockFilePath',
  'workspaceRoot',
  'reconcileStaleLock',
  'heartbeatIntervalMs',
  'staleTimeoutMs',
] as const;

export function hasForbiddenLiveOptions(options: NativePublishingRequest['options']): boolean {
  if (!options) return false;
  if ('verifyApproval' in options) return true;
  if (Object.keys(options).some((key) => !ALLOWED_COORDINATED_OPTION_KEYS.has(key))) return true;
  if (FORBIDDEN_LIVE_OPTION_KEYS.some((key) => options[key] !== undefined)) return true;
  const lockOpts = options.durableLockOptions;
  if (lockOpts && FORBIDDEN_DURABLE_LOCK_OPTION_KEYS.some((key) => lockOpts[key] !== undefined)) return true;
  return options.composedVerificationMode === 'synthetic-harness';
}

export function isValidCoordinatedDispatchArgs(params: {
  commitDispatchIntent: unknown;
  prepareHostLock: unknown;
  assertDispatchFresh: unknown;
  trustedDataRoot: string;
  verifyApproval: unknown;
}): boolean {
  const { commitDispatchIntent, prepareHostLock, assertDispatchFresh, trustedDataRoot, verifyApproval } = params;
  if (typeof commitDispatchIntent !== 'function' || typeof prepareHostLock !== 'function') return false;
  if (typeof assertDispatchFresh !== 'function') return false;
  if (!trustedDataRoot) return false;
  return verifyApproval === undefined || typeof verifyApproval === 'function';
}

export function createReopenTrackingRunner(
  runner: AppleEventScriptRunner,
  state: ReturnType<typeof createPublishingStageState>,
  plannedDerivativeInddPath: string,
): AppleEventScriptRunner {
  return async (input) => {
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
}

export function resolveEffectiveSemanticContext(
  request: NativePublishingRequest,
  effectiveStoryId: string,
  approvedSet: ReadonlySet<string>,
): SemanticDocumentContext {
  const activeStories = request.targetStoryId === 'auto'
    ? new Set([...request.semanticContext.activeStoryIds, effectiveStoryId])
    : request.semanticContext.activeStoryIds;
  return {
    ...request.semanticContext,
    activeStoryIds: activeStories,
    approvedOperationIds: approvedSet,
  };
}

export async function runSelectedPublishingBranch(params: {
  readonly prepared: Awaited<ReturnType<typeof prepareNativePublishingInvocation>> & { readonly request: NativePublishingRequest };
  readonly lock: Parameters<Parameters<typeof withDurableHostLock>[1]>[0];
  readonly nativeDocId: number;
  readonly workingInddPath: string | null;
  readonly effectiveStoryId: string;
  readonly effectiveContext: SemanticDocumentContext;
  readonly hostInfo: Awaited<ReturnType<typeof runHostPreflightAndCommitDispatch>>['hostInfo'];
  readonly state: ReturnType<typeof createPublishingStageState>;
}): Promise<void> {
  const { prepared, lock, nativeDocId, workingInddPath, effectiveStoryId, effectiveContext, hostInfo, state } = params;
  const derivativeRunner = createReopenTrackingRunner(prepared.runner, state, prepared.plannedDerivativeInddPath);

  if (prepared.composedIdmlStatBefore && prepared.composedPreDispatch) {
    await runComposedIdmlPublishingStage({
      request: prepared.request,
      lock,
      runner: prepared.runner,
      derivativeRunner,
      runDir: prepared.runDir,
      nativeDocId,
      effectiveStoryId,
      docxStat: prepared.docxStat,
      composedIdmlStatBefore: prepared.composedIdmlStatBefore,
      composedPreDispatch: prepared.composedPreDispatch,
      composedMode: prepared.composedMode,
      hostInfo,
      approvedPdfExportPreset: prepared.approvedPdfExportPreset,
      plannedDerivativeInddPath: prepared.plannedDerivativeInddPath,
      plannedProofPdfPath: prepared.plannedProofPdfPath,
      state,
    });
    return;
  }

  await runDocxPlacementPublishingStage({
    request: prepared.request,
    lock,
    runner: prepared.runner,
    derivativeRunner,
    runDir: prepared.runDir,
    docxBuffer: prepared.docxBuffer,
    docxStat: prepared.docxStat,
    nativeDocId,
    workingInddPath: workingInddPath!,
    effectiveStoryId,
    effectiveContext,
    placementGuards: prepared.placementGuards,
    hostInfo,
    approvedPdfExportPreset: prepared.approvedPdfExportPreset,
    verifyReopen: prepared.composedIdmlStatBefore ? true : (prepared.request.options?.verifyReopen ?? true),
    plannedDerivativeInddPath: prepared.plannedDerivativeInddPath,
    plannedProofPdfPath: prepared.plannedProofPdfPath,
    state,
  });
}
