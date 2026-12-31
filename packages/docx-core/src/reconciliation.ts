import crypto from 'node:crypto';
import type { StructuredArticle } from '../../contracts/src/index.ts';
import { embeddedObjectLabel, unsupportedBlockLabel } from './r07/unsupported-accounting.ts';
import type {
  DocxFidelityBlock,
  DocxFidelityCompilationResult,
  DocxFidelityParagraphBlock,
  DocxFidelityRun,
  DocxFidelityTableBlock,
} from './compiler/ir-types.ts';
import type { editorialCoverage } from './editorial-coverage.ts';
import { isMetadataOnlySpacerBlock } from './paragraph-projection.ts';

type CoverageReport = Awaited<ReturnType<typeof editorialCoverage>>;

export type ReconciliationReviewCategory =
  | 'spacing'
  | 'styles'
  | 'direction'
  | 'complexScript'
  | 'sectionLayout'
  | 'lists'
  | 'tables'
  | 'notes'
  | 'images'
  | 'links'
  | 'fields'
  | 'bookmarks'
  | 'revisions'
  | 'equations'
  | 'textBoxes'
  | 'comments'
  | 'headers'
  | 'footers'
  | 'otherParts'
  | 'alternateContent'
  | 'alignment'
  | 'structure'
  | 'unsupported'
  | 'objectLabels';

export interface ReconciledBlockEntry {
  blockId: string;
  sourceBlockId: string | null;
  sourceOrder: number;
  sourcePart: string;
  kind: DocxFidelityBlock['kind'];
  startOffset: number;
  endOffset: number;
  startCodePoint: number;
  endCodePoint: number;
  utf16Length: number;
  codePointCount: number;
  exactTextSha256: string;
  nfcTextSha256: string;
  nfcEquivalent: boolean;
  surrogatePairSafe: boolean;
  combiningMarkBoundarySafe: boolean;
  compiledOutputMatched: boolean;
  reconciliationStatus: 'reconciled-in-output' | 'held-with-review-reason' | 'unexplained';
  reviewCategories: ReconciliationReviewCategory[];
}

export interface ManuscriptReconciliationReport {
  format: 'folioweave-docx-reconciliation';
  version: 1;
  sourceSha256: string;
  sourceBlockCount: number;
  bodyBlockCount: number;
  reconciledBlockCount: number;
  heldBlockCount: number;
  unexplainedBlockCount: number;
  totalUtf16Chars: number;
  totalCodePoints: number;
  exactTextSha256: string;
  nfcTextSha256: string;
  surrogatePairSafe: boolean;
  combiningMarkBoundarySafe: boolean;
  blockDelivery: boolean;
  reviewCategories: ReconciliationReviewCategory[];
  notesSummary: {
    footnotes: number;
    endnotes: number;
    references: number;
    unlinked: number;
    issues: number;
  };
  mediaSummary: {
    uniqueAssets: number;
    occurrences: number;
    blockedAssets: number;
    captionsCount: number;
    altTextCount: number;
  };
  formattingSummary: {
    smallCapsRuns: number;
    allCapsRuns: number;
    superscriptRuns: number;
    subscriptRuns: number;
    coloredRuns: number;
    highlightedRuns: number;
    rtlRuns: number;
    complexScriptRuns: number;
    headerRowsCount: number;
  };
  blocks: ReconciledBlockEntry[];
  reconciliationDigest: string;
}

export interface CompiledParagraphLike {
  text: string;
  characterRuns?: readonly { text: string; characterStyleId?: string }[];
}

export interface ReconcileDocxInput {
  sourceSha256: string;
  article: StructuredArticle;
  compilation: DocxFidelityCompilationResult;
  coverage: CoverageReport;
  compiledParagraphs?: readonly CompiledParagraphLike[];
}

const COMBINING_MARK_START = /^\p{M}/u;

function sha256(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function isLowSurrogateAt(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const prev = text.charCodeAt(index - 1);
  const curr = text.charCodeAt(index);
  return prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff;
}

function isSingleRunBoundarySafe(blockText: string, run: DocxFidelityRun, expectedUtf16: number): boolean {
  if (run.startUtf16 !== expectedUtf16 || run.endUtf16 !== expectedUtf16 + run.text.length) return false;
  return !isLowSurrogateAt(blockText, run.startUtf16) && !isLowSurrogateAt(blockText, run.endUtf16);
}

function areNoteAnchorsSurrogateSafe(block: DocxFidelityParagraphBlock): boolean {
  return block.noteReferences.every(
    (ref) => ref.anchorUtf16 >= 0 && ref.anchorUtf16 <= block.text.length && !isLowSurrogateAt(block.text, ref.anchorUtf16),
  );
}

function checkRunBoundarySafety(block: DocxFidelityParagraphBlock): {
  surrogatePairSafe: boolean;
  combiningMarkBoundarySafe: boolean;
} {
  if (block.runs.length === 0) {
    return {
      surrogatePairSafe: areNoteAnchorsSurrogateSafe(block),
      combiningMarkBoundarySafe: true,
    };
  }
  let utf16 = 0;
  let surrogatePairSafe = true;
  let combiningMarkBoundarySafe = true;
  for (const run of block.runs) {
    if (!isSingleRunBoundarySafe(block.text, run, utf16)) surrogatePairSafe = false;
    if (run.startUtf16 > 0 && COMBINING_MARK_START.test(run.text)) combiningMarkBoundarySafe = false;
    utf16 = run.endUtf16;
  }
  if (utf16 !== block.text.length || !areNoteAnchorsSurrogateSafe(block)) surrogatePairSafe = false;
  return { surrogatePairSafe, combiningMarkBoundarySafe };
}

const EXACT_CONSTRUCT_CATEGORY: Readonly<Record<string, ReconciliationReviewCategory>> = {
  'w:rtl': 'direction', 'w:bidi': 'direction', 'w:cs': 'complexScript', 'w:bCs': 'complexScript',
  'w:iCs': 'complexScript', 'w:sectPr': 'sectionLayout', 'w:numPr': 'lists', 'w:txbxContent': 'textBoxes',
  'w:pPrChange': 'revisions', 'w:rPrChange': 'revisions',
  'w:oMath': 'equations', 'w:oMathPara': 'equations', oMath: 'equations', oMathPara: 'equations',
  'mc:AlternateContent': 'alternateContent', AlternateContent: 'alternateContent',
  hyperlink: 'links', 'hyperlink-not-representable-in-native-placement': 'links',
  'embedded-image-reference': 'images', 'footnote-reference': 'notes', 'endnote-reference': 'notes',
  'tracked-insertion': 'revisions', 'tracked-deletion': 'revisions',
  'table-layout-requires-review': 'tables', 'unmodeled-package-part': 'otherParts',
  'simple-field-instruction': 'fields', 'simple-field-instruction-missing': 'fields',
  'complex-field-instruction': 'fields', 'rendered-page-break-hint': 'spacing',
};

const PREFIX_CONSTRUCT_RULES: ReadonlyArray<{ prefix: string; category: ReconciliationReviewCategory }> = [
  { prefix: 'layout-break:', category: 'spacing' },
  { prefix: 'character-style', category: 'styles' },
  { prefix: 'paragraph-property:', category: 'styles' },
  { prefix: 'run-property:', category: 'styles' },
  { prefix: 'run-formatting-explicit-off-toggle:', category: 'styles' },
  { prefix: 'hyperlink', category: 'links' },
  { prefix: 'media', category: 'images' },
  { prefix: 'missing-footnote', category: 'notes' },
  { prefix: 'missing-endnote', category: 'notes' },
  { prefix: 'note', category: 'notes' },
  { prefix: 'table', category: 'tables' },
  { prefix: 'merged-or-spanned-table-cell', category: 'tables' },
  { prefix: 'tracked', category: 'revisions' },
];

function classifyConstructCategory(construct: string): ReconciliationReviewCategory {
  if (EXACT_CONSTRUCT_CATEGORY[construct]) return EXACT_CONSTRUCT_CATEGORY[construct];
  const colonIdx = construct.indexOf(':');
  if (colonIdx !== -1) {
    const afterPrefix = construct.slice(colonIdx + 1);
    if (EXACT_CONSTRUCT_CATEGORY[afterPrefix]) return EXACT_CONSTRUCT_CATEGORY[afterPrefix];
  }
  const tail = construct.split(':').at(-1) ?? construct;
  if (EXACT_CONSTRUCT_CATEGORY[tail]) return EXACT_CONSTRUCT_CATEGORY[tail];
  if (construct.includes('bookmark')) return 'bookmarks';
  if (construct.includes('image')) return 'images';
  const matched = PREFIX_CONSTRUCT_RULES.find((rule) => construct.startsWith(rule.prefix));
  return matched ? matched.category : 'structure';
}

const COVERAGE_KIND_TO_CATEGORY: Readonly<Record<string, ReconciliationReviewCategory>> = {
  comment: 'comments', comment_anchor: 'comments', comment_range: 'comments',
  text_box: 'textBoxes', equation: 'equations', equation_paragraph: 'equations',
  numbering: 'lists', inherited_numbering: 'lists', table: 'tables', drawing: 'images',
  hyperlink: 'links', footnote: 'notes', endnote: 'notes', note_definition: 'notes',
  field: 'fields', field_boundary: 'fields', field_instruction: 'fields',
  alternate_content: 'alternateContent', layout_break: 'sectionLayout',
  insertion: 'revisions', deletion: 'revisions', tracked_move: 'revisions',
  tracked_format: 'revisions', deleted_text: 'revisions', deleted_field: 'revisions',
  source_text_mismatch: 'alignment', source_block_count: 'alignment',
};

function addPartCategories(block: DocxFidelityBlock, categories: Set<ReconciliationReviewCategory>): void {
  if (block.sourcePart === 'word/document.xml') return;
  if (/^word\/header\d*\.xml$/i.test(block.sourcePart)) categories.add('headers');
  else if (/^word\/footer\d*\.xml$/i.test(block.sourcePart)) categories.add('footers');
  else if (/^word\/comments\.xml$/i.test(block.sourcePart)) categories.add('comments');
  else categories.add('otherParts');
}

const PARAGRAPH_FEATURE_CHECKS: ReadonlyArray<{
  category: ReconciliationReviewCategory;
  matches: (block: DocxFidelityParagraphBlock) => boolean;
}> = [
  { category: 'notes', matches: (b) => b.noteReferences.length > 0 },
  { category: 'images', matches: (b) => b.media.length > 0 },
  { category: 'links', matches: (b) => b.hyperlinks.length > 0 },
  { category: 'fields', matches: (b) => b.fieldReferences.length > 0 },
  { category: 'revisions', matches: (b) => b.revisions.length > 0 },
  { category: 'styles', matches: (b) => b.runs.some((r) => r.formatting.characterStyle !== null) },
  { category: 'direction', matches: (b) => b.runs.some((r) => r.formattingHints?.rtl) },
  { category: 'complexScript', matches: (b) => b.runs.some((r) => r.formattingHints?.complexScript) },
];

function addParagraphFeatureCategories(
  block: DocxFidelityParagraphBlock,
  categories: Set<ReconciliationReviewCategory>,
): void {
  for (const check of PARAGRAPH_FEATURE_CHECKS) {
    if (check.matches(block)) categories.add(check.category);
  }
}

function collectBlockReviewCategories(
  block: DocxFidelityBlock,
  isSpacer: boolean,
  coverageFindingsAtPos: readonly CoverageReport['findings'][number][],
): ReconciliationReviewCategory[] {
  const categories = new Set<ReconciliationReviewCategory>();
  addPartCategories(block, categories);
  if (isSpacer) categories.add('spacing');
  for (const construct of block.unsupportedConstructs) categories.add(classifyConstructCategory(construct));
  if (block.kind === 'table') categories.add('tables');
  if (block.kind === 'unsupported') categories.add('unsupported');
  if (block.kind === 'paragraph') addParagraphFeatureCategories(block, categories);
  for (const finding of coverageFindingsAtPos) {
    const mapped = COVERAGE_KIND_TO_CATEGORY[finding.kind];
    if (mapped) categories.add(mapped);
  }
  return [...categories].sort();
}

function checkCompiledParagraphMatch(
  block: DocxFidelityBlock,
  compiledParagraph: CompiledParagraphLike | undefined,
): boolean {
  if (!compiledParagraph) return false;
  if (compiledParagraph.text !== block.text && !matchesTableSegmentText(block, compiledParagraph.text)) {
    return false;
  }
  if (!compiledParagraph.characterRuns) return true;
  return compiledParagraph.characterRuns.map((r) => r.text).join('') === block.text;
}

function accumulateRunFormattingSummary(
  runs: readonly DocxFidelityRun[],
  summary: ManuscriptReconciliationReport['formattingSummary'],
): void {
  for (const run of runs) {
    const h = run.formattingHints;
    if (!h) continue;
    if (h.smallCaps) summary.smallCapsRuns++;
    if (h.allCaps) summary.allCapsRuns++;
    if (h.vertAlign === 'superscript') summary.superscriptRuns++;
    if (h.vertAlign === 'subscript') summary.subscriptRuns++;
    if (h.color) summary.coloredRuns++;
    if (h.highlight) summary.highlightedRuns++;
    if (h.rtl) summary.rtlRuns++;
    if (h.complexScript) summary.complexScriptRuns++;
  }
}

function indexCoverageByPosition(coverage: CoverageReport): Map<number, CoverageReport['findings']> {
  const byPos = new Map<number, CoverageReport['findings']>();
  for (const finding of coverage.findings) {
    for (const pos of finding.positions) {
      const list = byPos.get(pos) ?? [];
      list.push(finding);
      byPos.set(pos, list);
    }
  }
  return byPos;
}

function formatPreparedTableCell(cell: DocxFidelityTableBlock['table']['rows'][number]['cells'][number]): string {
  if (!cell.contents.length) return cell.text.replace(/\r\n/g, '\n');
  let pIdx = 0;
  let tIdx = 0;
  return cell.contents
    .map((item) => {
      if (item.kind === 'paragraph') {
        return (cell.paragraphs?.[pIdx++]?.text ?? '').replace(/\r\n/g, '\n');
      }
      const nested = cell.nestedTables[tIdx++];
      return nested ? formatPreparedTableAsSegmentText(nested) : '';
    })
    .join(' / ');
}

function formatPreparedTableAsSegmentText(table: DocxFidelityTableBlock['table']): string {
  return table.rows
    .map((row) => row.cells.map(formatPreparedTableCell).join(' | '))
    .join('\n');
}

function isAllowedEmptyObjectLabel(
  block: DocxFidelityBlock,
  segment: StructuredArticle['segments'][number],
): boolean {
  if (block.kind === 'paragraph' && block.media.length > 0 && segment.text === embeddedObjectLabel) {
    return true;
  }
  const tag = segment.styleName;
  return Boolean(
    segment.role === 'unsupported' &&
    segment.preservationStatus === 'unsupported' &&
    tag &&
    segment.text === unsupportedBlockLabel(tag),
  );
}

function matchesTableSegmentText(
  block: DocxFidelityBlock,
  segmentText: string,
): boolean {
  if (block.kind !== 'table') return false;
  const formatted = formatPreparedTableAsSegmentText(block.table) || '[Boş Tablo]';
  return formatted === segmentText;
}

function matchesSegmentOrLabel(params: {
  block: DocxFidelityBlock;
  isBodyDoc: boolean;
  isSpacer: boolean;
  blockText: string;
  segment: StructuredArticle['segments'][number] | undefined;
}): boolean {
  const { block, isBodyDoc, isSpacer, blockText, segment } = params;
  if (!isBodyDoc || isSpacer) return true;
  if (!segment) return false;
  if (segment.text === blockText) return true;
  if (matchesTableSegmentText(block, segment.text)) return true;
  return blockText === '' && isAllowedEmptyObjectLabel(block, segment);
}

function resolveBlockReconciliationStatus(params: {
  block: DocxFidelityBlock;
  categories: readonly ReconciliationReviewCategory[];
  boundarySafe: boolean;
  segmentMatched: boolean;
  compiledChecked: boolean;
  compiledOutputMatched: boolean;
}): ReconciledBlockEntry['reconciliationStatus'] {
  const { block, categories, boundarySafe, segmentMatched, compiledChecked, compiledOutputMatched } = params;
  const unexplainedUnsupported = block.classification === 'unsupported' && block.unsupportedConstructs.length === 0;
  if (!boundarySafe || unexplainedUnsupported || !segmentMatched || (compiledChecked && !compiledOutputMatched)) {
    return 'unexplained';
  }
  return categories.length > 0 ? 'held-with-review-reason' : 'reconciled-in-output';
}

interface BlockAccumulator {
  docUtf16Cursor: number;
  docCodePointCursor: number;
  segmentCursor: number;
  compiledCursor: number;
  surrogatePairSafe: boolean;
  combiningMarkBoundarySafe: boolean;
  formattingSummary: ManuscriptReconciliationReport['formattingSummary'];
  blocks: ReconciledBlockEntry[];
}

interface ReconcileIterationContext {
  bodySegments: readonly StructuredArticle['segments'][number][];
  compiledParagraphs?: readonly CompiledParagraphLike[];
  coverageByPos: ReadonlyMap<number, CoverageReport['findings']>;
}

function consumeAlignedPair(
  isBodyDoc: boolean,
  isSpacer: boolean,
  state: BlockAccumulator,
  ctx: ReconcileIterationContext,
) {
  if (!isBodyDoc || isSpacer) {
    return { segment: undefined, compiled: undefined, compiledChecked: false };
  }
  const segment = ctx.bodySegments[state.segmentCursor++];
  const compiledChecked = Boolean(ctx.compiledParagraphs);
  const compiled = ctx.compiledParagraphs ? ctx.compiledParagraphs[state.compiledCursor++] : undefined;
  return { segment, compiled, compiledChecked };
}

function updateBlockFormattingAndSafety(
  block: DocxFidelityBlock,
  state: BlockAccumulator,
): { surrogatePairSafe: boolean; combiningMarkBoundarySafe: boolean } {
  if (block.kind === 'table') {
    state.formattingSummary.headerRowsCount += block.table.headerRowIndices?.length ?? 0;
    return { surrogatePairSafe: true, combiningMarkBoundarySafe: true };
  }
  if (block.kind !== 'paragraph') {
    return { surrogatePairSafe: true, combiningMarkBoundarySafe: true };
  }
  accumulateRunFormattingSummary(block.runs, state.formattingSummary);
  const boundary = checkRunBoundarySafety(block);
  if (!boundary.surrogatePairSafe) state.surrogatePairSafe = false;
  if (!boundary.combiningMarkBoundarySafe) state.combiningMarkBoundarySafe = false;
  return boundary;
}

function buildReconciledBlockEntry(params: {
  block: DocxFidelityBlock;
  segment: StructuredArticle['segments'][number] | undefined;
  state: BlockAccumulator;
  boundary: { surrogatePairSafe: boolean; combiningMarkBoundarySafe: boolean };
  compiledOutputMatched: boolean;
  status: ReconciledBlockEntry['reconciliationStatus'];
  categories: readonly ReconciliationReviewCategory[];
}): ReconciledBlockEntry {
  const { block, segment, state, boundary, compiledOutputMatched, status, categories } = params;
  const utf16Length = block.text.length;
  const codePointCount = Array.from(block.text).length;
  const nfcText = block.text.normalize('NFC');
  return {
    blockId: block.id,
    sourceBlockId: segment?.sourceBlockId ?? null,
    sourceOrder: block.sourceOrder,
    sourcePart: block.sourcePart,
    kind: block.kind,
    startOffset: state.docUtf16Cursor,
    endOffset: state.docUtf16Cursor + utf16Length,
    startCodePoint: state.docCodePointCursor,
    endCodePoint: state.docCodePointCursor + codePointCount,
    utf16Length,
    codePointCount,
    exactTextSha256: sha256(block.text),
    nfcTextSha256: sha256(nfcText),
    nfcEquivalent: nfcText === block.text,
    surrogatePairSafe: boundary.surrogatePairSafe,
    combiningMarkBoundarySafe: boundary.combiningMarkBoundarySafe,
    compiledOutputMatched,
    reconciliationStatus: status,
    reviewCategories: [...categories].sort(),
  };
}

function processReconciledBlock(
  block: DocxFidelityBlock,
  idx: number,
  state: BlockAccumulator,
  ctx: ReconcileIterationContext,
): void {
  const isSpacer = isMetadataOnlySpacerBlock(block);
  const isBodyDoc = block.sourcePart === 'word/document.xml';
  const { segment, compiled, compiledChecked } = consumeAlignedPair(isBodyDoc, isSpacer, state, ctx);
  const boundary = updateBlockFormattingAndSafety(block, state);
  const categories = collectBlockReviewCategories(block, isSpacer, ctx.coverageByPos.get(idx + 1) ?? []);
  const segmentMatched = matchesSegmentOrLabel({ block, isBodyDoc, isSpacer, blockText: block.text, segment });
  const compiledOutputMatched = compiledChecked ? checkCompiledParagraphMatch(block, compiled) : false;

  const status = resolveBlockReconciliationStatus({
    block,
    categories,
    boundarySafe: boundary.surrogatePairSafe && boundary.combiningMarkBoundarySafe,
    segmentMatched,
    compiledChecked,
    compiledOutputMatched,
  });
  if (status === 'unexplained' && !categories.includes('alignment')) categories.push('alignment');

  const entry = buildReconciledBlockEntry({
    block, segment, state, boundary, compiledOutputMatched, status, categories,
  });
  state.blocks.push(entry);
  state.docUtf16Cursor += entry.utf16Length;
  state.docCodePointCursor += entry.codePointCount;
}

export function reconcileDocxCompilation(input: ReconcileDocxInput): ManuscriptReconciliationReport {
  const { sourceSha256, article, compilation, coverage, compiledParagraphs } = input;
  const { ir, lossReport } = compilation;
  const bodySegments = article.segments.filter((s) => s.role !== 'footnote' && s.role !== 'endnote');
  const coverageByPos = indexCoverageByPosition(coverage);

  const state: BlockAccumulator = {
    docUtf16Cursor: 0,
    docCodePointCursor: 0,
    segmentCursor: 0,
    compiledCursor: 0,
    surrogatePairSafe: true,
    combiningMarkBoundarySafe: true,
    formattingSummary: {
      smallCapsRuns: 0, allCapsRuns: 0, superscriptRuns: 0, subscriptRuns: 0,
      coloredRuns: 0, highlightedRuns: 0, rtlRuns: 0, complexScriptRuns: 0, headerRowsCount: 0,
    },
    blocks: [],
  };

  for (let idx = 0; idx < ir.blocks.length; idx++) {
    processReconciledBlock(ir.blocks[idx]!, idx, state, { bodySegments, compiledParagraphs, coverageByPos });
  }

  const allCategories = [...new Set(state.blocks.flatMap((b) => b.reviewCategories))].sort();
  const bodyBlocks = ir.blocks.filter((b) => b.sourcePart === 'word/document.xml');
  const bodyBlocksText = bodyBlocks.map((b) => b.text).join('\n');
  const reconciledBlockCount = state.blocks.filter((b) => b.reconciliationStatus === 'reconciled-in-output').length;
  const heldBlockCount = state.blocks.filter((b) => b.reconciliationStatus === 'held-with-review-reason').length;
  const unexplainedBlockCount = state.blocks.filter((b) => b.reconciliationStatus === 'unexplained').length +
    (state.segmentCursor !== bodySegments.length ? 1 : 0);

  const corePayload = {
    format: 'folioweave-docx-reconciliation' as const,
    version: 1 as const,
    sourceSha256,
    sourceBlockCount: ir.blocks.length,
    bodyBlockCount: bodyBlocks.length,
    reconciledBlockCount,
    heldBlockCount,
    unexplainedBlockCount,
    totalUtf16Chars: state.docUtf16Cursor,
    totalCodePoints: state.docCodePointCursor,
    exactTextSha256: sha256(bodyBlocksText),
    nfcTextSha256: sha256(bodyBlocksText.normalize('NFC')),
    surrogatePairSafe: state.surrogatePairSafe,
    combiningMarkBoundarySafe: state.combiningMarkBoundarySafe,
    blockDelivery: unexplainedBlockCount > 0 || heldBlockCount > 0 || coverage.requiresReview || lossReport.overallDisposition !== 'supported',
    reviewCategories: allCategories,
    notesSummary: {
      footnotes: ir.accounting.footnoteCount,
      endnotes: ir.accounting.endnoteCount,
      references: ir.notes.references.length,
      unlinked: ir.notes.unlinkedNotes.length,
      issues: ir.notes.issues.length,
    },
    mediaSummary: {
      uniqueAssets: ir.mediaLibrary.assets.length,
      occurrences: ir.mediaLibrary.accounting.occurrences,
      blockedAssets: ir.mediaLibrary.accounting.blockedAssets,
      captionsCount: ir.mediaLibrary.accounting.captionCandidates,
      altTextCount: ir.mediaLibrary.assets.filter((a) => Boolean(a.altText || a.objectTitle)).length,
    },
    formattingSummary: state.formattingSummary,
    blocks: state.blocks,
  };

  return {
    ...corePayload,
    reconciliationDigest: sha256(JSON.stringify(corePayload)),
  };
}

export function projectAgentSafeReconciliationSummary(report: ManuscriptReconciliationReport) {
  return {
    format: report.format,
    version: report.version,
    sourceSha256: report.sourceSha256,
    sourceBlockCount: report.sourceBlockCount,
    bodyBlockCount: report.bodyBlockCount,
    reconciledBlockCount: report.reconciledBlockCount,
    heldBlockCount: report.heldBlockCount,
    unexplainedBlockCount: report.unexplainedBlockCount,
    totalUtf16Chars: report.totalUtf16Chars,
    totalCodePoints: report.totalCodePoints,
    exactTextSha256: report.exactTextSha256,
    nfcTextSha256: report.nfcTextSha256,
    surrogatePairSafe: report.surrogatePairSafe,
    combiningMarkBoundarySafe: report.combiningMarkBoundarySafe,
    blockDelivery: report.blockDelivery,
    reviewCategories: report.reviewCategories,
    notesSummary: report.notesSummary,
    mediaSummary: report.mediaSummary,
    formattingSummary: report.formattingSummary,
    reconciliationDigest: report.reconciliationDigest,
  };
}
