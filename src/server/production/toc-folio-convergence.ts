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
  | 'TOC_CONTENT_MISMATCH'
  | 'ARTICLE_TARGET_MISMATCH'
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

function articleSignature(articles: readonly ComposedArticleObservation[]) {
  return JSON.stringify(articles.map(a => [a.articleId, a.targetStoryId, a.physicalStartPage, a.renderedLabel]));
}

function buildPageSignature(step: TocUpdateStepOutput, articles: readonly ComposedArticleObservation[]) {
  return JSON.stringify([step.pages, step.tocEntries, articleSignature(articles), step.crossReferences]);
}

function buildExpectedEntries(
  planned: readonly PlannedArticleExpectation[],
  observed: readonly ComposedArticleObservation[],
  pages: TocUpdateStepOutput['pages'],
) {
  const starts = new Map(observed.map(item => [item.articleId, item]));
  const labels = new Map(pages.map(page => [page.pageNumber, page.pageLabel]));
  const entries = [];
  for (const item of planned) {
    const start = starts.get(item.articleId);
    if (!item.tocLabel || !start?.physicalStartPage) return [];
    const expectedPage = labels.get(start.physicalStartPage) ?? start.renderedLabel;
    // Physical offsets are never printed folios. Measure a first pass if needed.
    if (!expectedPage) return [];
    entries.push({ label: item.tocLabel, expectedPage, pageIndex: start.physicalStartPage - 1, position: item.position });
  }
  return entries.sort((a, b) => a.pageIndex - b.pageIndex || a.position - b.position)
    .map(({ label, expectedPage, pageIndex }) => ({ label, expectedPage, pageIndex }));
}

function sameRow(row: string, entry: { label: string; expectedPage: string }) {
  // Some read-only drivers report rendered leaders instead of a native tab.
  return ['\t', ' ... ', ' '].some(separator => row === entry.label + separator + entry.expectedPage);
}

function matchesContents(
  input: RunTocFolioConvergenceInput,
  step: TocUpdateStepOutput,
  articles: readonly ComposedArticleObservation[],
) {
  if (step.convergence.tocEntriesCount !== step.tocEntries.length) return false;
  if (input.tocStoryId && step.convergence.tocContentVerified !== true) return false;
  if (!input.tocStoryId && !step.tocEntries.length) return step.convergence.tocContentVerified !== true;
  const expected = buildExpectedEntries(input.plannedArticles, articles, step.pages);
  if (!expected.length || expected.length !== step.tocEntries.length) return false;
  return expected.every((entry, i) => sameRow(step.tocEntries[i], entry));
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
  pages: TocUpdateStepOutput['pages'],
  diagnostics: TocConvergenceDiagnostic[],
): void {
  const observedById = new Map(observedArticles.map((a) => [a.articleId, a]));
  for (const planned of plannedArticles) {
    const match = observedById.get(planned.articleId);
    const start = match?.physicalStartPage;
    if (!match || !pages.some(page => page.pageNumber === start)) {
      diagnostics.push({
        code: 'MISSING_PLANNED_ARTICLE',
        articleId: planned.articleId,
        detail: `Planned article "${planned.articleId}" is missing or has unmeasured page placement.`,
      });
    } else if (match.targetStoryId !== planned.targetStoryId ||
               (match.position !== undefined && match.position !== planned.position)) {
      diagnostics.push({
        code: 'ARTICLE_TARGET_MISMATCH', articleId: planned.articleId,
        detail: 'The observed article does not match its planned Story and position.',
      });
    }
  }
}

function checkArticleCompleteness(
  plannedArticles: readonly PlannedArticleExpectation[],
  observedArticles: readonly ComposedArticleObservation[],
  pages: TocUpdateStepOutput['pages'],
  diagnostics: TocConvergenceDiagnostic[],
): void {
  const plannedIds = new Set(plannedArticles.map((a) => a.articleId));
  checkObservedDuplicatesAndLeftovers(plannedIds, observedArticles, diagnostics);
  checkMissingPlannedArticles(plannedArticles, observedArticles, pages, diagnostics);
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
    const actualLabel = pageLabelByNumber.get(target.physicalStartPage);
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
  if (printedObservations && obsMap.size !== printedObservations.length) throw new Error('DUPLICATE_PRINTED_FOLIO');
  const pageLabelByNumber = new Map(pages.map((p) => [p.pageNumber, p.pageLabel]));
  const folioPages: FolioPageInput[] = pages.map((page) => {
    const printed = obsMap.get(page.pageNumber);
    return {
      physicalPage: page.pageNumber,
      nativeLabel: page.pageLabel || null,
      printedObservation: printed?.printedObservation ?? null,
      observationSource: printed?.observationSource ?? null,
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
        '';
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
  input: RunTocFolioConvergenceInput,
  observedArticles: readonly ComposedArticleObservation[],
  diagnostics: TocConvergenceDiagnostic[],
): readonly FolioReviewFinding[] {
  const { printedObservations, plannedArticles } = input;
  if (step.pages.length === 0) return [];
  const { folioPages, tocRows } = buildFolioReviewInputs(step.pages, plannedArticles, observedArticles, printedObservations);
  const review = reviewFolios(folioPages, tocRows);
  for (const finding of review.findings) {
    // With no independent print review, retain the unverified findings while
    // still reporting whether native layout and content stabilized.
    if (!printedObservations && finding.code.endsWith('UNVERIFIED_OBSERVATION')) continue;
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
  if (!step.convergence.converged || step.convergence.layoutConverged === false) return false;
  if (flowChanged || !step.pages.length) return false;
  if (step.convergence.mismatchedFolios.length > 0 || step.convergence.blankUnexpectedPages.length > 0) return false;
  return prevSignature === null || prevSignature === currentSignature;
}

function validatePlan(articles: readonly PlannedArticleExpectation[]) {
  for (const key of ['articleId', 'targetStoryId', 'position'] as const) {
    if (new Set(articles.map(article => article[key])).size !== articles.length) {
      throw new Error('TOC_AMBIGUOUS_PLANNED_ARTICLE');
    }
  }
  const titles = articles.map(a => a.tocLabel).filter(Boolean);
  if (new Set(titles).size !== titles.length) throw new Error('TOC_AMBIGUOUS_PLANNED_TITLE');
}

function boundedLimit(value?: number) {
  return Number.isInteger(value) ? Math.min(Math.max(value!, 1), 5) : 3;
}

interface LoopState {
  observed: readonly ComposedArticleObservation[];
  signatureHistory: string[];
  maxRounds: number;
  totalIterations: number;
  stable: boolean;
  step?: TocUpdateStepOutput;
}

async function updateRound(input: RunTocFolioConvergenceInput, state: LoopState, round: number) {
  const expectedEntries = buildExpectedEntries(input.plannedArticles, state.observed, state.step?.pages ?? []);
  const driver: TocUpdateDriver = input.updateTocDriver ?? updateTocAndFolios;
  const step = await driver({
    runDir: input.runDir,
    targetDocument: input.targetDocument,
    allowUnsaved: true,
    maxIterations: boundedLimit(input.maxNativeIterationsPerRound),
    tocStyleName: input.tocStyleName,
    tocStoryId: input.tocStoryId,
    ...(expectedEntries.length > 0 ? { expectedEntries } : {}),
    runner: input.runner,
    stepName: `update-toc-and-folios-r${round}`,
  });
  if (step.documentId !== String(input.targetDocument.nativeDocumentId)) throw new Error('TOC_DOCUMENT_MISMATCH');
  return step;
}

async function measureRound(input: RunTocFolioConvergenceInput, state: LoopState, round: number) {
  const step = await updateRound(input, state, round);
  const observed = step.composedArticles ?? state.observed;
  const signature = buildPageSignature(step, observed);
  const remeasure = await input.remeasureFlow?.(round);
  state.observed = remeasure?.composedArticles ?? observed;
  const changed = remeasure?.flowChanged || articleSignature(observed) !== articleSignature(state.observed);
  state.stable = hasStepStabilized(step, state.signatureHistory.at(-1) ?? null, signature, changed)
    && matchesContents(input, step, state.observed);
  state.signatureHistory.push(signature);
  state.totalIterations += step.convergence.iterations;
  state.step = step;
}

export async function runTocAndFolioConvergenceLoop(
  input: RunTocFolioConvergenceInput,
): Promise<TocFolioConvergenceReport> {
  validatePlan(input.plannedArticles);
  if (input.tocStoryId && input.plannedArticles.some(item => item.targetStoryId === input.tocStoryId)) {
    throw new Error('TOC_ARTICLE_STORY_CONFLICT');
  }
  const state: LoopState = {
    maxRounds: boundedLimit(input.maxRounds),
    totalIterations: 0, stable: false, signatureHistory: [],
    observed: input.initialComposedArticles ?? [],
  };
  for (let round = 1; round <= state.maxRounds && !state.stable; round += 1) {
    await measureRound(input, state, round);
  }
  return finalizeConvergenceReport(input, state);
}

function finalizeConvergenceReport(input: RunTocFolioConvergenceInput, state: LoopState): TocFolioConvergenceReport {
  const { maxRounds, signatureHistory, observed: observedArticles } = state;
  const step = state.step!;
  const diagnostics: TocConvergenceDiagnostic[] = [];
  const roundsExecuted = signatureHistory.length;
  if (!matchesContents(input, step, observedArticles)) {
    diagnostics.push({ code: 'TOC_CONTENT_MISMATCH', detail: 'TOC rows differ from measured article titles, order or folios.' });
  }
  if (!state.stable) {
    diagnostics.push({
      code: 'TOC_CONVERGENCE_UNSTABLE',
      detail: `TOC and folio numbering did not stabilize within ${maxRounds} round(s).`,
    });
  }

  checkArticleCompleteness(input.plannedArticles, observedArticles, step.pages, diagnostics);
  const refs = [...(input.crossReferences ?? []), ...(step.crossReferences ?? [])];
  checkCrossReferences(refs, observedArticles, step.pages, diagnostics);
  const folioFindings = summarizeFolioReview(step, input, observedArticles, diagnostics);

  return {
    converged: diagnostics.length === 0,
    roundsExecuted,
    maxRounds,
    convergence: {
      ...step.convergence,
      tocContentVerified: step.convergence.tocContentVerified === true && !diagnostics.length,
      iterations: state.totalIterations,
      maxIterations: boundedLimit(input.maxNativeIterationsPerRound) * maxRounds,
      converged: diagnostics.length === 0,
    },
    tocEntries: step.tocEntries,
    pages: step.pages,
    folioFindings,
    diagnostics,
    signatureHistory,
  };
}
