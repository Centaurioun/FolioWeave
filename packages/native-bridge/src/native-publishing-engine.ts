import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { DurableRecoveryStore } from './recovery-engine.ts';
import type {
  CommitNativeDispatchIntent,
  NativePublishingEngineReceipt,
  NativePublishingRequest,
  PrepareNativeHostLock,
  VerifyNativePublishingApproval,
} from './native-publishing-approval.ts';
import { executeNativePublishingPipelineInternal } from './native-publishing-pipeline.ts';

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
  type CommitNativeDispatchIntent,
  type ComposedIdmlQualificationSummary,
  type NativeJobDispatchTransitionReceipt,
  type NativeJobLifecycleHooks,
  type NativePublishingApproval,
  type NativePublishingEngineOptions,
  type NativePublishingEngineReceipt,
  type NativePublishingRequest,
  type PostDispatchBarrierDiagnostics,
  type PrepareNativeHostLock,
  type VerifyNativePublishingApproval,
} from './native-publishing-approval.ts';

export {
  buildDirectDocxPlacementRequest,
  buildPlacementGuardFields,
  type ExhaustivePlacementGuardFields,
  type PlacementGuardFields,
} from './placement-guard-builder.ts';

export { ensureSafePublishingDirectory } from './native-publishing-paths.ts';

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
    Object.keys(options).some(key => ![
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
