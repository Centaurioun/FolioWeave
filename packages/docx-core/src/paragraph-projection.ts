import { collapseStyleName, normalizeStyleName } from '../../contracts/src/index.ts';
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

export interface LedgerProjectionOptions {
  ignoreUnsupportedConstruct?: (construct: string) => boolean;
}

/**
 * Returns `true` if a raw `ContentLedgerBlock` carries content and should not
 * be skipped as an empty spacer paragraph during layout projection.
 */
export function hasLedgerBlockContent(
  block: ContentLedgerBlock,
  options?: LedgerProjectionOptions,
): boolean {
  if (block.kind !== 'paragraph') {
    return true;
  }
  const ignore = options?.ignoreUnsupportedConstruct;
  const effectiveUnsupportedCount = ignore
    ? block.unsupportedConstructs.filter((construct) => !ignore(construct)).length
    : block.unsupportedConstructs.length;
  return hasParagraphContent({
    text: block.text,
    revisionCount: block.revisions.length,
    hasMedia: block.media.length > 0,
    hasNoteReferences: block.noteReferences.length > 0,
    unsupportedConstructCount: effectiveUnsupportedCount,
  });
}

/**
 * Formats the deterministic 1-based segment block identifier (`block-1`, `block-2`, ...).
 */
export function formatDocxSourceBlockId(projectedIndex: number): string {
  return `block-${projectedIndex + 1}`;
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
  const s = normalizeStyleName(styleVal);
  const collapsed = collapseStyleName(styleVal);
  const trimmedForHeuristic = text.trim();
  if (s === 'title' || s === 'baslik' || collapsed === 'anabaslik' || s === 'headline') {
    return { role: 'headline', headingLevel: 1 };
  }
  if (s === 'subtitle' || collapsed === 'altbaslik' || s === 'deck' || s === 'dek') {
    return { role: 'subtitle', headingLevel: 2 };
  }
  if (collapsed === 'arabaslik') {
    return { role: 'heading', headingLevel: 2 };
  }
  if (s.includes('byline') || s.includes('author') || s.includes('yazar') || s.includes('imza')) {
    return { role: 'byline', headingLevel: null };
  }
  if (s.includes('quote') || s.includes('alinti') || collapsed.includes('pullquote')) {
    return { role: 'pullQuote', headingLevel: null };
  }
  if (
    s.includes('caption') ||
    collapsed.includes('resimalti') ||
    collapsed.includes('altyazi') ||
    collapsed.includes('fotografalti') ||
    s.includes('figure')
  ) {
    return { role: 'caption', headingLevel: null };
  }
  if (s.includes('lead') || s.includes('spot')) {
    return { role: 'lead', headingLevel: null };
  }
  const headingMatch = s.match(/heading\s*([1-6])/) || s.match(/^h([1-6])$/);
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
  ledgerBlocks: readonly ContentLedgerBlock[],
  options?: LedgerProjectionOptions,
): DocxLedgerProjectionResult {
  const blocks: ProjectedDocxBlock[] = [];
  const flowBlocks: EditorialFlowBlock[] = [];
  let omittedEmptyParagraphCount = 0;
  let nonEmptyParagraphIndex = 0;

  for (const block of ledgerBlocks) {
    if (!hasLedgerBlockContent(block, options)) {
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
