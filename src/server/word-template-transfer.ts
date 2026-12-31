import { createHash } from 'node:crypto';
import type { StructuredArticle } from '../../packages/contracts/src/index.ts';
import {
  isMetadataOnlySpacerBlock,
  prepareCharacterRunMapping,
} from '../../packages/docx-core/src/index.ts';
import type {
  DocxFidelityBlock,
  DocxFidelityCompilationResult,
  DocxFidelityIR,
  DocxFidelityParagraphBlock,
  DocxLossFinding,
} from '../../packages/docx-core/src/compiler/ir-types.ts';
import { inspectTransferXml, refuseTransfer } from './neon106/word-transfer-xml.ts';

export interface WordTransfer {
  sourceSha256: string;
  lossReportDigest: string;
  reviewDigest: string;
  properties: string[];
  blankPositions: number[];
  spacerStyleId: string | null;
}
export type WordTransferSet = ReadonlyMap<string, WordTransfer>;

export class TransferReviewRequired extends Error {
  readonly reason:
    | 'section_layout'
    | 'text_direction'
    | 'word_structure'
    | 'complex_script_format'
    | 'bookmark'
    | 'property'
    | 'loss_accounting'
    | 'paragraph_identity';

  constructor(
    reason:
      | 'section_layout'
      | 'text_direction'
      | 'word_structure'
      | 'complex_script_format'
      | 'bookmark'
      | 'property'
      | 'loss_accounting'
      | 'paragraph_identity',
  ) {
    super('WORD_TEMPLATE_TRANSFER_REQUIRES_MANUAL_REVIEW');
    this.reason = reason;
  }
}

interface TransferEligibilityInput {
  article: StructuredArticle;
  compilation: DocxFidelityCompilationResult;
  sourceSha256: string;
}

interface BlankParagraphCheck {
  block: DocxFidelityParagraphBlock;
  spacerStyleId: string | null;
  previewOnly: boolean;
}

function hasMatchingSourceDigests(input: TransferEligibilityInput): boolean {
  const { article, compilation, sourceSha256 } = input;
  return (
    article.sourceSha256 === sourceSha256 &&
    compilation.ir.fingerprints.sourceBytesSha256 === sourceSha256 &&
    compilation.lossReport.sourceSha256 === sourceSha256
  );
}

function hasUnsupportedIrStructures(ir: DocxFidelityIR): boolean {
  return (
    Boolean(ir.accounting.unsupportedBlocks) ||
    ir.notes.references.length > 0 ||
    ir.notes.definitions.length > 0 ||
    ir.mediaLibrary.assets.length > 0
  );
}

function hasInvalidArticleSegment(segments: StructuredArticle['segments']): boolean {
  return segments.some((s) => !s.text.length || s.preservationStatus === 'unsupported');
}

function assertCompilationEligibleForTransfer(input: TransferEligibilityInput): void {
  const { article, compilation } = input;
  if (!hasMatchingSourceDigests(input)) refuseTransfer();
  if (compilation.lossReport.overallDisposition === 'unsupported') refuseTransfer();
  if (hasUnsupportedIrStructures(compilation.ir)) refuseTransfer();
  if (!article.segments.length || hasInvalidArticleSegment(article.segments)) refuseTransfer();
}

function hasParagraphAnnotations(block: DocxFidelityParagraphBlock): boolean {
  return (
    block.fieldReferences.length > 0 ||
    block.hyperlinks.length > 0 ||
    block.noteReferences.length > 0 ||
    block.media.length > 0 ||
    block.revisions.length > 0
  );
}

function isSimpleParagraphBlock(
  block: DocxFidelityBlock,
  expectedText: string,
): block is DocxFidelityParagraphBlock {
  if (block.kind !== 'paragraph') return false;
  if (block.text !== expectedText || block.classification === 'unsupported') return false;
  return !hasParagraphAnnotations(block) && !block.runs.some((r) => r.revision != null);
}

function assertBlankParagraphAllowed(check: BlankParagraphCheck): void {
  const { block, spacerStyleId, previewOnly } = check;
  if (block.runs.length > 0 || !isMetadataOnlySpacerBlock(block)) refuseTransfer();
  const canRepresentBlank = Boolean(spacerStyleId) || previewOnly;
  if (!canRepresentBlank) refuseTransfer();
}

function assertVisibleParagraphMatchesSegment(
  block: DocxFidelityParagraphBlock,
  segment: StructuredArticle['segments'][number] | undefined,
): void {
  if (!segment || segment.text !== block.text) {
    refuseTransfer('paragraph_identity');
  }
  const runText = block.runs.map((r) => r.text).join('');
  if (runText !== block.text) {
    refuseTransfer('paragraph_identity');
  }
  try {
    prepareCharacterRunMapping({
      id: block.id,
      text: block.text,
      runs: block.runs.map((r) => ({ ...r, hyperlinkTarget: null, revision: null })),
    });
  } catch {
    refuseTransfer('paragraph_identity');
  }
}

function verifyBlocksAndCollectBlanks(params: {
  blocks: DocxFidelityCompilationResult['ir']['blocks'];
  segments: StructuredArticle['segments'];
  paragraphs: string[];
  spacerStyleId: string | null;
  previewOnly: boolean;
}): number[] {
  const { blocks, segments, paragraphs, spacerStyleId, previewOnly } = params;
  if (blocks.length !== paragraphs.length) refuseTransfer('paragraph_identity');
  const blankPositions: number[] = [];
  let visible = 0;

  for (const [index, block] of blocks.entries()) {
    if (!isSimpleParagraphBlock(block, paragraphs[index])) refuseTransfer();
    if (!block.text.length) {
      assertBlankParagraphAllowed({ block, spacerStyleId, previewOnly });
      blankPositions.push(index + 1);
      continue;
    }
    assertVisibleParagraphMatchesSegment(block, segments[visible++]);
  }
  if (visible !== segments.length) refuseTransfer();
  return blankPositions;
}

function isPermittedLossFinding(finding: DocxLossFinding, allowed: ReadonlySet<string>): boolean {
  if (allowed.has(finding.construct)) return true;
  if (finding.construct.startsWith('character-style:')) return true;
  return finding.construct.startsWith('character-style-not-representable-in-native-placement:');
}

function assertLossFindingsAllowed(
  findings: DocxFidelityCompilationResult['lossReport']['findings'],
  allowed: ReadonlySet<string>,
): void {
  for (const finding of findings) {
    if (finding.disposition === 'supported') continue;
    if (finding.disposition !== 'review-required') refuseTransfer();
    if (!isPermittedLossFinding(finding, allowed)) refuseTransfer('loss_accounting');
  }
}

export async function reviewWordTransfer(
  article: StructuredArticle,
  bytes: Buffer,
  compilation: DocxFidelityCompilationResult,
  lossReportDigest: string,
  spacerStyleId: string | null,
  previewOnly = false,
): Promise<WordTransfer> {
  const sourceSha256 = createHash('sha256').update(bytes).digest('hex');
  assertCompilationEligibleForTransfer({ article, compilation, sourceSha256 });

  const { paragraphs, properties, allowed } = await inspectTransferXml(bytes);
  const blankPositions = verifyBlocksAndCollectBlanks({
    blocks: compilation.ir.blocks,
    segments: article.segments,
    paragraphs,
    spacerStyleId,
    previewOnly,
  });
  assertLossFindingsAllowed(compilation.lossReport.findings, allowed);

  const review = { sourceSha256, lossReportDigest, properties, blankPositions, spacerStyleId };
  return {
    ...review,
    reviewDigest: createHash('sha256').update(JSON.stringify(review)).digest('hex'),
  };
}
