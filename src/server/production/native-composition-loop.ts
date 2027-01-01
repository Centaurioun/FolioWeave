import { SCHEMA_VERSION } from '../../../packages/contracts/src/common.ts';
import {
  NativeCompositionReportSchema,
  type NativeCompositionReport,
  type NativeCompositionRequest,
  type NativeFontReconciliationEntry,
  type NativeImagePlacementSpec,
  type NativeStoryTargetCheck,
} from '../../../packages/contracts/src/r14/native-composition-delivery.ts';
import type { AppleEventScriptRunner } from '../../../packages/native-bridge/src/appleevent-runner.ts';
import {
  composeMultiArticle,
  saveAndVerifyReopenInddDerivative,
  type ComposeMultiArticleInput,
  type ComposeMultiArticleReceipt,
} from '../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import {
  evaluatePrePlacementImageQc,
  verifyPostReopenImagePlacements,
  type ImagePlacementCandidate,
  type PostReopenImageObservation,
} from './image-placement-qc.ts';
import {
  runBoundedNativeReflowLoop,
  type BoundedReflowOutcome,
  type NativeReflowDriver,
  type StoryTextSnapshot,
  type VerifiedDerivativeCheckpoint,
} from './native-reflow-loop.ts';
import {
  runTocAndFolioConvergenceLoop,
  type ComposedArticleObservation,
  type PlannedArticleExpectation,
  type PrintedFolioObservationInput,
  type TocFolioConvergenceReport,
  type TocUpdateDriver,
} from './toc-folio-convergence.ts';
import {
  runVisualProofVerification,
  type ArticlePageSpan,
  type PageSuspectSignals,
  type VisualProofToolingAdapter,
  type VisualProofVerificationReport,
} from './visual-proof-verification.ts';

export interface NativeDerivativeReceiptSummary {
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly reopenVerified: boolean;
}

export interface NativePdfProofExportSummary {
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly pageCount: number;
}

export interface NativeCompositionLoopDriver {
  readonly composeMultiArticleFn?: (input: ComposeMultiArticleInput) => Promise<ComposeMultiArticleReceipt>;
  readonly placeImagesFn?: (input: {
    readonly runDir: string;
    readonly targetDocument: { readonly nativeDocumentId: number | string; readonly filePath?: string | null };
    readonly placements: readonly NativeImagePlacementSpec[];
    readonly runner: AppleEventScriptRunner;
  }) => Promise<void>;
  readonly inspectPostReopenImagesFn?: (input: {
    readonly runDir: string;
    readonly derivativePath: string;
    readonly placements: readonly NativeImagePlacementSpec[];
    readonly runner: AppleEventScriptRunner;
  }) => Promise<readonly PostReopenImageObservation[]>;
  readonly reflowDriver: NativeReflowDriver;
  readonly updateTocDriver?: TocUpdateDriver;
  readonly remeasureTocFlow?: (round: number) => Promise<{
    readonly flowChanged: boolean;
    readonly composedArticles?: readonly ComposedArticleObservation[];
  }>;
  readonly saveDerivativeFn: (input: {
    readonly runDir: string;
    readonly targetDocument: { readonly nativeDocumentId: number; readonly filePath: string | null };
    readonly destinationInddPath: string;
    readonly sourceFilesToProtect: readonly string[];
    readonly runner: AppleEventScriptRunner;
  }) => Promise<NativeDerivativeReceiptSummary>;
  readonly exportPdfProofFn: (input: {
    readonly runDir: string;
    readonly derivativePath: string;
    readonly presetName: string;
    readonly runner: AppleEventScriptRunner;
  }) => Promise<NativePdfProofExportSummary>;
  readonly visualTooling?: VisualProofToolingAdapter;
}

export interface RunNativeCompositionLoopInput {
  readonly runDir: string;
  readonly request: NativeCompositionRequest;
  readonly targetDocument: { readonly nativeDocumentId: number; readonly filePath: string | null };
  readonly destinationInddPath: string;
  readonly baselineCheckpointInddPath: string;
  readonly sourceFilesToProtect: readonly string[];
  readonly composeArticles: ComposeMultiArticleInput['articles'];
  readonly storySnapshots: readonly StoryTextSnapshot[];
  readonly imageCandidates: readonly ImagePlacementCandidate[];
  readonly plannedArticles: readonly PlannedArticleExpectation[];
  readonly printedObservations?: readonly PrintedFolioObservationInput[];
  readonly fontReconciliation?: readonly NativeFontReconciliationEntry[];
  readonly suspectSignals?: PageSuspectSignals;
  readonly allowContinuationPages?: boolean;
  readonly maxContinuationPages?: number;
  readonly preservePoetryWhitespace?: boolean;
  readonly runner: AppleEventScriptRunner;
  readonly driver: NativeCompositionLoopDriver;
  readonly now?: () => Date;
}

export interface NativeCompositionLoopResult {
  readonly report: NativeCompositionReport;
  readonly reflowOutcome: BoundedReflowOutcome;
  readonly tocReport: TocFolioConvergenceReport;
  readonly visualReport: VisualProofVerificationReport;
  readonly preImageFindings: number;
  readonly postReopenImageFindings: number;
}

function assertActiveStoryTargets(checks: readonly NativeStoryTargetCheck[]): void {
  const rejected = checks.filter((c) => !c.isActiveVisible || c.checkStatus !== 'verified-active');
  if (rejected.length > 0) {
    const details = rejected.map((c) => `${c.storyId}:${c.checkStatus}`).join(',');
    throw new Error(`NATIVE_COMPOSITION_INACTIVE_STORY_TARGET:${details}`);
  }
}

function computeArticleSpans(
  plannedArticles: readonly PlannedArticleExpectation[],
  totalPages: number,
  tocReport: TocFolioConvergenceReport,
): ArticlePageSpan[] {
  if (totalPages < 1) return [];
  const starts = plannedArticles.map((article, idx) => {
    const fallbackStart = Math.min(totalPages, idx + 1);
    const startPage = Math.max(1, Math.min(totalPages, article.expectedStartPage ?? fallbackStart));
    return { articleId: article.articleId, startPage };
  });
  return starts.map((entry, idx) => {
    const nextStart = starts[idx + 1]?.startPage ?? totalPages + 1;
    const endPage = Math.max(entry.startPage, Math.min(totalPages, nextStart - 1));
    return { articleId: entry.articleId, startPage: entry.startPage, endPage };
  }).filter((span) => tocReport.pages.length === 0 || span.startPage <= tocReport.pages.length);
}

function buildComposedArticleDefaults(
  plannedArticles: readonly PlannedArticleExpectation[],
): ComposedArticleObservation[] {
  return plannedArticles.map((article, idx) => ({
    articleId: article.articleId,
    targetStoryId: article.targetStoryId,
    position: article.position,
    physicalStartPage: article.expectedStartPage ?? idx + 1,
  }));
}

function deriveOverallStatus(params: {
  reflowOutcome: BoundedReflowOutcome;
  tocReport: TocFolioConvergenceReport;
  visualReport: VisualProofVerificationReport;
  postReopenImageErrors: number;
  postReopenVerificationMissing: boolean;
}): NativeCompositionReport['status'] {
  if (params.postReopenVerificationMissing) return 'failed';
  if (params.reflowOutcome.rolledBack) return 'rolled-back';
  const hasFailures =
    params.visualReport.preflight.oversetStories > 0 ||
    params.visualReport.preflight.missingFonts > 0 ||
    params.postReopenImageErrors > 0 ||
    !params.tocReport.converged;
  if (hasFailures) return 'completed-with-warnings';
  if (params.visualReport.warnings.length > 0 || !params.visualReport.preflight.passed) return 'completed-with-warnings';
  return 'succeeded';
}

function addResolvedPageForLabel(
  pageByLabel: ReadonlyMap<string, number>,
  label: string | null,
  pages: Set<number>,
): void {
  if (!label) return;
  const pageNumber = pageByLabel.get(label);
  if (pageNumber !== undefined) pages.add(pageNumber);
}

function collectFolioMismatchPages(tocReport: TocFolioConvergenceReport): number[] {
  const pages = new Set<number>(
    tocReport.folioFindings.map((f) => f.physicalPage).filter((page) => page >= 1),
  );
  const pageByLabel = new Map(tocReport.pages.map((p) => [p.pageLabel, p.pageNumber]));
  for (const mismatch of tocReport.convergence.mismatchedFolios) {
    addResolvedPageForLabel(pageByLabel, mismatch.actualPage, pages);
    addResolvedPageForLabel(pageByLabel, mismatch.expectedPage, pages);
  }
  return [...pages].sort((a, b) => a - b);
}

function buildRolledBackTocReport(
  plannedArticles: readonly PlannedArticleExpectation[],
): TocFolioConvergenceReport {
  return {
    converged: false,
    roundsExecuted: 0,
    maxRounds: 0,
    convergence: {
      converged: false,
      iterations: 0,
      maxIterations: 1,
      tocEntriesCount: plannedArticles.length,
      mismatchedFolios: [],
      blankUnexpectedPages: [],
    },
    tocEntries: [],
    pages: [],
    folioFindings: [],
    diagnostics: [{
      code: 'TOC_CONVERGENCE_UNSTABLE',
      detail: 'Skipped TOC/folio update after reflow rollback to keep lastVerifiedDerivative immutable.',
    }],
    signatureHistory: [],
  };
}

async function createBaselineCheckpoint(
  input: RunNativeCompositionLoopInput,
  initialScore: number,
): Promise<{
  readonly checkpoint: VerifiedDerivativeCheckpoint;
  readonly summary: NativeDerivativeReceiptSummary;
}> {
  const saved = await input.driver.saveDerivativeFn({
    runDir: input.runDir,
    targetDocument: input.targetDocument,
    destinationInddPath: input.baselineCheckpointInddPath,
    sourceFilesToProtect: input.sourceFilesToProtect,
    runner: input.runner,
  });
  return {
    checkpoint: {
      path: saved.path,
      sha256: saved.sha256,
      sizeBytes: saved.sizeBytes,
      qualityScore: initialScore,
    },
    summary: saved,
  };
}

export async function runNativeCompositionQualityLoop(
  input: RunNativeCompositionLoopInput,
): Promise<NativeCompositionLoopResult> {
  const request = input.request;
  const preImageQc = evaluatePrePlacementImageQc(input.imageCandidates);
  if (!preImageQc.passed) {
    throw new Error(`NATIVE_PRE_IMAGE_QC_FAILED:${preImageQc.findings.map((f) => f.code).join(',')}`);
  }

  const composeFn = input.driver.composeMultiArticleFn ?? composeMultiArticle;
  const composed = await composeFn({
    runDir: input.runDir,
    targetDocument: input.targetDocument,
    allowUnsaved: true,
    allowContinuationPages: input.allowContinuationPages ?? true,
    maxContinuationPages: input.maxContinuationPages ?? 8,
    articles: input.composeArticles,
    runner: input.runner,
  });
  assertActiveStoryTargets(composed.storyChecks);

  if (preImageQc.placements.length > 0) {
    if (!input.driver.placeImagesFn) {
      throw new Error('NATIVE_IMAGE_PLACEMENT_DRIVER_MISSING');
    }
    await input.driver.placeImagesFn({
      runDir: input.runDir,
      targetDocument: input.targetDocument,
      placements: preImageQc.placements,
      runner: input.runner,
    });
  }

  const initialScore = -100 * composed.oversetStoryIds.length;
  const baseline = await createBaselineCheckpoint(input, initialScore);
  const reflowOutcome = request.allowBoundedReflow
    ? await runBoundedNativeReflowLoop({
        runDir: input.runDir,
        targetDocument: input.targetDocument,
        runner: input.runner,
        expectedStories: input.storySnapshots,
        initialCheckpoint: baseline.checkpoint,
        maxAttempts: request.maxReflowAttempts,
        preservePoetryWhitespace: input.preservePoetryWhitespace ?? true,
        driver: input.driver.reflowDriver,
      })
    : {
        adjustments: [],
        finalMetrics: {
          oversetStoryIds: composed.oversetStoryIds,
          widowOrphanCount: 0,
          keepRuleViolationCount: 0,
          columnImbalanceCount: 0,
          singleLineFrameCount: 0,
        },
        finalQualityScore: initialScore,
        rolledBack: false,
        lastVerifiedDerivative: baseline.checkpoint,
      };

  const tocReport = reflowOutcome.rolledBack
    ? buildRolledBackTocReport(input.plannedArticles)
    : await runTocAndFolioConvergenceLoop({
        runDir: input.runDir,
        targetDocument: input.targetDocument,
        runner: input.runner,
        plannedArticles: input.plannedArticles,
        initialComposedArticles: buildComposedArticleDefaults(input.plannedArticles),
        ...(input.printedObservations ? { printedObservations: input.printedObservations } : {}),
        maxRounds: request.verifyTocConvergence ? 3 : 1,
        ...(input.driver.remeasureTocFlow ? { remeasureFlow: input.driver.remeasureTocFlow } : {}),
        ...(input.driver.updateTocDriver ? { updateTocDriver: input.driver.updateTocDriver } : {}),
      });

  const finalDerivative = await saveOrReuseRolledBackDerivative(input, reflowOutcome);
  const postReopenFindings = await inspectPostReopenImages(input, finalDerivative.path, preImageQc.placements);
  const pdfProof = await input.driver.exportPdfProofFn({
    runDir: input.runDir,
    derivativePath: finalDerivative.path,
    presetName: request.pdfExportPreset,
    runner: input.runner,
  });

  const totalPages = Math.max(tocReport.pages.length, pdfProof.pageCount, composed.pageCount);
  const folioMismatchPages = collectFolioMismatchPages(tocReport);
  const visualReport = await runVisualProofVerification({
    proofOrigin: request.renderProofPngs ? 'rendered-png-proof' : 'native-produced-unreviewed',
    pdfPath: pdfProof.path,
    totalPages,
    articleSpans: computeArticleSpans(input.plannedArticles, totalPages, tocReport),
    suspectSignals: {
      ...input.suspectSignals,
      ...(folioMismatchPages.length > 0 ? { folioMismatchPages } : {}),
      ...(tocReport.convergence.blankUnexpectedPages.length > 0
        ? { unexpectedBlankPages: tocReport.convergence.blankUnexpectedPages }
        : {}),
    },
    pageLabels: tocReport.pages.map((p) => p.pageLabel),
    preflightMetrics: {
      oversetStories: reflowOutcome.finalMetrics.oversetStoryIds.length,
      missingFonts: (input.fontReconciliation ?? []).filter((f) => f.reconciliationStatus === 'missing-from-system').length,
      brokenLinks: postReopenFindings.brokenLinks,
      lowResolutionImages: postReopenFindings.lowResImages,
      emptyFrames: 0,
    },
    ...(input.driver.visualTooling ? { tooling: input.driver.visualTooling } : {}),
  });

  const report = assembleNativeCompositionReport({
    input,
    composed,
    prePlacements: preImageQc.placements,
    reflowOutcome,
    tocReport,
    finalDerivative,
    pdfProof,
    visualReport,
    postReopenImageErrors: postReopenFindings.errorCount,
    postReopenVerificationMissing: postReopenFindings.missingDriver,
  });

  return {
    report,
    reflowOutcome,
    tocReport,
    visualReport,
    preImageFindings: preImageQc.findings.length,
    postReopenImageFindings: postReopenFindings.errorCount,
  };
}

async function saveOrReuseRolledBackDerivative(
  input: RunNativeCompositionLoopInput,
  reflowOutcome: BoundedReflowOutcome,
): Promise<NativeDerivativeReceiptSummary> {
  if (reflowOutcome.rolledBack && reflowOutcome.lastVerifiedDerivative) {
    return {
      path: reflowOutcome.lastVerifiedDerivative.path,
      sha256: reflowOutcome.lastVerifiedDerivative.sha256,
      sizeBytes: reflowOutcome.lastVerifiedDerivative.sizeBytes,
      reopenVerified: true,
    };
  }
  return input.driver.saveDerivativeFn({
    runDir: input.runDir,
    targetDocument: input.targetDocument,
    destinationInddPath: input.destinationInddPath,
    sourceFilesToProtect: input.sourceFilesToProtect,
    runner: input.runner,
  });
}

async function inspectPostReopenImages(
  input: RunNativeCompositionLoopInput,
  derivativePath: string,
  placements: readonly NativeImagePlacementSpec[],
): Promise<{ errorCount: number; brokenLinks: number; lowResImages: number; missingDriver: boolean }> {
  if (placements.length === 0) {
    return { errorCount: 0, brokenLinks: 0, lowResImages: 0, missingDriver: false };
  }
  if (!input.driver.inspectPostReopenImagesFn) {
    return { errorCount: placements.length, brokenLinks: placements.length, lowResImages: 0, missingDriver: true };
  }
  const observed = await input.driver.inspectPostReopenImagesFn({
    runDir: input.runDir,
    derivativePath,
    placements,
    runner: input.runner,
  });
  const qc = verifyPostReopenImagePlacements(placements, observed);
  return {
    errorCount: qc.findings.length,
    brokenLinks: qc.findings.filter((f) => f.code === 'POST_REOPEN_IMAGE_MISSING' || f.code === 'POST_REOPEN_LINK_BROKEN').length,
    lowResImages: qc.findings.filter((f) => f.code === 'POST_REOPEN_PPI_DROPPED').length,
    missingDriver: false,
  };
}

function assembleNativeCompositionReport(params: {
  input: RunNativeCompositionLoopInput;
  composed: ComposeMultiArticleReceipt;
  prePlacements: readonly NativeImagePlacementSpec[];
  reflowOutcome: BoundedReflowOutcome;
  tocReport: TocFolioConvergenceReport;
  finalDerivative: NativeDerivativeReceiptSummary;
  pdfProof: NativePdfProofExportSummary;
  visualReport: VisualProofVerificationReport;
  postReopenImageErrors: number;
  postReopenVerificationMissing: boolean;
}): NativeCompositionReport {
  const { input, composed, prePlacements, reflowOutcome, tocReport, finalDerivative, pdfProof, visualReport, postReopenImageErrors, postReopenVerificationMissing } = params;
  const now = (input.now ?? (() => new Date()))().toISOString();
  const status = deriveOverallStatus({ reflowOutcome, tocReport, visualReport, postReopenImageErrors, postReopenVerificationMissing });
  const preflight = postReopenVerificationMissing
    ? {
        ...visualReport.preflight,
        passed: false,
        errors: [...visualReport.preflight.errors, 'POST_REOPEN_IMAGE_INSPECTION_MISSING: placed images could not be verified after reopen.'],
      }
    : visualReport.preflight;

  return NativeCompositionReportSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    runId: input.request.runId,
    jobId: input.request.jobId,
    projectId: input.request.projectId,
    planId: input.request.planId,
    planVersion: input.request.expectedPlanVersion,
    status,
    proofClassification: visualReport.proofClassification,
    derivativeIndd: finalDerivative,
    pdfProof,
    proofPages: [...visualReport.renderedPages],
    storyChecks: [...composed.storyChecks],
    fontReconciliation: [...(input.fontReconciliation ?? [])],
    imagePlacements: [...prePlacements],
    reflowAdjustments: [...reflowOutcome.adjustments],
    tocAndFolios: tocReport.convergence,
    preflight,
    publicationApproved: false,
    printReady: false,
    completedAt: now,
  });
}

export { saveAndVerifyReopenInddDerivative };
