import type {
  NativeTocAndFolioConvergence,
} from '../../../packages/contracts/src/r14/native-composition-delivery.ts';
import type { AppleEventScriptRunner } from '../../../packages/native-bridge/src/appleevent-runner.ts';
import { updateTocAndFolios } from '../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import { reviewFolios, type FolioPageInput, type FolioReviewFinding, type TocRowInput } from './folio-review.ts';

export interface PlannedArticleExpectation {
  readonly articleId: string;
  readonly position: number;
  readonly targetStoryId: string;
  readonly tocLabel?: string;
  readonly expectedStartPage?: number;
}

export interface ComposedArticleObservation {
  readonly articleId: string;
  readonly targetStoryId: string;
  readonly position?: number;
  readonly physicalStartPage: number | null;
  readonly renderedLabel?: string;
}

export interface PrintedFolioObservationInput {
  readonly physicalPage: number;
  readonly printedObservation: string | null;
  readonly observationSource: 'editor' | 'render' | null;
  readonly expectedHidden: boolean;
}

export type TocConvergenceDiagnosticCode =
  | 'TOC_CONVERGENCE_UNSTABLE'
  | 'LEFT_OVER_ARTICLE_DETECTED'
  | 'MISSING_PLANNED_ARTICLE'
  | 'DUPLICATE_COMPOSED_ARTICLE'
  | 'CROSS_REFERENCE_PAGE_MISMATCH'
  | 'FOLIO_REVIEW_MISMATCH';

export interface TocConvergenceDiagnostic {
  readonly code: TocConvergenceDiagnosticCode;
  readonly detail: string;
  readonly articleId?: string;
  readonly physicalPage?: number;
}

export interface TocUpdateStepOutput {
  readonly documentId: string;
  readonly convergence: NativeTocAndFolioConvergence;
  readonly tocEntries: readonly string[];
  readonly pages: ReadonlyArray<{
    readonly pageIndex: number;
    readonly pageNumber: number;
    readonly pageLabel: string;
    readonly itemCount: number;
  }>;
  readonly composedArticles?: readonly ComposedArticleObservation[];
  readonly crossReferences?: ReadonlyArray<{ readonly targetArticleId: string; readonly referencedPage: string }>;
}

export type TocUpdateDriver = (input: {
  readonly runDir: string;
  readonly targetDocument: { readonly nativeDocumentId: number | string; readonly filePath?: string | null };
  readonly allowUnsaved?: boolean;
  readonly maxIterations?: number;
  readonly tocStyleName?: string;
  readonly tocStoryId?: string;
  readonly expectedEntries?: ReadonlyArray<{ readonly label: string; readonly expectedPage?: string; readonly pageIndex?: number }>;
  readonly runner: AppleEventScriptRunner;
  readonly timeoutMs?: number;
  readonly stepName?: string;
}) => Promise<TocUpdateStepOutput>;

export interface RunTocFolioConvergenceInput {
  readonly runDir: string;
  readonly targetDocument: { readonly nativeDocumentId: number | string; readonly filePath?: string | null };
  readonly runner: AppleEventScriptRunner;
  readonly plannedArticles: readonly PlannedArticleExpectation[];
  readonly initialComposedArticles?: readonly ComposedArticleObservation[];
  readonly printedObservations?: readonly PrintedFolioObservationInput[];
  readonly crossReferences?: ReadonlyArray<{ readonly targetArticleId: string; readonly referencedPage: string }>;
  readonly tocStyleName?: string;
  readonly tocStoryId?: string;
  readonly maxRounds?: number;
  readonly maxNativeIterationsPerRound?: number;
  readonly remeasureFlow?: (round: number) => Promise<{
    readonly flowChanged: boolean;
    readonly composedArticles?: readonly ComposedArticleObservation[];
  }>;
  readonly updateTocDriver?: TocUpdateDriver;
}

export interface TocFolioConvergenceReport {
  readonly converged: boolean;
  readonly roundsExecuted: number;
  readonly maxRounds: number;
  readonly convergence: NativeTocAndFolioConvergence;
  readonly tocEntries: readonly string[];
  readonly pages: TocUpdateStepOutput['pages'];
  readonly folioFindings: readonly FolioReviewFinding[];
  readonly diagnostics: readonly TocConvergenceDiagnostic[];
  readonly signatureHistory: readonly string[];
}

function buildPageSignature(step: TocUpdateStepOutput): string {
  const pageSig = step.pages.map((p) => `${p.pageIndex}:${p.pageNumber}:${p.pageLabel}`).join('|');
  const tocSig = step.tocEntries.join('|');
  return `${pageSig}#${tocSig}`;
}

function buildExpectedEntries(
  plannedArticles: readonly PlannedArticleExpectation[],
): Array<{ label: string; expectedPage?: string; pageIndex?: number }> {
  return plannedArticles
    .filter((item) => Boolean(item.tocLabel))
    .map((item) => ({
      label: item.tocLabel!,
      ...(item.expectedStartPage !== undefined ? { expectedPage: String(item.expectedStartPage), pageIndex: item.expectedStartPage - 1 } : {}),
    }));
}

function collectObservedArticleCounts(
  plannedIds: ReadonlySet<string>,
  observedArticles: readonly ComposedArticleObservation[],
  diagnostics: TocConvergenceDiagnostic[],
): Map<string, number> {
  const seenCounts = new Map<string, number>();
  for (const observed of observedArticles) {
    seenCounts.set(observed.articleId, (seenCounts.get(observed.articleId) ?? 0) + 1);
    if (!plannedIds.has(observed.articleId)) {
      diagnostics.push({
        code: 'LEFT_OVER_ARTICLE_DETECTED',
        articleId: observed.articleId,
        detail: `Composed article "${observed.articleId}" (story ${observed.targetStoryId}) is not in the approved issue plan.`,
      });
    }
  }
  return seenCounts;
}

function checkObservedDuplicatesAndLeftovers(
  plannedIds: ReadonlySet<string>,
  observedArticles: readonly ComposedArticleObservation[],
  diagnostics: TocConvergenceDiagnostic[],
): void {
  const seenCounts = collectObservedArticleCounts(plannedIds, observedArticles, diagnostics);
  for (const [articleId, count] of seenCounts) {
    if (count > 1) {
      diagnostics.push({
        code: 'DUPLICATE_COMPOSED_ARTICLE',
        articleId,
        detail: `Article "${articleId}" was composed ${count} times.`,
      });
    }
  }
}

function checkMissingPlannedArticles(
  plannedArticles: readonly PlannedArticleExpectation[],
  observedArticles: readonly ComposedArticleObservation[],
  diagnostics: TocConvergenceDiagnostic[],
): void {
  const observedById = new Map(observedArticles.map((a) => [a.articleId, a]));
  for (const planned of plannedArticles) {
    const match = observedById.get(planned.articleId);
    if (!match || match.physicalStartPage === null) {
      diagnostics.push({
        code: 'MISSING_PLANNED_ARTICLE',
        articleId: planned.articleId,
        detail: `Planned article "${planned.articleId}" is missing or has unmeasured page placement.`,
      });
    }
  }
}

function checkArticleCompleteness(
  plannedArticles: readonly PlannedArticleExpectation[],
  observedArticles: readonly ComposedArticleObservation[],
  diagnostics: TocConvergenceDiagnostic[],
): void {
  const plannedIds = new Set(plannedArticles.map((a) => a.articleId));
  checkObservedDuplicatesAndLeftovers(plannedIds, observedArticles, diagnostics);
  checkMissingPlannedArticles(plannedArticles, observedArticles, diagnostics);
}

function checkCrossReferences(
  crossReferences: ReadonlyArray<{ readonly targetArticleId: string; readonly referencedPage: string }>,
  observedArticles: readonly ComposedArticleObservation[],
  pages: TocUpdateStepOutput['pages'],
  diagnostics: TocConvergenceDiagnostic[],
): void {
  const pageLabelByNumber = new Map(pages.map((p) => [p.pageNumber, p.pageLabel]));
  const observedById = new Map(observedArticles.map((a) => [a.articleId, a]));
  for (const ref of crossReferences) {
    const target = observedById.get(ref.targetArticleId);
    if (!target || target.physicalStartPage === null) {
      diagnostics.push({
        code: 'CROSS_REFERENCE_PAGE_MISMATCH',
        articleId: ref.targetArticleId,
        detail: `Cross-reference to missing article "${ref.targetArticleId}" (cited page ${ref.referencedPage}).`,
      });
      continue;
    }
    const actualLabel = target.renderedLabel ?? pageLabelByNumber.get(target.physicalStartPage) ?? String(target.physicalStartPage);
    if (actualLabel !== ref.referencedPage) {
      diagnostics.push({
        code: 'CROSS_REFERENCE_PAGE_MISMATCH',
        articleId: ref.targetArticleId,
        physicalPage: target.physicalStartPage,
        detail: `Cross-reference cites page ${ref.referencedPage} for "${ref.targetArticleId}", but actual folio is ${actualLabel}.`,
      });
    }
  }
}

function buildFolioReviewInputs(
  pages: TocUpdateStepOutput['pages'],
  plannedArticles: readonly PlannedArticleExpectation[],
  observedArticles: readonly ComposedArticleObservation[],
  printedObservations?: readonly PrintedFolioObservationInput[],
): { folioPages: FolioPageInput[]; tocRows: TocRowInput[] } {
  const obsMap = new Map((printedObservations ?? []).map((o) => [o.physicalPage, o]));
  const pageLabelByNumber = new Map(pages.map((p) => [p.pageNumber, p.pageLabel]));
  const folioPages: FolioPageInput[] = pages.map((page) => {
    const printed = obsMap.get(page.pageNumber);
    return {
      physicalPage: page.pageNumber,
      nativeLabel: page.pageLabel || null,
      printedObservation: printed ? printed.printedObservation : (page.pageLabel || null),
      observationSource: printed ? printed.observationSource : 'render',
      expectedHidden: printed?.expectedHidden ?? false,
    };
  });
  const tocRows: TocRowInput[] = [];
  for (const planned of plannedArticles) {
    const obs = observedArticles.find((a) => a.articleId === planned.articleId);
    if (obs?.physicalStartPage && obs.physicalStartPage <= pages.length) {
      const expectedFolioLabel =
        obs.renderedLabel ??
        pageLabelByNumber.get(obs.physicalStartPage) ??
        String(planned.expectedStartPage ?? obs.physicalStartPage);
      tocRows.push({
        position: planned.position,
        physicalPage: obs.physicalStartPage,
        label: expectedFolioLabel,
      });
    }
  }
  return { folioPages, tocRows };
}

function summarizeFolioReview(
  step: TocUpdateStepOutput,
  plannedArticles: readonly PlannedArticleExpectation[],
  observedArticles: readonly ComposedArticleObservation[],
  printedObservations: readonly PrintedFolioObservationInput[] | undefined,
  diagnostics: TocConvergenceDiagnostic[],
): readonly FolioReviewFinding[] {
  if (step.pages.length === 0) return [];
  const { folioPages, tocRows } = buildFolioReviewInputs(step.pages, plannedArticles, observedArticles, printedObservations);
  const review = reviewFolios(folioPages, tocRows);
  for (const finding of review.findings) {
    diagnostics.push({
      code: 'FOLIO_REVIEW_MISMATCH',
      physicalPage: finding.physicalPage,
      detail: `Folio review finding ${finding.code} on physical page ${finding.physicalPage}.`,
    });
  }
  return review.findings;
}

function hasStepStabilized(
  step: TocUpdateStepOutput,
  prevSignature: string | null,
  currentSignature: string,
  flowChanged: boolean,
): boolean {
  if (!step.convergence.converged || flowChanged) return false;
  if (step.convergence.mismatchedFolios.length > 0 || step.convergence.blankUnexpectedPages.length > 0) return false;
  return prevSignature === null || prevSignature === currentSignature;
}

export async function runTocAndFolioConvergenceLoop(
  input: RunTocFolioConvergenceInput,
): Promise<TocFolioConvergenceReport> {
  const maxRounds = Math.min(Math.max(input.maxRounds ?? 3, 1), 5);
  const driver = input.updateTocDriver ?? updateTocAndFolios;
  const expectedEntries = buildExpectedEntries(input.plannedArticles);
  const signatureHistory: string[] = [];

  let latestStep: TocUpdateStepOutput | null = null;
  let observedArticles = input.initialComposedArticles ?? [];
  let prevSignature: string | null = null;
  let totalNativeIterations = 0;

  for (let round = 1; round <= maxRounds; round += 1) {
    latestStep = await driver({
      runDir: input.runDir,
      targetDocument: input.targetDocument,
      allowUnsaved: true,
      maxIterations: input.maxNativeIterationsPerRound ?? 3,
      ...(input.tocStyleName ? { tocStyleName: input.tocStyleName } : {}),
      ...(input.tocStoryId ? { tocStoryId: input.tocStoryId } : {}),
      ...(expectedEntries.length > 0 ? { expectedEntries } : {}),
      runner: input.runner,
      stepName: `update-toc-and-folios-r${round}`,
    });
    totalNativeIterations += latestStep.convergence.iterations;
    if (latestStep.composedArticles) observedArticles = latestStep.composedArticles;

    const currentSignature = buildPageSignature(latestStep);
    signatureHistory.push(currentSignature);
    const remeasure = input.remeasureFlow ? await input.remeasureFlow(round) : { flowChanged: false };
    if (remeasure.composedArticles) observedArticles = remeasure.composedArticles;

    if (hasStepStabilized(latestStep, prevSignature, currentSignature, remeasure.flowChanged)) {
      break;
    }
    prevSignature = currentSignature;
  }

  return finalizeConvergenceReport(input, latestStep!, observedArticles, signatureHistory, maxRounds, totalNativeIterations);
}

function finalizeConvergenceReport(
  input: RunTocFolioConvergenceInput,
  step: TocUpdateStepOutput,
  observedArticles: readonly ComposedArticleObservation[],
  signatureHistory: readonly string[],
  maxRounds: number,
  totalNativeIterations: number,
): TocFolioConvergenceReport {
  const diagnostics: TocConvergenceDiagnostic[] = [];
  const roundsExecuted = signatureHistory.length;
  const signatureShiftedAtEnd = roundsExecuted > 1 && signatureHistory[roundsExecuted - 1] !== signatureHistory[roundsExecuted - 2];

  if (!step.convergence.converged || signatureShiftedAtEnd || step.convergence.mismatchedFolios.length > 0) {
    diagnostics.push({
      code: 'TOC_CONVERGENCE_UNSTABLE',
      detail: `TOC and folio numbering did not stabilize within ${maxRounds} round(s).`,
    });
  }

  checkArticleCompleteness(input.plannedArticles, observedArticles, diagnostics);
  const refs = step.crossReferences ?? input.crossReferences ?? [];
  checkCrossReferences(refs, observedArticles, step.pages, diagnostics);
  const folioFindings = summarizeFolioReview(step, input.plannedArticles, observedArticles, input.printedObservations, diagnostics);

  return {
    converged: diagnostics.length === 0,
    roundsExecuted,
    maxRounds,
    convergence: {
      ...step.convergence,
      iterations: Math.max(step.convergence.iterations, totalNativeIterations),
      converged: diagnostics.length === 0,
    },
    tocEntries: step.tocEntries,
    pages: step.pages,
    folioFindings,
    diagnostics,
    signatureHistory,
  };
}
