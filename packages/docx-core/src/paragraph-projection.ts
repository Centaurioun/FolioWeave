import { z } from 'zod';
import { collapseStyleName, normalizeStyleName } from '../../contracts/src/index.ts';
import {
  EditorialFlowBlockSchema,
  type EditorialFlowBlock,
  type EditorialFlowBlockRole,
} from '../../story-flow/src/index.ts';
import type { ContentLedgerBlock } from './content-ledger.ts';

export const PROJECTED_OVERFLOW_BLOCKS_CONTRACT_VERSION = 'v1' as const;
export const PROJECTED_OVERFLOW_BLOCKS_POLICY = 'omit-empty-spacers' as const;

export const ProjectedDocxBlockSchema = z.object({
  segmentBlockId: z.string().min(1),
  ledgerBlockId: z.string().min(1),
  ledgerSourceOrder: z.number().int().min(0),
  orderIndex: z.number().int().min(0),
  role: EditorialFlowBlockSchema.shape.role,
  headingLevel: z.number().int().min(1).max(6).nullable(),
  text: z.string(),
  styleName: z.string().nullable(),
  flowBlock: EditorialFlowBlockSchema,
});

export const ProjectedOverflowBlocksContractSchema = z.object({
  projectionVersion: z.literal(PROJECTED_OVERFLOW_BLOCKS_CONTRACT_VERSION),
  policy: z.literal(PROJECTED_OVERFLOW_BLOCKS_POLICY),
  omittedEmptyParagraphCount: z.number().int().min(0),
  blocks: z.array(ProjectedDocxBlockSchema),
  flowBlocks: z.array(EditorialFlowBlockSchema),
  rawBlockCount: z.number().int().min(0),
});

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

export interface SpacerCandidateBlock {
  kind: string;
  text: string;
  runs?: readonly unknown[];
  revisions?: readonly unknown[];
  media?: readonly unknown[];
  noteReferences?: readonly unknown[];
  hyperlinks?: readonly unknown[];
  fieldReferences?: readonly unknown[];
  classification: string;
  unsupportedConstructs: readonly string[];
}

const METADATA_ONLY_CONSTRUCT_PREFIXES = [
  'paragraph-property:',
  'run-property:',
  'run-formatting-explicit-off-toggle:',
] as const;

const METADATA_ONLY_EXACT_CONSTRUCTS = new Set([
  'rendered-page-break-hint',
  'unhandled-word-element:w:proofErr',
  'unhandled-word-element:w:bookmarkStart',
  'unhandled-word-element:w:bookmarkEnd',
  'unhandled-word-element:w:pPr',
  'unhandled-word-element:w:rPr',
]);

/**
 * Returns `true` when an unsupported-construct marker on an empty paragraph
 * represents formatting/cursor/pagination metadata rather than dropped content.
 */
export function isMetadataOnlySpacerConstruct(construct: string): boolean {
  if (METADATA_ONLY_EXACT_CONSTRUCTS.has(construct)) return true;
  return METADATA_ONLY_CONSTRUCT_PREFIXES.some((prefix) => construct.startsWith(prefix));
}

/**
 * Returns `true` when a compiled/IR paragraph carries no authored text, runs,
 * revisions, media, notes, links, or fields, and any recorded constructs are
 * strictly paragraph/run/cursor metadata (preserving spacer placement review).
 */
export function isMetadataOnlySpacerBlock(block: SpacerCandidateBlock): boolean {
  if (block.kind !== 'paragraph' || block.classification === 'unsupported') return false;
  const hasPayload = [
    block.text.length,
    block.runs?.length ?? 0,
    block.revisions?.length ?? 0,
    block.media?.length ?? 0,
    block.noteReferences?.length ?? 0,
    block.hyperlinks?.length ?? 0,
    block.fieldReferences?.length ?? 0,
  ].some((count) => count > 0);
  return !hasPayload && block.unsupportedConstructs.every(isMetadataOnlySpacerConstruct);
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

const EXACT_ROLE_MAP: ReadonlyMap<string, { role: EditorialFlowBlockRole; headingLevel: number | null }> = new Map([
  ['title', { role: 'headline', headingLevel: 1 }],
  ['baslik', { role: 'headline', headingLevel: 1 }],
  ['headline', { role: 'headline', headingLevel: 1 }],
  ['subtitle', { role: 'subtitle', headingLevel: 2 }],
  ['deck', { role: 'subtitle', headingLevel: 2 }],
  ['dek', { role: 'subtitle', headingLevel: 2 }],
]);

const COLLAPSED_ROLE_MAP: ReadonlyMap<string, { role: EditorialFlowBlockRole; headingLevel: number | null }> = new Map([
  ['anabaslik', { role: 'headline', headingLevel: 1 }],
  ['altbaslik', { role: 'subtitle', headingLevel: 2 }],
  ['arabaslik', { role: 'heading', headingLevel: 2 }],
]);

const KEYWORD_ROLE_MATCHERS: ReadonlyArray<{
  role: EditorialFlowBlockRole;
  normalized?: readonly string[];
  collapsed?: readonly string[];
}> = [
  { role: 'byline', normalized: ['byline', 'author', 'yazar', 'imza'] },
  { role: 'pullQuote', normalized: ['quote', 'alinti'], collapsed: ['pullquote'] },
  { role: 'caption', normalized: ['caption', 'figure'], collapsed: ['resimalti', 'altyazi', 'fotografalti'] },
  { role: 'lead', normalized: ['lead', 'spot'] },
];

function matchHeadingLevel(normalized: string): number | null {
  const match =
    normalized.match(/heading\s*([1-6])/) ||
    normalized.match(/^h([1-6])$/) ||
    normalized.match(/^baslik\s*([1-6])$/);
  return match ? Number(match[1]) : null;
}

function inferRoleFromStyleName(
  normalized: string,
  collapsed: string,
  nonEmptyParagraphIndex: number,
): { role: EditorialFlowBlockRole; headingLevel: number | null } | null {
  const exact = EXACT_ROLE_MAP.get(normalized) ?? COLLAPSED_ROLE_MAP.get(collapsed);
  if (exact) return exact;
  for (const matcher of KEYWORD_ROLE_MATCHERS) {
    const matchedNorm = matcher.normalized?.some((k) => normalized.includes(k)) ?? false;
    const matchedColl = matcher.collapsed?.some((k) => collapsed.includes(k)) ?? false;
    if (matchedNorm || matchedColl) return { role: matcher.role, headingLevel: null };
  }
  const level = matchHeadingLevel(normalized);
  if (level === null) return null;
  return level === 1 && nonEmptyParagraphIndex === 0
    ? { role: 'headline', headingLevel: 1 }
    : { role: 'heading', headingLevel: level };
}

function inferRoleFromLeadingPosition(
  trimmed: string,
  nonEmptyParagraphIndex: number,
): { role: EditorialFlowBlockRole; headingLevel: number | null } | null {
  if (!trimmed) return null;
  if (nonEmptyParagraphIndex === 0 && trimmed.length <= 160) {
    return { role: 'headline', headingLevel: 1 };
  }
  if (nonEmptyParagraphIndex !== 1 || trimmed.length > 90) return null;
  const bylinePrefix = /^(söyleşi|röportaj|yazı|metin|fotoğraf|hazırlayan|by)\s*[:—-]/i.test(trimmed);
  if (bylinePrefix || trimmed.split(/\s+/).length <= 6) {
    return { role: 'byline', headingLevel: null };
  }
  return null;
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
  const fromStyle = inferRoleFromStyleName(
    normalizeStyleName(styleVal),
    collapseStyleName(styleVal),
    nonEmptyParagraphIndex,
  );
  if (fromStyle) return fromStyle;
  return inferRoleFromLeadingPosition(text.trim(), nonEmptyParagraphIndex) ?? {
    role: 'body',
    headingLevel: null,
  };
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

export interface ProjectedOverflowBlocksContract extends DocxLedgerProjectionResult {
  readonly projectionVersion: typeof PROJECTED_OVERFLOW_BLOCKS_CONTRACT_VERSION;
  readonly policy: typeof PROJECTED_OVERFLOW_BLOCKS_POLICY;
  readonly rawBlockCount: number;
}

/**
 * Builds the canonical versioned projection contract shared by overflow
 * composition (`composeOverflowSafeV1`), composed IDML pre-dispatch, and
 * direct DOCX native story placement.
 */
export function buildProjectedOverflowBlocksContract(
  ledgerBlocks: readonly ContentLedgerBlock[]
): ProjectedOverflowBlocksContract {
  const projection = projectDocxLedgerParagraphs(ledgerBlocks);
  return {
    projectionVersion: PROJECTED_OVERFLOW_BLOCKS_CONTRACT_VERSION,
    policy: PROJECTED_OVERFLOW_BLOCKS_POLICY,
    omittedEmptyParagraphCount: projection.omittedEmptyParagraphCount,
    blocks: projection.blocks,
    flowBlocks: projection.flowBlocks,
    rawBlockCount: ledgerBlocks.length,
  };
}
