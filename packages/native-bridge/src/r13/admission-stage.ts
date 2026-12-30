import { productionOperationId } from "../controlled-fit.ts";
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
  type FileDigestAndStat,
} from '../appleevent-runner.ts';
import {
  runComposedIdmlPreDispatchGate,
  type ComposedIdmlPreDispatchResult,
} from '../composed-idml-pre-dispatch.ts';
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
  CommitNativeDispatchIntent,
  PreparedNativePublishingInvocation,
  PrepareNativeHostLock,
} from './stage-types.ts';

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

interface VerifiedSourceInputs {
  readonly docxStat: FileDigestAndStat;
  readonly templateStatBefore: FileDigestAndStat | null;
  readonly templateInddSha256: string | null;
  readonly composedIdmlStatBefore: FileDigestAndStat | null;
  readonly composedIdmlSha256: string | null;
  readonly fingerprint: string;
}

async function verifyInputsApprovalAndClaim(params: {
  readonly request: NativePublishingRequest;
  readonly expectedOutputScope: string;
  readonly approvedPdfExportPreset: string;
  readonly verifyApproval?: VerifyNativePublishingApproval;
}): Promise<VerifiedSourceInputs> {
  const { request, expectedOutputScope, approvedPdfExportPreset, verifyApproval } = params;
  const approval = request.approval!;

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

  if (request.issueImages || request.trackingConsent || approval.operationId.startsWith('images-') ||
      approval.operationId.startsWith('fit-')) {
    const images = request.issueImages;
    if (!composedIdmlSha256 || (images && (!images.instructions.length || images.instructions.length > 100)) ||
        (request.trackingConsent && (!request.issueTextChecks?.length || request.overflowLayout)) ||
        productionOperationId(composedIdmlSha256, images, request.trackingConsent) !== approval.operationId ||
        (!images && !request.trackingConsent)) {
      throw new Error('NATIVE_ISSUE_OUTPUT_SCOPE_INVALID');
    }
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

  return {
    docxStat,
    templateStatBefore,
    templateInddSha256,
    composedIdmlStatBefore,
    composedIdmlSha256,
    fingerprint,
  };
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
  readonly commitDispatchIntent?: CommitNativeDispatchIntent;
  readonly prepareHostLock?: PrepareNativeHostLock;
}): Promise<{
  readonly recoveryStore: DurableRecoveryStore;
  readonly reservedLockId: string | undefined;
}> {
  const {
    request,
    workspaceRoot,
    runId,
    runDir,
    docxStat,
    templateInddSha256,
    composedIdmlStatBefore,
    composedIdmlSha256,
    expectedOutputScope,
    plannedWorkingInddPath,
    plannedWorkingIdmlPath,
    plannedDerivativeInddPath,
    plannedProofPdfPath,
    commitDispatchIntent,
    prepareHostLock,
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
  if (!commitDispatchIntent) await claimDurableNativeInvocation(request.jobId, approval.operationId, invocationDigest);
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

  return { recoveryStore, reservedLockId };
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

  const {
    docxStat,
    templateStatBefore,
    templateInddSha256,
    composedIdmlStatBefore,
    composedIdmlSha256,
    fingerprint,
  } = await verifyInputsApprovalAndClaim({
    request,
    expectedOutputScope,
    approvedPdfExportPreset,
    verifyApproval,
  });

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

  const composedPreDispatch = await runPreDispatchContentGate({
    request,
    docxBuffer,
    docxStat,
    composedIdmlStatBefore,
    fingerprint,
    approvedSet,
    placementGuards,
  });

  const runDir = await ensureSafePublishingDirectory(
    workspaceRoot,
    request.options?.outputDir,
    runId,
    request.options?.authorizedOutputRoot,
  );
  if (request.issueImages) await stageImages(runDir, request.issueImages);
  const plannedWorkingInddPath = path.join(runDir, request.templateInddPath ? `template-working-${runId}.indd` : `fixture-${runId}.indd`);
  const plannedWorkingIdmlPath = path.join(runDir, `composed-working-${runId}.idml`);
  const plannedDerivativeInddPath = path.join(runDir, `derivative-${runId}.indd`);
  const plannedProofPdfPath = path.join(runDir, `proof-${runId}.pdf`);

  const hostRuntimeJsxPath = path.resolve(request.options?.hostRuntimeJsxPath ?? DEFAULT_HOST_RUNTIME_JSX_PATH);
  const runnerAppName = request.options?.durableLockOptions?.hostIdentity;
  const runner = request.options?.runner ?? createOsascriptAppleEventRunner({
    hostRuntimeJsxPath,
    ...(runnerAppName ? { appName: runnerAppName } : {}),
    ...(assertDispatchFresh ? { beforeSpawn: createFirstDocumentSpawnFence(assertDispatchFresh) } : {}),
  });

  const { recoveryStore, reservedLockId } = await claimAndRecordPendingInvocation({
    request,
    workspaceRoot,
    runId,
    runDir,
    docxStat,
    templateInddSha256,
    composedIdmlStatBefore,
    composedIdmlSha256,
    expectedOutputScope,
    plannedWorkingInddPath,
    plannedWorkingIdmlPath,
    plannedDerivativeInddPath,
    plannedProofPdfPath,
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
  };
}
