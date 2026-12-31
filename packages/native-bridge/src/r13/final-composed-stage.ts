import { guardStagedLinks } from '../staged-link-guard.ts';
import { requireMeasuredFit, adjustParagraphFlow, correctMeasuredOverset, verifyFitChanges, type FitChange } from '../controlled-fit.ts';
import { performance } from 'node:perf_hooks';
import type {
  AppleEventScriptRunner,
  FileDigestAndStat,
} from '../appleevent-runner.ts';
import type { ComposedIdmlPreDispatchResult } from '../composed-idml-pre-dispatch.ts';
import {
  buildAndVerifyIdmlToNativeIdentityMapping,
  ComposedIdmlVerificationError,
  inspectComposedNativeDocument,
  measureIssueContinuity,
  reconcileNativeIssue,
  verifyComposedNativeTypographyAndFonts,
  verifyNativeStoryTextFidelity,
  type NativeComposedInspectionReport,
} from '../composed-idml-verification.ts';
import { produceEditableInddDerivative } from '../indd-derivative-service.ts';
import { placeOrInspectImages } from '../issue-images.ts';
import type { NativePublishingRequest } from '../native-publishing-admission.ts';
import {
  assertLivePdfQualificationAcceptance,
  exportNativePdfProof,
  type NativePdfProofReceipt,
} from '../pdf-proof-service.ts';
import type {
  AcquiredDurableHostLock,
  HostPreflightSummary,
  PublishingStageMutableState,
} from './stage-types.ts';

function verifyAndRecordComposedStageSnapshot(params: {
  readonly stage: 'pre-save' | 'post-reopen';
  readonly nativeReport: NativeComposedInspectionReport;
  readonly composedPreDispatch: ComposedIdmlPreDispatchResult;
  readonly effectiveStoryId: string;
  readonly state: PublishingStageMutableState;
}): void {
  const { stage, nativeReport, composedPreDispatch, effectiveStoryId, state } = params;
  if (nativeReport.document.pageCount < 2) {
    const label = stage === 'pre-save' ? 'Pre-save' : 'Post-reopen';
    throw new ComposedIdmlVerificationError(
      'NATIVE_COMPOSED_INSPECTION_FAILED',
      `${label} native document must have >= 2 pages, got ${nativeReport.document.pageCount}.`,
    );
  }
  const mapping = buildAndVerifyIdmlToNativeIdentityMapping({
    idmlReport: composedPreDispatch.composedReport,
    nativeReport,
    expectedStoryId: effectiveStoryId,
    expectedOrderedFrameIds: composedPreDispatch.expectedOrderedFrameIds,
    expectedBlocks: composedPreDispatch.expectedBlocks,
    stage,
  });
  if (stage === 'pre-save') {
    state.preSaveMapping = mapping;
  } else {
    state.postReopenMapping = mapping;
  }

  const nativeStory = nativeReport.stories.find((s) => s.id === mapping.nativeStoryId);
  const textFidelity = verifyNativeStoryTextFidelity({
    expectedBlocks: composedPreDispatch.expectedBlocks,
    nativeStoryContents: nativeStory?.contents ?? null,
  });
  if (stage === 'pre-save') {
    state.preSaveTextFidelity = textFidelity;
  } else {
    state.postReopenTextFidelity = textFidelity;
  }

  const typography = verifyComposedNativeTypographyAndFonts({
    nativeReport,
    targetNativeStoryId: mapping.nativeStoryId,
    mappedNativeFrameIds: mapping.frameMappings.map((m) => m.nativeFrameId),
    expectedBlocks: composedPreDispatch.expectedBlocks,
    expectedFontFamilies: composedPreDispatch.effectiveExpectedFontFamilies,
    expectedStyleMetrics: composedPreDispatch.effectiveExpectedStyleMetrics,
  });
  if (stage === 'pre-save') {
    state.preSaveTypography = typography;
  } else {
    state.postReopenTypography = typography;
  }
}

function assertPostReopenContinuityParity(
  issueBeforeSave: ReturnType<typeof measureIssueContinuity>,
  reopenedIssue: ReturnType<typeof measureIssueContinuity>,
  articleChecks: ReturnType<typeof reconcileNativeIssue>,
  reopenedArticles: ReturnType<typeof reconcileNativeIssue>,
): void {
  if (JSON.stringify(articleChecks) !== JSON.stringify(reopenedArticles)) {
    throw new ComposedIdmlVerificationError('NATIVE_COMPOSED_INSPECTION_FAILED', 'ARTICLE_EVIDENCE_CHANGED_AFTER_REOPEN');
  }
  if (issueBeforeSave.contentAndFlowSha256 !== reopenedIssue.contentAndFlowSha256 ||
      JSON.stringify(issueBeforeSave.pageLabels)!==JSON.stringify(reopenedIssue.pageLabels) ||
      JSON.stringify(issueBeforeSave.spreadPages) !== JSON.stringify(reopenedIssue.spreadPages) ||
      issueBeforeSave.graphicReview?.geometrySha256 !== reopenedIssue.graphicReview?.geometrySha256 ||
      issueBeforeSave.links.normal !== reopenedIssue.links.normal ||
      issueBeforeSave.links.embedded !== reopenedIssue.links.embedded ||
      issueBeforeSave.measuredFrames !== reopenedIssue.measuredFrames ||
      issueBeforeSave.measuredStories !== reopenedIssue.measuredStories) {
    throw new ComposedIdmlVerificationError('NATIVE_COMPOSED_INSPECTION_FAILED', 'ISSUE_CONTENT_OR_FLOW_CHANGED_AFTER_SAVE');
  }
}

async function exportAndVerifyComposedPdfProof(params: {
  readonly request: NativePublishingRequest;
  readonly composedMode: 'live-qualification' | 'synthetic-harness';
  readonly runDir: string;
  readonly activeDocHandle: { readonly nativeDocumentId: number; readonly filePath: string };
  readonly plannedProofPdfPath: string;
  readonly approvedPdfExportPreset: string;
  readonly docxSha256: string;
  readonly derivativeSha256: string;
  readonly hostInfo: HostPreflightSummary;
  readonly runner: AppleEventScriptRunner;
  readonly expectedParagraphs: string[];
  readonly state: PublishingStageMutableState;
}): Promise<NativePdfProofReceipt> {
  const {
    request,
    composedMode,
    runDir,
    activeDocHandle,
    plannedProofPdfPath,
    approvedPdfExportPreset,
    docxSha256,
    derivativeSha256,
    hostInfo,
    runner,
    expectedParagraphs,
    state,
  } = params;

  const baseParams = {
    runDir,
    targetDocument: activeDocHandle,
    destinationPdfPath: plannedProofPdfPath,
    allowedFolder: runDir,
    pdfExportPreset: approvedPdfExportPreset,
    jobId: request.jobId,
    sourceSha256: docxSha256,
    derivativeSha256,
    hostVersion: `${hostInfo.name} ${hostInfo.version}`,
    runner,
    timeoutMs: request.options?.timeoutMs,
    minPageCount: 2,
    expectedTextParagraphs: expectedParagraphs,
    rejectUnexpectedText: true,
  } as const;

  if (composedMode === 'live-qualification') {
    const pdfReceipt = await exportNativePdfProof({
      ...baseParams,
      prohibitCustomInspector: true,
      allowDiagnosticFallback: false,
      requireFullCapabilityExtractor: true,
    });
    state.pdfReceipt = pdfReceipt;
    assertLivePdfQualificationAcceptance(pdfReceipt, expectedParagraphs);
    return pdfReceipt;
  }

  const pdfReceipt = await exportNativePdfProof({
    ...baseParams,
    prohibitCustomInspector: false,
    allowDiagnosticFallback: Boolean(request.options?.allowDiagnosticFallback),
    requireFullCapabilityExtractor: false,
    pdfInspector: request.options?.pdfInspector,
    ...(request.options?.popplerSearchDirs !== undefined
      ? { popplerSearchDirs: request.options.popplerSearchDirs }
      : {}),
  });
  state.pdfReceipt = pdfReceipt;
  return pdfReceipt;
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
  const staged = request.issueImages ? await guardStagedLinks(runDir, request.issueImages) : null;
  const placed = request.issueImages ? await placeOrInspectImages(runner, runDir,
    { nativeDocumentId: nativeDocId, filePath: null }, request.issueImages) : undefined;
  await staged?.verify();
  const startPreSaveInspect = performance.now();
  let preSaveReport = await inspectComposedNativeDocument({
    runDir,
    stepName: '03-inspect-composed-pre-save',
    targetDocument: {
      nativeDocumentId: nativeDocId,
      filePath: null,
    },
    allowUnsaved: true,
    recomposeBeforeSave: true,
    includeStoryContents: true,
    runner,
    timeoutMs: request.options?.timeoutMs,
  });
  if (preSaveReport.recomposed !== true) {
    throw new ComposedIdmlVerificationError('NATIVE_COMPOSED_INSPECTION_FAILED', 'RECOMPOSITION_NOT_CONFIRMED');
  }
  let fitChanges: FitChange[] = [];
  const flowAdjustments=request.trackingConsent?.paragraphFlow?
    await adjustParagraphFlow(preSaveReport,composedPreDispatch,runner,runDir,nativeDocId):undefined;
  if (flowAdjustments) {
    await lock.heartbeat({step:'inspect-paragraph-flow'});
    preSaveReport=await inspectComposedNativeDocument({runDir,stepName:'03a-inspect-paragraph-flow',
      targetDocument:{nativeDocumentId:nativeDocId,filePath:null},allowUnsaved:true,recomposeBeforeSave:true,
      includeStoryContents:true,runner,timeoutMs:request.options?.timeoutMs});
    if (!preSaveReport.recomposed) throw new Error('FLOW_RECOMPOSE_REQUIRED');
  }
  if (request.trackingConsent?.maximum && preSaveReport.stories.some(story => story.overset === true)) {
    await lock.heartbeat({ step: 'bounded-native-fit' });
    fitChanges = await correctMeasuredOverset({ report: preSaveReport, source: composedPreDispatch,
      consent: request.trackingConsent, nativeDocumentId: nativeDocId, runDir, runner });
    await lock.heartbeat({ step: 'checking-bounded-native-fit' });
    preSaveReport = await inspectComposedNativeDocument({
      runDir, stepName: '03c-inspect-corrected-copy',
      targetDocument: { nativeDocumentId: nativeDocId, filePath: null },
      allowUnsaved: true, recomposeBeforeSave: true, includeStoryContents: true, runner,
      timeoutMs: request.options?.timeoutMs,
    });
    if (preSaveReport.recomposed !== true) throw new Error('FIT_RECOMPOSITION_UNCONFIRMED');
    verifyFitChanges(preSaveReport, composedPreDispatch, fitChanges);
  }
  requireMeasuredFit(preSaveReport,composedPreDispatch);
  const issueBeforeSave = measureIssueContinuity(preSaveReport);
  const articleChecks = reconcileNativeIssue(composedPreDispatch, preSaveReport, 'pre-save');
  verifyAndRecordComposedStageSnapshot({
    stage: 'pre-save',
    nativeReport: preSaveReport,
    composedPreDispatch,
    effectiveStoryId,
    state,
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
    stagedLinks: staged ?? undefined,
    timeoutMs: request.options?.timeoutMs,
    verifyReopen: true,
  });
  const { linkRepairs } = state.derivativeReceipt;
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
  if (request.issueImages) {
    if (!linkRepairs) throw new Error('IMAGE_REOPEN_NOT_MEASURED');
    await staged?.verify();
    const inspected = await placeOrInspectImages(runner, runDir, activeDocHandle, request.issueImages);
    if (JSON.stringify(inspected) !== JSON.stringify(placed)) throw new Error('NATIVE_ISSUE_IMAGE_REFLOW_CHANGED');
  }
  verifyFitChanges(postReopenReport, composedPreDispatch, fitChanges);
  const reopenedIssue = measureIssueContinuity(postReopenReport);
  const reopenedArticles = reconcileNativeIssue(composedPreDispatch, postReopenReport, 'post-reopen');
  verifyAndRecordComposedStageSnapshot({
    stage: 'post-reopen',
    nativeReport: postReopenReport,
    composedPreDispatch,
    effectiveStoryId,
    state,
  });
  assertPostReopenContinuityParity(issueBeforeSave, reopenedIssue, articleChecks, reopenedArticles);
  state.derivativeSaveMs = Math.round((performance.now() - startDerivative) * 100) / 100;

  await lock.heartbeat({ step: 'exporting-pdf-proof' });

  // Step E: Export & inspect multi-page PDF proof
  const startPdf = performance.now();
  const expectedParagraphs = composedPreDispatch.issueStories?.length
    ? composedPreDispatch.issueStories.flatMap(item => item.blocks.map(b => b.text))
    : composedPreDispatch.expectedBlocks.map((b) => b.text);
  const pdfReceipt = await exportAndVerifyComposedPdfProof({
    request,
    composedMode,
    runDir,
    activeDocHandle,
    plannedProofPdfPath,
    approvedPdfExportPreset,
    docxSha256: docxStat.sha256,
    derivativeSha256: state.derivativeReceipt.derivativeSha256,
    hostInfo,
    runner,
    expectedParagraphs,
    state,
  });
  await staged?.verify();
  const proofPages = pdfReceipt.pageCount ?? pdfReceipt.pdfInspection?.pageCount;
  if (proofPages !== reopenedIssue.pages || pdfReceipt.pdfExportPreset !== approvedPdfExportPreset) {
    throw new ComposedIdmlVerificationError('NATIVE_COMPOSED_INSPECTION_FAILED', 'PROOF_PAGE_COUNT_OR_PRESET_MISMATCH');
  }
  state.issueContinuity = { ...reopenedIssue, articles: reopenedArticles,
    ...(linkRepairs ? {linkRepairs} : {}),
    ...(flowAdjustments ? {flowAdjustments}:{}),
    ...(fitChanges.length ? { fitChanges } : {}),
    ...(placed && request.issueImages ? { images: request.issueImages.instructions.map(
      ({ sha256, ext, fit, pageIndex, frameRef }, index) => ({ sha256, ext, fit, pageIndex, frameRef, mtimeMs: placed[index].mtimeMs })) } : {}) };
  state.pdfExportMs = Math.round((performance.now() - startPdf) * 100) / 100;
}
