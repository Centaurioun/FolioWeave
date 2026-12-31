import { z } from 'zod';
import { SCHEMA_VERSION } from './schema-version.ts';

// ---------------------------------------------------------------------------
// 2. IDML STRUCTURAL INSPECTION CONTRACTS (Section 5.1, 5.2)
// ---------------------------------------------------------------------------

export const ZipManifestEntrySchema = z.object({
  path: z.string(),
  compressedBytes: z.number().int().nonnegative(),
  uncompressedBytes: z.number().int().nonnegative(),
  compressionRatio: z.number().nonnegative(),
  category: z.enum([
    'designmap',
    'story',
    'spread',
    'master-spread',
    'styles',
    'graphic',
    'fonts',
    'preferences',
    'metadata',
    'other',
  ]),
});

export type ZipManifestEntry = z.infer<typeof ZipManifestEntrySchema>;

export const IdmlStoryRecordSchema = z.object({
  storyId: z.string().min(1),
  filePath: z.string().min(1),
  storyTitle: z.string().optional(),
  characterCount: z.number().int().nonnegative(),
  wordCount: z.number().int().nonnegative(),
  paragraphCount: z.number().int().nonnegative(),
  sampleExcerpt: z.string(),
  appliedParagraphStyles: z.array(z.string()),
  appliedCharacterStyles: z.array(z.string()),
  referencedByFrameIds: z.array(z.string()),
  referencedOnSpreadIds: z.array(z.string()),
  referencedByMasterFrameIds: z.array(z.string()).default([]),
  referencedOnMasterSpreadIds: z.array(z.string()).default([]),
  isActive: z.boolean(), // referenced by >= 1 visible TextFrame on a document-spread
  storyContext: z
    .enum(['document-active', 'master-spread-only', 'hidden-only', 'orphan'])
    .default('document-active'),
  editSafety: z
    .enum(['safe-editable', 'review-required', 'unsupported-read-only'])
    .default('safe-editable'),
  unsupportedConstructs: z.array(z.string()),
});

export type IdmlStoryRecord = z.infer<typeof IdmlStoryRecordSchema>;

const IdmlGeometryBoundsSchema = z.object({
  top: z.number(), left: z.number(), bottom: z.number(), right: z.number(),
});

export const IdmlMarginPreferenceSchema = z.object({
  top: z.number().finite().nonnegative(),
  right: z.number().finite().nonnegative(),
  bottom: z.number().finite().nonnegative(),
  left: z.number().finite().nonnegative(),
  source: z.enum(['page', 'preferences']).optional(),
});

export type IdmlMarginPreference = z.infer<typeof IdmlMarginPreferenceSchema>;

/** Additive geometry evidence. Optional so stored schema 1.0.0 reports remain readable. */
const IdmlGeometryEvidenceSchema = z.object({
  version: z.literal('1.0.0'),
  coordinateFrame: z.enum(['raw-object', 'spread-world']),
  geometryResolution: z.enum(['resolved', 'ambiguous', 'unsupported']),
  pageAssignment: z.object({
    status: z.enum(['resolved', 'ambiguous', 'unsupported']),
    candidatePageIds: z.array(z.string()),
    reason: z.string().optional(),
  }).optional(),
  polygon: z.array(z.object({ x: z.number(), y: z.number() })).optional(),
});

export const IdmlTextFrameRecordSchema = z.object({
  frameId: z.string().min(1),
  spreadId: z.string().min(1),
  spreadType: z.enum(['document-spread', 'master-spread']),
  isVisible: z.boolean().default(true),
  pageId: z.string().optional(),
  pageName: z.string().optional(),
  parentStoryId: z.string().nullable(),
  parentStoryResolved: z.boolean(),
  previousFrameId: z.string().nullable(),
  nextFrameId: z.string().nullable(),
  parentGroupId: z.string().nullable().optional(),
  nestingDepth: z.number().int().nonnegative().default(0),
  resolutionConfidence: z
    .enum(['exact', 'nested-group-approximate', 'ambiguous'])
    .default('exact'),
  objectStyle: z.string().optional(),
  bounds: z
    .object({
      top: z.number(),
      left: z.number(),
      bottom: z.number(),
      right: z.number(),
    })
    .nullable(),
  rawBounds: IdmlGeometryBoundsSchema.nullable().optional(),
  worldBounds: IdmlGeometryBoundsSchema.nullable().optional(),
  itemTransform: z.string().optional(),
  geometry: IdmlGeometryEvidenceSchema.optional(),
  columnCount: z.number().int().positive().optional(),
  layerId: z.string().optional(),
});

export type IdmlTextFrameRecord = z.infer<typeof IdmlTextFrameRecordSchema>;

export const IdmlImageFrameRecordSchema = z.object({
  emptyGraphicRectangle:z.literal(true).optional(),
  frameId: z.string().min(1),
  spreadId: z.string().min(1),
  spreadType: z.enum(['document-spread', 'master-spread']).default('document-spread'),
  isVisible: z.boolean().default(true),
  pageName: z.string().optional(),
  pageId: z.string().optional(),
  parentGroupId: z.string().nullable().optional(),
  nestingDepth: z.number().int().nonnegative().default(0),
  resolutionConfidence: z
    .enum(['exact', 'nested-group-approximate', 'ambiguous'])
    .default('exact'),
  linkedResourceUri: z.string().nullable(),
  contentType: z.string().optional(),
  bounds: z
    .object({
      top: z.number(),
      left: z.number(),
      bottom: z.number(),
      right: z.number(),
    })
    .nullable(),
  rawBounds: IdmlGeometryBoundsSchema.nullable().optional(),
  worldBounds: IdmlGeometryBoundsSchema.nullable().optional(),
  geometry: IdmlGeometryEvidenceSchema.optional(),
});

export type IdmlImageFrameRecord = z.infer<typeof IdmlImageFrameRecordSchema>;

export const IdmlSpreadRecordSchema = z.object({
  spreadId: z.string().min(1),
  filePath: z.string().min(1),
  spreadType: z.enum(['document-spread', 'master-spread']),
  pageCount: z.number().int().nonnegative(),
  pages: z.array(
    z.object({
      pageId: z.string(),
      name: z.string(),
      appliedMaster: z.string().nullable(),
      geometricBounds: z
        .object({
          top: z.number(),
          left: z.number(),
          bottom: z.number(),
          right: z.number(),
        })
        .nullable(),
      rawBounds: IdmlGeometryBoundsSchema.nullable().optional(),
      worldBounds: IdmlGeometryBoundsSchema.nullable().optional(),
      itemTransform: z.string().optional(),
      marginPreference: IdmlMarginPreferenceSchema.nullable().optional(),
      coordinateFrame: z.enum(['raw-object', 'spread-world']).optional(),
      polygon: z.array(z.object({ x: z.number(), y: z.number() })).nullable().optional(),
    })
  ),
  textFrameIds: z.array(z.string()),
  imageFrameIds: z.array(z.string()),
});

export type IdmlSpreadRecord = z.infer<typeof IdmlSpreadRecordSchema>;

export const IdmlStyleRecordSchema = z.object({
  styleId: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(['paragraph', 'character', 'object', 'table', 'cell']),
  basedOn: z.string().nullable(),
  fontFamily: z.string().nullable(),
  pointSize: z.number().nullable(),
  leading: z.string().nullable(),
});

export type IdmlStyleRecord = z.infer<typeof IdmlStyleRecordSchema>;

export const IdmlValidationFindingSchema = z.object({
  findingId: z.string().min(1),
  severity: z.enum(['error', 'warning', 'info']),
  code: z.enum([
    'DANGLING_PARENT_STORY',
    'ORPHAN_STORY',
    'MASTER_SPREAD_ONLY_STORY',
    'HIDDEN_STORY_REFERENCE',
    'THREAD_CYCLE_DETECTED',
    'BROKEN_THREAD_LINK',
    'NON_RECIPROCAL_THREAD',
    'DUPLICATE_THREAD_TARGET',
    'NESTED_GROUP_FRAME',
    'AMBIGUOUS_RESOLUTION',
    'UNSUPPORTED_CONSTRUCT',
    'MISSING_DESIGNMAP_TARGET',
    'UNDECLARED_SPREAD_ENTRY',
    'UNLINKED_IMAGE_ASSET',
    'ARCHIVE_SECURITY_NOTICE',
  ]),
  message: z.string().min(1),
  targetId: z.string().optional(),
  filePath: z.string().optional(),
});

export type IdmlValidationFinding = z.infer<typeof IdmlValidationFindingSchema>;

export const IdmlInspectionReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  fileId: z.string().min(1),
  fileName: z.string().min(1),
  sha256: z.string().min(1),
  documentFingerprint: z.string().min(1),
  inspectedAt: z.string(),
  idmlVersion: z.string().nullable(),
  status: z.enum(['parsed', 'partially-parsed', 'unsupported', 'rejected']),
  previewMode: z.literal('approximate-structural-idml'),
  counts: z.object({
    zipEntries: z.number().int().nonnegative(),
    totalUncompressedBytes: z.number().int().nonnegative(),
    spreads: z.number().int().nonnegative(),
    masterSpreads: z.number().int().nonnegative(),
    pages: z.number().int().nonnegative(),
    storiesTotal: z.number().int().nonnegative(),
    storiesActive: z.number().int().nonnegative(),
    storiesOrphan: z.number().int().nonnegative(),
    storiesMasterOnly: z.number().int().nonnegative().default(0),
    textFrames: z.number().int().nonnegative(),
    imageFrames: z.number().int().nonnegative(),
    nestedGroupFrames: z.number().int().nonnegative().default(0),
    paragraphStyles: z.number().int().nonnegative(),
    characterStyles: z.number().int().nonnegative(),
    objectStyles: z.number().int().nonnegative(),
    swatches: z.number().int().nonnegative(),
  }),
  zipManifest: z.array(ZipManifestEntrySchema),
  spreads: z.array(IdmlSpreadRecordSchema),
  stories: z.array(IdmlStoryRecordSchema),
  textFrames: z.array(IdmlTextFrameRecordSchema),
  imageFrames: z.array(IdmlImageFrameRecordSchema),
  styles: z.array(IdmlStyleRecordSchema),
  swatches: z.array(z.string()),
  fonts: z.array(IdmlStyleRecordSchema.shape.name),
  documentMarginPreference: IdmlMarginPreferenceSchema.nullable().optional(),
  findings: z.array(IdmlValidationFindingSchema),
  isSampleData: z.boolean(),
});

export type IdmlInspectionReport = z.infer<typeof IdmlInspectionReportSchema>;

export const StoryFlowStatusSchema = z.enum([
  'verified-structural-chain',
  'ambiguous-chain',
  'disconnected-chain',
  'cyclic-chain',
  'unsupported-chain',
]);
export const StoryFlowDiagnosticSchema = z.object({
  code: z.enum([
    'ineligible-story', 'missing-story-frame', 'duplicate-frame-id', 'cross-story-link',
    'missing-previous-frame', 'missing-next-frame', 'non-reciprocal-previous-link',
    'non-reciprocal-next-link', 'multiple-heads', 'disconnected-components',
    'cycle-detected', 'ambiguous-page-assignment', 'unsupported-page-assignment',
    'page-assignment-unavailable', 'ambiguous-geometry', 'unsupported-geometry',
  ]),
  frameId: z.string().optional(),
  relatedFrameId: z.string().optional(),
  detail: z.string().min(1),
});
export const StoryFlowAnalysisSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  storyId: z.string().min(1),
  sourceIdmlSha256: z.string().min(1),
  status: StoryFlowStatusSchema,
  observedFrameIds: z.array(z.string().min(1)),
  orderedFrameIds: z.array(z.string().min(1)),
  pageIds: z.array(z.string().min(1)),
  spreadIds: z.array(z.string().min(1)),
  pageAssignmentStatus: z.enum(['resolved', 'ambiguous', 'unsupported', 'unavailable']),
  geometryEvidenceStatus: z.enum(['available', 'approximate', 'ambiguous', 'unsupported', 'unavailable']),
  continuationType: z.enum(['single-page', 'intra-spread', 'cross-spread', 'unknown']),
  diagnostics: z.array(StoryFlowDiagnosticSchema),
  nativeLayoutVerified: z.literal(false),
});
export type StoryFlowStatus = z.infer<typeof StoryFlowStatusSchema>;
export type StoryFlowDiagnostic = z.infer<typeof StoryFlowDiagnosticSchema>;
export type StoryFlowAnalysis = z.infer<typeof StoryFlowAnalysisSchema>;
