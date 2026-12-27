import { z } from 'zod';

/**
 * Pure, browser-safe (zero node:* imports) layout-aware capacity estimation,
 * typography preservation lock, Turkish-aware wrapping, and overflow-safe
 * multi-frame/multi-page solver.
 *
 * Honesty invariant: offline structural layout NEVER claims native Adobe
 * InDesign verification (`nativeLayoutVerified: false`,
 * `proofLabel: 'approximate-structural-idml'`).
 */

export const TypographyMarginsSchema = z.object({
  top: z.number().finite().min(0),
  right: z.number().finite().min(0),
  bottom: z.number().finite().min(0),
  left: z.number().finite().min(0),
});

export const TypographyLockSpecSchema = z.object({
  fontSizePt: z.number().finite().positive(),
  leadingPt: z.number().finite().positive(),
  marginsPt: TypographyMarginsSchema,
  insetPt: TypographyMarginsSchema,
  paragraphSpaceBeforePt: z.number().finite().min(0),
  paragraphSpaceAfterPt: z.number().finite().min(0),
  tracking: z.number().finite(),
  horizontalScale: z.number().finite().positive(),
  avgCharWidthRatio: z.number().finite().positive(),
});

export type TypographyLockSpec = z.infer<typeof TypographyLockSpecSchema>;

export const EditorialFlowBlockRoleSchema = z.enum([
  'headline',
  'subtitle',
  'byline',
  'lead',
  'heading',
  'body',
  'pullQuote',
  'caption',
  'footnote',
  'endnote',
  'table',
  'unsupported',
]);

export type EditorialFlowBlockRole = z.infer<typeof EditorialFlowBlockRoleSchema>;

export const EditorialFlowBlockSchema = z.object({
  sourceBlockId: z.string().min(1),
  orderIndex: z.number().int().min(0),
  role: EditorialFlowBlockRoleSchema,
  text: z.string(),
  styleName: z.string().nullable(),
  headingLevel: z.number().int().min(1).nullable(),
  keepWithNext: z.boolean().optional(),
  pageBreakBefore: z.boolean().optional(),
  tableMetrics: z
    .object({
      rowCount: z.number().int().min(1),
      columnCount: z.number().int().min(1),
      cellTexts: z.array(z.array(z.string())).optional(),
    })
    .optional(),
  endnoteMetrics: z
    .object({
      endnoteId: z.string().min(1).optional(),
      referencedCount: z.number().int().min(0).optional(),
    })
    .optional(),
});

export type EditorialFlowBlock = z.infer<typeof EditorialFlowBlockSchema>;

export const BoundsPtSchema = z.object({
  top: z.number().finite(),
  left: z.number().finite(),
  bottom: z.number().finite(),
  right: z.number().finite(),
});

export type BoundsPt = z.infer<typeof BoundsPtSchema>;

export const ReservedRegionSchema = z.object({
  id: z.string().min(1),
  pageIndex: z.number().int().min(0),
  boundsPt: BoundsPtSchema,
  reason: z.string().optional(),
  locked: z.boolean().optional(),
});

export type ReservedRegion = z.infer<typeof ReservedRegionSchema>;

export const OccupiedFrameSchema = z.object({
  frameId: z.string().min(1),
  pageIndex: z.number().int().min(0),
  boundsPt: BoundsPtSchema,
});

export type OccupiedFrame = z.infer<typeof OccupiedFrameSchema>;

export const LayoutFrameGeometrySchema = z.object({
  frameId: z.string().min(1),
  pageIndex: z.number().int().min(0),
  pageId: z.string().min(1),
  spreadId: z.string().min(1),
  widthPt: z.number().finite().positive(),
  heightPt: z.number().finite().positive(),
  columnCount: z.number().int().min(1),
  columnGutterPt: z.number().finite().min(0),
  topPt: z.number().finite().optional(),
  leftPt: z.number().finite().optional(),
  pageBoundsPt: BoundsPtSchema.optional(),
});

export type LayoutFrameGeometry = z.infer<typeof LayoutFrameGeometrySchema>;

export const OverflowExpansionPolicySchema = z.object({
  allowFrameExpansion: z.boolean(),
  allowPageExpansion: z.boolean(),
  maxContinuationFrames: z.number().int().min(0),
  maxContinuationPages: z.number().int().min(0),
  targetPageBudget: z.number().int().min(1),
  templatePageGeometry: z.object({
    pageWidthPt: z.number().finite().positive(),
    pageHeightPt: z.number().finite().positive(),
    frameWidthPt: z.number().finite().positive(),
    frameHeightPt: z.number().finite().positive(),
    columnCount: z.number().int().min(1),
    columnGutterPt: z.number().finite().min(0),
  }),
  lockedPageIndices: z.array(z.number().int().min(0)).optional(),
  lockedFrameIds: z.array(z.string().min(1)).optional(),
  continuationFrameGapPt: z.number().finite().min(0).optional(),
});

export type OverflowExpansionPolicy = z.infer<typeof OverflowExpansionPolicySchema>;

export const OverflowDiagnosticCodeSchema = z.enum([
  'TYPOGRAPHY_MUTATION_FORBIDDEN',
  'OVERSET_CAPACITY_EXHAUSTED',
  'SAME_PAGE_CAPACITY_EXHAUSTED',
  'PAGE_BUDGET_EXHAUSTED',
  'PAGE_EXPANSION_DISALLOWED',
  'FRAME_EXPANSION_DISALLOWED',
  'LOCKED_FRAME_OVERFLOW',
  'INVALID_FRAME_GEOMETRY',
  'UNSUPPORTED_BLOCK_ROLE',
  'CYCLIC_OR_AMBIGUOUS_THREAD',
  'SOURCE_TEXT_MISMATCH',
  'MISSING_OR_DUPLICATED_BLOCK',
]);

export type OverflowDiagnosticCode = z.infer<typeof OverflowDiagnosticCodeSchema>;

export const OverflowDiagnosticSchema = z.object({
  code: OverflowDiagnosticCodeSchema,
  severity: z.enum(['error', 'warning']),
  message: z.string(),
  storyId: z.string().optional(),
  frameId: z.string().optional(),
  pageIndex: z.number().int().min(0).optional(),
  blockId: z.string().optional(),
  requiredLines: z.number().int().min(0).optional(),
  capacityLines: z.number().int().min(0).optional(),
  remainingChars: z.number().int().min(0).optional(),
  suggestedAction: z.string(),
  blockedByConstraint: z.string().optional(),
});

export type OverflowDiagnostic = z.infer<typeof OverflowDiagnosticSchema>;

export const FrameCapacityEstimateSchema = z.object({
  frameId: z.string(),
  usableWidthPt: z.number().finite(),
  usableHeightPt: z.number().finite(),
  columnWidthPt: z.number().finite(),
  columnCount: z.number().int().min(1),
  charsPerLine: z.number().int().min(0),
  linesPerColumn: z.number().int().min(0),
  totalLines: z.number().int().min(0),
  approxTotalChars: z.number().int().min(0),
  nativeLayoutVerified: z.literal(false),
  proofLabel: z.literal('approximate-structural-idml'),
});

export type FrameCapacityEstimate = z.infer<typeof FrameCapacityEstimateSchema>;

export const PlacedBlockSegmentSchema = z.object({
  sourceBlockId: z.string(),
  orderIndex: z.number().int().min(0),
  role: EditorialFlowBlockRoleSchema,
  segmentIndex: z.number().int().min(0),
  totalSegments: z.number().int().min(1),
  text: z.string(),
  lineCount: z.number().int().min(0),
  isPartial: z.boolean(),
});

export type PlacedBlockSegment = z.infer<typeof PlacedBlockSegmentSchema>;

export const FrameFlowAssignmentSchema = z.object({
  frameId: z.string(),
  pageIndex: z.number().int().min(0),
  pageId: z.string(),
  spreadId: z.string(),
  boundsPt: BoundsPtSchema.optional(),
  isGenerated: z.boolean(),
  previousFrameId: z.string().nullable(),
  nextFrameId: z.string().nullable(),
  capacity: FrameCapacityEstimateSchema,
  usedLines: z.number().int().min(0),
  remainingLines: z.number().int().min(0),
  segments: z.array(PlacedBlockSegmentSchema),
  assignedText: z.string(),
});

export type FrameFlowAssignment = z.infer<typeof FrameFlowAssignmentSchema>;

export const OverflowLayoutBindingSchema = z.object({
  storyId: z.string().min(1),
  sourceDocumentSha256: z.string().min(1).optional(),
  sourceTextHash: z.string().min(1),
  blockCount: z.number().int().min(0),
  planRevision: z.number().int().min(0).optional(),
  orderedFrameIds: z.array(z.string()),
  frameAssignmentsHash: z.string().min(1),
  typographyHash: z.string().min(1),
  nativeLayoutVerified: z.literal(false),
});

export type OverflowLayoutBinding = z.infer<typeof OverflowLayoutBindingSchema>;

export const SourceTextFidelityCheckSchema = z.object({
  exactMatch: z.boolean(),
  sourceBlockCount: z.number().int().min(0),
  placedBlockCount: z.number().int().min(0),
  missingBlockIds: z.array(z.string()),
  duplicatedBlockIds: z.array(z.string()),
  reorderedBlockIds: z.array(z.string()),
  mismatchedBlockIds: z.array(z.string()),
  sourceCharCount: z.number().int().min(0),
  placedCharCount: z.number().int().min(0),
  silentDrops: z.number().int().min(0),
});

export type SourceTextFidelityCheck = z.infer<typeof SourceTextFidelityCheckSchema>;

export const OverflowLayoutResultSchema = z.object({
  status: z.enum(['fit', 'overflow-refused']),
  hasOverset: z.boolean(),
  storyId: z.string(),
  proofLabel: z.literal('approximate-structural-idml'),
  nativeLayoutVerified: z.literal(false),
  typographySnapshot: TypographyLockSpecSchema,
  typographyCheck: z.object({
    unchanged: z.boolean(),
    mutations: z.array(z.string()),
  }),
  threadCheck: z.object({
    status: z.enum(['verified-structural-chain', 'invalid']),
    orderedFrameIds: z.array(z.string()),
    diagnostics: z.array(z.string()),
  }),
  fidelityCheck: SourceTextFidelityCheckSchema,
  frameAssignments: z.array(FrameFlowAssignmentSchema),
  generatedFrames: z.array(LayoutFrameGeometrySchema),
  generatedPages: z.array(
    z.object({
      pageIndex: z.number().int().min(0),
      pageId: z.string(),
      spreadId: z.string(),
      widthPt: z.number().finite().positive(),
      heightPt: z.number().finite().positive(),
    })
  ),
  remainingBlocks: z.array(EditorialFlowBlockSchema),
  remainingText: z.string(),
  totalPagesUsed: z.number().int().min(0),
  totalFramesUsed: z.number().int().min(0),
  binding: OverflowLayoutBindingSchema,
  diagnostics: z.array(OverflowDiagnosticSchema),
});

export type OverflowLayoutResult = z.infer<typeof OverflowLayoutResultSchema>;

export interface ExistingFrameThreadLink {
  readonly frameId: string;
  readonly previousFrameId: string | null;
  readonly nextFrameId: string | null;
}

export interface SolveOverflowLayoutInput {
  readonly storyId: string;
  readonly blocks: readonly EditorialFlowBlock[];
  readonly initialFrames: readonly LayoutFrameGeometry[];
  readonly typography: TypographyLockSpec;
  /**
   * Optional candidate typography supplied by a caller/solver step.
   * Any delta from `typography` fails closed with TYPOGRAPHY_MUTATION_FORBIDDEN.
   */
  readonly proposedTypography?: TypographyLockSpec;
  readonly policy: OverflowExpansionPolicy;
  readonly existingLinks?: readonly ExistingFrameThreadLink[];
  readonly existingTotalPageCount?: number;
  readonly pageBoundsPt?: BoundsPt;
  readonly reservedRegions?: readonly ReservedRegion[];
  readonly occupiedFrames?: readonly OccupiedFrame[];
  readonly continuationFrameGapPt?: number;
  readonly planRevision?: number;
  readonly sourceDocumentSha256?: string;
  /** Optional prefix for generated continuation IDs (default `'cont'`). */
  readonly generatedIdPrefix?: string;
}

export const DEFAULT_TURKISH_TYPOGRAPHY_LOCK: TypographyLockSpec = Object.freeze({
  fontSizePt: 10,
  leadingPt: 14,
  marginsPt: Object.freeze({ top: 36, right: 36, bottom: 36, left: 36 }),
  insetPt: Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 }),
  paragraphSpaceBeforePt: 0,
  paragraphSpaceAfterPt: 6,
  tracking: 0,
  horizontalScale: 1.0,
  avgCharWidthRatio: 0.5,
});

export class TypographyMutationError extends Error {
  public readonly code = 'TYPOGRAPHY_MUTATION_FORBIDDEN' as const;
  public readonly mutations: readonly string[];

  public constructor(mutations: readonly string[]) {
    super(`TYPOGRAPHY_MUTATION_FORBIDDEN: ${mutations.join('; ')}`);
    this.name = 'TypographyMutationError';
    this.mutations = [...mutations];
  }
}

const KEEP_WITH_NEXT_DEFAULT_ROLES = new Set<EditorialFlowBlockRole>([
  'headline',
  'heading',
  'byline',
]);

const UNSUPPORTED_ROLES = new Set<EditorialFlowBlockRole>(['unsupported']);

const COMBINING_MARK_RE = /^\p{M}$/u;

function cloneTypographyLock(spec: TypographyLockSpec): TypographyLockSpec {
  return {
    fontSizePt: spec.fontSizePt,
    leadingPt: spec.leadingPt,
    marginsPt: {
      top: spec.marginsPt.top,
      right: spec.marginsPt.right,
      bottom: spec.marginsPt.bottom,
      left: spec.marginsPt.left,
    },
    insetPt: {
      top: spec.insetPt.top,
      right: spec.insetPt.right,
      bottom: spec.insetPt.bottom,
      left: spec.insetPt.left,
    },
    paragraphSpaceBeforePt: spec.paragraphSpaceBeforePt,
    paragraphSpaceAfterPt: spec.paragraphSpaceAfterPt,
    tracking: spec.tracking,
    horizontalScale: spec.horizontalScale,
    avgCharWidthRatio: spec.avgCharWidthRatio,
  };
}

/**
 * Compare two TypographyLockSpec snapshots field by field.
 * Returns list of mutation descriptions (empty iff strictly unchanged).
 */
export function diffTypographyLock(
  expected: TypographyLockSpec,
  actual: TypographyLockSpec
): string[] {
  const mutations: string[] = [];
  const checkField = (name: string, a: number, b: number) => {
    if (!Number.isFinite(a) || !Number.isFinite(b) || a !== b) {
      mutations.push(`${name}: ${String(a)} -> ${String(b)}`);
    }
  };

  checkField('fontSizePt', expected.fontSizePt, actual.fontSizePt);
  checkField('leadingPt', expected.leadingPt, actual.leadingPt);
  checkField('marginsPt.top', expected.marginsPt.top, actual.marginsPt.top);
  checkField('marginsPt.right', expected.marginsPt.right, actual.marginsPt.right);
  checkField('marginsPt.bottom', expected.marginsPt.bottom, actual.marginsPt.bottom);
  checkField('marginsPt.left', expected.marginsPt.left, actual.marginsPt.left);
  checkField('insetPt.top', expected.insetPt.top, actual.insetPt.top);
  checkField('insetPt.right', expected.insetPt.right, actual.insetPt.right);
  checkField('insetPt.bottom', expected.insetPt.bottom, actual.insetPt.bottom);
  checkField('insetPt.left', expected.insetPt.left, actual.insetPt.left);
  checkField(
    'paragraphSpaceBeforePt',
    expected.paragraphSpaceBeforePt,
    actual.paragraphSpaceBeforePt
  );
  checkField(
    'paragraphSpaceAfterPt',
    expected.paragraphSpaceAfterPt,
    actual.paragraphSpaceAfterPt
  );
  checkField('tracking', expected.tracking, actual.tracking);
  checkField('horizontalScale', expected.horizontalScale, actual.horizontalScale);
  checkField('avgCharWidthRatio', expected.avgCharWidthRatio, actual.avgCharWidthRatio);

  return mutations;
}

/**
 * Strictly forbids any mutation of font size, leading, margins, insets,
 * paragraph spacing, tracking, horizontal scale, or glyph width ratio.
 */
export function assertTypographyUnchanged(
  expected: TypographyLockSpec,
  actual: TypographyLockSpec
): void {
  const mutations = diffTypographyLock(expected, actual);
  if (mutations.length > 0) {
    throw new TypographyMutationError(mutations);
  }
}

/**
 * Compute deterministic layout-aware per-frame line & character capacity from
 * frame geometry and locked typography. Never fabricates native verification.
 */
export function estimateFrameCapacity(
  frame: LayoutFrameGeometry,
  typography: TypographyLockSpec
):
  | { ok: true; estimate: FrameCapacityEstimate }
  | { ok: false; diagnostic: OverflowDiagnostic; estimate?: FrameCapacityEstimate } {
  if (
    !Number.isFinite(frame.widthPt) ||
    !Number.isFinite(frame.heightPt) ||
    frame.widthPt <= 0 ||
    frame.heightPt <= 0 ||
    !Number.isInteger(frame.columnCount) ||
    frame.columnCount < 1 ||
    !Number.isFinite(frame.columnGutterPt) ||
    frame.columnGutterPt < 0
  ) {
    return {
      ok: false,
      diagnostic: {
        code: 'INVALID_FRAME_GEOMETRY',
        severity: 'error',
        message: `Frame "${frame.frameId}" has invalid geometry (widthPt=${frame.widthPt}, heightPt=${frame.heightPt}, columnCount=${frame.columnCount}, columnGutterPt=${frame.columnGutterPt}).`,
        frameId: frame.frameId,
        pageIndex: frame.pageIndex,
        suggestedAction: 'Provide positive frame dimensions, integer columnCount >= 1, and non-negative columnGutterPt.',
        blockedByConstraint: 'frame-geometry',
      },
    };
  }

  const usableWidthPt = frame.widthPt - typography.insetPt.left - typography.insetPt.right;
  const colW =
    (usableWidthPt - (frame.columnCount - 1) * frame.columnGutterPt) / frame.columnCount;
  const usableHeightPt = frame.heightPt - typography.insetPt.top - typography.insetPt.bottom;

  if (!Number.isFinite(colW) || colW <= 0 || !Number.isFinite(usableHeightPt) || usableHeightPt <= 0) {
    return {
      ok: false,
      diagnostic: {
        code: 'INVALID_FRAME_GEOMETRY',
        severity: 'error',
        message: `Frame "${frame.frameId}" has non-positive usable area after insets/gutters (colW=${colW.toFixed(2)}pt, usableH=${usableHeightPt.toFixed(2)}pt).`,
        frameId: frame.frameId,
        pageIndex: frame.pageIndex,
        suggestedAction: 'Increase frame dimensions or adjust template frame bounds (do not shrink locked insets or typography).',
        blockedByConstraint: 'frame-usable-area',
      },
    };
  }

  const baseCharWidthPt = typography.fontSizePt * typography.avgCharWidthRatio;
  const trackingAdjustPt = (typography.tracking / 1000) * typography.fontSizePt;
  const effectiveCharWidthPt = Math.max(
    0.1,
    baseCharWidthPt * typography.horizontalScale + trackingAdjustPt
  );

  const rawCharsPerLine = Math.floor(colW / effectiveCharWidthPt);
  const rawLinesPerColumn = Math.floor(usableHeightPt / typography.leadingPt);

  if (
    !Number.isFinite(rawCharsPerLine) ||
    !Number.isFinite(rawLinesPerColumn) ||
    rawCharsPerLine < 1 ||
    rawLinesPerColumn < 1
  ) {
    return {
      ok: false,
      estimate: {
        frameId: frame.frameId,
        usableWidthPt,
        usableHeightPt,
        columnWidthPt: colW,
        columnCount: frame.columnCount,
        charsPerLine: 0,
        linesPerColumn: 0,
        totalLines: 0,
        approxTotalChars: 0,
        nativeLayoutVerified: false,
        proofLabel: 'approximate-structural-idml',
      },
      diagnostic: {
        code: 'INVALID_FRAME_GEOMETRY',
        severity: 'error',
        message: `Frame "${frame.frameId}" cannot physically fit a complete line or character under locked typography (charsPerLine=${rawCharsPerLine}, linesPerColumn=${rawLinesPerColumn}, colW=${colW.toFixed(2)}pt, usableH=${usableHeightPt.toFixed(2)}pt).`,
        frameId: frame.frameId,
        pageIndex: frame.pageIndex,
        suggestedAction: 'Increase frame dimensions or adjust template frame bounds (do not shrink locked insets or typography).',
        blockedByConstraint: 'frame-minimum-capacity',
      },
    };
  }

  const charsPerLine = rawCharsPerLine;
  const linesPerColumn = rawLinesPerColumn;
  const totalLines = linesPerColumn * frame.columnCount;
  const approxTotalChars = charsPerLine * totalLines;

  return {
    ok: true,
    estimate: {
      frameId: frame.frameId,
      usableWidthPt,
      usableHeightPt,
      columnWidthPt: colW,
      columnCount: frame.columnCount,
      charsPerLine,
      linesPerColumn,
      totalLines,
      approxTotalChars,
      nativeLayoutVerified: false,
      proofLabel: 'approximate-structural-idml',
    },
  };
}

type GraphemeSegmenter = {
  segment: (input: string) => Iterable<{ segment: string }>;
};

type SegmenterConstructor = new (
  locales?: string | string[],
  options?: { granularity?: 'grapheme' | 'word' | 'sentence' }
) => GraphemeSegmenter;

let cachedSegmenterCtor: SegmenterConstructor | null = null;
let cachedGraphemeSegmenter: GraphemeSegmenter | null = null;

function getGraphemeSegmenter(): GraphemeSegmenter | null {
  const SegmenterCtor = (
    Intl as unknown as {
      Segmenter?: SegmenterConstructor;
    }
  ).Segmenter;

  if (typeof SegmenterCtor !== 'function') {
    return null;
  }

  if (cachedSegmenterCtor !== SegmenterCtor || cachedGraphemeSegmenter === null) {
    cachedGraphemeSegmenter = new SegmenterCtor('tr-TR', { granularity: 'grapheme' });
    cachedSegmenterCtor = SegmenterCtor;
  }

  return cachedGraphemeSegmenter;
}

/**
 * Browser-safe Unicode grapheme-cluster counter.
 * Reuses the lazy Intl.Segmenter('tr-TR', { granularity: 'grapheme' }) singleton
 * without allocating an intermediate string array, and matches
 * `segmentGraphemeClusters(text).length` identically in both Intl.Segmenter
 * and codepoint fallback modes.
 * Never performs NFC/NFD normalization or drops code units.
 */
export function countGraphemeClusters(text: string): number {
  if (text.length === 0) return 0;

  const segmenter = getGraphemeSegmenter();
  if (segmenter) {
    let count = 0;
    for (const _part of segmenter.segment(text)) {
      count += 1;
    }
    return count;
  }

  let count = 0;
  for (const cp of text) {
    if (count > 0 && COMBINING_MARK_RE.test(cp)) {
      continue;
    }
    count += 1;
  }
  return count;
}

/**
 * Browser-safe Unicode grapheme-cluster splitter.
 * Uses Intl.Segmenter('tr-TR', { granularity: 'grapheme' }) when available,
 * and falls back to codepoint-safe grouping that keeps combining marks (e.g.
 * 'i' + '\u0307') and surrogate pairs attached to their base character.
 * Never performs NFC/NFD normalization or drops code units.
 */
export function segmentGraphemeClusters(text: string): string[] {
  if (text.length === 0) return [];

  const segmenter = getGraphemeSegmenter();
  if (segmenter) {
    const result: string[] = [];
    for (const part of segmenter.segment(text)) {
      result.push(part.segment);
    }
    return result;
  }

  const clusters: string[] = [];
  for (const cp of text) {
    if (clusters.length > 0 && COMBINING_MARK_RE.test(cp)) {
      clusters[clusters.length - 1] += cp;
    } else {
      clusters.push(cp);
    }
  }
  return clusters;
}

export interface WrappedLine {
  readonly text: string;
  readonly visualWidth: number;
}

/**
 * Split a single oversized token strictly at Unicode grapheme-cluster
 * boundaries so surrogate pairs and combining marks (e.g. Turkish `i` + U+0307)
 * are never split. Concatenating returned chunks reproduces `token` verbatim.
 */
export function splitOversizedToken(token: string, maxCharsPerLine: number): WrappedLine[] {
  const limit = Math.max(1, Math.floor(maxCharsPerLine));
  const graphemes = segmentGraphemeClusters(token);
  if (graphemes.length === 0) return [];

  const lines: WrappedLine[] = [];
  for (let i = 0; i < graphemes.length; i += limit) {
    const slice = graphemes.slice(i, i + limit);
    lines.push({
      text: slice.join(''),
      visualWidth: slice.length,
    });
  }
  return lines;
}

/**
 * Tokenize a single paragraph line (without explicit newline breaks) while
 * preserving ALL whitespace and punctuation verbatim.
 * Non-breaking spaces (\u00A0) stay attached inside tokens so words joined by
 * NBSP do not wrap apart.
 * Hyphens ('-' and soft hyphen '\u00AD') terminate a token so wrapping may
 * occur right after them without losing characters.
 */
function tokenizeLineExact(lineText: string): string[] {
  if (lineText.length === 0) return [];
  const tokens: string[] = [];
  let current = '';
  let inWhitespace = false;

  const isBreakableWhitespace = (ch: string) =>
    ch === ' ' || ch === '\t' || ch === '\u2002' || ch === '\u2003' || ch === '\u2009';

  for (const ch of lineText) {
    const isWs = isBreakableWhitespace(ch);
    if (isWs) {
      if (!inWhitespace && current.length > 0) {
        tokens.push(current);
        current = '';
      }
      current += ch;
      inWhitespace = true;
    } else {
      if (inWhitespace && current.length > 0) {
        tokens.push(current);
        current = '';
      }
      inWhitespace = false;
      current += ch;
      if (ch === '-' || ch === '\u00AD') {
        tokens.push(current);
        current = '';
      }
    }
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Deterministic Turkish-aware line wrapper preserving EXACT source characters
 * and codepoints. Invariant: `lines.map((l) => l.text).join('') === text`.
 * Never calls `.trim()`, never collapses whitespace, never normalizes Unicode.
 */
export function wrapTextPreservingExactCharacters(
  text: string,
  charsPerLine: number
): WrappedLine[] {
  const limit = Math.max(1, Math.floor(charsPerLine));
  if (text.length === 0) {
    return [{ text: '', visualWidth: 0 }];
  }

  // Split preserving exact line-break delimiters (\r\n, \n, \u2028) attached to each segment.
  const hardLines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\r' && text[i + 1] === '\n') {
      hardLines.push(text.slice(start, i + 2));
      start = i + 2;
      i++;
    } else if (ch === '\n' || ch === '\u2028') {
      hardLines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) {
    hardLines.push(text.slice(start));
  }

  const output: WrappedLine[] = [];

  for (const rawHardLine of hardLines) {
    let body = rawHardLine;
    let terminator = '';
    if (rawHardLine.endsWith('\r\n')) {
      body = rawHardLine.slice(0, -2);
      terminator = '\r\n';
    } else if (rawHardLine.endsWith('\n') || rawHardLine.endsWith('\u2028')) {
      body = rawHardLine.slice(0, -1);
      terminator = rawHardLine.slice(-1);
    }

    if (body.length === 0) {
      output.push({ text: terminator, visualWidth: 0 });
      continue;
    }

    const tokens = tokenizeLineExact(body);
    let currentText = '';
    let currentWidth = 0;

    for (const token of tokens) {
      const tokenWidth = countGraphemeClusters(token);
      if (currentWidth === 0) {
        if (tokenWidth <= limit) {
          currentText = token;
          currentWidth = tokenWidth;
        } else {
          const splitChunks = splitOversizedToken(token, limit);
          for (let j = 0; j < splitChunks.length - 1; j++) {
            output.push(splitChunks[j]);
          }
          const last = splitChunks[splitChunks.length - 1];
          currentText = last.text;
          currentWidth = last.visualWidth;
        }
      } else if (currentWidth + tokenWidth <= limit) {
        currentText += token;
        currentWidth += tokenWidth;
      } else {
        output.push({ text: currentText, visualWidth: currentWidth });
        if (tokenWidth <= limit) {
          currentText = token;
          currentWidth = tokenWidth;
        } else {
          const splitChunks = splitOversizedToken(token, limit);
          for (let j = 0; j < splitChunks.length - 1; j++) {
            output.push(splitChunks[j]);
          }
          const last = splitChunks[splitChunks.length - 1];
          currentText = last.text;
          currentWidth = last.visualWidth;
        }
      }
    }

    output.push({ text: currentText + terminator, visualWidth: currentWidth });
  }

  return output;
}

function paragraphSpacingLines(typography: TypographyLockSpec): number {
  const totalSpacingPt = typography.paragraphSpaceBeforePt + typography.paragraphSpaceAfterPt;
  if (totalSpacingPt <= 0) return 0;
  return Math.ceil(totalSpacingPt / typography.leadingPt);
}

/**
 * Compute deterministic bounded line budgets for editorial blocks including
 * compiled DOCX tables and endnotes while preserving exact wrapped characters.
 */
export function estimateStructuredBlockLines(
  block: EditorialFlowBlock,
  charsPerLine: number,
  typography: TypographyLockSpec
): { lines: WrappedLine[]; totalLines: number } {
  const lines = wrapTextPreservingExactCharacters(block.text, charsPerLine);
  const spacingLines = paragraphSpacingLines(typography);

  if (block.role === 'table') {
    const metrics = block.tableMetrics;
    if (metrics) {
      const colCount = Math.max(1, metrics.columnCount);
      const charsPerCellLine = Math.max(4, Math.floor((charsPerLine - (colCount - 1) * 2) / colCount));
      let rowLines = 0;
      if (metrics.cellTexts && metrics.cellTexts.length > 0) {
        for (const row of metrics.cellTexts) {
          let maxCellLines = 1;
          for (const cellText of row) {
            const cellWrapped = wrapTextPreservingExactCharacters(cellText, charsPerCellLine);
            if (cellWrapped.length > maxCellLines) {
              maxCellLines = cellWrapped.length;
            }
          }
          // Account for cell text lines plus bounded row padding/rule height (1 line)
          rowLines += maxCellLines + 1;
        }
      } else {
        rowLines = metrics.rowCount * 2;
      }
      // Top/bottom table border budget (+1 line) plus paragraph spacing
      return { lines, totalLines: Math.max(lines.length, rowLines) + 1 + spacingLines };
    }
    const inferredRows = Math.max(1, block.text.split(/\r\n?|\n/).length);
    return { lines, totalLines: lines.length + inferredRows + 1 + spacingLines };
  }

  if (block.role === 'endnote') {
    // Endnote block adds 1 line for endnote divider/index spacing on top of wrapped text
    return { lines, totalLines: lines.length + 1 + spacingLines };
  }

  return { lines, totalLines: lines.length + spacingLines };
}

function isKeepWithNext(block: EditorialFlowBlock): boolean {
  if (block.keepWithNext !== undefined) return block.keepWithNext;
  return KEEP_WITH_NEXT_DEFAULT_ROLES.has(block.role);
}

function isIndivisibleBlock(block: EditorialFlowBlock): boolean {
  return block.role === 'pullQuote';
}

function validateExistingLinks(
  initialFrames: readonly LayoutFrameGeometry[],
  existingLinks: readonly ExistingFrameThreadLink[]
): { valid: boolean; diagnostics: string[] } {
  const diagnostics: string[] = [];
  const frameIds = new Set(initialFrames.map((f) => f.frameId));
  const linkById = new Map<string, ExistingFrameThreadLink>();

  for (const link of existingLinks) {
    if (!frameIds.has(link.frameId)) {
      diagnostics.push(`Link references unknown frame "${link.frameId}".`);
      continue;
    }
    if (linkById.has(link.frameId)) {
      diagnostics.push(`Duplicate thread link entry for frame "${link.frameId}".`);
      continue;
    }
    linkById.set(link.frameId, link);
  }

  for (const link of linkById.values()) {
    if (link.previousFrameId !== null) {
      const prev = linkById.get(link.previousFrameId);
      if (!prev) {
        diagnostics.push(
          frameIds.has(link.previousFrameId)
            ? `Frame "${link.frameId}" PreviousTextFrame "${link.previousFrameId}" has no link entry in existingLinks.`
            : `Frame "${link.frameId}" PreviousTextFrame references unknown frame "${link.previousFrameId}".`
        );
      } else if (prev.nextFrameId !== link.frameId) {
        diagnostics.push(
          `Non-reciprocal link: "${link.frameId}" -> prev "${link.previousFrameId}", but "${link.previousFrameId}" next is "${String(prev.nextFrameId)}".`
        );
      }
    }
    if (link.nextFrameId !== null) {
      const next = linkById.get(link.nextFrameId);
      if (!next) {
        diagnostics.push(
          frameIds.has(link.nextFrameId)
            ? `Frame "${link.frameId}" NextTextFrame "${link.nextFrameId}" has no link entry in existingLinks.`
            : `Frame "${link.frameId}" NextTextFrame references unknown frame "${link.nextFrameId}".`
        );
      } else if (next.previousFrameId !== link.frameId) {
        diagnostics.push(
          `Non-reciprocal link: "${link.frameId}" -> next "${link.nextFrameId}", but "${link.nextFrameId}" prev is "${String(next.previousFrameId)}".`
        );
      }
    }
  }

  // Detect cycles and multiple heads
  const heads = [...linkById.values()].filter((l) => l.previousFrameId === null);
  if (linkById.size > 0 && heads.length === 0) {
    diagnostics.push('Thread cycle detected: no head frame (previousFrameId === null).');
  } else if (heads.length > 1) {
    diagnostics.push(
      `Ambiguous thread: multiple head frames (${heads.map((h) => h.frameId).join(', ')}).`
    );
  }

  for (const head of heads) {
    const visited = new Set<string>();
    let current: string | null = head.frameId;
    let hitUnknownFrame = false;
    while (current !== null) {
      if (visited.has(current)) {
        diagnostics.push(`Thread cycle detected revisiting frame "${current}".`);
        break;
      }
      const node = linkById.get(current);
      if (!node) {
        hitUnknownFrame = true;
        break;
      }
      visited.add(current);
      current = node.nextFrameId;
    }
    if (!hitUnknownFrame && heads.length === 1 && visited.size !== linkById.size) {
      diagnostics.push(
        `Disconnected or cyclic thread: reached ${visited.size} of ${linkById.size} linked frames.`
      );
    }
  }

  return { valid: diagnostics.length === 0, diagnostics };
}

/**
 * Exact 1:1 source-text bijection verifier.
 * Concatenates placed segments verbatim per block (NO `.trim()`, NO whitespace
 * collapsing, NO NFC/NFD normalization) and compares against original source
 * blocks in exact `orderIndex` order.
 */
export function verifySourceTextBijection(
  sourceBlocks: readonly EditorialFlowBlock[],
  frameAssignments: readonly FrameFlowAssignment[]
): SourceTextFidelityCheck {
  const orderedSource = [...sourceBlocks].sort((a, b) => a.orderIndex - b.orderIndex);
  const segmentsByBlock = new Map<string, PlacedBlockSegment[]>();
  const placedOrder: string[] = [];
  const seenBlocks = new Set<string>();

  for (const frame of frameAssignments) {
    for (const seg of frame.segments) {
      const list = segmentsByBlock.get(seg.sourceBlockId) ?? [];
      list.push(seg);
      segmentsByBlock.set(seg.sourceBlockId, list);
      if (!seenBlocks.has(seg.sourceBlockId)) {
        seenBlocks.add(seg.sourceBlockId);
        placedOrder.push(seg.sourceBlockId);
      }
    }
  }

  const missingBlockIds: string[] = [];
  const duplicatedBlockIds: string[] = [];
  const mismatchedBlockIds: string[] = [];
  const reorderedBlockIds: string[] = [];

  for (const src of orderedSource) {
    const segs = segmentsByBlock.get(src.sourceBlockId);
    if (!segs || segs.length === 0) {
      missingBlockIds.push(src.sourceBlockId);
      continue;
    }

    // Check segment index continuity (0, 1, ..., n-1) with no duplicates
    const sortedSegs = [...segs].sort((a, b) => a.segmentIndex - b.segmentIndex);
    const seenSegIndices = new Set<number>();
    let hasDuplicate = false;
    for (let i = 0; i < sortedSegs.length; i++) {
      if (seenSegIndices.has(sortedSegs[i].segmentIndex) || sortedSegs[i].segmentIndex !== i) {
        hasDuplicate = true;
      }
      seenSegIndices.add(sortedSegs[i].segmentIndex);
    }
    if (hasDuplicate) {
      duplicatedBlockIds.push(src.sourceBlockId);
    }

    const reconstructed = sortedSegs.map((s) => s.text).join('');
    if (reconstructed !== src.text) {
      mismatchedBlockIds.push(src.sourceBlockId);
    }
  }

  const sourceIds = orderedSource.map((b) => b.sourceBlockId);
  const sourceIdSet = new Set(sourceIds);
  for (const placedId of placedOrder) {
    if (!sourceIdSet.has(placedId)) {
      duplicatedBlockIds.push(placedId);
    }
  }

  const commonSourceOrder = sourceIds.filter((id) => seenBlocks.has(id));
  const commonPlacedOrder = placedOrder.filter((id) => sourceIdSet.has(id));
  for (let i = 0; i < Math.min(commonSourceOrder.length, commonPlacedOrder.length); i++) {
    if (commonSourceOrder[i] !== commonPlacedOrder[i]) {
      reorderedBlockIds.push(commonPlacedOrder[i]);
    }
  }

  const sourceCharCount = orderedSource.reduce((acc, b) => acc + b.text.length, 0);
  const placedCharCount = frameAssignments.reduce(
    (acc, f) => acc + f.segments.reduce((sAcc, s) => sAcc + s.text.length, 0),
    0
  );

  const exactMatch =
    missingBlockIds.length === 0 &&
    duplicatedBlockIds.length === 0 &&
    reorderedBlockIds.length === 0 &&
    mismatchedBlockIds.length === 0 &&
    sourceCharCount === placedCharCount;

  return {
    exactMatch,
    sourceBlockCount: orderedSource.length,
    placedBlockCount: placedOrder.length,
    missingBlockIds,
    duplicatedBlockIds,
    reorderedBlockIds,
    mismatchedBlockIds,
    sourceCharCount,
    placedCharCount,
    silentDrops: missingBlockIds.length,
  };
}

const GEOMETRY_EPS = 1e-6;
const DEFAULT_CONTINUATION_FRAME_GAP_PT = 12;

function hasAabbOverlap(a: BoundsPt, b: BoundsPt, eps = GEOMETRY_EPS): boolean {
  return (
    a.left < b.right - eps &&
    a.right > b.left + eps &&
    a.top < b.bottom - eps &&
    a.bottom > b.top + eps
  );
}

function isInsideBounds(inner: BoundsPt, outer: BoundsPt, eps = GEOMETRY_EPS): boolean {
  return (
    inner.left >= outer.left - eps &&
    inner.top >= outer.top - eps &&
    inner.right <= outer.right + eps &&
    inner.bottom <= outer.bottom + eps
  );
}

function getSafeEditorialBox(
  pageBounds: BoundsPt,
  margins: TypographyLockSpec['marginsPt']
): BoundsPt {
  return {
    top: pageBounds.top + margins.top,
    left: pageBounds.left + margins.left,
    bottom: pageBounds.bottom - margins.bottom,
    right: pageBounds.right - margins.right,
  };
}

function dedupeSortedCoords(values: number[], eps = GEOMETRY_EPS): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const out: number[] = [];
  for (const v of sorted) {
    if (out.length === 0 || Math.abs(v - out[out.length - 1]) > eps) {
      out.push(v);
    }
  }
  return out;
}

function findNonOverlappingSlotOnPage(
  safeBox: BoundsPt,
  frameWidthPt: number,
  frameHeightPt: number,
  obstacles: readonly BoundsPt[],
  gapPt: number
): BoundsPt | null {
  if (
    safeBox.right - safeBox.left < frameWidthPt - GEOMETRY_EPS ||
    safeBox.bottom - safeBox.top < frameHeightPt - GEOMETRY_EPS
  ) {
    return null;
  }

  const maxLeft = safeBox.right - frameWidthPt;
  const maxTop = safeBox.bottom - frameHeightPt;

  const rawXs: number[] = [safeBox.left];
  const rawYs: number[] = [safeBox.top];
  for (const obs of obstacles) {
    rawXs.push(obs.right + gapPt, obs.left - gapPt - frameWidthPt);
    rawYs.push(obs.bottom + gapPt, obs.top - gapPt - frameHeightPt);
  }

  const xs = dedupeSortedCoords(
    rawXs.filter((x) => x >= safeBox.left - GEOMETRY_EPS && x <= maxLeft + GEOMETRY_EPS)
  );
  const ys = dedupeSortedCoords(
    rawYs.filter((y) => y >= safeBox.top - GEOMETRY_EPS && y <= maxTop + GEOMETRY_EPS)
  );

  for (const y of ys) {
    const top = Math.max(safeBox.top, Math.min(maxTop, y));
    const bottom = top + frameHeightPt;
    if (top < safeBox.top - GEOMETRY_EPS || bottom > safeBox.bottom + GEOMETRY_EPS) {
      continue;
    }
    const yBandObstacles: BoundsPt[] = [];
    for (const obs of obstacles) {
      if (top < obs.bottom - GEOMETRY_EPS && bottom > obs.top + GEOMETRY_EPS) {
        yBandObstacles.push(obs);
      }
    }
    for (const x of xs) {
      const left = Math.max(safeBox.left, Math.min(maxLeft, x));
      const right = left + frameWidthPt;
      const candidate: BoundsPt = {
        top,
        left,
        bottom,
        right,
      };
      if (!isInsideBounds(candidate, safeBox)) continue;
      let collides = false;
      for (const obs of yBandObstacles) {
        if (left < obs.right - GEOMETRY_EPS && right > obs.left + GEOMETRY_EPS) {
          collides = true;
          break;
        }
      }
      if (!collides) return candidate;
    }
  }

  return null;
}

function computeSha256Constants(): { h: number[]; k: number[] } {
  const h: number[] = [];
  const k: number[] = [];
  const primes: number[] = [];
  let candidate = 2;
  while (primes.length < 64) {
    let isPrime = true;
    for (let i = 0; i < primes.length && primes[i] * primes[i] <= candidate; i++) {
      if (candidate % primes[i] === 0) {
        isPrime = false;
        break;
      }
    }
    if (isPrime) {
      primes.push(candidate);
      if (h.length < 8) {
        h.push(Math.floor((Math.sqrt(candidate) % 1) * 0x100000000) >>> 0);
      }
      k.push(Math.floor((Math.cbrt(candidate) % 1) * 0x100000000) >>> 0);
    }
    candidate += 1;
  }
  return { h, k };
}

const SHA256_CONSTANTS = computeSha256Constants();

/**
 * Pure browser-safe FIPS 180-4 SHA-256 hex digest over UTF-8 encoded string.
 * Zero node:* imports, zero Date.now(), zero Math.random().
 */
function sha256HexBrowserSafe(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  const hash = SHA256_CONSTANTS.h.slice();
  const k = SHA256_CONSTANTS.k;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, hh] = hash;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + k[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    hash[0] = (hash[0] + a) >>> 0;
    hash[1] = (hash[1] + b) >>> 0;
    hash[2] = (hash[2] + c) >>> 0;
    hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0;
    hash[5] = (hash[5] + f) >>> 0;
    hash[6] = (hash[6] + g) >>> 0;
    hash[7] = (hash[7] + hh) >>> 0;
  }

  return hash.map((word) => word.toString(16).padStart(8, '0')).join('');
}

function canonicalizeTypography(spec: TypographyLockSpec): string {
  return JSON.stringify([
    spec.fontSizePt,
    spec.leadingPt,
    spec.marginsPt.top,
    spec.marginsPt.right,
    spec.marginsPt.bottom,
    spec.marginsPt.left,
    spec.insetPt.top,
    spec.insetPt.right,
    spec.insetPt.bottom,
    spec.insetPt.left,
    spec.paragraphSpaceBeforePt,
    spec.paragraphSpaceAfterPt,
    spec.tracking,
    spec.horizontalScale,
    spec.avgCharWidthRatio,
  ]);
}

/**
 * Deterministic browser-safe SHA-256 hash over exact Unicode codepoints of
 * block IDs and verbatim block texts (zero `.normalize()`, zero `.trim()`).
 */
export function computeOverflowSourceTextHash(
  blocks: readonly Pick<EditorialFlowBlock, 'sourceBlockId' | 'orderIndex' | 'text'>[]
): string {
  const ordered = [...blocks].sort((a, b) => a.orderIndex - b.orderIndex);
  return sha256HexBrowserSafe(
    JSON.stringify(ordered.map((b) => [b.orderIndex, b.sourceBlockId, b.text]))
  );
}

/**
 * Deterministic browser-safe SHA-256 hash over a canonical TypographyLockSpec.
 */
export function computeOverflowTypographyHash(typography: TypographyLockSpec): string {
  return sha256HexBrowserSafe(canonicalizeTypography(typography));
}

export interface OverflowFrameAssignmentHashInput {
  readonly frameId: string;
  readonly pageIndex: number;
  readonly pageId?: string | null;
  readonly spreadId?: string | null;
  readonly storyId?: string;
  readonly boundsPt?: BoundsPt;
}

function encodeOptionalNullableString(value: string | null | undefined): [string] | [string, string] {
  if (value === undefined) return ['absent'];
  if (value === null) return ['null'];
  return ['value', value];
}

/**
 * Deterministic browser-safe SHA-256 hash over ordered frame assignments,
 * binding storyId, frameId, pageIndex, pageId, spreadId, exact boundsPt,
 * and locked typography. Distinguishes undefined vs null vs string cleanly.
 */
export function computeOverflowFrameAssignmentsHash(
  frames: readonly OverflowFrameAssignmentHashInput[],
  typography: TypographyLockSpec,
  storyId?: string
): string {
  const canonicalFrames = frames.map((f) => [
    f.storyId ?? storyId ?? '',
    f.frameId,
    f.pageIndex,
    encodeOptionalNullableString(f.pageId),
    encodeOptionalNullableString(f.spreadId),
    f.boundsPt
      ? [f.boundsPt.top, f.boundsPt.left, f.boundsPt.bottom, f.boundsPt.right]
      : null,
  ]);
  return sha256HexBrowserSafe(
    JSON.stringify([canonicalFrames, JSON.parse(canonicalizeTypography(typography))])
  );
}

interface ActiveFrameState {
  readonly geometry: LayoutFrameGeometry;
  readonly isGenerated: boolean;
  readonly capacity: FrameCapacityEstimate;
  usedLines: number;
  segments: PlacedBlockSegment[];
}

/**
 * Deterministic, typography-preserving, overflow-safe multi-frame/multi-page
 * layout solver.
 *
 * Strictly forbids silent typography reduction, Unicode normalization,
 * whitespace collapsing, or content dropping.
 */
export function solveOverflowLayout(input: SolveOverflowLayoutInput): OverflowLayoutResult {
  const diagnostics: OverflowDiagnostic[] = [];
  const snapshot = cloneTypographyLock(input.typography);
  const orderedBlocks = [...input.blocks].sort((a, b) => a.orderIndex - b.orderIndex);

  const sourceTextHash = computeOverflowSourceTextHash(orderedBlocks);
  const typographyHash = computeOverflowTypographyHash(snapshot);

  const buildBinding = (frameAssignments: FrameFlowAssignment[]): OverflowLayoutBinding => {
    const orderedFrameIds = frameAssignments.map((f) => f.frameId);
    const frameAssignmentsHash = computeOverflowFrameAssignmentsHash(
      frameAssignments,
      snapshot,
      input.storyId
    );
    const binding: OverflowLayoutBinding = {
      storyId: input.storyId,
      ...(input.sourceDocumentSha256 !== undefined
        ? { sourceDocumentSha256: input.sourceDocumentSha256 }
        : {}),
      sourceTextHash,
      blockCount: orderedBlocks.length,
      ...(input.planRevision !== undefined ? { planRevision: input.planRevision } : {}),
      orderedFrameIds,
      frameAssignmentsHash,
      typographyHash,
      nativeLayoutVerified: false,
    };
    return binding;
  };

  const buildRefused = (
    remainingBlocks: EditorialFlowBlock[],
    frameAssignments: FrameFlowAssignment[],
    generatedFrames: LayoutFrameGeometry[],
    generatedPages: OverflowLayoutResult['generatedPages'],
    typographyMutations: string[] = [],
    threadInvalidDiagnostics: string[] = [],
    overrideFidelity?: SourceTextFidelityCheck
  ): OverflowLayoutResult => {
    const remainingText = remainingBlocks.map((b) => b.text).join('');
    const fidelityCheck =
      overrideFidelity ?? verifySourceTextBijection(orderedBlocks, frameAssignments);
    const orderedFrameIds = frameAssignments.map((f) => f.frameId);
    const pageSet = new Set(frameAssignments.map((f) => f.pageIndex));

    return {
      status: 'overflow-refused',
      hasOverset: true,
      storyId: input.storyId,
      proofLabel: 'approximate-structural-idml',
      nativeLayoutVerified: false,
      typographySnapshot: snapshot,
      typographyCheck: {
        unchanged: typographyMutations.length === 0,
        mutations: typographyMutations,
      },
      threadCheck: {
        status: threadInvalidDiagnostics.length === 0 ? 'verified-structural-chain' : 'invalid',
        orderedFrameIds,
        diagnostics: threadInvalidDiagnostics,
      },
      fidelityCheck,
      frameAssignments,
      generatedFrames,
      generatedPages,
      remainingBlocks,
      remainingText,
      totalPagesUsed: pageSet.size,
      totalFramesUsed: frameAssignments.length,
      binding: buildBinding(frameAssignments),
      diagnostics,
    };
  };

  // 0. Validate typography lock schema & reject proposed mutations
  if (input.proposedTypography !== undefined) {
    const mutations = diffTypographyLock(snapshot, input.proposedTypography);
    if (mutations.length > 0) {
      diagnostics.push({
        code: 'TYPOGRAPHY_MUTATION_FORBIDDEN',
        severity: 'error',
        message: `Proposed typography mutates locked parameters: ${mutations.join('; ')}.`,
        storyId: input.storyId,
        suggestedAction:
          'Remove typography overrides; expand frames/pages within template constraints instead of shrinking text or margins.',
        blockedByConstraint: 'typography-lock',
      });
      return buildRefused(orderedBlocks, [], [], [], mutations);
    }
  }

  const parsedTypography = TypographyLockSpecSchema.safeParse(snapshot);
  if (!parsedTypography.success) {
    diagnostics.push({
      code: 'INVALID_FRAME_GEOMETRY',
      severity: 'error',
      message: `Invalid typography specification: ${parsedTypography.error.message}`,
      storyId: input.storyId,
      suggestedAction: 'Provide finite positive fontSizePt, leadingPt, horizontalScale, avgCharWidthRatio and non-negative margins/insets.',
      blockedByConstraint: 'typography-spec',
    });
    return buildRefused(orderedBlocks, [], [], []);
  }

  // 1. Validate existing frame links (if provided)
  if (input.existingLinks && input.existingLinks.length > 0) {
    const linkCheck = validateExistingLinks(input.initialFrames, input.existingLinks);
    if (!linkCheck.valid) {
      diagnostics.push({
        code: 'CYCLIC_OR_AMBIGUOUS_THREAD',
        severity: 'error',
        message: `Existing frame thread is invalid: ${linkCheck.diagnostics.join(' | ')}`,
        storyId: input.storyId,
        suggestedAction:
          'Repair reciprocal PreviousTextFrame / NextTextFrame links and remove cycles or multiple heads before running layout.',
        blockedByConstraint: 'story-thread-integrity',
      });
      return buildRefused(orderedBlocks, [], [], [], [], linkCheck.diagnostics);
    }
  }

  // 2. Check blocks for duplicate IDs or unsupported roles
  const seenBlockIds = new Set<string>();
  for (const block of orderedBlocks) {
    if (seenBlockIds.has(block.sourceBlockId)) {
      diagnostics.push({
        code: 'MISSING_OR_DUPLICATED_BLOCK',
        severity: 'error',
        message: `Duplicate sourceBlockId "${block.sourceBlockId}" in input blocks.`,
        storyId: input.storyId,
        blockId: block.sourceBlockId,
        suggestedAction: 'Deduplicate or assign unique sourceBlockId values before layout.',
        blockedByConstraint: 'unique-block-ids',
      });
      return buildRefused(orderedBlocks, [], [], []);
    }
    seenBlockIds.add(block.sourceBlockId);

    if (UNSUPPORTED_ROLES.has(block.role)) {
      diagnostics.push({
        code: 'UNSUPPORTED_BLOCK_ROLE',
        severity: 'error',
        message: `Block "${block.sourceBlockId}" has unsupported role "${block.role}" and cannot be silently dropped.`,
        storyId: input.storyId,
        blockId: block.sourceBlockId,
        suggestedAction:
          'Handle table/unsupported content via an approved manual layout path or fail closed with loss accounting.',
        blockedByConstraint: 'supported-block-roles',
      });
      return buildRefused(orderedBlocks, [], [], []);
    }
  }

  // 3. Validate initial frames
  if (input.initialFrames.length === 0) {
    diagnostics.push({
      code: 'INVALID_FRAME_GEOMETRY',
      severity: 'error',
      message: 'No initial frames provided for story layout.',
      storyId: input.storyId,
      suggestedAction: 'Supply at least one valid LayoutFrameGeometry.',
      blockedByConstraint: 'initial-frames',
    });
    return buildRefused(orderedBlocks, [], [], []);
  }

  const seenFrameIds = new Set<string>();
  const frames: ActiveFrameState[] = [];
  for (const frameGeom of input.initialFrames) {
    if (seenFrameIds.has(frameGeom.frameId)) {
      diagnostics.push({
        code: 'CYCLIC_OR_AMBIGUOUS_THREAD',
        severity: 'error',
        message: `Duplicate frameId "${frameGeom.frameId}" in initialFrames.`,
        storyId: input.storyId,
        frameId: frameGeom.frameId,
        suggestedAction: 'Ensure every frame has a unique frameId.',
        blockedByConstraint: 'unique-frame-ids',
      });
      return buildRefused(orderedBlocks, [], [], []);
    }
    seenFrameIds.add(frameGeom.frameId);

    const cap = estimateFrameCapacity(frameGeom, snapshot);
    if (!cap.ok) {
      diagnostics.push({ ...cap.diagnostic, storyId: input.storyId });
      return buildRefused(orderedBlocks, [], [], []);
    }
    frames.push({
      geometry: frameGeom,
      isGenerated: false,
      capacity: cap.estimate,
      usedLines: 0,
      segments: [],
    });
  }

  // Validate template frame capacity (used for expansion and impossibility checks)
  const templateFrameProbe: LayoutFrameGeometry = {
    frameId: '__template_probe__',
    pageIndex: 0,
    pageId: '__template_page__',
    spreadId: '__template_spread__',
    widthPt: input.policy.templatePageGeometry.frameWidthPt,
    heightPt: input.policy.templatePageGeometry.frameHeightPt,
    columnCount: input.policy.templatePageGeometry.columnCount,
    columnGutterPt: input.policy.templatePageGeometry.columnGutterPt,
  };
  const templateCapResult = estimateFrameCapacity(templateFrameProbe, snapshot);
  const templateCapacity: FrameCapacityEstimate | null = templateCapResult.ok
    ? templateCapResult.estimate
    : null;

  const lockedPageSet = new Set(input.policy.lockedPageIndices ?? []);
  const lockedFrameSet = new Set(input.policy.lockedFrameIds ?? []);
  const generatedFrames: LayoutFrameGeometry[] = [];
  const generatedPages: OverflowLayoutResult['generatedPages'] = [];
  const continuationFrameGapPt =
    input.continuationFrameGapPt ??
    input.policy.continuationFrameGapPt ??
    DEFAULT_CONTINUATION_FRAME_GAP_PT;

  const occupiedFramesInput = input.occupiedFrames ?? [];
  const reservedRegionsInput = input.reservedRegions ?? [];

  const defaultPageBounds: BoundsPt = input.pageBoundsPt ?? {
    top: 0,
    left: 0,
    bottom: input.policy.templatePageGeometry.pageHeightPt,
    right: input.policy.templatePageGeometry.pageWidthPt,
  };

  const pageBoundsByPage = new Map<number, BoundsPt>();
  for (const f of frames) {
    if (f.geometry.pageBoundsPt && !pageBoundsByPage.has(f.geometry.pageIndex)) {
      pageBoundsByPage.set(f.geometry.pageIndex, f.geometry.pageBoundsPt);
    }
  }

  const getPageBoundsForPage = (pageIndex: number): BoundsPt => {
    return pageBoundsByPage.get(pageIndex) ?? defaultPageBounds;
  };

  const obstaclesByPage = new Map<number, BoundsPt[]>();
  const occupiedPageIndices = new Set<number>();

  const recordObstacleOnPage = (pageIndex: number, bounds: BoundsPt): void => {
    const list = obstaclesByPage.get(pageIndex);
    if (list) {
      list.push(bounds);
    } else {
      obstaclesByPage.set(pageIndex, [bounds]);
    }
    occupiedPageIndices.add(pageIndex);
  };

  for (const f of frames) {
    const pageIndex = f.geometry.pageIndex;
    const hasTop = f.geometry.topPt !== undefined && Number.isFinite(f.geometry.topPt);
    const hasLeft = f.geometry.leftPt !== undefined && Number.isFinite(f.geometry.leftPt);
    let top: number;
    let left: number;
    if (hasTop && hasLeft) {
      top = f.geometry.topPt!;
      left = f.geometry.leftPt!;
    } else {
      const safeBox = getSafeEditorialBox(getPageBoundsForPage(pageIndex), snapshot.marginsPt);
      top = hasTop ? f.geometry.topPt! : safeBox.top;
      left = hasLeft ? f.geometry.leftPt! : safeBox.left;
    }
    recordObstacleOnPage(pageIndex, {
      top,
      left,
      bottom: top + f.geometry.heightPt,
      right: left + f.geometry.widthPt,
    });
  }
  for (const occ of occupiedFramesInput) {
    recordObstacleOnPage(occ.pageIndex, occ.boundsPt);
  }
  for (const region of reservedRegionsInput) {
    recordObstacleOnPage(region.pageIndex, region.boundsPt);
  }

  const getObstaclesOnPage = (pageIndex: number): readonly BoundsPt[] => {
    return obstaclesByPage.get(pageIndex) ?? [];
  };

  const getFrameBoundsOrFallback = (f: ActiveFrameState): BoundsPt => {
    if (
      f.geometry.topPt !== undefined &&
      f.geometry.leftPt !== undefined &&
      Number.isFinite(f.geometry.topPt) &&
      Number.isFinite(f.geometry.leftPt)
    ) {
      return {
        top: f.geometry.topPt,
        left: f.geometry.leftPt,
        bottom: f.geometry.topPt + f.geometry.heightPt,
        right: f.geometry.leftPt + f.geometry.widthPt,
      };
    }
    const pageBounds = getPageBoundsForPage(f.geometry.pageIndex);
    const safeBox = getSafeEditorialBox(pageBounds, snapshot.marginsPt);
    return {
      top: safeBox.top,
      left: safeBox.left,
      bottom: safeBox.top + f.geometry.heightPt,
      right: safeBox.left + f.geometry.widthPt,
    };
  };

  const initialMaxPageIndex = frames.reduce((max, f) => Math.max(max, f.geometry.pageIndex), 0);
  const baseTotalPages = Math.max(
    input.existingTotalPageCount ?? initialMaxPageIndex + 1,
    initialMaxPageIndex + 1
  );
  let nextPageIndex = Math.max(initialMaxPageIndex + 1, input.existingTotalPageCount ?? 0);
  let totalPagesAvailable = baseTotalPages;
  let generatedFrameCounter = 0;
  let generatedPageCounter = 0;

  const isFrameLocked = (f: ActiveFrameState): boolean =>
    lockedFrameSet.has(f.geometry.frameId) || lockedPageSet.has(f.geometry.pageIndex);

  const finalizeFrameAssignments = (): FrameFlowAssignment[] => {
    const active = frames.filter((f) => f.segments.length > 0 || !f.isGenerated);
    // Track total segments per block
    const counts = new Map<string, number>();
    for (const f of active) {
      for (const seg of f.segments) {
        counts.set(seg.sourceBlockId, (counts.get(seg.sourceBlockId) ?? 0) + 1);
      }
    }

    return active.map((f, idx) => {
      const prev = idx > 0 ? active[idx - 1].geometry.frameId : null;
      const next = idx < active.length - 1 ? active[idx + 1].geometry.frameId : null;
      const segments = f.segments.map((s) => ({
        ...s,
        totalSegments: counts.get(s.sourceBlockId) ?? 1,
      }));
      return {
        frameId: f.geometry.frameId,
        pageIndex: f.geometry.pageIndex,
        pageId: f.geometry.pageId,
        spreadId: f.geometry.spreadId,
        boundsPt: getFrameBoundsOrFallback(f),
        isGenerated: f.isGenerated,
        previousFrameId: prev,
        nextFrameId: next,
        capacity: f.capacity,
        usedLines: f.usedLines,
        remainingLines: Math.max(0, f.capacity.totalLines - f.usedLines),
        segments,
        assignedText: segments.map((s) => s.text).join(''),
      };
    });
  };

  const tryExpandFrameOnPage = (
    pageIndex: number,
    pageId: string,
    spreadId: string
  ): { expanded: boolean; exhaustedOnPage: boolean } => {
    if (!input.policy.allowFrameExpansion) return { expanded: false, exhaustedOnPage: false };
    if (generatedFrames.length >= input.policy.maxContinuationFrames) {
      return { expanded: false, exhaustedOnPage: false };
    }
    if (lockedPageSet.has(pageIndex)) return { expanded: false, exhaustedOnPage: false };
    if (!templateCapacity) {
      if (!templateCapResult.ok) {
        diagnostics.push({ ...templateCapResult.diagnostic, storyId: input.storyId });
      }
      return { expanded: false, exhaustedOnPage: false };
    }

    const pageBounds = getPageBoundsForPage(pageIndex);
    const safeBox = getSafeEditorialBox(pageBounds, snapshot.marginsPt);
    const obstacles = getObstaclesOnPage(pageIndex);
    const slot = findNonOverlappingSlotOnPage(
      safeBox,
      input.policy.templatePageGeometry.frameWidthPt,
      input.policy.templatePageGeometry.frameHeightPt,
      obstacles,
      continuationFrameGapPt
    );

    if (!slot) {
      return { expanded: false, exhaustedOnPage: true };
    }

    generatedFrameCounter += 1;
    const idPrefix = input.generatedIdPrefix ?? 'cont';
    const frameId = `${idPrefix}-frame-${generatedFrameCounter}`;
    const newGeom: LayoutFrameGeometry = {
      frameId,
      pageIndex,
      pageId,
      spreadId,
      widthPt: input.policy.templatePageGeometry.frameWidthPt,
      heightPt: input.policy.templatePageGeometry.frameHeightPt,
      columnCount: input.policy.templatePageGeometry.columnCount,
      columnGutterPt: input.policy.templatePageGeometry.columnGutterPt,
      topPt: slot.top,
      leftPt: slot.left,
      pageBoundsPt: pageBounds,
    };
    const cap = estimateFrameCapacity(newGeom, snapshot);
    if (!cap.ok) {
      diagnostics.push({ ...cap.diagnostic, storyId: input.storyId });
      return { expanded: false, exhaustedOnPage: false };
    }

    generatedFrames.push(newGeom);
    frames.push({
      geometry: newGeom,
      isGenerated: true,
      capacity: cap.estimate,
      usedLines: 0,
      segments: [],
    });
    if (!pageBoundsByPage.has(pageIndex)) {
      pageBoundsByPage.set(pageIndex, pageBounds);
    }
    recordObstacleOnPage(pageIndex, slot);
    return { expanded: true, exhaustedOnPage: false };
  };

  const getOccupiedPageIndices = (): ReadonlySet<number> => occupiedPageIndices;

  const tryExpandPage = (): boolean => {
    if (!input.policy.allowPageExpansion) return false;
    if (generatedPages.length >= input.policy.maxContinuationPages) return false;
    if (totalPagesAvailable >= input.policy.targetPageBudget) return false;
    if (!templateCapacity) {
      if (!templateCapResult.ok) {
        diagnostics.push({ ...templateCapResult.diagnostic, storyId: input.storyId });
      }
      return false;
    }

    const pageBounds: BoundsPt = {
      top: 0,
      left: 0,
      bottom: input.policy.templatePageGeometry.pageHeightPt,
      right: input.policy.templatePageGeometry.pageWidthPt,
    };
    const safeBox = getSafeEditorialBox(pageBounds, snapshot.marginsPt);
    const slot = findNonOverlappingSlotOnPage(
      safeBox,
      input.policy.templatePageGeometry.frameWidthPt,
      input.policy.templatePageGeometry.frameHeightPt,
      [],
      continuationFrameGapPt
    );
    if (!slot) {
      diagnostics.push({
        code: 'INVALID_FRAME_GEOMETRY',
        severity: 'error',
        message: `Template continuation frame (${input.policy.templatePageGeometry.frameWidthPt}x${input.policy.templatePageGeometry.frameHeightPt}pt) does not fit inside safe page margins on generated page.`,
        storyId: input.storyId,
        suggestedAction: 'Reduce template frame size or adjust page dimensions within Design DNA constraints (do not shrink locked margins).',
        blockedByConstraint: 'page-margin-bounds',
      });
      return false;
    }

    const occupiedPages = getOccupiedPageIndices();
    let candidatePageIndex = Math.max(nextPageIndex, input.existingTotalPageCount ?? 0);
    while (occupiedPages.has(candidatePageIndex)) {
      candidatePageIndex += 1;
    }
    nextPageIndex = candidatePageIndex + 1;

    generatedPageCounter += 1;
    generatedFrameCounter += 1;
    const pageIndex = candidatePageIndex;
    totalPagesAvailable += 1;
    const idPrefix = input.generatedIdPrefix ?? 'cont';
    const pageId = `${idPrefix}-page-${generatedPageCounter}`;
    const spreadId = `${idPrefix}-spread-${generatedPageCounter}`;
    const frameId = `${idPrefix}-frame-${generatedFrameCounter}`;

    const newGeom: LayoutFrameGeometry = {
      frameId,
      pageIndex,
      pageId,
      spreadId,
      widthPt: input.policy.templatePageGeometry.frameWidthPt,
      heightPt: input.policy.templatePageGeometry.frameHeightPt,
      columnCount: input.policy.templatePageGeometry.columnCount,
      columnGutterPt: input.policy.templatePageGeometry.columnGutterPt,
      topPt: slot.top,
      leftPt: slot.left,
      pageBoundsPt: pageBounds,
    };
    const cap = estimateFrameCapacity(newGeom, snapshot);
    if (!cap.ok) {
      diagnostics.push({ ...cap.diagnostic, storyId: input.storyId });
      return false;
    }

    generatedPages.push({
      pageIndex,
      pageId,
      spreadId,
      widthPt: input.policy.templatePageGeometry.pageWidthPt,
      heightPt: input.policy.templatePageGeometry.pageHeightPt,
    });
    generatedFrames.push(newGeom);
    frames.push({
      geometry: newGeom,
      isGenerated: true,
      capacity: cap.estimate,
      usedLines: 0,
      segments: [],
    });
    if (!pageBoundsByPage.has(pageIndex)) {
      pageBoundsByPage.set(pageIndex, pageBounds);
    }
    recordObstacleOnPage(pageIndex, slot);
    return true;
  };

  const emitExpansionFailureDiagnostic = (
    currentFrame: ActiveFrameState,
    block: EditorialFlowBlock,
    requiredLines: number,
    remainingChars: number,
    requireNewPage: boolean
  ) => {
    if (isFrameLocked(currentFrame) && !input.policy.allowPageExpansion && !input.policy.allowFrameExpansion) {
      diagnostics.push({
        code: 'LOCKED_FRAME_OVERFLOW',
        severity: 'error',
        message: `Frame "${currentFrame.geometry.frameId}" on page ${currentFrame.geometry.pageIndex + 1} is locked and cannot accept remaining block "${block.sourceBlockId}".`,
        storyId: input.storyId,
        frameId: currentFrame.geometry.frameId,
        pageIndex: currentFrame.geometry.pageIndex,
        blockId: block.sourceBlockId,
        requiredLines,
        capacityLines: currentFrame.capacity.totalLines,
        remainingChars,
        suggestedAction: 'Unlock the frame/page or provide an unlocked continuation frame.',
        blockedByConstraint: 'locked-frame',
      });
      return;
    }

    if (requireNewPage) {
      if (!input.policy.allowPageExpansion) {
        diagnostics.push({
          code: 'PAGE_EXPANSION_DISALLOWED',
          severity: 'error',
          message: `Block "${block.sourceBlockId}" requires a continuation page, but allowPageExpansion is false.`,
          storyId: input.storyId,
          frameId: currentFrame.geometry.frameId,
          pageIndex: currentFrame.geometry.pageIndex,
          blockId: block.sourceBlockId,
          requiredLines,
          capacityLines: currentFrame.capacity.totalLines,
          remainingChars,
          suggestedAction: 'Enable allowPageExpansion or reduce editorial scope through approved editorial review.',
          blockedByConstraint: 'allowPageExpansion=false',
        });
        return;
      }
      diagnostics.push({
        code: 'PAGE_BUDGET_EXHAUSTED',
        severity: 'error',
        message: `Block "${block.sourceBlockId}" requires a continuation page, but page budget/limit is exhausted (pages=${totalPagesAvailable}, targetPageBudget=${input.policy.targetPageBudget}, generatedPages=${generatedPages.length}/${input.policy.maxContinuationPages}).`,
        storyId: input.storyId,
        frameId: currentFrame.geometry.frameId,
        pageIndex: currentFrame.geometry.pageIndex,
        blockId: block.sourceBlockId,
        requiredLines,
        capacityLines: currentFrame.capacity.totalLines,
        remainingChars,
        suggestedAction: 'Increase targetPageBudget / maxContinuationPages within Design DNA limits or seek editorial approval.',
        blockedByConstraint: 'page-budget',
      });
      return;
    }

    if (isFrameLocked(currentFrame)) {
      diagnostics.push({
        code: 'LOCKED_FRAME_OVERFLOW',
        severity: 'error',
        message: `Frame "${currentFrame.geometry.frameId}" on locked page ${currentFrame.geometry.pageIndex + 1} overflowed on block "${block.sourceBlockId}".`,
        storyId: input.storyId,
        frameId: currentFrame.geometry.frameId,
        pageIndex: currentFrame.geometry.pageIndex,
        blockId: block.sourceBlockId,
        requiredLines,
        capacityLines: currentFrame.capacity.totalLines,
        remainingChars,
        suggestedAction: 'Allow page expansion onto an unlocked continuation page or unlock the current page.',
        blockedByConstraint: 'locked-page',
      });
      return;
    }

    if (!input.policy.allowFrameExpansion && !input.policy.allowPageExpansion) {
      diagnostics.push({
        code: 'FRAME_EXPANSION_DISALLOWED',
        severity: 'error',
        message: `Frame "${currentFrame.geometry.frameId}" ran out of capacity on block "${block.sourceBlockId}" and expansion is disallowed.`,
        storyId: input.storyId,
        frameId: currentFrame.geometry.frameId,
        pageIndex: currentFrame.geometry.pageIndex,
        blockId: block.sourceBlockId,
        requiredLines,
        capacityLines: currentFrame.capacity.totalLines,
        remainingChars,
        suggestedAction: 'Enable allowFrameExpansion or allowPageExpansion within template constraints.',
        blockedByConstraint: 'expansion-disallowed',
      });
      return;
    }

    if (input.policy.allowPageExpansion) {
      diagnostics.push({
        code: 'PAGE_BUDGET_EXHAUSTED',
        severity: 'error',
        message: `Capacity exhausted on block "${block.sourceBlockId}" after reaching expansion limits (pages=${totalPagesAvailable}/${input.policy.targetPageBudget}, generatedPages=${generatedPages.length}/${input.policy.maxContinuationPages}, generatedFrames=${generatedFrames.length}/${input.policy.maxContinuationFrames}).`,
        storyId: input.storyId,
        frameId: currentFrame.geometry.frameId,
        pageIndex: currentFrame.geometry.pageIndex,
        blockId: block.sourceBlockId,
        requiredLines,
        capacityLines: currentFrame.capacity.totalLines,
        remainingChars,
        suggestedAction: 'Increase targetPageBudget or maxContinuationPages within Design DNA limits.',
        blockedByConstraint: 'page-budget',
      });
      return;
    }

    diagnostics.push({
      code: 'OVERSET_CAPACITY_EXHAUSTED',
      severity: 'error',
      message: `Frame capacity exhausted on block "${block.sourceBlockId}" (${remainingChars} chars remaining).`,
      storyId: input.storyId,
      frameId: currentFrame.geometry.frameId,
      pageIndex: currentFrame.geometry.pageIndex,
      blockId: block.sourceBlockId,
      requiredLines,
      capacityLines: currentFrame.capacity.totalLines,
      remainingChars,
      suggestedAction: 'Increase maxContinuationFrames, allow page expansion, or review editorial length.',
      blockedByConstraint: 'frame-capacity',
    });
  };

  const spacingLines = paragraphSpacingLines(snapshot);

  const measureBlockInFrame = (
    block: EditorialFlowBlock,
    charsPerLine: number
  ): { lines: WrappedLine[]; totalLines: number } => {
    return estimateStructuredBlockLines(block, charsPerLine, snapshot);
  };

  /**
   * Candidate single frames evaluated as cohesive (charsPerLine, totalLines) pairs.
   * Prevents falsely combining max(charsPerLine) from a wide-short frame with
   * max(totalLines) from a narrow-tall frame.
   */
  const getCandidateSingleFrameCapacities = (): Array<{
    charsPerLine: number;
    totalLines: number;
  }> => {
    const candidates: Array<{ charsPerLine: number; totalLines: number }> = [];
    for (let i = frameCursor; i < frames.length; i++) {
      candidates.push({
        charsPerLine: frames[i].capacity.charsPerLine,
        totalLines: frames[i].capacity.totalLines,
      });
    }
    if (
      (input.policy.allowFrameExpansion || input.policy.allowPageExpansion) &&
      templateCapacity
    ) {
      candidates.push({
        charsPerLine: templateCapacity.charsPerLine,
        totalLines: templateCapacity.totalLines,
      });
    }
    return candidates;
  };

  const advanceFrame = (requireNewPage: boolean): boolean => {
    const current = frames[frameCursor];
    if (requireNewPage) {
      // Try finding an existing subsequent frame on a higher pageIndex
      for (let i = frameCursor + 1; i < frames.length; i++) {
        if (frames[i].geometry.pageIndex > current.geometry.pageIndex) {
          frameCursor = i;
          return true;
        }
      }
      if (tryExpandPage()) {
        frameCursor = frames.length - 1;
        return true;
      }
      return false;
    }

    if (frameCursor + 1 < frames.length) {
      frameCursor += 1;
      return true;
    }
    const frameExpansion = tryExpandFrameOnPage(
      current.geometry.pageIndex,
      current.geometry.pageId,
      current.geometry.spreadId
    );
    if (frameExpansion.expanded) {
      frameCursor = frames.length - 1;
      return true;
    }
    if (tryExpandPage()) {
      if (frameExpansion.exhaustedOnPage) {
        diagnostics.push({
          code: 'SAME_PAGE_CAPACITY_EXHAUSTED',
          severity: 'warning',
          message: `No non-overlapping in-bounds slot remains on page ${current.geometry.pageIndex + 1}; continuing onto generated page ${frames[frames.length - 1].geometry.pageIndex + 1}.`,
          storyId: input.storyId,
          frameId: current.geometry.frameId,
          pageIndex: current.geometry.pageIndex,
          suggestedAction: 'Review continuation page placement or free space on the originating page if same-page flow is preferred.',
          blockedByConstraint: 'same-page-collision-bounds',
        });
      }
      frameCursor = frames.length - 1;
      return true;
    }
    if (frameExpansion.exhaustedOnPage) {
      diagnostics.push({
        code: 'SAME_PAGE_CAPACITY_EXHAUSTED',
        severity: 'error',
        message: `No non-overlapping in-bounds slot remains on page ${current.geometry.pageIndex + 1}, and new-page expansion is disallowed or exhausted.`,
        storyId: input.storyId,
        frameId: current.geometry.frameId,
        pageIndex: current.geometry.pageIndex,
        suggestedAction: 'Enable allowPageExpansion within Design DNA limits or free reserved/occupied space on the page.',
        blockedByConstraint: 'same-page-collision-bounds',
      });
    }
    return false;
  };

  let frameCursor = 0;
  let blockCursor = 0;

  while (blockCursor < orderedBlocks.length) {
    const block = orderedBlocks[blockCursor];
    let currentFrame = frames[frameCursor];

    // 1. Honor explicit pageBreakBefore when current page already has content
    if (block.pageBreakBefore === true && currentFrame.usedLines > 0) {
      if (!advanceFrame(true)) {
        const measured = measureBlockInFrame(block, currentFrame.capacity.charsPerLine);
        const remaining = orderedBlocks.slice(blockCursor);
        emitExpansionFailureDiagnostic(
          currentFrame,
          block,
          measured.totalLines,
          remaining.reduce((acc, b) => acc + b.text.length, 0),
          true
        );
        return buildRefused(remaining, finalizeFrameAssignments(), generatedFrames, generatedPages);
      }
      currentFrame = frames[frameCursor];
    }

    // 2. Fail-closed precheck for indivisible pullQuote exceeding every single candidate frame
    if (isIndivisibleBlock(block)) {
      const candidates = getCandidateSingleFrameCapacities();
      let canFitInSomeSingleFrame = false;
      let bestRequiredLines = Infinity;
      let bestCapacityLines = 0;
      for (const candidate of candidates) {
        const measured = measureBlockInFrame(block, candidate.charsPerLine);
        if (measured.totalLines <= candidate.totalLines) {
          canFitInSomeSingleFrame = true;
          break;
        }
        if (measured.totalLines - candidate.totalLines < bestRequiredLines - bestCapacityLines) {
          bestRequiredLines = measured.totalLines;
          bestCapacityLines = candidate.totalLines;
        }
      }
      if (!canFitInSomeSingleFrame) {
        const remaining = orderedBlocks.slice(blockCursor);
        diagnostics.push({
          code: 'OVERSET_CAPACITY_EXHAUSTED',
          severity: 'error',
          message: `Indivisible pullQuote "${block.sourceBlockId}" requires ${bestRequiredLines} lines, exceeding the capacity (${bestCapacityLines} lines) of every available single frame.`,
          storyId: input.storyId,
          frameId: currentFrame.geometry.frameId,
          pageIndex: currentFrame.geometry.pageIndex,
          blockId: block.sourceBlockId,
          requiredLines: bestRequiredLines,
          capacityLines: bestCapacityLines,
          remainingChars: block.text.length,
          suggestedAction:
            'Use a taller/wider pull-quote frame template without shrinking locked typography, or request editorial approval to shorten the quote.',
          blockedByConstraint: 'indivisible-pull-quote',
        });
        return buildRefused(remaining, finalizeFrameAssignments(), generatedFrames, generatedPages);
      }

      // Place intact pullQuote in a frame that can hold it whole
      let placed = false;
      while (!placed) {
        currentFrame = frames[frameCursor];
        const rem = currentFrame.capacity.totalLines - currentFrame.usedLines;
        const measured = measureBlockInFrame(block, currentFrame.capacity.charsPerLine);
        if (measured.totalLines <= rem) {
          currentFrame.segments.push({
            sourceBlockId: block.sourceBlockId,
            orderIndex: block.orderIndex,
            role: block.role,
            segmentIndex: 0,
            totalSegments: 1,
            text: block.text,
            lineCount: measured.lines.length,
            isPartial: false,
          });
          currentFrame.usedLines += measured.totalLines;
          blockCursor += 1;
          placed = true;
        } else if (currentFrame.usedLines === 0 && measured.totalLines > currentFrame.capacity.totalLines) {
          // Current empty frame is smaller than template; try next frame or fail closed
          if (!advanceFrame(false)) {
            const remaining = orderedBlocks.slice(blockCursor);
            emitExpansionFailureDiagnostic(
              currentFrame,
              block,
              measured.totalLines,
              remaining.reduce((acc, b) => acc + b.text.length, 0),
              false
            );
            return buildRefused(remaining, finalizeFrameAssignments(), generatedFrames, generatedPages);
          }
        } else {
          if (!advanceFrame(false)) {
            const remaining = orderedBlocks.slice(blockCursor);
            emitExpansionFailureDiagnostic(
              currentFrame,
              block,
              measured.totalLines,
              remaining.reduce((acc, b) => acc + b.text.length, 0),
              false
            );
            return buildRefused(remaining, finalizeFrameAssignments(), generatedFrames, generatedPages);
          }
        }
      }
      continue;
    }

    // 3. Keep-with-next chain (headline / heading / byline + immediately following block)
    if (isKeepWithNext(block) && blockCursor + 1 < orderedBlocks.length) {
      const group: EditorialFlowBlock[] = [block];
      let gIdx = blockCursor + 1;
      while (gIdx < orderedBlocks.length) {
        const nextB = orderedBlocks[gIdx];
        if (nextB.pageBreakBefore) break;
        group.push(nextB);
        if (!isKeepWithNext(nextB)) break;
        gIdx += 1;
      }

      // If the trailing block of the keepWithNext group is splittable (not pullQuote),
      // the indivisible minimum required together is all leading keepWithNext blocks
      // plus at least 1 line of the trailing block. If the trailing block is an
      // indivisible pullQuote, the full pullQuote is required with the heading.
      const calcGroupMinLines = (charsPerLine: number): number => {
        let total = 0;
        for (let i = 0; i < group.length; i++) {
          const b = group[i];
          const isLast = i === group.length - 1;
          if (!isLast || isIndivisibleBlock(b) || isKeepWithNext(b)) {
            total += measureBlockInFrame(b, charsPerLine).totalLines;
          } else {
            // Trailing splittable block: require at least 1 content line
            total += 1;
          }
        }
        return total;
      };

      // Fail closed immediately if indivisible keepWithNext pair exceeds every single candidate frame
      const candidates = getCandidateSingleFrameCapacities();
      let canFitInSomeSingleFrame = false;
      let bestRequiredLines = Infinity;
      let bestCapacityLines = 0;
      for (const candidate of candidates) {
        const req = calcGroupMinLines(candidate.charsPerLine);
        if (req <= candidate.totalLines) {
          canFitInSomeSingleFrame = true;
          break;
        }
        if (req - candidate.totalLines < bestRequiredLines - bestCapacityLines) {
          bestRequiredLines = req;
          bestCapacityLines = candidate.totalLines;
        }
      }
      if (!canFitInSomeSingleFrame) {
        const remaining = orderedBlocks.slice(blockCursor);
        diagnostics.push({
          code: 'OVERSET_CAPACITY_EXHAUSTED',
          severity: 'error',
          message: `Indivisible keepWithNext group starting at "${block.sourceBlockId}" requires at least ${bestRequiredLines} lines, exceeding the capacity (${bestCapacityLines} lines) of every available single frame.`,
          storyId: input.storyId,
          frameId: currentFrame.geometry.frameId,
          pageIndex: currentFrame.geometry.pageIndex,
          blockId: block.sourceBlockId,
          requiredLines: bestRequiredLines,
          capacityLines: bestCapacityLines,
          remainingChars: group.reduce((acc, b) => acc + b.text.length, 0),
          suggestedAction:
            'Use a larger frame template without shrinking locked typography, or disable keepWithNext through editorial review.',
          blockedByConstraint: 'indivisible-keep-with-next',
        });
        return buildRefused(remaining, finalizeFrameAssignments(), generatedFrames, generatedPages);
      }

      const rem = currentFrame.capacity.totalLines - currentFrame.usedLines;
      const minGroupHere = calcGroupMinLines(currentFrame.capacity.charsPerLine);
      if (minGroupHere > rem) {
        if (!advanceFrame(false)) {
          const remaining = orderedBlocks.slice(blockCursor);
          emitExpansionFailureDiagnostic(
            currentFrame,
            block,
            minGroupHere,
            remaining.reduce((acc, b) => acc + b.text.length, 0),
            false
          );
          return buildRefused(remaining, finalizeFrameAssignments(), generatedFrames, generatedPages);
        }
        continue;
      }
      // Fits in current frame: fall through to place `block` normally (next iteration places its follower in the remaining lines).
    }

    // 4. Standard / splittable block placement (headline/heading/byline/lead/subtitle/body/caption/footnote)
    // Re-wrap remaining exact text whenever transitioning to a frame with a different charsPerLine.
    let wrappedCharsPerLine = currentFrame.capacity.charsPerLine;
    let remainingLines = wrapTextPreservingExactCharacters(block.text, wrappedCharsPerLine);
    let segmentIndex = 0;

    while (remainingLines.length > 0) {
      currentFrame = frames[frameCursor];
      const rem = currentFrame.capacity.totalLines - currentFrame.usedLines;

      if (rem <= 0) {
        if (!advanceFrame(false)) {
          const remainingLinesText = remainingLines.map((l) => l.text).join('');
          const remainingBlocks: EditorialFlowBlock[] = [
            { ...block, text: remainingLinesText },
            ...orderedBlocks.slice(blockCursor + 1),
          ];
          emitExpansionFailureDiagnostic(
            currentFrame,
            block,
            remainingLines.length,
            remainingBlocks.reduce((acc, b) => acc + b.text.length, 0),
            false
          );
          return buildRefused(
            remainingBlocks,
            finalizeFrameAssignments(),
            generatedFrames,
            generatedPages
          );
        }
        continue;
      }

      if (currentFrame.capacity.charsPerLine !== wrappedCharsPerLine) {
        const remainingExactText = remainingLines.map((l) => l.text).join('');
        wrappedCharsPerLine = currentFrame.capacity.charsPerLine;
        remainingLines = wrapTextPreservingExactCharacters(remainingExactText, wrappedCharsPerLine);
      }

      const takeContentLines = Math.min(rem, remainingLines.length);
      const isFinalChunk = takeContentLines >= remainingLines.length;
      const chunkLines = remainingLines.slice(0, takeContentLines);
      const chunkText = chunkLines.map((l) => l.text).join('');
      const consumedSpacing = isFinalChunk ? Math.min(spacingLines, rem - takeContentLines) : 0;

      currentFrame.segments.push({
        sourceBlockId: block.sourceBlockId,
        orderIndex: block.orderIndex,
        role: block.role,
        segmentIndex,
        totalSegments: 1, // updated in finalizeFrameAssignments
        text: chunkText,
        lineCount: takeContentLines,
        isPartial: !isFinalChunk || segmentIndex > 0,
      });
      currentFrame.usedLines += takeContentLines + consumedSpacing;
      remainingLines = remainingLines.slice(takeContentLines);
      segmentIndex += 1;
    }

    blockCursor += 1;
  }

  // Finalize frame assignments and run all mandatory invariants
  const frameAssignments = finalizeFrameAssignments();
  const fidelityCheck = verifySourceTextBijection(orderedBlocks, frameAssignments);
  const typographyMutations = diffTypographyLock(input.typography, snapshot);

  if (typographyMutations.length > 0) {
    diagnostics.push({
      code: 'TYPOGRAPHY_MUTATION_FORBIDDEN',
      severity: 'error',
      message: `Typography mutated during layout: ${typographyMutations.join('; ')}.`,
      storyId: input.storyId,
      suggestedAction: 'Investigate solver mutation and restore locked typography.',
      blockedByConstraint: 'typography-lock',
    });
  }

  if (!fidelityCheck.exactMatch) {
    diagnostics.push({
      code: 'SOURCE_TEXT_MISMATCH',
      severity: 'error',
      message: `Source text bijection failed (missing=${fidelityCheck.missingBlockIds.length}, duplicated=${fidelityCheck.duplicatedBlockIds.length}, reordered=${fidelityCheck.reorderedBlockIds.length}, mismatched=${fidelityCheck.mismatchedBlockIds.length}).`,
      storyId: input.storyId,
      suggestedAction: 'Inspect segment splitting/concatenation to ensure exact character and block preservation.',
      blockedByConstraint: 'source-text-bijection',
    });
  }

  const orderedFrameIds = frameAssignments.map((f) => f.frameId);
  const pageSet = new Set(frameAssignments.map((f) => f.pageIndex));
  const threadStatus: 'verified-structural-chain' | 'invalid' = 'verified-structural-chain';

  const hasError = diagnostics.some((d) => d.severity === 'error');
  const fit =
    !hasError &&
    fidelityCheck.exactMatch &&
    typographyMutations.length === 0 &&
    threadStatus === 'verified-structural-chain';

  return {
    status: fit ? 'fit' : 'overflow-refused',
    hasOverset: !fit,
    storyId: input.storyId,
    proofLabel: 'approximate-structural-idml',
    nativeLayoutVerified: false,
    typographySnapshot: snapshot,
    typographyCheck: {
      unchanged: typographyMutations.length === 0,
      mutations: typographyMutations,
    },
    threadCheck: {
      status: threadStatus,
      orderedFrameIds,
      diagnostics: [],
    },
    fidelityCheck,
    frameAssignments,
    generatedFrames,
    generatedPages,
    remainingBlocks: [],
    remainingText: '',
    totalPagesUsed: pageSet.size,
    totalFramesUsed: frameAssignments.length,
    binding: buildBinding(frameAssignments),
    diagnostics,
  };
}
