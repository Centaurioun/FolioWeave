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
    const closeTarget = state.reopenedHandleRef.current
      ? {
          nativeDocumentId: state.reopenedHandleRef.current.nativeDocumentId,
          expectedPath: state.reopenedHandleRef.current.filePath,
          allowUnsaved: false,
        }
      : state.derivativeReceipt
      ? {
          nativeDocumentId: nativeDocId,
          expectedPath: state.derivativeReceipt.derivativeInddPath,
          allowUnsaved: false,
        }
      : composedIdmlMode
      ? {
          nativeDocumentId: nativeDocId,
          expectedPath: undefined,
          allowUnsaved: true,
        }
      : {
          nativeDocumentId: nativeDocId,
          expectedPath: workingInddPath ?? undefined,
          allowUnsaved: false,
        };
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
    let templateStatAfter: FileDigestAndStat;
    try {
      templateStatAfter = await verifyAndHashRegularFile(request.templateInddPath);
    } catch (verifyErr) {
      await recordPostDispatchBarrier({
        primaryError: verifyErr,
        reason: `Post-close template integrity check failed: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)}`,
        stage: 'source-immutability-check',
        recordMetadata: {
          nativeDocId,
          workingInddPath: workingInddPath ?? plannedWorkingInddPath,
          destinationInddPath,
          destinationPdfPath,
          details: {
            error: String(verifyErr),
            step: 'source-immutability-check',
            target: 'template-indd',
            beforeSha256: templateStatBefore.sha256,
          },
        },
      });
      throw verifyErr;
    }
    if (templateStatAfter.sha256 !== templateStatBefore.sha256) {
      await failWithRecoveryBarrier({
        stage: 'source-immutability-check',
        reason: 'Source template mutated during run.',
        message: `TEMPLATE MUTATION DETECTED: Source template ${request.templateInddPath} was modified!`,
        workingInddPath: workingInddPath ?? plannedWorkingInddPath,
        details: {
          templateInddPath: request.templateInddPath,
          beforeSha256: templateStatBefore.sha256,
          afterSha256: templateStatAfter.sha256,
        },
      });
    }
  }

  let docxStatAfter: FileDigestAndStat | null = null;
  let composedStatAfter: FileDigestAndStat | null = null;
  if (composedIdmlStatBefore && request.composedIdmlPath) {
    try {
      docxStatAfter = await verifyAndHashRegularFile(request.docxPath);
    } catch (verifyErr) {
      await recordPostDispatchBarrier({
        primaryError: verifyErr,
        reason: `Post-close source DOCX integrity check failed: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)}`,
        stage: 'source-immutability-check',
        recordMetadata: {
          nativeDocId,
          workingInddPath: plannedWorkingIdmlPath,
          destinationInddPath,
          destinationPdfPath,
          details: {
            error: String(verifyErr),
            step: 'source-immutability-check',
            target: 'source-docx',
            beforeSha256: docxStat.sha256,
          },
        },
      });
      throw verifyErr;
    }
    if (docxStatAfter.sha256 !== docxStat.sha256) {
      await failWithRecoveryBarrier({
        stage: 'source-immutability-check',
        reason: 'Source DOCX mutated during composed IDML run.',
        message: `SOURCE MUTATION DETECTED: Source DOCX ${request.docxPath} was modified! (before=${docxStat.sha256}, after=${docxStatAfter.sha256})`,
        workingInddPath: plannedWorkingIdmlPath,
        details: {
          docxPath: request.docxPath,
          beforeSha256: docxStat.sha256,
          afterSha256: docxStatAfter.sha256,
        },
      });
    }
    try {
      composedStatAfter = await verifyAndHashRegularFile(request.composedIdmlPath);
    } catch (verifyErr) {
      await recordPostDispatchBarrier({
        primaryError: verifyErr,
        reason: `Post-close composed IDML integrity check failed: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)}`,
        stage: 'source-immutability-check',
        recordMetadata: {
          nativeDocId,
          workingInddPath: plannedWorkingIdmlPath,
          destinationInddPath,
          destinationPdfPath,
          details: {
            error: String(verifyErr),
            step: 'source-immutability-check',
            target: 'composed-idml',
            beforeSha256: composedIdmlStatBefore.sha256,
          },
        },
      });
      throw verifyErr;
    }
    if (composedStatAfter.sha256 !== composedIdmlStatBefore.sha256) {
      await failWithRecoveryBarrier({
        stage: 'source-immutability-check',
        reason: 'Composed IDML mutated during run.',
        message: `SOURCE MUTATION DETECTED: Composed IDML ${request.composedIdmlPath} was modified! (before=${composedIdmlStatBefore.sha256}, after=${composedStatAfter.sha256})`,
        workingInddPath: plannedWorkingIdmlPath,
        details: {
          composedIdmlPath: request.composedIdmlPath,
          beforeSha256: composedIdmlStatBefore.sha256,
          afterSha256: composedStatAfter.sha256,
        },
      });
    }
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
    preSaveMapping,
    postReopenMapping,
    preSaveTextFidelity,
    postReopenTextFidelity,
    preSaveTypography,
    postReopenTypography,
    placementMs,
    derivativeSaveMs,
    pdfExportMs,
  } = state;

  const composedReady =
    composedIdmlStatBefore !== null &&
    composedPreDispatch !== null &&
    workingIdmlCopyStat !== null &&
    preSaveMapping !== null &&
    postReopenMapping !== null &&
    preSaveTextFidelity !== null &&
    postReopenTextFidelity !== null &&
    preSaveTypography !== null &&
    postReopenTypography !== null &&
    docxStatAfter !== null &&
    composedStatAfter !== null;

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
    ? {
        qualificationEvidenceMode:
          composedMode === 'live-qualification'
            ? 'live-poppler-verified'
            : 'synthetic-harness-non-qualification',
        liveQualificationAccepted: composedMode === 'live-qualification',
        composedIdmlPath: composedIdmlStatBefore!.canonicalPath,
        composedIdmlSha256Before: composedIdmlStatBefore!.sha256,
        composedIdmlSha256After: composedStatAfter!.sha256,
        sourceDocxSha256Before: docxStat.sha256,
        sourceDocxSha256After: docxStatAfter!.sha256,
        workingCopyPath: workingIdmlCopyStat!.canonicalPath,
        workingCopySha256: workingIdmlCopyStat!.sha256,
        storyOverwriteBypassed: true,
        preSaveMapping: preSaveMapping!,
        postReopenMapping: postReopenMapping!,
        preSaveTextFidelity: preSaveTextFidelity!,
        postReopenTextFidelity: postReopenTextFidelity!,
        preSaveTypography: preSaveTypography!,
        postReopenTypography: postReopenTypography!,
        pdfPageCount: pdfReceipt.pageCount ?? pdfReceipt.pdfInspection?.pageCount ?? 0,
        pdfTextStatus: pdfReceipt.pdfTextStatus,
        ...(pdfReceipt.extractorTrust !== undefined ? { extractorTrust: pdfReceipt.extractorTrust } : {}),
        ...(pdfReceipt.pdfInspection !== undefined ? { pdfInspection: pdfReceipt.pdfInspection } : {}),
      }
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
    placement: composedReady
      ? {
          targetStoryId: effectiveStoryId,
          placedBlockCount: composedPreDispatch!.expectedBlocks.length,
          placedCharacterCount: postReopenTextFidelity!.characterCount,
          placedParagraphCount: postReopenTextFidelity!.paragraphCount,
          textMatchVerified: true,
          overflows: false,
        }
      : {
          targetStoryId: placementReceipt!.targetStoryId,
          placedBlockCount: placementReceipt!.placedBlockCount,
          placedCharacterCount: placementReceipt!.placedCharacterCount,
          placedParagraphCount: placementReceipt!.placedParagraphCount,
          textMatchVerified: placementReceipt!.textMatchVerified,
          overflows: placementReceipt!.overflows,
        },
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
