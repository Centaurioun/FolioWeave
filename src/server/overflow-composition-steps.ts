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

export function assertRequestArticleCardinality(
  request: IssueCompositionRequest,
  articles: Array<{ article: StructuredArticle; sourceDocxBytes: Buffer }>,
  isV2: boolean,
): void {
  if (!isV2) {
    const isSingleValid = request.mode === 'single' && request.articles.length === 1 && articles.length === 1;
    if (!isSingleValid) {
      throw new CompositionRefusalError('OVERFLOW_PROFILE_SINGLE_ARTICLE_ONLY');
    }
    return;
  }
  if (request.articles.length === 0 || articles.length !== request.articles.length) {
    throw new CompositionRefusalError('OVERFLOW_SOURCE_ARTICLE_IDENTITY_MISMATCH');
  }
  const uniqueStories = new Set(request.articles.map((item) => item.targetStoryId));
  if (uniqueStories.size !== request.articles.length) {
    throw new CompositionRefusalError('OVERFLOW_DUPLICATE_TARGET_STORY');
  }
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

export function validateArticleStyleMappingsAgainstReport(
  report: IdmlInspectionReport,
  item: IssueCompositionRequest['articles'][number],
  blocks: DocxLedgerProjectionResult['flowBlocks'],
  compiled: ValidatedCompiledArticle,
): void {
  const paragraphStyleIds = new Set(report.styles.filter((style) => style.kind === 'paragraph').map((style) => style.styleId));
  const characterStyleIds = new Set(report.styles.filter((style) => style.kind === 'character').map((style) => style.styleId));

  for (const block of blocks) {
    const mapping = resolveIssueCompositionStyleMapping(item.roleStyleMappings, block);
    const hasValidParagraph = Boolean(mapping?.paragraphStyleId && paragraphStyleIds.has(mapping.paragraphStyleId));
    const hasValidCharacter = !mapping?.characterStyleId || characterStyleIds.has(mapping.characterStyleId);
    if (!hasValidParagraph || !hasValidCharacter) {
      throw new CompositionRefusalError(`OVERFLOW_STYLE_MAPPING_UNRESOLVED:${block.role}`);
    }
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

export function assertSourceStoryChainValid(
  report: IdmlInspectionReport,
  sourceFlows: readonly StoryFlowSummaryItem[],
  targetStoryId: string,
): void {
  const matchingStories = findEditableDocumentStories(report, targetStoryId);
  const activeFrames = getActiveDocumentFramesForStory(report, targetStoryId);
  const sourceFlow = sourceFlows.find((candidate) => candidate.storyId === targetStoryId);
  const isVerifiedChain = Boolean(sourceFlow && sourceFlow.status === 'verified-structural-chain');
  const frameCountsMatch =
    activeFrames.length > 0 &&
    activeFrames.length === sourceFlow?.orderedFrameIds.length &&
    activeFrames.length === matchingStories[0]?.referencedByFrameIds.length;
  if (matchingStories.length !== 1 || !isVerifiedChain || !frameCountsMatch) {
    throw new CompositionRefusalError('OVERFLOW_SOURCE_THREAD_INVALID');
  }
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
    const hasCollision = existingIds.some(
      (id) =>
        id.startsWith(`${candidate}-page-`) ||
        id.startsWith(`${candidate}-spread-`) ||
        id.startsWith(`${candidate}-frame-`),
    );
    if (!hasCollision) return candidate;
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

function assertSolvedLayoutValid(
  layout: OverflowLayoutResult,
  initialFrames: ReadonlyArray<{ frameId: string }>,
): void {
  const isLayoutHealthy =
    layout.status === 'fit' &&
    !layout.hasOverset &&
    layout.fidelityCheck.exactMatch &&
    layout.typographyCheck.unchanged &&
    layout.threadCheck.status === 'verified-structural-chain';
  if (!isLayoutHealthy) {
    throw new CompositionRefusalError(
      `OVERFLOW_LAYOUT_REFUSED:${layout.diagnostics.map((diag) => diag.code).join(',') || layout.status}`,
    );
  }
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
        marginsPt: { ...input.v1Typography.marginsPt },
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

function resolveCurrentStepFrames(currentSession: IdmlInspectionSession, targetStoryId: string) {
  const currentReport = currentSession.report;
  const currentFlow = analyzeStoryFlows(currentReport).find((candidate) => candidate.storyId === targetStoryId);
  const activeFrames = getActiveDocumentFramesForStory(currentReport, targetStoryId);
  const isValid =
    Boolean(currentFlow) &&
    currentFlow!.status === 'verified-structural-chain' &&
    currentFlow!.orderedFrameIds.length > 0 &&
    activeFrames.length === currentFlow!.orderedFrameIds.length;
  if (!isValid) {
    throw new CompositionRefusalError('OVERFLOW_SOURCE_THREAD_INVALID');
  }
  return resolveOrderedInitialFrames({
    report: currentReport,
    designmapBuffer: currentSession.entries.get('designmap.xml')?.buffer,
    orderedFrameIds: currentFlow!.orderedFrameIds,
    activeFrames,
  });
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
  const generatedIdPrefix =
    input.isV2 && input.totalArticles > 1 ? allocateCollisionFreePrefix(currentReport, input.articleIndex) : undefined;
  const targetPageBudget = input.isV2
    ? Math.max(input.geometry.targetPageBudget, currentReport.counts.pages + input.geometry.maxContinuationPages)
    : input.geometry.targetPageBudget;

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
    ...(generatedIdPrefix ? { generatedIdPrefix } : {}),
    policy: {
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
        columnGutterPt: resolvedStyle.frameColumnGuttersPt[resolvedStyle.frameColumnGuttersPt.length - 1] ?? 0,
      },
    },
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

function assertParagraphRunsMatch(
  expectedParagraph: ValidatedCompiledArticle['paragraphs'][number],
  actualParagraph: ReturnType<typeof extractStoryParagraphsFromXml>[number],
): void {
  if (!expectedParagraph.characterRuns || expectedParagraph.characterRuns.length === 0) {
    return;
  }
  const expectedRuns = expectedParagraph.characterRuns.map((run) => ({
    text: run.text.replace(/\r\n?|\n/g, '\u2028'),
    characterStyleId: run.characterStyleId ?? expectedParagraph.characterStyleId,
  }));
  const actualSource = actualParagraph.characterRuns ?? [
    { text: actualParagraph.text, characterStyleId: actualParagraph.characterStyleId },
  ];
  const actualRuns = actualSource.map((run) => ({
    text: run.text,
    characterStyleId: run.characterStyleId,
  }));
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
  const countsMatch =
    outputFlow.status === 'verified-structural-chain' &&
    outputFlow.orderedFrameIds.length === layout.totalFramesUsed &&
    outputFlow.pageIds.length === layout.totalPagesUsed;
  const framesMatch = initialFrameIds.every((frameId, frameIdx) => outputFlow.orderedFrameIds[frameIdx] === frameId);
  if (!countsMatch || !framesMatch) {
    throw new CompositionRefusalError('OVERFLOW_OUTPUT_THREAD_QC_FAILED');
  }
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

  const outputStoryXml = outputSession.entries.get(outStory[0]!.filePath)?.buffer.toString('utf8');
  if (outputStoryXml === undefined) {
    throw new CompositionRefusalError('OVERFLOW_OUTPUT_STORY_ENTRY_MISSING');
  }
  const paragraphs = extractStoryParagraphsFromXml(outputStoryXml);
  const expectedText = blocks.map((block) => block.text.replace(/\r\n?|\n/g, '\u2028')).join('');
  const actualText = paragraphs.map((paragraph) => paragraph.text).join('');
  const expectedStyles = compiled.paragraphs.map((paragraph) => paragraph.paragraphStyleId);
  const stylesMatch = paragraphs.every((paragraph, pIdx) => paragraph.paragraphStyleId === expectedStyles[pIdx]);
  if (paragraphs.length !== blocks.length || actualText !== expectedText || !stylesMatch) {
    throw new CompositionRefusalError('OVERFLOW_OUTPUT_TEXT_ACCOUNTING_FAILED');
  }

  for (let pIdx = 0; pIdx < compiled.paragraphs.length; pIdx++) {
    assertParagraphRunsMatch(compiled.paragraphs[pIdx]!, paragraphs[pIdx]!);
  }
  return { paragraphCount: paragraphs.length, characterCount: actualText.length };
}

export function aggregateOverflowLayoutSummary(
  perArticleLayouts: readonly OverflowLayoutResult[],
  outputPageCount: number,
) {
  const isSingleLayout = perArticleLayouts.length === 1;
  const firstLayout = perArticleLayouts[0]!;
  const sourceTextHash = isSingleLayout
    ? firstLayout.binding.sourceTextHash
    : sha256(perArticleLayouts.map((layout) => layout.binding.sourceTextHash).join(':'));
  const frameAssignmentsHash = isSingleLayout
    ? firstLayout.binding.frameAssignmentsHash
    : sha256(perArticleLayouts.map((layout) => layout.binding.frameAssignmentsHash).join(':'));
  const typographyHash = isSingleLayout
    ? firstLayout.binding.typographyHash
    : sha256(perArticleLayouts.map((layout) => layout.binding.typographyHash).join(':'));
  const overflowLayoutJson = isSingleLayout
    ? JSON.stringify(firstLayout)
    : JSON.stringify(perArticleLayouts);

  return {
    sourceTextHash,
    frameAssignmentsHash,
    typographyHash,
    overflowLayoutJson,
    overflowLayoutSha256: sha256(overflowLayoutJson),
    orderedFrameIds: perArticleLayouts.flatMap((layout) => layout.binding.orderedFrameIds),
    totalPagesUsed: isSingleLayout ? firstLayout.totalPagesUsed : outputPageCount,
    totalFramesUsed: perArticleLayouts.reduce((sum, layout) => sum + layout.totalFramesUsed, 0),
  };
}
