import { z } from 'zod';

/**
 * Shared Zod schemas, domain types, typography lock contracts, and block
 * classification predicates for the browser-safe overflow layout solver.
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

export interface WrappedLine {
  readonly text: string;
  readonly visualWidth: number;
}

export interface OverflowFrameAssignmentHashInput {
  readonly frameId: string;
  readonly pageIndex: number;
  readonly pageId?: string | null;
  readonly spreadId?: string | null;
  readonly storyId?: string;
  readonly boundsPt?: BoundsPt;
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

export const KEEP_WITH_NEXT_DEFAULT_ROLES = new Set<EditorialFlowBlockRole>([
  'headline',
  'heading',
  'byline',
]);

export const UNSUPPORTED_ROLES = new Set<EditorialFlowBlockRole>(['unsupported']);

export function cloneTypographyLock(spec: TypographyLockSpec): TypographyLockSpec {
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

export function paragraphSpacingLines(typography: TypographyLockSpec): number {
  const totalSpacingPt = typography.paragraphSpaceBeforePt + typography.paragraphSpaceAfterPt;
  if (totalSpacingPt <= 0) return 0;
  return Math.ceil(totalSpacingPt / typography.leadingPt);
}

export function isKeepWithNext(block: EditorialFlowBlock): boolean {
  if (block.keepWithNext !== undefined) return block.keepWithNext;
  return KEEP_WITH_NEXT_DEFAULT_ROLES.has(block.role);
}

export function isIndivisibleBlock(block: EditorialFlowBlock): boolean {
  return block.role === 'pullQuote';
}
