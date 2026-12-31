import { productionOperationId } from '../controlled-fit.ts';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { canonicalizeUtf8NfcJson } from '../../../contracts/src/index.ts';
import {
  createOsascriptAppleEventRunner,
  DEFAULT_HOST_RUNTIME_JSX_PATH,
  DEFAULT_WORKSPACE_ROOT,
  verifyAndHashRegularFile,
  type AppleEventScriptRunner,
  type FileDigestAndStat,
} from '../appleevent-runner.ts';
import {
  runComposedIdmlPreDispatchGate,
  type ComposedIdmlPreDispatchResult,
} from '../composed-idml-pre-dispatch.ts';
import { COORDINATED_HOST_LOCK_PATH } from '../durable-host-lock.ts';
import { stageImages } from '../issue-images.ts';
import { createFirstDocumentSpawnFence } from '../native-dispatch-fence.ts';
import {
  assertApprovedPdfExportPreset,
  assertValidJobLifecycleHooks,
  verifyAdmissionClaimBinding,
  verifyNativePublishingApproval,
  type NativePublishingRequest,
  type VerifyNativePublishingApproval,
} from '../native-publishing-admission.ts';
import {
  claimDurableNativeInvocation,
  ensureSafePublishingDirectory,
  resolveConfinedOutputPath,
} from '../native-publishing-confinement.ts';
import { PdfProofExportError } from '../pdf-proof-service.ts';
import {
  buildPlacementGuardFields,
  type ExhaustivePlacementGuardFields,
} from '../placement-guard-builder.ts';
import { DurableRecoveryStore } from '../recovery-engine.ts';
import { validateDirectDocxOverflowPreDispatch } from '../story-placement-service.ts';
import type {
  AcquiredDurableHostLock,
  CommitNativeDispatchIntent,
  PreparedNativePublishingInvocation,
  PrepareNativeHostLock,
} from './stage-types.ts';

function validateComposedVerificationOptions(
  request: NativePublishingRequest,
  composedMode: 'live-qualification' | 'synthetic-harness',
): void {
  if (composedMode !== 'live-qualification' && composedMode !== 'synthetic-harness') {
    throw new Error(
      `ERR_INVALID_COMPOSED_VERIFICATION_MODE: unsupported composedVerificationMode "${String(composedMode)}".`,
    );
  }
  if (composedMode === 'synthetic-harness') {
    if (request.options?.runner === undefined) {
      throw new Error(
        'ERR_SYNTHETIC_HARNESS_REQUIRES_MOCK_RUNNER: composedVerificationMode="synthetic-harness" is prohibited with the live AppleEvent runner.',
      );
    }
    return;
  }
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
    validateComposedVerificationOptions(request, composedMode);
  }
  if (!request.approval) {
    throw new Error('ONAY_GEREKLI: missing, unverifiable, expired, or scope-mismatched native publishing approval');
  }
  return composedMode;
}

interface VerifiedSourceInputs {
  readonly docxStat: FileDigestAndStat;
  readonly templateStatBefore: FileDigestAndStat | null;
  readonly templateInddSha256: string | null;
  readonly composedIdmlStatBefore: FileDigestAndStat | null;
  readonly composedIdmlSha256: string | null;
  readonly fingerprint: string;
}

function requiresIssueOutputScopeCheck(request: NativePublishingRequest, operationId: string): boolean {
  if (request.issueImages || request.trackingConsent) return true;
  return operationId.startsWith('images-') || operationId.startsWith('fit-');
}

function assertValidIssueImagesScope(images: NativePublishingRequest['issueImages']): void {
  if (!images) return;
  if (images.instructions.length === 0 || images.instructions.length > 4997) {
    throw new Error('NATIVE_ISSUE_OUTPUT_SCOPE_INVALID');
  }
}

function assertValidTrackingConsentScope(request: NativePublishingRequest): void {
  if (!request.trackingConsent) return;
  if (!request.issueTextChecks?.length || request.overflowLayout) {
    throw new Error('NATIVE_ISSUE_OUTPUT_SCOPE_INVALID');
  }
}

function assertValidIssueOutputScope(
  request: NativePublishingRequest,
  operationId: string,
  composedIdmlSha256: string | null,
): void {
  if (!requiresIssueOutputScopeCheck(request, operationId)) return;
  const images = request.issueImages;
  if (!composedIdmlSha256) throw new Error('NATIVE_ISSUE_OUTPUT_SCOPE_INVALID');
  if (!images && !request.trackingConsent) throw new Error('NATIVE_ISSUE_OUTPUT_SCOPE_INVALID');
  assertValidIssueImagesScope(images);
  assertValidTrackingConsentScope(request);
  if (productionOperationId(composedIdmlSha256, images, request.trackingConsent) !== operationId) {
    throw new Error('NATIVE_ISSUE_OUTPUT_SCOPE_INVALID');
  }
}

async function hashOptionalRegularFile(filePath: string | undefined): Promise<FileDigestAndStat | null> {
  return filePath ? await verifyAndHashRegularFile(filePath) : null;
}

async function hashPublishingSourceInputs(request: NativePublishingRequest) {
  // 1. Verify and hash source DOCX (and optional template INDD or composed IDML) BEFORE approval verification
  const docxStat = await verifyAndHashRegularFile(request.docxPath);
  const templateStatBefore = await hashOptionalRegularFile(request.templateInddPath);
  const composedIdmlStatBefore = await hashOptionalRegularFile(request.composedIdmlPath);
  return {
    docxStat,
    templateStatBefore,
    templateInddSha256: templateStatBefore?.sha256 ?? null,
    composedIdmlStatBefore,
    composedIdmlSha256: composedIdmlStatBefore?.sha256 ?? null,
  };
}

async function verifyInputsApprovalAndClaim(params: {
  readonly request: NativePublishingRequest;
  readonly expectedOutputScope: string;
  readonly approvedPdfExportPreset: string;
  readonly verifyApproval?: VerifyNativePublishingApproval;
}): Promise<VerifiedSourceInputs> {
  const { request, expectedOutputScope, approvedPdfExportPreset, verifyApproval } = params;
  const approval = request.approval!;
  const hashed = await hashPublishingSourceInputs(request);

  const effectiveVerifyApproval = verifyApproval ?? verifyNativePublishingApproval;
  const isApproved = effectiveVerifyApproval(
    approval,
    request,
    hashed.docxStat.sha256,
    hashed.templateInddSha256,
    expectedOutputScope,
    approvedPdfExportPreset,
    hashed.composedIdmlSha256,
  );
  if (isApproved !== true) {
    throw new Error('ONAY_GEREKLI: missing, unverifiable, expired, or scope-mismatched native publishing approval');
  }

  assertValidIssueOutputScope(request, approval.operationId, hashed.composedIdmlSha256);

  const fingerprint = request.expectedDocumentFingerprint ?? request.semanticContext.fingerprint;
  await verifyAdmissionClaimBinding(request.admissionClaim, request.options?.admissionClaimVerifier, {
    jobId: request.jobId,
    actorId: approval.actorId,
    operationId: approval.operationId,
    sourceDocxSha256: hashed.docxStat.sha256,
    templateInddSha256: hashed.templateInddSha256,
    ...(hashed.composedIdmlSha256 !== null ? { composedIdmlSha256: hashed.composedIdmlSha256 } : {}),
    documentFingerprint: fingerprint,
    targetStoryId: request.targetStoryId,
    expectedVersion: request.expectedVersion,
    planVersion: request.currentPlanVersion,
    outputScope: expectedOutputScope,
  }, approval);

  return { ...hashed, fingerprint };
}

async function runPreDispatchContentGate(params: {
  readonly request: NativePublishingRequest;
  readonly docxBuffer: Buffer;
  readonly docxStat: FileDigestAndStat;
  readonly composedIdmlStatBefore: FileDigestAndStat | null;
  readonly fingerprint: string;
  readonly approvedSet: ReadonlySet<string>;
  readonly placementGuards: ExhaustivePlacementGuardFields;
}): Promise<ComposedIdmlPreDispatchResult | null> {
  const {
    request,
    docxBuffer,
    docxStat,
    composedIdmlStatBefore,
    fingerprint,
    approvedSet,
    placementGuards,
  } = params;

  if (composedIdmlStatBefore) {
    const composedIdmlBuffer = await readFile(composedIdmlStatBefore.canonicalPath);
    const actualComposedSha = createHash('sha256').update(composedIdmlBuffer).digest('hex');
    if (actualComposedSha !== composedIdmlStatBefore.sha256) {
      throw new Error('COMPOSED_IDML_READ_HASH_MISMATCH: composed IDML changed during read.');
    }
    return await runComposedIdmlPreDispatchGate({
      request,
      guards: placementGuards,
      docxBuffer,
      docxStat,
      composedIdmlBuffer,
      composedIdmlStat: composedIdmlStatBefore,
      fingerprint,
      effectiveContext: { ...request.semanticContext, approvedOperationIds: approvedSet },
    });
  }
  if (placementGuards.overflowLayout !== undefined) {
    await validateDirectDocxOverflowPreDispatch({
      docxBuffer,
      docxSha256: docxStat.sha256,
      targetStoryId: request.targetStoryId,
      guards: placementGuards,
    });
  }
  return null;
}

function buildInvocationDigest(params: {
  readonly request: NativePublishingRequest;
  readonly docxSha256: string;
  readonly templateInddSha256: string | null;
  readonly composedIdmlSha256: string | null;
  readonly expectedOutputScope: string;
}): string {
  const { request, docxSha256, templateInddSha256, composedIdmlSha256, expectedOutputScope } = params;
  const approval = request.approval!;
  return createHash('sha256').update(canonicalizeUtf8NfcJson({
    jobId: request.jobId,
    actorId: approval.actorId,
    operationId: approval.operationId,
    operation: approval.operation,
    sourceDocxSha256: docxSha256,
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
}

function reserveCoordinatedHostLock(params: {
  readonly jobId: string;
  readonly runDir: string;
  readonly commitDispatchIntent?: CommitNativeDispatchIntent;
  readonly prepareHostLock?: PrepareNativeHostLock;
}): string | undefined {
  if (!params.commitDispatchIntent) return undefined;
  const reservedLockId = randomUUID();
  if (!params.prepareHostLock) throw new Error('ERR_NATIVE_HOST_PREBIND_REQUIRED');
  params.prepareHostLock({ jobId: params.jobId, hostLockId: reservedLockId, runDir: params.runDir });
  return reservedLockId;
}

async function claimAndRecordPendingInvocation(params: {
  readonly request: NativePublishingRequest;
  readonly workspaceRoot: string;
  readonly runId: string;
  readonly runDir: string;
  readonly docxStat: FileDigestAndStat;
  readonly templateInddSha256: string | null;
  readonly composedIdmlStatBefore: FileDigestAndStat | null;
  readonly composedIdmlSha256: string | null;
  readonly expectedOutputScope: string;
  readonly plannedWorkingInddPath: string;
  readonly plannedWorkingIdmlPath: string;
  readonly plannedDerivativeInddPath: string;
  readonly plannedProofPdfPath: string;
  readonly effectiveLockFilePath: string;
  readonly commitDispatchIntent?: CommitNativeDispatchIntent;
  readonly prepareHostLock?: PrepareNativeHostLock;
}): Promise<{
  readonly recoveryStore: DurableRecoveryStore;
  readonly reservedLockId: string | undefined;
}> {
  const {
    request, workspaceRoot, runId, runDir, docxStat, templateInddSha256,
    composedIdmlStatBefore, composedIdmlSha256, expectedOutputScope,
    plannedWorkingInddPath, plannedWorkingIdmlPath, plannedDerivativeInddPath,
    plannedProofPdfPath, effectiveLockFilePath, commitDispatchIntent, prepareHostLock,
  } = params;
  const approval = request.approval!;

  const recoveryStore = request.options?.recoveryStore ?? new DurableRecoveryStore(workspaceRoot);
  if (await recoveryStore.getJobRecord(request.jobId)) {
    throw new Error('NATIVE_JOB_REPLAY_REFUSED: this job ID already has a durable recovery record');
  }
  const invocationDigest = buildInvocationDigest({
    request,
    docxSha256: docxStat.sha256,
    templateInddSha256,
    composedIdmlSha256,
    expectedOutputScope,
  });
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
  const reservedLockId = reserveCoordinatedHostLock({
    jobId: request.jobId,
    runDir,
    commitDispatchIntent,
    prepareHostLock,
  });

  return { recoveryStore, reservedLockId };
}

function buildPlannedRunPaths(runDir: string, runId: string, hasTemplateIndd: boolean) {
  return {
    plannedWorkingInddPath: path.join(runDir, hasTemplateIndd ? `template-working-${runId}.indd` : `fixture-${runId}.indd`),
    plannedWorkingIdmlPath: path.join(runDir, `composed-working-${runId}.idml`),
    plannedDerivativeInddPath: path.join(runDir, `derivative-${runId}.indd`),
    plannedProofPdfPath: path.join(runDir, `proof-${runId}.pdf`),
  };
}

function createPublishingRunnerFactory(
  request: NativePublishingRequest,
  effectiveLockFilePath: string,
  assertDispatchFresh?: () => void,
): (lock: AcquiredDurableHostLock) => AppleEventScriptRunner {
  if (request.options?.runner) {
    const injectedRunner = request.options.runner;
    return () => injectedRunner;
  }
  const hostRuntimeJsxPath = path.resolve(request.options?.hostRuntimeJsxPath ?? DEFAULT_HOST_RUNTIME_JSX_PATH);
  const runnerAppName = request.options?.durableLockOptions?.hostIdentity;
  return (lock) =>
    createOsascriptAppleEventRunner({
      durableLock: lock,
      expectedLockFilePath: effectiveLockFilePath,
      hostRuntimeJsxPath,
      ...(runnerAppName ? { appName: runnerAppName } : {}),
      ...(assertDispatchFresh ? { beforeSpawn: createFirstDocumentSpawnFence(assertDispatchFresh) } : {}),
    });
}

async function resolvePublishingRunContext(request: NativePublishingRequest) {
  const workspaceRoot = await realpath(path.resolve(request.options?.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT));
  const runId = request.options?.runId ?? `pub-${Date.now().toString(16)}-${randomUUID().slice(0, 8)}`;
  const { targetDir: expectedOutputScope } = await resolveConfinedOutputPath(
    workspaceRoot,
    request.options?.outputDir,
    runId,
    request.options?.authorizedOutputRoot,
  );
  return { workspaceRoot, runId, expectedOutputScope };
}

async function prepareAndGateDocxInputs(
  request: NativePublishingRequest,
  approvalOperationId: string,
  verifiedInputs: VerifiedSourceInputs,
) {
  const docxBuffer = await readFile(verifiedInputs.docxStat.canonicalPath);
  const approvedSet = new Set(request.semanticContext.approvedOperationIds);
  // This ID is admitted only after the signed, exact-scope approval passed
  // verification at pipeline entry above.
  approvedSet.add(approvalOperationId);

  const placementGuards = buildPlacementGuardFields(request);
  const composedPreDispatch = await runPreDispatchContentGate({
    request,
    docxBuffer,
    docxStat: verifiedInputs.docxStat,
    composedIdmlStatBefore: verifiedInputs.composedIdmlStatBefore,
    fingerprint: verifiedInputs.fingerprint,
    approvedSet,
    placementGuards,
  });
  return { docxBuffer, approvedSet, placementGuards, composedPreDispatch };
}

async function stagePublishingRunDirectory(
  request: NativePublishingRequest,
  workspaceRoot: string,
  runId: string,
) {
  const runDir = await ensureSafePublishingDirectory(
    workspaceRoot,
    request.options?.outputDir,
    runId,
    request.options?.authorizedOutputRoot,
  );
  if (request.issueImages) await stageImages(runDir, request.issueImages);
  const plannedPaths = buildPlannedRunPaths(runDir, runId, Boolean(request.templateInddPath));
  return { runDir, plannedPaths };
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
  const { workspaceRoot, runId, expectedOutputScope } = await resolvePublishingRunContext(request);

  const verifiedInputs = await verifyInputsApprovalAndClaim({
    request,
    expectedOutputScope,
    approvedPdfExportPreset,
    verifyApproval,
  });

  // R07: Refuse execution before creating directories, claiming invocation, or dispatching
  // to the host when mandatory durable job lifecycle hooks are absent or incomplete.
  assertValidJobLifecycleHooks(request.options?.jobLifecycleHooks);
  const jobLifecycleHooks = request.options.jobLifecycleHooks;

  const gatedInputs = await prepareAndGateDocxInputs(request, approval.operationId, verifiedInputs);
  const { runDir, plannedPaths } = await stagePublishingRunDirectory(request, workspaceRoot, runId);
  const effectiveLockFilePath = commitDispatchIntent
    ? COORDINATED_HOST_LOCK_PATH
    : (request.options?.durableLockOptions?.lockFilePath ?? COORDINATED_HOST_LOCK_PATH);
  const createRunner = createPublishingRunnerFactory(request, effectiveLockFilePath, assertDispatchFresh);

  const { recoveryStore, reservedLockId } = await claimAndRecordPendingInvocation({
    request,
    workspaceRoot,
    runId,
    runDir,
    docxStat: verifiedInputs.docxStat,
    templateInddSha256: verifiedInputs.templateInddSha256,
    composedIdmlStatBefore: verifiedInputs.composedIdmlStatBefore,
    composedIdmlSha256: verifiedInputs.composedIdmlSha256,
    expectedOutputScope,
    ...plannedPaths,
    effectiveLockFilePath,
    commitDispatchIntent,
    prepareHostLock,
  });

  return {
    composedMode,
    approvedPdfExportPreset,
    startTotalMs,
    workspaceRoot,
    runId,
    runDir,
    docxStat: verifiedInputs.docxStat,
    docxBuffer: gatedInputs.docxBuffer,
    templateStatBefore: verifiedInputs.templateStatBefore,
    composedIdmlStatBefore: verifiedInputs.composedIdmlStatBefore,
    composedPreDispatch: gatedInputs.composedPreDispatch,
    placementGuards: gatedInputs.placementGuards,
    approvedSet: gatedInputs.approvedSet,
    ...plannedPaths,
    effectiveLockFilePath,
    createRunner,
    recoveryStore,
    jobLifecycleHooks,
    reservedLockId,
  };
}
