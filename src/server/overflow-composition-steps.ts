import crypto from 'node:crypto';
import type { DocxLedgerProjectionResult } from '../../packages/docx-core/src/index.ts';
import {
  composeMultiFrameIdmlFromOverflowLayout,
  extractStoryParagraphsFromXml,
} from '../../packages/idml-core/src/composer/multi-frame.ts';
import type { inspectIdmlArchiveSession } from '../../packages/idml-core/src/index.ts';
import {
  analyzeStoryFlows,
  solveOverflowLayout,
  type ExistingFrameThreadLink,
  type OverflowLayoutResult,
  type TypographyLockSpec,
} from '../../packages/story-flow/src/index.ts';
import {
  resolveIssueCompositionStyleMapping,
  type IdmlInspectionReport,
  type IdmlTextFrameRecord,
  type IssueCompositionRequest,
  type StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import {
  CompositionRefusalError,
  type ValidatedCompiledArticle,
} from './compiled-manuscript-composition.ts';
import {
  buildInitialLayoutFrameGeometries,
  resolveIdmlDerivedTypography,
  resolveOrderedInitialFrames,
} from './overflow-profile-geometry.ts';

const sha256 = (value: Buffer | string) => crypto.createHash('sha256').update(value).digest('hex');

export type IdmlInspectionSession = Awaited<ReturnType<typeof inspectIdmlArchiveSession>>;
export type StoryFlowSummaryItem = ReturnType<typeof analyzeStoryFlows>[number];

export interface ValidatedOverflowArticle {
  item: IssueCompositionRequest['articles'][number];
  article: StructuredArticle;
  projection: DocxLedgerProjectionResult;
  compiled: ValidatedCompiledArticle;
  blocks: DocxLedgerProjectionResult['flowBlocks'];
}

export interface OverflowProfileGeometryConfig {
  allowFrameExpansion: boolean;
  allowPageExpansion: boolean;
  maxContinuationFrames: number;
  maxContinuationPages: number;
  targetPageBudget: number;
}

export interface ComposeArticleStepInput {
  entry: ValidatedOverflowArticle;
  articleIndex: number;
  totalArticles: number;
  isV2: boolean;
  v1Typography: TypographyLockSpec;
  v1ColumnGutterPt: number;
  v2FallbackColumnGutterPt: number;
  geometry: OverflowProfileGeometryConfig;
  planVersion: number;
  currentBytes: Buffer;
  currentSession: IdmlInspectionSession;
}

function assertSingleArticleCardinality(
  request: IssueCompositionRequest,
  articleCount: number,
): void {
  if (request.mode !== 'single') {
    throw new CompositionRefusalError('OVERFLOW_PROFILE_SINGLE_ARTICLE_ONLY');
  }
  if (request.articles.length !== 1 || articleCount !== 1) {
    throw new CompositionRefusalError('OVERFLOW_PROFILE_SINGLE_ARTICLE_ONLY');
  }
}

function assertMultiArticleCardinality(
  request: IssueCompositionRequest,
  articleCount: number,
): void {
  if (request.articles.length === 0 || articleCount !== request.articles.length) {
    throw new CompositionRefusalError('OVERFLOW_SOURCE_ARTICLE_IDENTITY_MISMATCH');
  }
  const uniqueStories = new Set(request.articles.map((item) => item.targetStoryId));
  if (uniqueStories.size !== request.articles.length) {
    throw new CompositionRefusalError('OVERFLOW_DUPLICATE_TARGET_STORY');
  }
}

export function assertRequestArticleCardinality(
  request: IssueCompositionRequest,
  articles: Array<{ article: StructuredArticle; sourceDocxBytes: Buffer }>,
  isV2: boolean,
): void {
  if (!isV2) {
    assertSingleArticleCardinality(request, articles.length);
    return;
  }
  assertMultiArticleCardinality(request, articles.length);
}

function assertCharacterRunsValid(
  characterStyleIds: ReadonlySet<string>,
  runs: ValidatedCompiledArticle['paragraphs'][number]['characterRuns'],
): void {
  for (const run of runs ?? []) {
    if (run.characterStyleId !== undefined && !characterStyleIds.has(run.characterStyleId)) {
      throw new CompositionRefusalError(`OVERFLOW_STYLE_MAPPING_UNRESOLVED:${run.characterStyleId}`);
    }
  }
}

function assertResolvedParagraphStyleValid(
  paragraphStyleIds: ReadonlySet<string>,
  characterStyleIds: ReadonlySet<string>,
  resolvedParagraph: ValidatedCompiledArticle['paragraphs'][number],
): void {
  if (!paragraphStyleIds.has(resolvedParagraph.paragraphStyleId)) {
    throw new CompositionRefusalError(`OVERFLOW_STYLE_MAPPING_UNRESOLVED:${resolvedParagraph.paragraphStyleId}`);
  }
  if (resolvedParagraph.characterStyleId !== undefined && !characterStyleIds.has(resolvedParagraph.characterStyleId)) {
    throw new CompositionRefusalError(`OVERFLOW_STYLE_MAPPING_UNRESOLVED:${resolvedParagraph.characterStyleId}`);
  }
  assertCharacterRunsValid(characterStyleIds, resolvedParagraph.characterRuns);
}

function isStyleIdResolvable(
  styleId: string | undefined,
  knownStyleIds: ReadonlySet<string>,
  required: boolean,
): boolean {
  if (!styleId) return !required;
  return knownStyleIds.has(styleId);
}

function assertBlockStyleMappingValid(
  item: IssueCompositionRequest['articles'][number],
  block: DocxLedgerProjectionResult['flowBlocks'][number],
  paragraphStyleIds: ReadonlySet<string>,
  characterStyleIds: ReadonlySet<string>,
): void {
  const mapping = resolveIssueCompositionStyleMapping(item.roleStyleMappings, block);
  const checks = [
    Boolean(mapping),
    isStyleIdResolvable(mapping?.paragraphStyleId, paragraphStyleIds, true),
    isStyleIdResolvable(mapping?.characterStyleId, characterStyleIds, false),
  ];
  if (checks.includes(false)) {
    throw new CompositionRefusalError(`OVERFLOW_STYLE_MAPPING_UNRESOLVED:${block.role}`);
  }
}

export function validateArticleStyleMappingsAgainstReport(
  report: IdmlInspectionReport,
  item: IssueCompositionRequest['articles'][number],
  blocks: DocxLedgerProjectionResult['flowBlocks'],
  compiled: ValidatedCompiledArticle,
): void {
  const paragraphStyleIds = new Set(report.styles.filter((style) => style.kind === 'paragraph').map((style) => style.styleId));
  const characterStyleIds = new Set(report.styles.filter((style) => style.kind === 'character').map((style) => style.styleId));

  for (const block of blocks) {
    assertBlockStyleMappingValid(item, block, paragraphStyleIds, characterStyleIds);
  }
  for (const resolvedParagraph of compiled.paragraphs) {
    assertResolvedParagraphStyleValid(paragraphStyleIds, characterStyleIds, resolvedParagraph);
  }
}

export function getActiveDocumentFramesForStory(
  report: IdmlInspectionReport,
  storyId: string,
): IdmlTextFrameRecord[] {
  return report.textFrames.filter(
    (frame) =>
      frame.parentStoryId === storyId &&
      frame.isVisible &&
      frame.spreadType === 'document-spread',
  );
}

export function findEditableDocumentStories(
  report: IdmlInspectionReport,
  storyId: string,
) {
  return report.stories.filter(
    (candidate) =>
      candidate.storyId === storyId &&
      candidate.isActive &&
      candidate.storyContext === 'document-active' &&
      candidate.editSafety === 'safe-editable',
  );
}

function assertStoryFrameCountsMatch(
  activeFrameCount: number,
  orderedFrameCount: number,
  referencedFrameCount: number,
): void {
  if (activeFrameCount === 0 || activeFrameCount !== orderedFrameCount) {
    throw new CompositionRefusalError('OVERFLOW_SOURCE_THREAD_INVALID');
  }
  if (activeFrameCount !== referencedFrameCount) {
    throw new CompositionRefusalError('OVERFLOW_SOURCE_THREAD_INVALID');
  }
}

export function assertSourceStoryChainValid(
  report: IdmlInspectionReport,
  sourceFlows: readonly StoryFlowSummaryItem[],
  targetStoryId: string,
): void {
  const matchingStories = findEditableDocumentStories(report, targetStoryId);
  if (matchingStories.length !== 1) {
    throw new CompositionRefusalError('OVERFLOW_SOURCE_THREAD_INVALID');
  }
  const sourceFlow = sourceFlows.find((candidate) => candidate.storyId === targetStoryId);
  if (!sourceFlow || sourceFlow.status !== 'verified-structural-chain') {
    throw new CompositionRefusalError('OVERFLOW_SOURCE_THREAD_INVALID');
  }
  const activeFrames = getActiveDocumentFramesForStory(report, targetStoryId);
  assertStoryFrameCountsMatch(
    activeFrames.length,
    sourceFlow.orderedFrameIds.length,
    matchingStories[0]!.referencedByFrameIds.length,
  );
}

const GENERATED_ID_SUFFIXES = ['-page-', '-spread-', '-frame-'] as const;

function hasPrefixCollision(existingIds: readonly string[], candidate: string): boolean {
  return existingIds.some((id) =>
    GENERATED_ID_SUFFIXES.some((suffix) => id.startsWith(`${candidate}${suffix}`)),
  );
}

export function allocateCollisionFreePrefix(report: IdmlInspectionReport, articleIndex: number): string {
  const existingIds = [
    ...report.spreads.map((spread) => spread.spreadId),
    ...report.spreads.flatMap((spread) => spread.pages.map((page) => page.pageId)),
    ...report.textFrames.map((frame) => frame.frameId),
  ];
  let attempt = 0;
  while (true) {
    const candidate = attempt === 0 ? `cont-a${articleIndex + 1}` : `cont-a${articleIndex + 1}-${attempt}`;
    if (!hasPrefixCollision(existingIds, candidate)) return candidate;
    attempt += 1;
  }
}

function buildExistingThreadLinks(
  initialFrames: ReadonlyArray<{ frameId: string }>,
): ExistingFrameThreadLink[] | undefined {
  if (initialFrames.length <= 1) return undefined;
  return initialFrames.map((frame, frameIdx) => ({
    frameId: frame.frameId,
    previousFrameId: frameIdx > 0 ? initialFrames[frameIdx - 1]!.frameId : null,
    nextFrameId: frameIdx < initialFrames.length - 1 ? initialFrames[frameIdx + 1]!.frameId : null,
  }));
}

function throwLayoutRefused(layout: OverflowLayoutResult): never {
  const diagnosticCodes = layout.diagnostics.map((diag) => diag.code).join(',');
  const reason = diagnosticCodes || layout.status;
  throw new CompositionRefusalError(`OVERFLOW_LAYOUT_REFUSED:${reason}`);
}

function assertLayoutChecksPassed(layout: OverflowLayoutResult): void {
  const checks = [
    layout.status === 'fit',
    !layout.hasOverset,
    layout.fidelityCheck.exactMatch,
    layout.typographyCheck.unchanged,
    layout.threadCheck.status === 'verified-structural-chain',
  ];
  if (checks.includes(false)) {
    throwLayoutRefused(layout);
  }
}

function assertSolvedLayoutValid(
  layout: OverflowLayoutResult,
  initialFrames: ReadonlyArray<{ frameId: string }>,
): void {
  assertLayoutChecksPassed(layout);
  const initialFramesPreserved = initialFrames.every(
    (frame, frameIdx) => layout.binding.orderedFrameIds[frameIdx] === frame.frameId,
  );
  if (!initialFramesPreserved) {
    throw new CompositionRefusalError('OVERFLOW_SOURCE_THREAD_INVALID');
  }
}

function resolveStepTypography(
  input: ComposeArticleStepInput,
  orderedFrames: IdmlTextFrameRecord[],
  templateGeom: ReturnType<typeof resolveOrderedInitialFrames>[number],
) {
  if (!input.isV2) {
    return {
      typography: {
        ...input.v1Typography,
        marginsPt: { ...(templateGeom.marginsPt ?? input.v1Typography.marginsPt) },
        insetPt: { ...input.v1Typography.insetPt },
      },
      frameColumnGuttersPt: orderedFrames.map(() => input.v1ColumnGutterPt),
      warnings: [] as string[],
    };
  }
  return resolveIdmlDerivedTypography({
    report: input.currentSession.report,
    articleItem: input.entry.item,
    orderedFrames,
    templatePageBounds: templateGeom.pageBoundsPt,
    templateFrameBounds: templateGeom.frameBoundsPt,
    fallbackColumnGutterPt: input.v2FallbackColumnGutterPt,
  });
}

function getVerifiedFlowFrameIds(
  currentFlow: StoryFlowSummaryItem | undefined,
  activeFrameCount: number,
): string[] {
  if (!currentFlow || currentFlow.status !== 'verified-structural-chain') {
    throw new CompositionRefusalError('OVERFLOW_SOURCE_THREAD_INVALID');
  }
  const orderedFrameIds = currentFlow.orderedFrameIds;
  if (orderedFrameIds.length === 0 || activeFrameCount !== orderedFrameIds.length) {
    throw new CompositionRefusalError('OVERFLOW_SOURCE_THREAD_INVALID');
  }
  return orderedFrameIds;
}

function resolveCurrentStepFrames(currentSession: IdmlInspectionSession, targetStoryId: string) {
  const currentReport = currentSession.report;
  const currentFlow = analyzeStoryFlows(currentReport).find((candidate) => candidate.storyId === targetStoryId);
  const activeFrames = getActiveDocumentFramesForStory(currentReport, targetStoryId);
  const orderedFrameIds = getVerifiedFlowFrameIds(currentFlow, activeFrames.length);
  return resolveOrderedInitialFrames({
    report: currentReport,
    designmapBuffer: currentSession.entries.get('designmap.xml')?.buffer,
    orderedFrameIds,
    activeFrames,
  });
}

function buildStepOverflowPolicy(
  input: ComposeArticleStepInput,
  currentReport: IdmlInspectionReport,
  templateGeom: ReturnType<typeof resolveOrderedInitialFrames>[number],
  resolvedStyle: ReturnType<typeof resolveStepTypography>,
) {
  const targetPageBudget = input.isV2
    ? Math.max(input.geometry.targetPageBudget, currentReport.counts.pages + input.geometry.maxContinuationPages)
    : input.geometry.targetPageBudget;
  const lastGutterIndex = resolvedStyle.frameColumnGuttersPt.length - 1;
  return {
    allowFrameExpansion: input.geometry.allowFrameExpansion,
    allowPageExpansion: input.geometry.allowPageExpansion,
    maxContinuationFrames: input.geometry.maxContinuationFrames,
    maxContinuationPages: input.geometry.maxContinuationPages,
    targetPageBudget,
    templatePageGeometry: {
      pageWidthPt: templateGeom.pageBoundsPt.right - templateGeom.pageBoundsPt.left,
      pageHeightPt: templateGeom.pageBoundsPt.bottom - templateGeom.pageBoundsPt.top,
      frameWidthPt: templateGeom.widthPt,
      frameHeightPt: templateGeom.heightPt,
      columnCount: templateGeom.frame.columnCount ?? 1,
      columnGutterPt: resolvedStyle.frameColumnGuttersPt[lastGutterIndex] ?? 0,
    },
  };
}

function resolveStepGeneratedIdPrefix(
  input: ComposeArticleStepInput,
  currentReport: IdmlInspectionReport,
): string | undefined {
  if (!input.isV2 || input.totalArticles <= 1) return undefined;
  return allocateCollisionFreePrefix(currentReport, input.articleIndex);
}

function solveStepOverflowLayout(
  input: ComposeArticleStepInput,
  resolvedFrames: ReturnType<typeof resolveOrderedInitialFrames>,
  resolvedStyle: ReturnType<typeof resolveStepTypography>,
) {
  const currentReport = input.currentSession.report;
  const templateGeom = input.isV2 ? resolvedFrames[resolvedFrames.length - 1]! : resolvedFrames[0]!;
  const initialFrames = buildInitialLayoutFrameGeometries(resolvedFrames, resolvedStyle.frameColumnGuttersPt);
  const existingLinks = buildExistingThreadLinks(initialFrames);
  const generatedIdPrefix = resolveStepGeneratedIdPrefix(input, currentReport);

  const layout = solveOverflowLayout({
    storyId: input.entry.item.targetStoryId,
    blocks: input.entry.blocks,
    initialFrames,
    ...(existingLinks ? { existingLinks } : {}),
    typography: resolvedStyle.typography,
    existingTotalPageCount: currentReport.counts.pages,
    pageBoundsPt: templateGeom.pageBoundsPt,
    planRevision: input.planVersion,
    sourceDocumentSha256: currentReport.sha256,
    reservedFrameIds: currentReport.textFrames.map(f => f.frameId),
    reservedPageIds: currentReport.spreads.flatMap(s => s.pages.map(p => p.pageId)),
    reservedSpreadIds: currentReport.spreads.map(s => s.spreadId),
    ...(generatedIdPrefix ? { generatedIdPrefix } : {}),
    policy: buildStepOverflowPolicy(input, currentReport, templateGeom, resolvedStyle),
  });
  assertSolvedLayoutValid(layout, initialFrames);
  return { layout, initialFrames };
}

export async function composeSingleArticleOverflowStep(input: ComposeArticleStepInput): Promise<{
  buffer: Buffer;
  layout: OverflowLayoutResult;
  initialFrameIds: string[];
  warnings: string[];
}> {
  const { entry, planVersion, currentBytes, currentSession } = input;
  const resolvedFrames = resolveCurrentStepFrames(currentSession, entry.item.targetStoryId);
  const templateGeom = input.isV2 ? resolvedFrames[resolvedFrames.length - 1]! : resolvedFrames[0]!;
  const resolvedStyle = resolveStepTypography(input, resolvedFrames.map((r) => r.frame), templateGeom);
  const { layout, initialFrames } = solveStepOverflowLayout(input, resolvedFrames, resolvedStyle);

  const composed = await composeMultiFrameIdmlFromOverflowLayout(currentBytes, layout, {
    expectedStoryId: entry.item.targetStoryId,
    expectedSourceTextHash: layout.binding.sourceTextHash,
    expectedPlanRevision: planVersion,
    expectedSourceDocumentSha256: currentSession.report.sha256,
    expectedFrameAssignmentsHash: layout.binding.frameAssignmentsHash,
    resolveBlockStyle: (block) => {
      const resolvedParagraph = entry.compiled.paragraphs[block.orderIndex];
      if (!resolvedParagraph) {
        throw new CompositionRefusalError(`OVERFLOW_STYLE_MAPPING_MISSING:${block.role}`);
      }
      return {
        paragraphStyleId: resolvedParagraph.paragraphStyleId,
        ...(resolvedParagraph.characterStyleId ? { characterStyleId: resolvedParagraph.characterStyleId } : {}),
        ...(resolvedParagraph.characterRuns ? { characterRuns: resolvedParagraph.characterRuns } : {}),
      };
    },
  });

  return {
    buffer: composed.buffer,
    layout,
    initialFrameIds: initialFrames.map((frame) => frame.frameId),
    warnings: [...resolvedStyle.warnings, ...composed.warnings],
  };
}

function normalizeExpectedParagraphRuns(
  expectedParagraph: ValidatedCompiledArticle['paragraphs'][number],
) {
  return (expectedParagraph.characterRuns ?? []).map((run) => ({
    text: run.text.replace(/\r\n?|\n/g, '\u2028'),
    characterStyleId: run.characterStyleId ?? expectedParagraph.characterStyleId,
  }));
}

function normalizeActualParagraphRuns(
  actualParagraph: ReturnType<typeof extractStoryParagraphsFromXml>[number],
) {
  const actualSource = actualParagraph.characterRuns ?? [
    { text: actualParagraph.text, characterStyleId: actualParagraph.characterStyleId },
  ];
  return actualSource.map((run) => ({
    text: run.text,
    characterStyleId: run.characterStyleId,
  }));
}

function assertParagraphRunsMatch(
  expectedParagraph: ValidatedCompiledArticle['paragraphs'][number],
  actualParagraph: ReturnType<typeof extractStoryParagraphsFromXml>[number],
): void {
  const expectedRuns = normalizeExpectedParagraphRuns(expectedParagraph);
  if (expectedRuns.length === 0) {
    return;
  }
  const actualRuns = normalizeActualParagraphRuns(actualParagraph);
  if (JSON.stringify(actualRuns) !== JSON.stringify(expectedRuns)) {
    throw new CompositionRefusalError('OVERFLOW_OUTPUT_RUN_FIDELITY_FAILED');
  }
}

function assertOutputStoryThreadMatches(
  outStory: ReturnType<typeof findEditableDocumentStories>,
  outputFlow: StoryFlowSummaryItem | undefined,
  initialFrameIds: readonly string[],
  layout: OverflowLayoutResult,
): void {
  if (outStory.length !== 1 || !outputFlow) {
    throw new CompositionRefusalError('OVERFLOW_OUTPUT_THREAD_QC_FAILED');
  }
  const threadChecks = [
    outputFlow.status === 'verified-structural-chain',
    outputFlow.orderedFrameIds.length === layout.totalFramesUsed,
    outputFlow.pageIds.length === layout.totalPagesUsed,
    initialFrameIds.every((frameId, frameIdx) => outputFlow.orderedFrameIds[frameIdx] === frameId),
  ];
  if (threadChecks.includes(false)) {
    throw new CompositionRefusalError('OVERFLOW_OUTPUT_THREAD_QC_FAILED');
  }
}

function assertOutputParagraphAccounting(
  blocks: DocxLedgerProjectionResult['flowBlocks'],
  compiled: ValidatedCompiledArticle,
  paragraphs: ReturnType<typeof extractStoryParagraphsFromXml>,
): number {
  const expectedText = blocks.map((block) => block.text.replace(/\r\n?|\n/g, '\u2028')).join('');
  const actualText = paragraphs.map((paragraph) => paragraph.text).join('');
  const expectedStyles = compiled.paragraphs.map((paragraph) => paragraph.paragraphStyleId);
  const stylesMatch = paragraphs.every((paragraph, pIdx) => paragraph.paragraphStyleId === expectedStyles[pIdx]);
  const accountingChecks = [
    paragraphs.length === blocks.length,
    actualText === expectedText,
    stylesMatch,
  ];
  if (accountingChecks.includes(false)) {
    throw new CompositionRefusalError('OVERFLOW_OUTPUT_TEXT_ACCOUNTING_FAILED');
  }
  return actualText.length;
}

export function verifyComposedArticleOutput(input: {
  entry: ValidatedOverflowArticle;
  layout: OverflowLayoutResult;
  initialFrameIds: readonly string[];
  outputSession: IdmlInspectionSession;
  outputFlows: readonly StoryFlowSummaryItem[];
}): { paragraphCount: number; characterCount: number } {
  const { entry, layout, initialFrameIds, outputSession, outputFlows } = input;
  const { item, blocks, compiled } = entry;
  const outStory = findEditableDocumentStories(outputSession.report, item.targetStoryId);
  const outputFlow = outputFlows.find((candidate) => candidate.storyId === item.targetStoryId);
  assertOutputStoryThreadMatches(outStory, outputFlow, initialFrameIds, layout);

  const storyEntry = outputSession.entries.get(outStory[0]!.filePath);
  if (!storyEntry) {
    throw new CompositionRefusalError('OVERFLOW_OUTPUT_STORY_ENTRY_MISSING');
  }
  const paragraphs = extractStoryParagraphsFromXml(storyEntry.buffer.toString('utf8'));
  const characterCount = assertOutputParagraphAccounting(blocks, compiled, paragraphs);

  for (let pIdx = 0; pIdx < compiled.paragraphs.length; pIdx++) {
    assertParagraphRunsMatch(compiled.paragraphs[pIdx]!, paragraphs[pIdx]!);
  }
  return { paragraphCount: paragraphs.length, characterCount };
}

function resolveCombinedLayoutHash(
  perArticleLayouts: readonly OverflowLayoutResult[],
  selector: (layout: OverflowLayoutResult) => string,
): string {
  if (perArticleLayouts.length === 1) {
    return selector(perArticleLayouts[0]!);
  }
  return sha256(perArticleLayouts.map(selector).join(':'));
}

export function aggregateOverflowLayoutSummary(
  perArticleLayouts: readonly OverflowLayoutResult[],
  outputPageCount: number,
) {
  const isSingleLayout = perArticleLayouts.length === 1;
  const firstLayout = perArticleLayouts[0]!;
  const overflowLayoutJson = isSingleLayout
    ? JSON.stringify(firstLayout)
    : JSON.stringify(perArticleLayouts);

  return {
    sourceTextHash: resolveCombinedLayoutHash(perArticleLayouts, (layout) => layout.binding.sourceTextHash),
    frameAssignmentsHash: resolveCombinedLayoutHash(perArticleLayouts, (layout) => layout.binding.frameAssignmentsHash),
    typographyHash: resolveCombinedLayoutHash(perArticleLayouts, (layout) => layout.binding.typographyHash),
    overflowLayoutJson,
    overflowLayoutSha256: sha256(overflowLayoutJson),
    orderedFrameIds: perArticleLayouts.flatMap((layout) => layout.binding.orderedFrameIds),
    totalPagesUsed: isSingleLayout ? firstLayout.totalPagesUsed : outputPageCount,
    totalFramesUsed: perArticleLayouts.reduce((sum, layout) => sum + layout.totalFramesUsed, 0),
  };
}
