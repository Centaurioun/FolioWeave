import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  verifyAndHashRegularFile,
  type AppleEventScriptRunner,
  type FileDigestAndStat,
} from './appleevent-runner.ts';
import { safeCloseTargetDocument } from './cleanup.ts';
import { HostRecoveryBarrierError } from './durable-host-lock.ts';
import type {
  ComposedNativeTypographyVerificationResult,
  IdmlToNativeIdentityMapping,
  NativeStoryTextFidelityResult,
} from './composed-idml-verification.ts';
import type { ComposedIdmlPreDispatchResult } from './composed-idml-pre-dispatch.ts';
import type {
  NativeJobDispatchTransitionReceipt,
  NativeJobLifecycleHooks,
  NativePublishingRequest,
  PostDispatchBarrierRecorder,
} from './native-publishing-admission.ts';
import type {
  AcquiredDurableHostLock,
  HostPreflightSummary,
  PublishingStageMutableState,
} from './native-publishing-stages.ts';
import type {
  HonestProofClassification,
  PdfExtractorTrust,
  PdfInspectionSummary,
  PdfTextStatus,
} from './pdf-proof-service.ts';
import type { DurableRecoveryStore } from './recovery-engine.ts';

export interface ComposedIdmlQualificationSummary {
  readonly qualificationEvidenceMode: 'live-poppler-verified' | 'synthetic-harness-non-qualification';
  readonly liveQualificationAccepted: boolean;
  readonly composedIdmlPath: string;
  readonly composedIdmlSha256Before: string;
  readonly composedIdmlSha256After: string;
  readonly sourceDocxSha256Before: string;
  readonly sourceDocxSha256After: string;
  readonly workingCopyPath: string;
  readonly workingCopySha256: string;
  readonly storyOverwriteBypassed: true;
  readonly issueContinuity?: import('./native-publishing-stages.ts').PublishingStageMutableState['issueContinuity'];
  readonly preSaveMapping: IdmlToNativeIdentityMapping;
  readonly postReopenMapping: IdmlToNativeIdentityMapping;
  readonly preSaveTextFidelity: NativeStoryTextFidelityResult;
  readonly postReopenTextFidelity: NativeStoryTextFidelityResult;
  readonly preSaveTypography: ComposedNativeTypographyVerificationResult;
  readonly postReopenTypography: ComposedNativeTypographyVerificationResult;
  readonly pdfPageCount: number;
  readonly pdfTextStatus?: PdfTextStatus;
  readonly extractorTrust?: PdfExtractorTrust;
  readonly pdfInspection?: PdfInspectionSummary;
}

export interface NativePublishingEngineReceipt {
  readonly ok: true;
  readonly jobId: string;
  readonly runId: string;
  readonly runDir: string;
  readonly host: {
    readonly name: string;
    readonly version: string;
    readonly preflightDocumentCount: number;
    readonly postCloseDocumentCount: number;
  };
  readonly sourceDocx: {
    readonly path: string;
    readonly sha256: string;
    readonly sizeBytes: number;
  };
  readonly placement: {
    readonly targetStoryId: string;
    readonly placedBlockCount: number;
    readonly placedCharacterCount: number;
    readonly placedParagraphCount: number;
    readonly textMatchVerified: boolean;
    readonly overflows: boolean;
  };
  readonly derivativeIndd: {
    readonly path: string;
    readonly sha256: string;
    readonly sizeBytes: number;
    readonly saved: boolean;
    readonly reopenVerified: boolean;
  };
  readonly pdfProof: {
    readonly path: string;
    readonly sha256: string;
    readonly sizeBytes: number;
    readonly classification: HonestProofClassification;
    readonly exportPreset: string;
    readonly pageCount?: number;
    readonly pdfTextStatus?: PdfTextStatus;
    readonly extractorTrust?: PdfExtractorTrust;
    readonly pdfInspection?: PdfInspectionSummary;
    readonly preflightSummary: {
      readonly hasOverset: boolean;
      readonly oversetStoryIds: readonly string[];
      readonly hasMissingFonts: boolean;
      readonly missingFonts: readonly string[];
    };
  };
  readonly composedIdmlQualification?: ComposedIdmlQualificationSummary;
  readonly provenanceDigest: string;
  readonly jobDispatchReceipt?: NativeJobDispatchTransitionReceipt;
  readonly timingsMs: {
    readonly preflightMs: number;
    readonly fixtureMs: number;
    readonly placementMs: number;
    readonly derivativeSaveMs: number;
    readonly pdfExportMs: number;
    readonly closeMs: number;
    readonly totalMs: number;
  };
  readonly capturedAt: string;
}

function resolveSafeCloseTarget(params: {
  readonly state: PublishingStageMutableState;
  readonly nativeDocId: number;
  readonly composedIdmlMode: boolean;
  readonly workingInddPath: string | null;
}): {
  readonly nativeDocumentId: number;
  readonly expectedPath: string | undefined;
  readonly allowUnsaved: boolean;
} {
  const { state, nativeDocId, composedIdmlMode, workingInddPath } = params;
  if (state.reopenedHandleRef.current) {
    return {
      nativeDocumentId: state.reopenedHandleRef.current.nativeDocumentId,
      expectedPath: state.reopenedHandleRef.current.filePath,
      allowUnsaved: false,
    };
  }
  if (state.derivativeReceipt) {
    return {
      nativeDocumentId: nativeDocId,
      expectedPath: state.derivativeReceipt.derivativeInddPath,
      allowUnsaved: false,
    };
  }
  if (composedIdmlMode) {
    return {
      nativeDocumentId: nativeDocId,
      expectedPath: undefined,
      allowUnsaved: true,
    };
  }
  return {
    nativeDocumentId: nativeDocId,
    expectedPath: workingInddPath ?? undefined,
    allowUnsaved: false,
  };
}

export async function runSafeCloseCleanupStage(params: {
  readonly lock: AcquiredDurableHostLock;
  readonly runner: AppleEventScriptRunner;
  readonly recordPostDispatchBarrier: PostDispatchBarrierRecorder;
  readonly runDir: string;
  readonly nativeDocId: number;
  readonly workingInddPath: string | null;
  readonly plannedWorkingIdmlPath: string;
  readonly composedIdmlMode: boolean;
  readonly state: PublishingStageMutableState;
  readonly pipelineThrew: boolean;
}): Promise<{ readonly postCloseCount: number; readonly closeMs: number }> {
  const {
    lock,
    runner,
    recordPostDispatchBarrier,
    runDir,
    nativeDocId,
    workingInddPath,
    plannedWorkingIdmlPath,
    composedIdmlMode,
    state,
    pipelineThrew,
  } = params;

  await lock.heartbeat({ step: 'closing-host-document' }).catch(() => undefined);
  // Step F: Safe Target Document Close
  const startClose = performance.now();
  let closeError: unknown = null;
  let postCloseCount = 0;
  try {
    const closeTarget = resolveSafeCloseTarget({
      state,
      nativeDocId,
      composedIdmlMode,
      workingInddPath,
    });
    const closeReceipt = await safeCloseTargetDocument({
      runDir,
      stepName: 'safe-close-target-document',
      runner,
      expectedNativeDocumentId: closeTarget.nativeDocumentId,
      expectedPath: closeTarget.expectedPath,
      allowUnsaved: closeTarget.allowUnsaved,
      timeoutMs: 10_000,
    });
    postCloseCount = closeReceipt.remainingDocumentCount;
  } catch (closeErr) {
    closeError = closeErr;
  }
  const closeMs = Math.round((performance.now() - startClose) * 100) / 100;
  if (closeError) {
    await recordPostDispatchBarrier({
      primaryError: closeError,
      reason: String(closeError),
      stage: 'target-cleanup-outcome-ambiguous',
      recordMetadata: {
        nativeDocId,
        workingInddPath: workingInddPath ?? plannedWorkingIdmlPath,
        destinationInddPath: state.derivativeReceipt?.derivativeInddPath,
        destinationPdfPath: state.pdfReceipt?.pdfPath,
        details: { error: String(closeError), step: 'target-cleanup-outcome-ambiguous' },
      },
    });
  }
  if (closeError && !pipelineThrew) {
    throw closeError;
  }
  return { postCloseCount, closeMs };
}

async function verifyPostCloseFileDigest(params: {
  readonly filePath: string;
  readonly pathDetailKey: 'templateInddPath' | 'docxPath' | 'composedIdmlPath';
  readonly beforeSha256: string;
  readonly target: 'template-indd' | 'source-docx' | 'composed-idml';
  readonly catchReasonPrefix: string;
  readonly mutationReason: string;
  readonly buildMutationMessage: (afterSha256: string) => string;
  readonly recordPostDispatchBarrier: PostDispatchBarrierRecorder;
  readonly failWithRecoveryBarrier: (barrierParams: {
    stage: string;
    reason: string;
    message: string;
    workingInddPath?: string;
    details?: Record<string, unknown>;
  }) => Promise<never>;
  readonly nativeDocId: number;
  readonly workingInddPath: string;
  readonly destinationInddPath?: string;
  readonly destinationPdfPath?: string;
}): Promise<FileDigestAndStat> {
  let statAfter: FileDigestAndStat;
  try {
    statAfter = await verifyAndHashRegularFile(params.filePath);
  } catch (verifyErr) {
    await params.recordPostDispatchBarrier({
      primaryError: verifyErr,
      reason: `${params.catchReasonPrefix}: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)}`,
      stage: 'source-immutability-check',
      recordMetadata: {
        nativeDocId: params.nativeDocId,
        workingInddPath: params.workingInddPath,
        destinationInddPath: params.destinationInddPath,
        destinationPdfPath: params.destinationPdfPath,
        details: {
          error: String(verifyErr),
          step: 'source-immutability-check',
          target: params.target,
          beforeSha256: params.beforeSha256,
        },
      },
    });
    throw verifyErr;
  }
  if (statAfter.sha256 !== params.beforeSha256) {
    await params.failWithRecoveryBarrier({
      stage: 'source-immutability-check',
      reason: params.mutationReason,
      message: params.buildMutationMessage(statAfter.sha256),
      workingInddPath: params.workingInddPath,
      details: {
        [params.pathDetailKey]: params.filePath,
        beforeSha256: params.beforeSha256,
        afterSha256: statAfter.sha256,
      },
    });
  }
  return statAfter;
}

export async function verifyPostCloseSourceImmutabilityAndCleanup(params: {
  readonly request: NativePublishingRequest;
  readonly recordPostDispatchBarrier: PostDispatchBarrierRecorder;
  readonly nativeDocId: number;
  readonly workingInddPath: string | null;
  readonly plannedWorkingInddPath: string;
  readonly plannedWorkingIdmlPath: string;
  readonly destinationInddPath?: string;
  readonly destinationPdfPath?: string;
  readonly docxStat: FileDigestAndStat;
  readonly templateStatBefore: FileDigestAndStat | null;
  readonly composedIdmlStatBefore: FileDigestAndStat | null;
  readonly postCloseCount: number;
}): Promise<{
  readonly docxStatAfter: FileDigestAndStat | null;
  readonly composedStatAfter: FileDigestAndStat | null;
}> {
  const {
    request,
    recordPostDispatchBarrier,
    nativeDocId,
    workingInddPath,
    plannedWorkingInddPath,
    plannedWorkingIdmlPath,
    destinationInddPath,
    destinationPdfPath,
    docxStat,
    templateStatBefore,
    composedIdmlStatBefore,
    postCloseCount,
  } = params;

  const failWithRecoveryBarrier = async (barrierParams: {
    stage: string;
    reason: string;
    message: string;
    workingInddPath?: string;
    details?: Record<string, unknown>;
  }): Promise<never> => {
    const primaryError = new HostRecoveryBarrierError(barrierParams.message, {
      stage: barrierParams.stage,
      reason: barrierParams.reason,
      details: barrierParams.details,
    });
    await recordPostDispatchBarrier({
      primaryError,
      reason: barrierParams.reason,
      stage: barrierParams.stage,
      recordMetadata: {
        nativeDocId,
        workingInddPath: barrierParams.workingInddPath ?? workingInddPath ?? plannedWorkingIdmlPath,
        ...(destinationInddPath ? { destinationInddPath } : {}),
        ...(destinationPdfPath ? { destinationPdfPath } : {}),
        details: {
          error: barrierParams.reason,
          step: barrierParams.stage,
          ...(barrierParams.details ?? {}),
        },
      },
    });
    throw primaryError;
  };

  // Verify original template / composed IDML / source DOCX bytes after close
  if (templateStatBefore && request.templateInddPath) {
    await verifyPostCloseFileDigest({
      filePath: request.templateInddPath,
      pathDetailKey: 'templateInddPath',
      beforeSha256: templateStatBefore.sha256,
      target: 'template-indd',
      catchReasonPrefix: 'Post-close template integrity check failed',
      mutationReason: 'Source template mutated during run.',
      buildMutationMessage: () =>
        `TEMPLATE MUTATION DETECTED: Source template ${request.templateInddPath} was modified!`,
      recordPostDispatchBarrier,
      failWithRecoveryBarrier,
      nativeDocId,
      workingInddPath: workingInddPath ?? plannedWorkingInddPath,
      destinationInddPath,
      destinationPdfPath,
    });
  }

  let docxStatAfter: FileDigestAndStat | null = null;
  let composedStatAfter: FileDigestAndStat | null = null;
  if (composedIdmlStatBefore && request.composedIdmlPath) {
    docxStatAfter = await verifyPostCloseFileDigest({
      filePath: request.docxPath,
      pathDetailKey: 'docxPath',
      beforeSha256: docxStat.sha256,
      target: 'source-docx',
      catchReasonPrefix: 'Post-close source DOCX integrity check failed',
      mutationReason: 'Source DOCX mutated during composed IDML run.',
      buildMutationMessage: (afterSha256) =>
        `SOURCE MUTATION DETECTED: Source DOCX ${request.docxPath} was modified! (before=${docxStat.sha256}, after=${afterSha256})`,
      recordPostDispatchBarrier,
      failWithRecoveryBarrier,
      nativeDocId,
      workingInddPath: plannedWorkingIdmlPath,
      destinationInddPath,
      destinationPdfPath,
    });
    composedStatAfter = await verifyPostCloseFileDigest({
      filePath: request.composedIdmlPath,
      pathDetailKey: 'composedIdmlPath',
      beforeSha256: composedIdmlStatBefore.sha256,
      target: 'composed-idml',
      catchReasonPrefix: 'Post-close composed IDML integrity check failed',
      mutationReason: 'Composed IDML mutated during run.',
      buildMutationMessage: (afterSha256) =>
        `SOURCE MUTATION DETECTED: Composed IDML ${request.composedIdmlPath} was modified! (before=${composedIdmlStatBefore.sha256}, after=${afterSha256})`,
      recordPostDispatchBarrier,
      failWithRecoveryBarrier,
      nativeDocId,
      workingInddPath: plannedWorkingIdmlPath,
      destinationInddPath,
      destinationPdfPath,
    });
  }

  if (postCloseCount !== 0) {
    await failWithRecoveryBarrier({
      stage: 'target-cleanup-incomplete',
      reason: `${postCloseCount} document(s) remained open after close.`,
      message: `Host cleanup failed: ${postCloseCount} document(s) remained open after close.`,
      workingInddPath: workingInddPath ?? plannedWorkingIdmlPath,
      details: { postCloseCount },
    });
  }

  return { docxStatAfter, composedStatAfter };
}

function isComposedIdmlStateComplete(params: {
  readonly composedIdmlStatBefore: FileDigestAndStat | null;
  readonly composedPreDispatch: ComposedIdmlPreDispatchResult | null;
  readonly workingIdmlCopyStat: FileDigestAndStat | null;
  readonly docxStatAfter: FileDigestAndStat | null;
  readonly composedStatAfter: FileDigestAndStat | null;
  readonly state: PublishingStageMutableState;
}): boolean {
  const { composedIdmlStatBefore, composedPreDispatch, workingIdmlCopyStat, docxStatAfter, composedStatAfter, state } = params;
  return (
    composedIdmlStatBefore !== null &&
    composedPreDispatch !== null &&
    workingIdmlCopyStat !== null &&
    state.preSaveMapping !== null &&
    state.postReopenMapping !== null &&
    state.preSaveTextFidelity !== null &&
    state.postReopenTextFidelity !== null &&
    state.preSaveTypography !== null &&
    state.postReopenTypography !== null &&
    docxStatAfter !== null &&
    composedStatAfter !== null
  );
}

function buildComposedIdmlQualificationSummary(params: {
  readonly composedMode: 'live-qualification' | 'synthetic-harness';
  readonly composedIdmlStatBefore: FileDigestAndStat;
  readonly composedStatAfter: FileDigestAndStat;
  readonly docxStat: FileDigestAndStat;
  readonly docxStatAfter: FileDigestAndStat;
  readonly workingIdmlCopyStat: FileDigestAndStat;
  readonly state: PublishingStageMutableState;
}): ComposedIdmlQualificationSummary {
  const {
    composedMode,
    composedIdmlStatBefore,
    composedStatAfter,
    docxStat,
    docxStatAfter,
    workingIdmlCopyStat,
    state,
  } = params;
  const pdfReceipt = state.pdfReceipt!;
  return {
    qualificationEvidenceMode:
      composedMode === 'live-qualification'
        ? 'live-poppler-verified'
        : 'synthetic-harness-non-qualification',
    liveQualificationAccepted: composedMode === 'live-qualification',
    composedIdmlPath: composedIdmlStatBefore.canonicalPath,
    composedIdmlSha256Before: composedIdmlStatBefore.sha256,
    composedIdmlSha256After: composedStatAfter.sha256,
    sourceDocxSha256Before: docxStat.sha256,
    sourceDocxSha256After: docxStatAfter.sha256,
    workingCopyPath: workingIdmlCopyStat.canonicalPath,
    workingCopySha256: workingIdmlCopyStat.sha256,
    storyOverwriteBypassed: true,
    ...(state.issueContinuity ? { issueContinuity: state.issueContinuity } : {}),
    preSaveMapping: state.preSaveMapping!,
    postReopenMapping: state.postReopenMapping!,
    preSaveTextFidelity: state.preSaveTextFidelity!,
    postReopenTextFidelity: state.postReopenTextFidelity!,
    preSaveTypography: state.preSaveTypography!,
    postReopenTypography: state.postReopenTypography!,
    pdfPageCount: pdfReceipt.pageCount ?? pdfReceipt.pdfInspection?.pageCount ?? 0,
    pdfTextStatus: pdfReceipt.pdfTextStatus,
    ...(pdfReceipt.extractorTrust !== undefined ? { extractorTrust: pdfReceipt.extractorTrust } : {}),
    ...(pdfReceipt.pdfInspection !== undefined ? { pdfInspection: pdfReceipt.pdfInspection } : {}),
  };
}

function buildPlacementReceiptSummary(params: {
  readonly composedReady: boolean;
  readonly effectiveStoryId: string;
  readonly composedPreDispatch: ComposedIdmlPreDispatchResult | null;
  readonly state: PublishingStageMutableState;
}): NativePublishingEngineReceipt['placement'] {
  const { composedReady, effectiveStoryId, composedPreDispatch, state } = params;
  if (composedReady) {
    return {
      targetStoryId: effectiveStoryId,
      placedBlockCount: composedPreDispatch!.expectedBlocks.length,
      placedCharacterCount: state.postReopenTextFidelity!.characterCount,
      placedParagraphCount: state.postReopenTextFidelity!.paragraphCount,
      textMatchVerified: true,
      overflows: false,
    };
  }
  const placementReceipt = state.placementReceipt!;
  return {
    targetStoryId: placementReceipt.targetStoryId,
    placedBlockCount: placementReceipt.placedBlockCount,
    placedCharacterCount: placementReceipt.placedCharacterCount,
    placedParagraphCount: placementReceipt.placedParagraphCount,
    textMatchVerified: placementReceipt.textMatchVerified,
    overflows: placementReceipt.overflows,
  };
}

export async function assembleProvenanceReceiptAndFinalize(params: {
  readonly request: NativePublishingRequest;
  readonly lock: AcquiredDurableHostLock;
  readonly recoveryStore: DurableRecoveryStore;
  readonly jobLifecycleHooks: NativeJobLifecycleHooks;
  readonly runId: string;
  readonly runDir: string;
  readonly startTotalMs: number;
  readonly hostInfo: HostPreflightSummary;
  readonly jobDispatchReceipt: NativeJobDispatchTransitionReceipt;
  readonly preflightMs: number;
  readonly fixtureMs: number;
  readonly closeMs: number;
  readonly postCloseCount: number;
  readonly effectiveStoryId: string;
  readonly workingInddPath: string | null;
  readonly plannedWorkingIdmlPath: string;
  readonly workingIdmlCopyStat: FileDigestAndStat | null;
  readonly docxStat: FileDigestAndStat;
  readonly composedIdmlStatBefore: FileDigestAndStat | null;
  readonly composedPreDispatch: ComposedIdmlPreDispatchResult | null;
  readonly composedMode: 'live-qualification' | 'synthetic-harness';
  readonly docxStatAfter: FileDigestAndStat | null;
  readonly composedStatAfter: FileDigestAndStat | null;
  readonly state: PublishingStageMutableState;
}): Promise<NativePublishingEngineReceipt> {
  const {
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
  } = params;

  const {
    placementReceipt,
    derivativeReceipt,
    pdfReceipt,
    placementMs,
    derivativeSaveMs,
    pdfExportMs,
  } = state;

  const composedReady = isComposedIdmlStateComplete({
    composedIdmlStatBefore,
    composedPreDispatch,
    workingIdmlCopyStat,
    docxStatAfter,
    composedStatAfter,
    state,
  });

  if ((!composedIdmlStatBefore && !placementReceipt) || (composedIdmlStatBefore && !composedReady) || !derivativeReceipt || !pdfReceipt) {
    throw new Error('Publishing pipeline did not complete all stages.');
  }

  const totalMs = Math.round((performance.now() - startTotalMs) * 100) / 100;
  const now = new Date().toISOString();

  // Cryptographic provenance digest
  const provenancePayload = {
    jobId: request.jobId,
    runId,
    host: { name: hostInfo.name, version: hostInfo.version },
    sourceDocxSha256: docxStat.sha256,
    ...(composedIdmlStatBefore ? { composedIdmlSha256: composedIdmlStatBefore.sha256 } : {}),
    targetStoryId: effectiveStoryId,
    derivativeSha256: derivativeReceipt.derivativeSha256,
    pdfSha256: pdfReceipt.pdfSha256,
    proofClassification: pdfReceipt.proofClassification,
    timestamp: now,
  };
  const provenanceDigest = createHash('sha256')
    .update(JSON.stringify(provenancePayload), 'utf8')
    .digest('hex');

  const composedIdmlQualification: ComposedIdmlQualificationSummary | undefined = composedReady
    ? buildComposedIdmlQualificationSummary({
        composedMode,
        composedIdmlStatBefore: composedIdmlStatBefore!,
        composedStatAfter: composedStatAfter!,
        docxStat,
        docxStatAfter: docxStatAfter!,
        workingIdmlCopyStat: workingIdmlCopyStat!,
        state,
      })
    : undefined;

  const receipt: NativePublishingEngineReceipt = {
    ok: true,
    jobId: request.jobId,
    runId,
    runDir,
    host: {
      name: hostInfo.name,
      version: hostInfo.version,
      preflightDocumentCount: hostInfo.documentCount,
      postCloseDocumentCount: postCloseCount,
    },
    sourceDocx: {
      path: docxStat.canonicalPath,
      sha256: docxStat.sha256,
      sizeBytes: docxStat.sizeBytes,
    },
    placement: buildPlacementReceiptSummary({
      composedReady,
      effectiveStoryId,
      composedPreDispatch,
      state,
    }),
    derivativeIndd: {
      path: derivativeReceipt.derivativeInddPath,
      sha256: derivativeReceipt.derivativeSha256,
      sizeBytes: derivativeReceipt.derivativeSizeBytes,
      saved: derivativeReceipt.savedStateVerified,
      reopenVerified: derivativeReceipt.reopenVerified,
    },
    pdfProof: {
      path: pdfReceipt.pdfPath,
      sha256: pdfReceipt.pdfSha256,
      sizeBytes: pdfReceipt.pdfSizeBytes,
      classification: pdfReceipt.proofClassification,
      exportPreset: pdfReceipt.pdfExportPreset,
      ...(pdfReceipt.pageCount !== undefined ? { pageCount: pdfReceipt.pageCount } : {}),
      ...(composedReady ? { pdfTextStatus: pdfReceipt.pdfTextStatus } : {}),
      ...(composedReady && pdfReceipt.extractorTrust !== undefined ? { extractorTrust: pdfReceipt.extractorTrust } : {}),
      ...(pdfReceipt.pdfInspection !== undefined ? { pdfInspection: pdfReceipt.pdfInspection } : {}),
      preflightSummary: pdfReceipt.preflightSummary,
    },
    ...(composedIdmlQualification ? { composedIdmlQualification } : {}),
    provenanceDigest,
    jobDispatchReceipt,
    timingsMs: {
      preflightMs,
      fixtureMs,
      placementMs,
      derivativeSaveMs,
      pdfExportMs,
      closeMs,
      totalMs,
    },
    capturedAt: now,
  };

  const manifestPath = path.join(runDir, 'manifest.json');
  await writeFile(
    manifestPath,
    JSON.stringify({ status: 'native-publishing-complete', receipt }, null, 2),
    'utf8',
  );

  // Persist terminal evidence only after the completion manifest exists.
  // A crash before this transition leaves EXECUTING + the dispatched lock,
  // which recovery treats as uncertain until the manifest or operator proof is checked.
  await recoveryStore.recordTransition(request.jobId, 'COMPLETED', {
    workingInddPath: workingInddPath ?? plannedWorkingIdmlPath,
    destinationInddPath: derivativeReceipt.derivativeInddPath,
    destinationPdfPath: pdfReceipt.pdfPath,
    expectedInddSha256: derivativeReceipt.derivativeSha256,
    expectedPdfSha256: pdfReceipt.pdfSha256,
    details: { status: 'complete', runId },
  });
  await lock.transitionState('response-received', { runId, status: 'complete' });
  await jobLifecycleHooks?.onSucceeded?.({
    jobId: request.jobId,
    hostLockId: lock.payload.lockId,
    runDir,
  });

  return receipt;
}
