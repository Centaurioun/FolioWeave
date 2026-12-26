import type { EditorialFlowBlock, EditorialFlowBlockRole } from '../../story-flow/src/index.ts';
import type { ContentLedgerBlock } from './content-ledger.ts';

export interface ParagraphContentPresence {
  text: string;
  revisionCount: number;
  hasMedia: boolean;
  hasMath?: boolean;
  hasNoteReferences: boolean;
  unsupportedConstructCount: number;
}

export interface ProjectedDocxBlock {
  /** Canonical ingest segment identifier (`block-1`, `block-2`, ...) shared with `parseDocxBuffer`. */
  segmentBlockId: string;
  /** Raw ledger block identifier (`docx:block:...`) preserved for overflow-layout provenance hashes. */
  ledgerBlockId: string;
  /** Raw 0-based source order in `DocxContentLedger.blocks`. */
  ledgerSourceOrder: number;
  /** Contiguous 0-based projected order index matching `StructuredArticle.segments[i].orderIndex`. */
  orderIndex: number;
  role: EditorialFlowBlockRole;
  headingLevel: number | null;
  text: string;
  styleName: string | null;
  /** Pure `EditorialFlowBlock` for `solveOverflowLayout` with exact schema fields. */
  flowBlock: EditorialFlowBlock;
}

export interface DocxLedgerProjectionResult {
  blocks: ProjectedDocxBlock[];
  flowBlocks: EditorialFlowBlock[];
  omittedEmptyParagraphCount: number;
}

/**
 * Shared empty-paragraph filter predicate used by both `parseDocxBuffer`
 * and `DocxContentLedger` projection so ingest and overflow agree on which
 * `w:p` elements participate in layout binding.
 */
export function hasParagraphContent(input: ParagraphContentPresence): boolean {
  return (
    input.text.length > 0 ||
    input.revisionCount > 0 ||
    input.hasMedia ||
    Boolean(input.hasMath) ||
    input.hasNoteReferences ||
    input.unsupportedConstructCount > 0
  );
}

/**
 * Returns `true` if a raw `ContentLedgerBlock` carries content and should not
 * be skipped as an empty spacer paragraph during layout projection.
 */
export function hasLedgerBlockContent(block: ContentLedgerBlock): boolean {
  if (block.kind !== 'paragraph') {
    return true;
  }
  return hasParagraphContent({
    text: block.text,
    revisionCount: block.revisions.length,
    hasMedia: block.media.length > 0,
    hasNoteReferences: block.noteReferences.length > 0,
    unsupportedConstructCount: block.unsupportedConstructs.length,
  });
}

/**
 * Formats the deterministic 1-based segment block identifier (`block-1`, `block-2`, ...).
 */
export function formatDocxSourceBlockId(projectedIndex: number): string {
  return `block-${projectedIndex + 1}`;
}

function normalizeDocxStyle(value: string | null | undefined): { ascii: string; compact: string } {
  const ascii = (value ?? '')
    .trim()
    .replace(/[\u0130\u0131I]/g, 'i')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ');
  return { ascii, compact: ascii.replace(/\s+/g, '') };
}

/**
 * Deterministic, locale-independent role and heading inference shared by
 * `parseDocxBuffer` and `composeOverflowSafeV1`.
 */
export function inferDocxParagraphRoleAndHeading(
  styleVal: string | null,
  text: string,
  nonEmptyParagraphIndex: number
): { role: EditorialFlowBlockRole; headingLevel: number | null } {
  const { ascii, compact } = normalizeDocxStyle(styleVal);
  const trimmedForHeuristic = text.trim();
  if (compact === 'title' || compact === 'baslik' || compact === 'anabaslik' || compact === 'headline') {
    return { role: 'headline', headingLevel: 1 };
  }
  if (compact === 'subtitle' || compact === 'altbaslik' || compact === 'deck' || compact === 'dek') {
    return { role: 'subtitle', headingLevel: 2 };
  }
  if (compact.includes('byline') || compact.includes('author') || compact.includes('yazar') || compact.includes('imza')) {
    return { role: 'byline', headingLevel: null };
  }
  if (compact.includes('quote') || compact.includes('alinti') || compact.includes('pullquote')) {
    return { role: 'pullQuote', headingLevel: null };
  }
  if (compact.includes('caption') || compact.includes('resimalti') || compact.includes('altyazi') || compact.includes('figure')) {
    return { role: 'caption', headingLevel: null };
  }
  if (compact.includes('lead') || compact.includes('spot')) {
    return { role: 'lead', headingLevel: null };
  }
  if (compact === 'arabaslik') {
    return { role: 'heading', headingLevel: 2 };
  }
  const headingMatch = ascii.match(/heading\s*([1-6])/i) || ascii.match(/^h([1-6])$/i);
  if (headingMatch) {
    const level = Number(headingMatch[1]);
    if (level === 1 && nonEmptyParagraphIndex === 0) {
      return { role: 'headline', headingLevel: 1 };
    }
    return { role: 'heading', headingLevel: level };
  }

  if (
    nonEmptyParagraphIndex === 0 &&
    trimmedForHeuristic.length > 0 &&
    trimmedForHeuristic.length <= 160
  ) {
    return { role: 'headline', headingLevel: 1 };
  }
  if (
    nonEmptyParagraphIndex === 1 &&
    trimmedForHeuristic.length > 0 &&
    trimmedForHeuristic.length <= 90 &&
    (/^(söyleşi|röportaj|yazı|metin|fotoğraf|hazırlayan|by)\s*[:—-]/i.test(trimmedForHeuristic) ||
      trimmedForHeuristic.split(/\s+/).length <= 6)
  ) {
    return { role: 'byline', headingLevel: null };
  }

  return { role: 'body', headingLevel: null };
}

/**
 * Deterministically projects raw `DocxContentLedger.blocks` into layout flow
 * blocks using the exact empty-paragraph filter and role/heading inference
 * rules used by `parseDocxBuffer`.
 */
export function projectDocxLedgerParagraphs(
  ledgerBlocks: readonly ContentLedgerBlock[]
): DocxLedgerProjectionResult {
  const blocks: ProjectedDocxBlock[] = [];
  const flowBlocks: EditorialFlowBlock[] = [];
  let omittedEmptyParagraphCount = 0;
  let nonEmptyParagraphIndex = 0;

  for (const block of ledgerBlocks) {
    if (!hasLedgerBlockContent(block)) {
      omittedEmptyParagraphCount++;
      continue;
    }

    const orderIndex = blocks.length;
    const segmentBlockId = formatDocxSourceBlockId(orderIndex);

    let role: EditorialFlowBlockRole;
    let headingLevel: number | null;

    if (block.kind !== 'paragraph' || block.classification === 'unsupported') {
      role = 'unsupported';
      headingLevel = null;
    } else {
      const inferred = inferDocxParagraphRoleAndHeading(
        block.styleName,
        block.text,
        nonEmptyParagraphIndex
      );
      role = inferred.role;
      headingLevel = inferred.headingLevel;
      if (block.text.trim().length > 0) {
        nonEmptyParagraphIndex++;
      }
    }

    const flowBlock: EditorialFlowBlock = {
      sourceBlockId: block.id,
      orderIndex,
      role,
      text: block.text,
      styleName: block.styleName ?? null,
      headingLevel,
    };

    blocks.push({
      segmentBlockId,
      ledgerBlockId: block.id,
      ledgerSourceOrder: block.sourceOrder,
      orderIndex,
      role,
      headingLevel,
      text: block.text,
      styleName: block.styleName ?? null,
      flowBlock,
    });
    flowBlocks.push(flowBlock);
  }

  return {
    blocks,
    flowBlocks,
    omittedEmptyParagraphCount,
  };
}
