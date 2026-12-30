import { createHash } from 'node:crypto';
import { extractStoryParagraphsFromXml } from '../../packages/idml-core/src/composer/index.ts';
import {
  canonicalizeIdmlStyleId,
  resolveCanonicalIdmlStyleId,
  type ValidatedArchiveSession,
} from '../../packages/idml-core/src/index.ts';
import type { ValidatedCompiledArticle } from './compiled-manuscript-composition.ts';

type CompiledBlock = ValidatedCompiledArticle['compilation']['ir']['blocks'][number];
type ParagraphBlock = Extract<CompiledBlock, { kind: 'paragraph' }>;
type ParagraphRun = ParagraphBlock['runs'][number];
type CoverageParagraph = ValidatedCompiledArticle['coverage']['paragraphs'][number];
type ExpectedParagraph = ValidatedCompiledArticle['paragraphs'][number];
type StoryParagraph = ReturnType<typeof extractStoryParagraphsFromXml>[number];
type StyleSpan = { end: number; style: string | null };

interface SpacerCoverageCheck {
  raw: CoverageParagraph;
  position: number;
}

interface ParagraphCoverageCheck {
  raw: CoverageParagraph;
  block: ParagraphBlock;
  actual: StoryParagraph;
  sourceIndex: number;
}

interface ParagraphEvidenceInput {
  article: ValidatedCompiledArticle;
  output: ValidatedArchiveSession;
  paragraphs: readonly StoryParagraph[];
  sourceIndex: number;
  index: number;
}

const EMPTY_TEXT_SHA256 = createHash('sha256').update('').digest('hex');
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
  if (block.kind !== 'paragraph') return false;
  if (block.text !== '') return false;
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
  if (article.coverage.requiresReview) {
    throw new Error('EDITORIAL_SOURCE_COVERAGE_INCOMPLETE');
  }
  if (article.coverage.paragraphs.length !== blocksLength) {
    throw new Error('EDITORIAL_SOURCE_COVERAGE_INCOMPLETE');
  }
  if (article.coverage.sourceSha256 !== expectedSourceSha) {
    throw new Error('EDITORIAL_SOURCE_COVERAGE_INCOMPLETE');
  }
}

function assertSpacerCoverageUnchanged({ raw, position }: SpacerCoverageCheck): void {
  if (!raw.matchesCompiler || raw.position !== position) {
    throw new Error('EDITORIAL_SPACER_CHANGED');
  }
  if (raw.codePoints !== 0 || raw.sha256 !== EMPTY_TEXT_SHA256) {
    throw new Error('EDITORIAL_SPACER_CHANGED');
  }
}

function verifyCoverageAndSpacers(
  article: ValidatedCompiledArticle,
  omittedSpacerPositions: readonly number[],
): void {
  assertCoverageMatchesSource(article);
  for (const position of omittedSpacerPositions) {
    assertSpacerCoverageUnchanged({ raw: article.coverage.paragraphs[position - 1], position });
  }
}

function verifyRawParagraphCoverage(check: ParagraphCoverageCheck): void {
  const { raw, block, actual, sourceIndex } = check;
  const expectedSha = createHash('sha256').update(block.text, 'utf8').digest('hex');
  const codePointsMatch = Array.from(actual.text).length === Array.from(asIdml(block.text)).length;
  if (!raw.matchesCompiler || raw.position !== sourceIndex + 1) {
    throw new Error('EDITORIAL_SOURCE_PARAGRAPH_CHANGED');
  }
  if (raw.sha256 !== expectedSha || raw.codePoints !== block.codePointCount) {
    throw new Error('EDITORIAL_SOURCE_PARAGRAPH_CHANGED');
  }
  if (!codePointsMatch) {
    throw new Error('EDITORIAL_SOURCE_PARAGRAPH_CHANGED');
  }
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
  if (actual.text.slice(start, offset) !== content) {
    throw new Error('EDITORIAL_INLINE_RANGE_CHANGED');
  }
  const spanEnd = span?.end ?? -1;
  if (content && spanEnd < offset) {
    throw new Error('EDITORIAL_INLINE_RANGE_CHANGED');
  }
  if (block.text.slice(run.startUtf16, run.endUtf16) !== run.text) {
    throw new Error('EDITORIAL_INLINE_RANGE_CHANGED');
  }
}

function verifyInlineRunRanges(
  block: ParagraphBlock,
  actual: StoryParagraph,
  spans: readonly StyleSpan[],
) {
  let offset = 0;
  let spanIndex = 0;
  const inline = block.runs.map((run) => {
    const content = asIdml(run.text);
    const start = offset;
    offset += content.length;
    while (spanIndex < spans.length && spans[spanIndex].end <= start) spanIndex++;
    const span = spans[spanIndex];
    assertInlineRunMatches({ block, run, actual, start, offset, content, span });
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
      content ? span.style : null,
    ];
  });
  if (block.runs.length && offset !== actual.text.length) {
    throw new Error('EDITORIAL_INLINE_GAP');
  }
  return inline;
}

function assertParagraphTextMatches(
  block: CompiledBlock,
  expected: ExpectedParagraph,
  actual: StoryParagraph,
  index: number,
): asserts block is ParagraphBlock {
  if (block.kind !== 'paragraph') {
    throw new Error('EDITORIAL_TEXT_CHANGED:' + (index + 1));
  }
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
  if (
    expected.paragraphStyleId !== actual.paragraphStyleId ||
    JSON.stringify(styleSpans(expected)) !== JSON.stringify(spans)
  ) {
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
  if (!targets || targets.length !== 1) {
    throw new Error('EDITORIAL_TARGET_UNRESOLVED');
  }
  if (!targets[0].isActive || used.has(article.targetStoryId)) {
    throw new Error('EDITORIAL_TARGET_UNRESOLVED');
  }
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
