import { createHash } from 'node:crypto';
import { extractStoryParagraphsFromXml } from '../../packages/idml-core/src/composer/index.ts';
import {
  canonicalizeIdmlStyleId,
  resolveCanonicalIdmlStyleId,
  type ValidatedArchiveSession,
} from '../../packages/idml-core/src/index.ts';
import type { placeOrInspectImages } from '../../packages/native-bridge/src/issue-images.ts';
import type { NativeComposedInspectionReport } from '../../packages/native-bridge/src/r12/native-verification-contracts.ts';
import type { adjustStoryFit, updateTocAndFolios } from '../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import type { CompiledArticleArtifact, ValidatedCompiledArticle } from './compiled-manuscript-composition.ts';
import {
  computeThreeWayEditorialMerge,
  type ThreeWayConflictPolicy,
  type ThreeWayMergeResult,
  type ThreeWayResolutionDecision,
  type ThreeWayRetouchedParagraph,
  type ThreeWaySourceBlock,
  type ThreeWayStructuralPolicy,
} from './production/revision-alignment.ts';

type CompiledBlock = ValidatedCompiledArticle['compilation']['ir']['blocks'][number];
type ParagraphBlock = Extract<CompiledBlock, { kind: 'paragraph' }>;
type ParagraphRun = ParagraphBlock['runs'][number];
type CoverageParagraph = ValidatedCompiledArticle['coverage']['paragraphs'][number];
type ExpectedParagraph = ValidatedCompiledArticle['paragraphs'][number];
type StoryParagraph = ReturnType<typeof extractStoryParagraphsFromXml>[number];
type StyleSpan = { end: number; style: string | null };

export interface NativeStorySnapshot {
  readonly id: string;
  readonly context: 'document-active' | 'orphan-or-unplaced';
  readonly containerFrameIds: readonly string[];
  readonly uniformTracking?: number | null;
  readonly paragraphCount: number;
  readonly contents: string | null;
  readonly paragraphs: ReadonlyArray<{
    readonly index: number;
    readonly styleName: string | null;
    readonly fontName: string | null;
    readonly pointSize: number | null;
    readonly leading: number | null;
    readonly textLength: number | null;
  }>;
}

export interface NativeThreeWayStoryFlowMetric {
  readonly storyId: string;
  readonly oversetBefore: boolean | null;
  readonly oversetAfter: boolean | null;
  readonly frameCountBefore: number;
  readonly frameCountAfter: number;
  readonly totalLinesBefore: number | null;
  readonly totalLinesAfter: number | null;
  readonly trackingBefore: number | null;
  readonly trackingAfter: number | null;
  readonly geometryPreserved: boolean;
}

interface ParagraphEvidenceInput {
  article: ValidatedCompiledArticle;
  output: ValidatedArchiveSession;
  paragraphs: readonly StoryParagraph[];
  sourceIndex: number;
  index: number;
}

export interface NativeThreeWayRemeasurementSummary {
  readonly flow: {
    readonly pageCountBefore: number;
    readonly pageCountAfter: number;
    readonly affectedStoryMetrics: readonly NativeThreeWayStoryFlowMetric[];
    readonly untouchedStoriesGeometryPreserved: boolean;
    readonly driftedUntouchedStoryIds: readonly string[];
  };
  readonly images: {
    readonly mode: 'staged-image-inspection' | 'report-diff';
    readonly graphicsBefore: number;
    readonly graphicsAfter: number;
    readonly missingLinksBefore: number;
    readonly missingLinksAfter: number;
    readonly belowMinimumPpiCount: number;
    readonly inspectedFramesCount: number;
  };
  readonly toc: {
    readonly checked: boolean;
    readonly converged: boolean | null;
    readonly iterations: number | null;
    readonly mismatchedFoliosCount: number;
    readonly blankUnexpectedPagesCount: number;
  };
  readonly overset: {
    readonly oversetStoriesBefore: readonly string[];
    readonly oversetStoriesAfter: readonly string[];
    readonly newOversetStoryIds: readonly string[];
    readonly boundedFitAttempted: boolean;
    readonly boundedFitRolledBack: boolean;
  };
}

export interface ThreeWayReconciliationViolation {
  readonly paragraphIndex: number;
  readonly sourceBlockId: string | null;
  readonly code:
    | 'PARAGRAPH_COUNT_CHANGED'
    | 'UNEXPECTED_UPDATED_TEXT'
    | 'UNTOUCHED_TEXT_MUTATED'
    | 'UNTOUCHED_STYLE_MUTATED';
  readonly details: string;
}

export interface ThreeWayRevisionReconciliationReport {
  readonly ok: boolean;
  readonly targetStoryId: string;
  readonly paragraphCountBefore: number;
  readonly paragraphCountAfter: number;
  readonly updatedParagraphCount: number;
  readonly preservedParagraphCount: number;
  readonly violations: ThreeWayReconciliationViolation[];
  readonly orderedEvidenceSha256: string;
}

const EMPTY_TEXT_SHA256 = createHash('sha256').update('').digest('hex');
const DISALLOWED_CONTROL_CHARS = /[\u0000-\u001f\u2028\u2029]/u;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const asIdml = (text: string) => text.replace(/\r\n?|\n/g, '\u2028');

function appendMergedStyleSpan(spans: StyleSpan[], style: string | null, end: number): void {
  const previous = spans.at(-1);
  if (previous && previous.style === style) {
    previous.end = end;
    return;
  }
  spans.push({ end, style });
}

function styleSpans(p: ExpectedParagraph): StyleSpan[] {
  const spans: StyleSpan[] = [];
  const runs = p.characterRuns?.length ? p.characterRuns : [p];
  let end = 0;
  for (const run of runs) {
    if (!run.text.length) continue;
    end += asIdml(run.text).length;
    appendMergedStyleSpan(spans, run.characterStyleId ?? null, end);
  }
  return spans;
}

function hasSpacerDisqualifyingCollections(block: ParagraphBlock): boolean {
  const lists = [
    block.media,
    block.noteReferences,
    block.unsupportedConstructs,
    block.fieldReferences,
    block.revisions,
    block.hyperlinks,
  ];
  return lists.some((list) => list.length > 0);
}

function isOmissibleSpacerBlock(block: CompiledBlock): boolean {
  if (block.kind !== 'paragraph' || block.text !== '') return false;
  if (hasSpacerDisqualifyingCollections(block)) return false;
  return !block.runs.some((r) => r.text.length > 0);
}

function collectSourceParagraphIndices(blocks: readonly CompiledBlock[], projected: boolean) {
  const omittedSpacerPositions: number[] = [];
  const sourceIndices = blocks.flatMap((block, index) => {
    if (projected && isOmissibleSpacerBlock(block)) {
      omittedSpacerPositions.push(index + 1);
      return [];
    }
    return [index];
  });
  return { sourceIndices, omittedSpacerPositions };
}

function assertCoverageMatchesSource(article: ValidatedCompiledArticle): void {
  const blocksLength = article.compilation.ir.blocks.length;
  const expectedSourceSha = article.compilation.ir.fingerprints.sourceBytesSha256;
  if (article.coverage.requiresReview) throw new Error('EDITORIAL_SOURCE_COVERAGE_INCOMPLETE');
  if (article.coverage.paragraphs.length !== blocksLength) throw new Error('EDITORIAL_SOURCE_COVERAGE_INCOMPLETE');
  if (article.coverage.sourceSha256 !== expectedSourceSha) throw new Error('EDITORIAL_SOURCE_COVERAGE_INCOMPLETE');
}

function verifyCoverageAndSpacers(article: ValidatedCompiledArticle, omitted: readonly number[]): void {
  assertCoverageMatchesSource(article);
  for (const position of omitted) {
    const raw = article.coverage.paragraphs[position - 1];
    if (!raw.matchesCompiler || raw.position !== position) throw new Error('EDITORIAL_SPACER_CHANGED');
    if (raw.codePoints !== 0 || raw.sha256 !== EMPTY_TEXT_SHA256) throw new Error('EDITORIAL_SPACER_CHANGED');
  }
}

function verifyRawParagraphCoverage(check: {
  raw: CoverageParagraph;
  block: ParagraphBlock;
  actual: StoryParagraph;
  sourceIndex: number;
}): void {
  const { raw, block, actual, sourceIndex } = check;
  const expectedSha = createHash('sha256').update(block.text, 'utf8').digest('hex');
  const codePointsMatch = Array.from(actual.text).length === Array.from(asIdml(block.text)).length;
  if (!raw.matchesCompiler || raw.position !== sourceIndex + 1) throw new Error('EDITORIAL_SOURCE_PARAGRAPH_CHANGED');
  if (raw.sha256 !== expectedSha || raw.codePoints !== block.codePointCount) {
    throw new Error('EDITORIAL_SOURCE_PARAGRAPH_CHANGED');
  }
  if (!codePointsMatch) throw new Error('EDITORIAL_SOURCE_PARAGRAPH_CHANGED');
}

function assertInlineRunMatches(params: {
  block: ParagraphBlock;
  run: ParagraphRun;
  actual: StoryParagraph;
  start: number;
  offset: number;
  content: string;
  span: StyleSpan | undefined;
}): void {
  const { block, run, actual, start, offset, content, span } = params;
  if (actual.text.slice(start, offset) !== content) throw new Error('EDITORIAL_INLINE_RANGE_CHANGED');
  if (content && (span?.end ?? -1) < offset) throw new Error('EDITORIAL_INLINE_RANGE_CHANGED');
  if (block.text.slice(run.startUtf16, run.endUtf16) !== run.text) throw new Error('EDITORIAL_INLINE_RANGE_CHANGED');
}

function buildInlineRunDigestRow(params: {
  run: ParagraphRun;
  start: number;
  offset: number;
  content: string;
  spanStyle: string | null;
}) {
  const { run, start, offset, content, spanStyle } = params;
  return [
    run.sourceOrder,
    run.startUtf16,
    run.endUtf16,
    run.startCodePoint,
    run.endCodePoint,
    start,
    offset,
    digest(run.text),
    run.formatting,
    content ? spanStyle : null,
  ];
}

function verifyInlineRunRanges(block: ParagraphBlock, actual: StoryParagraph, spans: readonly StyleSpan[]) {
  let offset = 0;
  let spanIndex = 0;
  const inline = block.runs.map((run) => {
    const content = asIdml(run.text);
    const start = offset;
    offset += content.length;
    while (spanIndex < spans.length && spans[spanIndex].end <= start) spanIndex++;
    const span = spans[spanIndex];
    assertInlineRunMatches({ block, run, actual, start, offset, content, span });
    return buildInlineRunDigestRow({ run, start, offset, content, spanStyle: span.style });
  });
  if (block.runs.length && offset !== actual.text.length) throw new Error('EDITORIAL_INLINE_GAP');
  return inline;
}

function assertParagraphTextMatches(
  block: CompiledBlock,
  expected: ExpectedParagraph,
  actual: StoryParagraph,
  index: number,
): asserts block is ParagraphBlock {
  if (block.kind !== 'paragraph') throw new Error('EDITORIAL_TEXT_CHANGED:' + (index + 1));
  if (block.text !== expected.text || actual.text !== asIdml(block.text)) {
    throw new Error('EDITORIAL_TEXT_CHANGED:' + (index + 1));
  }
}

function canonicalizeExpectedStyleId(
  styleId: string,
  knownStyleIds: ReadonlySet<string>,
): string {
  return resolveCanonicalIdmlStyleId(styleId, knownStyleIds) ?? canonicalizeIdmlStyleId(styleId);
}

function canonicalizeExpectedParagraph(
  expected: ExpectedParagraph,
  output: ValidatedArchiveSession,
): ExpectedParagraph {
  const paragraphStyleId = canonicalizeExpectedStyleId(
    expected.paragraphStyleId,
    output.paragraphStyleIds,
  );
  const characterStyleId = expected.characterStyleId
    ? canonicalizeExpectedStyleId(expected.characterStyleId, output.characterStyleIds)
    : undefined;
  const characterRuns = expected.characterRuns?.map((run) => ({
    ...run,
    ...(run.characterStyleId !== undefined
      ? {
          characterStyleId: canonicalizeExpectedStyleId(
            run.characterStyleId,
            output.characterStyleIds,
          ),
        }
      : {}),
  }));
  return {
    ...expected,
    paragraphStyleId,
    ...(characterStyleId !== undefined ? { characterStyleId } : {}),
    ...(characterRuns !== undefined ? { characterRuns } : {}),
  };
}

function reconcileParagraphEvidence(input: ParagraphEvidenceInput) {
  const { article, output, paragraphs, sourceIndex, index } = input;
  const block = article.compilation.ir.blocks[sourceIndex];
  const actual = paragraphs[index];
  const expected = canonicalizeExpectedParagraph(article.paragraphs[index], output);
  assertParagraphTextMatches(block, expected, actual, index);
  const spans = styleSpans(actual);
  if (expected.paragraphStyleId !== actual.paragraphStyleId) throw new Error('EDITORIAL_STYLE_CHANGED:' + (index + 1));
  if (JSON.stringify(styleSpans(expected)) !== JSON.stringify(spans)) {
    throw new Error('EDITORIAL_STYLE_CHANGED:' + (index + 1));
  }

  const raw = article.coverage.paragraphs[sourceIndex];
  verifyRawParagraphCoverage({ raw, block, actual, sourceIndex });
  const inline = verifyInlineRunRanges(block, actual, spans);
  return {
    position: sourceIndex + 1,
    blockId: block.id,
    sourceCodePoints: block.codePointCount,
    sourceRuns: inline.length,
    inlineMappingSha256: digest(inline),
    rawTextSha256: raw.sha256,
    tabs: raw.tabs,
    breaks: raw.breaks,
    spaces: raw.spaces,
    nonbreakingSpaces: raw.nonbreakingSpaces,
    empty: block.text.length === 0,
    sourceTextSha256: digest(block.text),
    idmlTextSha256: digest(actual.text),
    lineBreakConversion: block.text !== actual.text,
    mappedSpans: spans.length,
    mappedStylesSha256: digest([actual.paragraphStyleId, spans]),
  };
}

function resolveActiveStoryEntry(
  article: ValidatedCompiledArticle,
  output: ValidatedArchiveSession,
  used: Set<string>,
) {
  const targets = output.storiesById.get(article.targetStoryId);
  if (!targets || targets.length !== 1) throw new Error('EDITORIAL_TARGET_UNRESOLVED');
  if (!targets[0].isActive || used.has(article.targetStoryId)) throw new Error('EDITORIAL_TARGET_UNRESOLVED');
  used.add(article.targetStoryId);
  const entry = output.entries.get(targets[0].filePath);
  if (!entry) throw new Error('EDITORIAL_TARGET_MISSING');
  return entry;
}

function reconcileSingleArticle(
  article: ValidatedCompiledArticle,
  output: ValidatedArchiveSession,
  used: Set<string>,
) {
  const entry = resolveActiveStoryEntry(article, output, used);
  const paragraphs = extractStoryParagraphsFromXml(entry.buffer.toString('utf8'));
  const blocks = article.compilation.ir.blocks;
  const projected = article.paragraphs.length !== blocks.length;
  const { sourceIndices, omittedSpacerPositions } = collectSourceParagraphIndices(blocks, projected);

  if (paragraphs.length !== sourceIndices.length || article.paragraphs.length !== sourceIndices.length) {
    throw new Error('EDITORIAL_BLOCK_COUNT_CHANGED');
  }
  verifyCoverageAndSpacers(article, omittedSpacerPositions);

  const evidence = sourceIndices.map((sourceIndex, index) =>
    reconcileParagraphEvidence({ article, output, paragraphs, sourceIndex, index }),
  );
  return {
    articleId: article.articleId,
    targetStoryId: article.targetStoryId,
    sourceSha256: article.compilation.ir.fingerprints.sourceBytesSha256,
    paragraphs: evidence.length,
    omittedSpacerPositions,
    requiresSpacingReview: projected,
    orderedEvidenceSha256: digest([omittedSpacerPositions, evidence]),
    evidence,
  };
}

export function reconcileEditorialContent(
  compiled: ValidatedCompiledArticle[],
  output: ValidatedArchiveSession,
) {
  const used = new Set<string>();
  const articles = compiled.map((article) => reconcileSingleArticle(article, output, used));
  return {
    scope: 'compiled-docx-paragraphs-to-idml',
    outputSha256: output.sha256,
    articles,
    validationStatus: 'structural',
    nativeLayoutVerified: false,
    overset: 'not-measured',
  };
}

// ---------------------------------------------------------------------------
// 3-Way Revision Extraction & Post-Revision Reconciliation Helpers (P38 / V12)
// ---------------------------------------------------------------------------

const BENIGN_UNSUPPORTED_CONSTRUCT_RE =
  /^(?:rendered-page-break-hint|unhandled-word-element:w:(?:bookmarkStart|bookmarkEnd|proofErr))$/;

interface CollapsedFormatSpan {
  readonly sig: string;
  readonly start: number;
  end: number;
}

function isEmptySpacer(block: CompiledBlock): boolean {
  return block.kind === 'paragraph' && block.text === '' && block.runs.length === 0 && block.media.length === 0;
}

function collapsedFormatSpans(runs: readonly ParagraphRun[]): CollapsedFormatSpan[] {
  const spans: CollapsedFormatSpan[] = [];
  let cursor = 0;
  for (const run of runs) {
    if (!run.text.length && runs.length > 1) continue;
    const sig = digest([run.formatting, run.formattingHints ?? null]);
    const length = Array.from(run.text).length;
    const prev = spans.at(-1);
    if (prev && prev.sig === sig) {
      prev.end += length;
    } else {
      spans.push({ sig, start: cursor, end: cursor + length });
    }
    cursor += length;
  }
  return spans;
}

function isIrBlockPlainEditable(block: CompiledBlock): boolean {
  if (block.kind !== 'paragraph') return false;
  if (hasSpacerDisqualifyingCollections(block)) return false;
  if (DISALLOWED_CONTROL_CHARS.test(block.text)) return false;
  return collapsedFormatSpans(block.runs).length <= 1;
}

function formattingRelevantConstructs(block: CompiledBlock): string[] {
  return block.unsupportedConstructs.filter((code) => !BENIGN_UNSUPPORTED_CONSTRUCT_RE.test(code));
}

function blockFormattingSignature(block: CompiledBlock): string {
  const constructs = formattingRelevantConstructs(block);
  if (block.kind !== 'paragraph') return digest([block.kind, block.classification, constructs]);
  const spans = collapsedFormatSpans(block.runs);
  const runSignature =
    spans.length > 1 ? spans.map((s) => [s.sig, s.start, s.end]) : spans.map((s) => s.sig);
  const effectiveClass = constructs.length === 0 && block.classification === 'review-required'
    ? 'supported-text'
    : block.classification;
  return digest([block.styleName, runSignature, constructs, effectiveClass]);
}

function indexContractBlockIds(compiled: CompiledArticleArtifact): Map<number, string> {
  const map = new Map<number, string>();
  let cursor = 0;
  compiled.compilation.ir.blocks.forEach((block, i) => {
    if (isEmptySpacer(block)) return;
    const cBlock = compiled.contract.blocks[cursor++];
    if (cBlock) map.set(i, cBlock.sourceBlockId);
  });
  return map;
}

export function buildThreeWaySourceBlocks(
  compiled: CompiledArticleArtifact,
  options: { readonly includeEmptySpacers?: boolean } = {},
): ThreeWaySourceBlock[] {
  const includeEmpty = options.includeEmptySpacers ?? true;
  const idMap = indexContractBlockIds(compiled);
  const out: ThreeWaySourceBlock[] = [];
  compiled.compilation.ir.blocks.forEach((block, i) => {
    if (!includeEmpty && isEmptySpacer(block)) return;
    out.push({
      sourceBlockId: idMap.get(i) ?? block.id,
      orderIndex: out.length,
      kind: block.kind,
      text: block.text,
      styleName: block.kind === 'paragraph' ? block.styleName : null,
      formattingSignature: blockFormattingSignature(block),
      plainEditable: isIrBlockPlainEditable(block),
      unsupportedConstructs: [...block.unsupportedConstructs],
    });
  });
  return out;
}

export function extractRetouchedParagraphsFromIdml(storyXml: string): ThreeWayRetouchedParagraph[] {
  const parsed = extractStoryParagraphsFromXml(storyXml);
  const rawSpans = [...storyXml.matchAll(/<ParagraphStyleRange(?:\s[^<>]*)?>[\s\S]*?<\/ParagraphStyleRange>/g)];
  return parsed.map((p, index) => {
    const span = rawSpans[index]?.[0] ?? '';
    const hasInlineObjects = /<(?:Table|Footnote|Endnote|Rectangle|GraphicLine|Polygon|Oval|Group)\b/.test(span);
    return {
      paragraphIndex: index,
      text: p.text,
      paragraphStyleId: p.paragraphStyleId,
      characterStyleId: p.characterStyleId,
      styleName: p.paragraphStyleId?.replace(/^ParagraphStyle\//, '') ?? null,
      hasInlineObjects,
    };
  });
}

function splitNativeStoryParagraphTexts(story: NativeStorySnapshot): string[] {
  if (typeof story.contents !== 'string') throw new Error(`NATIVE_STORY_CONTENTS_MISSING:${story.id}`);
  const split = story.contents.split('\r');
  if (split.length === story.paragraphCount + 1 && split[split.length - 1] === '') split.pop();
  if (split.length !== story.paragraphCount || story.paragraphs.length !== story.paragraphCount) {
    throw new Error(`STORY_PARAGRAPH_STRUCTURE_MISMATCH:${story.id}`);
  }
  return split;
}

export function extractRetouchedParagraphsFromNativeStory(
  story: NativeStorySnapshot,
): ThreeWayRetouchedParagraph[] {
  if (story.paragraphCount === 0) return [];
  const texts = splitNativeStoryParagraphTexts(story);
  return texts.map((text, index) => {
    const meta = story.paragraphs[index]!;
    return {
      paragraphIndex: index,
      text,
      styleName: meta.styleName,
      fontName: meta.fontName,
      pointSize: meta.pointSize,
      leading: meta.leading,
      tracking: story.uniformTracking ?? null,
      hasInlineObjects: meta.textLength !== null && meta.textLength > text.length + 1,
    };
  });
}

const STYLE_PRESERVATION_KEYS = [
  'paragraphStyleId',
  'characterStyleId',
  'styleName',
  'fontName',
  'pointSize',
  'leading',
  'tracking',
] as const;

const FIT_MUTABLE_STYLE_KEYS = new Set<string>(['tracking', 'leading']);

function hasUntouchedStyleDrift(
  before: ThreeWayRetouchedParagraph,
  after: ThreeWayRetouchedParagraph,
  allowBoundedFitAdjustments: boolean,
): boolean {
  const keys = allowBoundedFitAdjustments
    ? STYLE_PRESERVATION_KEYS.filter((k) => !FIT_MUTABLE_STYLE_KEYS.has(k))
    : STYLE_PRESERVATION_KEYS;
  return keys.some((k) => (before[k] ?? null) !== (after[k] ?? null));
}

function checkReconciledParagraph(params: {
  index: number;
  before: ThreeWayRetouchedParagraph;
  after: ThreeWayRetouchedParagraph;
  appliedEdit: ThreeWayMergeResult['selectiveEdits'][number] | undefined;
  blockId: string | null;
  allowBoundedFitAdjustments: boolean;
  violations: ThreeWayReconciliationViolation[];
}): 'updated' | 'preserved' {
  const { index, before, after, appliedEdit, blockId, allowBoundedFitAdjustments, violations } = params;
  if (appliedEdit) {
    if (after.text !== appliedEdit.replacementText) {
      violations.push({
        paragraphIndex: index,
        sourceBlockId: appliedEdit.sourceBlockId,
        code: 'UNEXPECTED_UPDATED_TEXT',
        details: `Paragraph ${index} did not match replacement text after selective revision.`,
      });
    }
    return 'updated';
  }
  if (after.text !== before.text) {
    violations.push({
      paragraphIndex: index,
      sourceBlockId: blockId,
      code: 'UNTOUCHED_TEXT_MUTATED',
      details: `Untouched/retouched paragraph ${index} text changed unexpectedly.`,
    });
  }
  if (hasUntouchedStyleDrift(before, after, allowBoundedFitAdjustments)) {
    violations.push({
      paragraphIndex: index,
      sourceBlockId: blockId,
      code: 'UNTOUCHED_STYLE_MUTATED',
      details: `Untouched/retouched paragraph ${index} style/typography changed unexpectedly.`,
    });
  }
  return 'preserved';
}

export function reconcileThreeWayStoryRevision(input: {
  readonly targetStoryId: string;
  readonly merge: ThreeWayMergeResult;
  readonly beforeParagraphs: readonly ThreeWayRetouchedParagraph[];
  readonly afterParagraphs: readonly ThreeWayRetouchedParagraph[];
  readonly appliedParagraphIndices?: ReadonlySet<number>;
  readonly allowBoundedFitAdjustments?: boolean;
}): ThreeWayRevisionReconciliationReport {
  const { targetStoryId, merge, beforeParagraphs, afterParagraphs, appliedParagraphIndices } = input;
  const allowBoundedFitAdjustments = input.allowBoundedFitAdjustments ?? false;
  const violations: ThreeWayReconciliationViolation[] = [];
  if (afterParagraphs.length !== beforeParagraphs.length) {
    violations.push({
      paragraphIndex: -1,
      sourceBlockId: null,
      code: 'PARAGRAPH_COUNT_CHANGED',
      details: `Expected ${beforeParagraphs.length} paragraphs after selective revision, got ${afterParagraphs.length}.`,
    });
  }
  const editByParagraph = new Map(
    merge.selectiveEdits
      .filter((e) => !appliedParagraphIndices || appliedParagraphIndices.has(e.paragraphIndex))
      .map((e) => [e.paragraphIndex, e] as const),
  );
  const blockIdByParagraph = new Map(
    merge.blocks
      .filter((b) => b.retouchedParagraphIndex !== null)
      .map((b) => [b.retouchedParagraphIndex!, b.sourceBlockId] as const),
  );

  let updatedParagraphCount = 0;
  let preservedParagraphCount = 0;
  const limit = Math.min(beforeParagraphs.length, afterParagraphs.length);
  for (let i = 0; i < limit; i++) {
    const outcome = checkReconciledParagraph({
      index: i,
      before: beforeParagraphs[i]!,
      after: afterParagraphs[i]!,
      appliedEdit: editByParagraph.get(i),
      blockId: blockIdByParagraph.get(i) ?? null,
      allowBoundedFitAdjustments,
      violations,
    });
    if (outcome === 'updated') updatedParagraphCount += 1;
    else preservedParagraphCount += 1;
  }

  return {
    ok: violations.length === 0,
    targetStoryId,
    paragraphCountBefore: beforeParagraphs.length,
    paragraphCountAfter: afterParagraphs.length,
    updatedParagraphCount,
    preservedParagraphCount,
    violations,
    orderedEvidenceSha256: digest({
      targetStoryId,
      mergeDigest: merge.mergeDigest,
      updatedParagraphCount,
      preservedParagraphCount,
      violations,
    }),
  };
}

type InspectedImageFrame = Awaited<ReturnType<typeof placeOrInspectImages>>[number];
type FitResult = Awaited<ReturnType<typeof adjustStoryFit>>;
type TocResult = Awaited<ReturnType<typeof updateTocAndFolios>>;

function sumStoryLineCount(
  frames: NativeComposedInspectionReport['textFrames'],
  storyId: string,
): number | null {
  const storyFrames = frames.filter((frame) => frame.storyId === storyId);
  if (!storyFrames.length || storyFrames.some((frame) => frame.lineCount == null)) return null;
  return storyFrames.reduce((total, frame) => total + (frame.lineCount ?? 0), 0);
}

function storyGeometryDigest(
  report: NativeComposedInspectionReport,
  story: NativeComposedInspectionReport['stories'][number],
): string {
  const frameShapes = report.textFrames
    .filter((f) => f.storyId === story.id)
    .map((f) => [f.id, f.bounds, f.pageId, f.previousFrameId, f.nextFrameId, f.columnCount, f.visible]);
  return digest([story.containerFrameIds, frameShapes]);
}

function isStoryGeometryPreserved(
  before: NativeComposedInspectionReport,
  after: NativeComposedInspectionReport,
  storyId: string,
): boolean {
  const bStory = before.stories.find((s) => s.id === storyId);
  const aStory = after.stories.find((s) => s.id === storyId);
  if (!bStory || !aStory) return false;
  if ((bStory.uniformTracking ?? null) !== (aStory.uniformTracking ?? null)) return false;
  return storyGeometryDigest(before, bStory) === storyGeometryDigest(after, aStory);
}

function evaluateFlowSummary(params: {
  baselineReport: NativeComposedInspectionReport;
  afterReport: NativeComposedInspectionReport;
  targetStoryIds: ReadonlySet<string>;
}): NativeThreeWayRemeasurementSummary['flow'] {
  const { baselineReport, afterReport, targetStoryIds } = params;
  const affectedStoryMetrics: NativeThreeWayStoryFlowMetric[] = [...targetStoryIds].map((storyId) => {
    const bStory = baselineReport.stories.find((s) => s.id === storyId);
    const aStory = afterReport.stories.find((s) => s.id === storyId);
    return {
      storyId,
      oversetBefore: bStory?.overset ?? null,
      oversetAfter: aStory?.overset ?? null,
      frameCountBefore: bStory?.containerFrameIds.length ?? 0,
      frameCountAfter: aStory?.containerFrameIds.length ?? 0,
      totalLinesBefore: sumStoryLineCount(baselineReport.textFrames, storyId),
      totalLinesAfter: sumStoryLineCount(afterReport.textFrames, storyId),
      trackingBefore: bStory?.uniformTracking ?? null,
      trackingAfter: aStory?.uniformTracking ?? null,
      geometryPreserved: isStoryGeometryPreserved(baselineReport, afterReport, storyId),
    };
  });
  const driftedUntouchedStoryIds = baselineReport.stories
    .filter((s) => !targetStoryIds.has(s.id) && !isStoryGeometryPreserved(baselineReport, afterReport, s.id))
    .map((s) => s.id);
  return {
    pageCountBefore: baselineReport.document.pageCount,
    pageCountAfter: afterReport.document.pageCount,
    affectedStoryMetrics,
    untouchedStoriesGeometryPreserved: driftedUntouchedStoryIds.length === 0,
    driftedUntouchedStoryIds,
  };
}

function countBelowMinPpiFromReport(
  graphics: NonNullable<NativeComposedInspectionReport['graphicMeasurements']>,
  minimumPpi: number,
): number {
  return graphics.filter(
    (g) => g.effectivePpi && (g.effectivePpi[0] < minimumPpi || g.effectivePpi[1] < minimumPpi),
  ).length;
}

function evaluateImageSummary(params: {
  baselineReport: NativeComposedInspectionReport;
  afterReport: NativeComposedInspectionReport;
  inspectedImageFrames?: readonly InspectedImageFrame[];
  minimumImagePpi?: number;
}): NativeThreeWayRemeasurementSummary['images'] {
  const { baselineReport, afterReport, inspectedImageFrames, minimumImagePpi } = params;
  const minPpi = minimumImagePpi ?? 0;
  const belowFromStaged = (inspectedImageFrames ?? []).filter(
    (f) => minPpi > 0 && typeof f.measuredEffectivePpi === 'number' && f.measuredEffectivePpi < minPpi,
  ).length;
  const belowFromReport =
    minPpi > 0 ? countBelowMinPpiFromReport(afterReport.graphicMeasurements ?? [], minPpi) : 0;
  return {
    mode: inspectedImageFrames ? 'staged-image-inspection' : 'report-diff',
    graphicsBefore: baselineReport.graphicMeasurements?.length ?? 0,
    graphicsAfter: afterReport.graphicMeasurements?.length ?? 0,
    missingLinksBefore: baselineReport.linkSummary?.missing ?? 0,
    missingLinksAfter: afterReport.linkSummary?.missing ?? 0,
    belowMinimumPpiCount: inspectedImageFrames ? belowFromStaged : belowFromReport,
    inspectedFramesCount: inspectedImageFrames?.length ?? afterReport.graphicMeasurements?.length ?? 0,
  };
}

function evaluateTocSummary(tocResult?: TocResult): NativeThreeWayRemeasurementSummary['toc'] {
  if (!tocResult) {
    return {
      checked: false,
      converged: null,
      iterations: null,
      mismatchedFoliosCount: 0,
      blankUnexpectedPagesCount: 0,
    };
  }
  return {
    checked: true,
    converged: tocResult.convergence.converged,
    iterations: tocResult.convergence.iterations,
    mismatchedFoliosCount: tocResult.convergence.mismatchedFolios.length,
    blankUnexpectedPagesCount: tocResult.convergence.blankUnexpectedPages.length,
  };
}

function evaluateOversetSummary(params: {
  baselineReport: NativeComposedInspectionReport;
  afterReport: NativeComposedInspectionReport;
  targetStoryIds: ReadonlySet<string>;
  tocStoryId?: string;
  fitResult?: FitResult;
}): NativeThreeWayRemeasurementSummary['overset'] {
  const before = params.baselineReport.preflightSummary.oversetStoryIds;
  const after = params.afterReport.preflightSummary.oversetStoryIds;
  const priorSet = new Set(before);
  const watchedIds = new Set(params.targetStoryIds);
  if (params.tocStoryId) watchedIds.add(params.tocStoryId);
  const newOversetStoryIds = after.filter((id) => watchedIds.has(id) && !priorSet.has(id));
  return {
    oversetStoriesBefore: before,
    oversetStoriesAfter: after,
    newOversetStoryIds,
    boundedFitAttempted: Boolean(params.fitResult),
    boundedFitRolledBack: Boolean(params.fitResult?.rolledBack),
  };
}

export function evaluateThreeWayRemeasurement(params: {
  readonly baselineReport: NativeComposedInspectionReport;
  readonly afterReport: NativeComposedInspectionReport;
  readonly targetStoryIds: ReadonlySet<string>;
  readonly tocStoryId?: string;
  readonly inspectedImageFrames?: readonly InspectedImageFrame[];
  readonly minimumImagePpi?: number;
  readonly fitResult?: FitResult;
  readonly tocResult?: TocResult;
}): NativeThreeWayRemeasurementSummary {
  return {
    flow: evaluateFlowSummary(params),
    images: evaluateImageSummary(params),
    toc: evaluateTocSummary(params.tocResult),
    overset: evaluateOversetSummary(params),
  };
}

function assertOversetAndImagesClean(
  summary: NativeThreeWayRemeasurementSummary,
  failOnOversetRegression: boolean,
  failOnMissingLinksRegression: boolean,
): void {
  if (failOnOversetRegression && summary.overset.newOversetStoryIds.length > 0) {
    throw new Error(`M6_OVERSET_REGRESSION:${summary.overset.newOversetStoryIds[0]}`);
  }
  if (failOnMissingLinksRegression && summary.images.missingLinksAfter > summary.images.missingLinksBefore) {
    throw new Error(
      `M6_MISSING_LINKS_REGRESSION:${summary.images.missingLinksBefore}->${summary.images.missingLinksAfter}`,
    );
  }
  if (summary.images.belowMinimumPpiCount > 0) {
    throw new Error(`M6_IMAGE_PPI_REGRESSION:${summary.images.belowMinimumPpiCount}`);
  }
}

function assertGeometryClean(
  summary: NativeThreeWayRemeasurementSummary,
  fitAdjustedStoryIds: ReadonlySet<string>,
): void {
  if (!summary.flow.untouchedStoriesGeometryPreserved) {
    throw new Error(`M6_GEOMETRY_OR_TRACKING_DRIFT:${summary.flow.driftedUntouchedStoryIds[0]}`);
  }
  const driftedTarget = summary.flow.affectedStoryMetrics.find(
    (m) => !fitAdjustedStoryIds.has(m.storyId) && !m.geometryPreserved,
  );
  if (driftedTarget) throw new Error(`M6_GEOMETRY_OR_TRACKING_DRIFT:${driftedTarget.storyId}`);
}

function assertTocClean(
  toc: NativeThreeWayRemeasurementSummary['toc'],
  failOnBlankUnexpectedPages: boolean,
): void {
  if (!toc.checked) return;
  if (!toc.converged || toc.mismatchedFoliosCount > 0) {
    throw new Error('M6_TOC_NOT_CONVERGED');
  }
  if (failOnBlankUnexpectedPages && toc.blankUnexpectedPagesCount > 0) {
    throw new Error(`M6_UNEXPECTED_BLANK_PAGES:${toc.blankUnexpectedPagesCount}`);
  }
}

export function assertThreeWayRemeasurementClean(params: {
  readonly summary: NativeThreeWayRemeasurementSummary;
  readonly fitAdjustedStoryIds: ReadonlySet<string>;
  readonly failOnOversetRegression: boolean;
  readonly failOnMissingLinksRegression: boolean;
  readonly failOnGeometryDrift: boolean;
  readonly failOnBlankUnexpectedPages: boolean;
}): void {
  const { summary, fitAdjustedStoryIds } = params;
  assertOversetAndImagesClean(summary, params.failOnOversetRegression, params.failOnMissingLinksRegression);
  if (params.failOnGeometryDrift) assertGeometryClean(summary, fitAdjustedStoryIds);
  assertTocClean(summary.toc, params.failOnBlankUnexpectedPages);
}

export interface NativeThreeWayStoryInput {
  readonly articleId: string;
  readonly targetStoryId: string;
  readonly original: CompiledArticleArtifact | readonly ThreeWaySourceBlock[];
  readonly revised: CompiledArticleArtifact | readonly ThreeWaySourceBlock[];
  readonly baseline?: readonly ThreeWayRetouchedParagraph[];
  readonly expectedParagraphStyleIds?: Readonly<Record<string, string | null | undefined>>;
  readonly expectedStyleNames?: Readonly<Record<string, string | null | undefined>>;
  readonly resolutions?: Readonly<Record<string, ThreeWayResolutionDecision>>;
  readonly preserveLayoutStyleOnWordEdit?: boolean;
}

export interface PlannedNativeStoryMerge {
  readonly articleId: string;
  readonly targetStoryId: string;
  readonly baselineParagraphs: ThreeWayRetouchedParagraph[];
  readonly merge: ThreeWayMergeResult;
}

function resolveSourceBlockArray(
  source: CompiledArticleArtifact | readonly ThreeWaySourceBlock[],
): readonly ThreeWaySourceBlock[] {
  return Array.isArray(source) ? source : buildThreeWaySourceBlocks(source as CompiledArticleArtifact);
}

function isStoryBlockedForRevision(
  merge: ThreeWayMergeResult,
  conflictPolicy: ThreeWayConflictPolicy,
  structuralPolicy: ThreeWayStructuralPolicy,
): boolean {
  if (conflictPolicy === 'hold-all-on-conflict' && merge.heldConflicts.length > 0) return true;
  if (structuralPolicy === 'hold-all-on-structural' && merge.structuralChanges.length > 0) return true;
  return merge.blocks.some((b) => b.classification === 'word-only-edit' && b.requiresHumanResolution);
}

function hasVisibleStoryFrame(
  report: NativeComposedInspectionReport,
  story: NativeComposedInspectionReport['stories'][number],
): boolean {
  if (report.textFrames.length === 0) return true;
  const matching = report.textFrames.filter((f) => f.storyId === story.id || story.containerFrameIds.includes(f.id));
  return matching.some((f) => f.visible !== false);
}

function requireActiveNativeStory(report: NativeComposedInspectionReport, targetStoryId: string) {
  const story = report.stories.find((s) => s.id === targetStoryId);
  if (!story || story.context !== 'document-active') {
    throw new Error(`NATIVE_TARGET_STORY_NOT_ACTIVE:${targetStoryId}`);
  }
  if (!story.containerFrameIds.length || !hasVisibleStoryFrame(report, story)) {
    throw new Error(`NATIVE_TARGET_STORY_NOT_ACTIVE:${targetStoryId}`);
  }
  return story;
}

export function planNativeThreeWayRevision(params: {
  readonly report: NativeComposedInspectionReport;
  readonly stories: readonly NativeThreeWayStoryInput[];
  readonly conflictPolicy?: ThreeWayConflictPolicy;
  readonly structuralPolicy?: ThreeWayStructuralPolicy;
}): {
  readonly storyPlans: PlannedNativeStoryMerge[];
  readonly blocked: boolean;
  readonly totalSelectiveEdits: number;
} {
  const conflictPolicy = params.conflictPolicy ?? 'hold-all-on-conflict';
  const structuralPolicy = params.structuralPolicy ?? 'hold-all-on-structural';
  const storyPlans: PlannedNativeStoryMerge[] = [];
  let blocked = false;
  let totalSelectiveEdits = 0;

  for (const spec of params.stories) {
    const story = requireActiveNativeStory(params.report, spec.targetStoryId);
    const baselineParagraphs = extractRetouchedParagraphsFromNativeStory(story);
    const merge = computeThreeWayEditorialMerge({
      original: resolveSourceBlockArray(spec.original),
      revised: resolveSourceBlockArray(spec.revised),
      retouched: baselineParagraphs,
      baseline: spec.baseline,
      expectedParagraphStyleIds: spec.expectedParagraphStyleIds,
      expectedStyleNames: spec.expectedStyleNames,
      resolutions: spec.resolutions,
      conflictPolicy,
      structuralPolicy,
      includeExcerpts: true,
      preserveLayoutStyleOnWordEdit: spec.preserveLayoutStyleOnWordEdit ?? true,
    });
    if (isStoryBlockedForRevision(merge, conflictPolicy, structuralPolicy)) blocked = true;
    totalSelectiveEdits += merge.selectiveEdits.length;
    storyPlans.push({ articleId: spec.articleId, targetStoryId: spec.targetStoryId, baselineParagraphs, merge });
  }
  return { storyPlans, blocked, totalSelectiveEdits };
}
