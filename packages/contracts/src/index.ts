import { z } from 'zod';

export { normalizeStyleName, collapseStyleName } from './style-normalization.ts';

export const SCHEMA_VERSION = '1.0.0' as const;

// ---------------------------------------------------------------------------
// 1. ARCHETYPE & DESIGN PROFILE CONTRACTS (Section 2 & 6.1)
// ---------------------------------------------------------------------------

export const ProvenanceStatusSchema = z.enum([
  'sample-only',
  'inferred-candidate',
  'approved',
  'rejected',
  'unverified',
]);

export type ProvenanceStatus = z.infer<typeof ProvenanceStatusSchema>;

export const ArchetypeSourceEvidenceSchema = z.object({
  issueId: z.string().min(1),
  pageIndex: z.number().int().nonnegative(),
  sourceFileHash: z.string().min(1),
  spreadId: z.string().optional(),
  note: z.string().optional(),
});

export type ArchetypeSourceEvidence = z.infer<typeof ArchetypeSourceEvidenceSchema>;

export const EditorialContentRoleSchema = z.enum([
  'essay',
  'interview',
  'poetry',
  'review',
  'dossier',
  'photo-essay',
  'column',
  'other',
]);

export type EditorialContentRole = z.infer<typeof EditorialContentRoleSchema>;

export const LayoutArchetypeSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  archetypeId: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  sourceEvidence: z.array(ArchetypeSourceEvidenceSchema).min(1),
  contentRole: EditorialContentRoleSchema,
  expectedSlots: z.array(z.string().min(1)),
  hardConstraints: z.array(z.string().min(1)),
  softConstraints: z.array(z.string().min(1)),
  recommendedColumns: z.number().int().min(1).max(6).optional(),
  adjustableGeometry: z.boolean().default(true),
  confidence: z.number().min(0).max(1).nullable(),
  status: ProvenanceStatusSchema,
});

export type LayoutArchetype = z.infer<typeof LayoutArchetypeSchema>;

export const DesignRuleSchema = z.object({
  ruleId: z.string().min(1),
  category: z.enum(['typography', 'grid', 'margins', 'folio', 'imagery', 'hierarchy']),
  title: z.string().min(1),
  rationale: z.string().min(1),
  enforcement: z.enum(['hard', 'soft']),
  supportCount: z.number().int().nonnegative(),
  confidence: z.number().min(0).max(1).nullable(),
  sourceReferences: z.array(z.string()),
  status: ProvenanceStatusSchema.default('unverified'),
});

export type DesignRule = z.infer<typeof DesignRuleSchema>;

export const DesignProfileSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  profileId: z.string().min(1),
  version: z.string().min(1),
  publicationName: z.string().min(1),
  issueLineageCount: z.number().int().nonnegative(),
  pageDimensionsMm: z
    .object({
      width: z.number().positive(),
      height: z.number().positive(),
    })
    .nullable(),
  globalTokens: z.object({
    fontFamilies: z.array(z.string()),
    primaryBodySizePt: z.number().positive().nullable(),
    primaryLeadingPt: z.number().positive().nullable(),
    swatches: z.array(z.string()),
    columnGrid: z.string(),
  }),
  rules: z.array(DesignRuleSchema),
  archetypes: z.array(LayoutArchetypeSchema),
  isSampleData: z.boolean(),
});

export type DesignProfile = z.infer<typeof DesignProfileSchema>;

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
  geometry: IdmlGeometryEvidenceSchema.optional(),
  columnCount: z.number().int().positive().optional(),
  layerId: z.string().optional(),
});

export type IdmlTextFrameRecord = z.infer<typeof IdmlTextFrameRecordSchema>;

export const IdmlImageFrameRecordSchema = z.object({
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

// ---------------------------------------------------------------------------
// 3. DOCX CONTENT MODEL CONTRACTS (Section 5.3 & 6.2)
// ---------------------------------------------------------------------------

export const ContentSegmentRoleSchema = z.enum([
  'headline',
  'subtitle',
  'byline',
  'lead',
  'heading',
  'body',
  'pullQuote',
  'caption',
  'table',
  'footnote',
  'endnote',
  'unsupported',
]);

export type ContentSegmentRole = z.infer<typeof ContentSegmentRoleSchema>;

export const DocxTrackedRevisionSchema = z.object({
  type: z.enum(['insertion', 'deletion']),
  author: z.string().nullable().optional(),
  date: z.string().nullable().optional(),
  text: z.string(),
});

export type DocxTrackedRevision = z.infer<typeof DocxTrackedRevisionSchema>;

export const ContentSegmentSchema = z.object({
  sourceBlockId: z.string().min(1),
  orderIndex: z.number().int().nonnegative(),
  role: ContentSegmentRoleSchema,
  styleName: z.string().nullable(),
  headingLevel: z.number().int().min(1).max(6).nullable(),
  text: z.string(),
  charCount: z.number().int().nonnegative(),
  wordCount: z.number().int().nonnegative(),
  inlineFormatting: z.object({
    hasBold: z.boolean(),
    hasItalic: z.boolean(),
    hasUnderline: z.boolean(),
    hasLinks: z.boolean(),
    hasFootnoteRefs: z.boolean(),
    hasEndnoteRefs: z.boolean().optional(),
    isPartialRunFormatting: z.boolean().default(false),
  }),
  paragraphFormatting: z
    .object({
      alignment: z.string().nullable().optional(),
      hasParagraphDefaultBold: z.boolean().default(false),
      hasParagraphDefaultItalic: z.boolean().default(false),
    })
    .optional(),
  unsupportedFormattingFlags: z.array(z.string()).default([]),
  revisions: z.array(DocxTrackedRevisionSchema).default([]),
  referencedFootnoteIds: z.array(z.string()).default([]),
  referencedEndnoteIds: z.array(z.string()).optional(),
  footnoteId: z.string().nullable().optional(),
  endnoteId: z.string().nullable().optional(),
  noteKind: z.enum(['footnote', 'endnote']).nullable().optional(),
  parentBlockId: z.string().nullable().optional(),
  tableMetadata: z
    .object({
      rows: z.number().int().nonnegative(),
      cols: z.number().int().nonnegative(),
    })
    .nullable()
    .optional(),
  preservationStatus: z.enum(['preserved', 'review-required', 'unsupported']),
  notes: z.array(z.string()),
});

export type ContentSegment = z.infer<typeof ContentSegmentSchema>;

export const DocxLossAccountingSchema = z.object({
  totalSourceBlocks: z.number().int().nonnegative(),
  preservedBlocks: z.number().int().nonnegative(),
  reviewRequiredBlocks: z.number().int().nonnegative(),
  unsupportedBlocks: z.number().int().nonnegative(),
  totalCharactersExtracted: z.number().int().nonnegative(),
  totalWordsExtracted: z.number().int().nonnegative(),
  footnotesDetected: z.number().int().nonnegative(),
  unlinkedFootnotesCount: z.number().int().nonnegative().default(0),
  endnotesDetected: z.number().int().nonnegative().optional(),
  unlinkedEndnotesCount: z.number().int().nonnegative().optional(),
  trackedInsertionsCount: z.number().int().nonnegative().default(0),
  trackedDeletionsCount: z.number().int().nonnegative().default(0),
  tablesDetected: z.number().int().nonnegative(),
  embeddedMediaCount: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
});

export type DocxLossAccounting = z.infer<typeof DocxLossAccountingSchema>;

export const StructuredArticleSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  articleId: z.string().min(1),
  sourceFileId: z.string().min(1),
  sourceFileName: z.string().min(1),
  sourceSha256: z.string().min(1),
  importedAt: z.string(),
  editorialType: EditorialContentRoleSchema,
  title: z.string().min(1),
  bylineCandidate: z.string().nullable(),
  subtitleCandidate: z.string().nullable(),
  segments: z.array(ContentSegmentSchema),
  images: z.array(
    z.object({
      imageId: z.string(),
      targetPath: z.string(),
      contentType: z.string().optional(),
      captionCandidate: z.string().nullable(),
      status: z.enum(['embedded-reference', 'linked-upload']),
      external: z.boolean().optional(),
      relationshipType: z.string().nullable().optional(),
      ambiguous: z.boolean().optional(),
    })
  ),
  lossAccounting: DocxLossAccountingSchema,
  classificationMethod: z.enum(['deterministic-heuristic', 'ai-suggested', 'user-confirmed']),
  classificationReviewRequired: z.boolean(),
  isSampleData: z.boolean(),
});

export type StructuredArticle = z.infer<typeof StructuredArticleSchema>;

// ---------------------------------------------------------------------------
// 5. EDITABLE ISSUE COMPOSITION CONTRACTS
// ---------------------------------------------------------------------------

export const CompositionBlockDispositionSchema = z.enum([
  'placed',
  'preserved-as-sidecar',
  'blocked-unsupported',
  'explicitly-excluded-by-user',
]);
export type CompositionBlockDisposition = z.infer<typeof CompositionBlockDispositionSchema>;

export const CompositionBlockAccountingSchema = z.object({
  articleId: z.string().min(1),
  sourceFileId: z.string().min(1),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  sourceBlockId: z.string().min(1),
  disposition: CompositionBlockDispositionSchema,
  targetStoryId: z.string().min(1).optional(),
  reason: z.string().optional(),
});
export type CompositionBlockAccounting = z.infer<typeof CompositionBlockAccountingSchema>;

export const CompositionStyleMappingSchema = z.object({
  editorialRole: z.string().min(1),
  paragraphStyleId: z.string().min(1),
  characterStyleId: z.string().min(1).optional(),
});
export type CompositionStyleMapping = z.infer<typeof CompositionStyleMappingSchema>;

// Legacy accounting/mapping types stay exported for callers migrating to the
// issue-level `articles[]` contract below.

// ---------------------------------------------------------------------------
// 4. VERSIONED ISSUE PLAN CONTRACTS (Section 6.3 & 7)
// ---------------------------------------------------------------------------

export const EditorialSectionRoleSchema = z.enum([
  'editorial',
  'focus',
  'essay',
  'interview',
  'poetry',
  'review',
  'critique',
  'news',
  'reportage',
  'dossier',
  'arts',
  'colophon',
  'contents',
  'general',
  'other',
]);
export type EditorialSectionRole = z.infer<typeof EditorialSectionRoleSchema>;

export const SectionStartPageParitySchema = z.enum(['recto', 'verso', 'any']);
export type SectionStartPageParity = z.infer<typeof SectionStartPageParitySchema>;

export const IssueSectionConstraintSchema = z.object({
  sectionId: z.string().min(1),
  sectionLabel: z.string().min(1),
  sectionRole: EditorialSectionRoleSchema.optional(),
  orderIndex: z.number().int().nonnegative().optional(),
  locked: z.boolean().optional(),
  lockedStartPage: z.number().int().positive().optional(),
  startPageParity: SectionStartPageParitySchema.optional(),
  fixedPageCount: z.number().int().positive().optional(),
  minPageBudget: z.number().int().positive().optional(),
  maxPageBudget: z.number().int().positive().optional(),
});
export type IssueSectionConstraint = z.infer<typeof IssueSectionConstraintSchema>;

export const PageRangeEstimateSchema = z.object({
  min: z.number().int().positive(),
  max: z.number().int().positive(),
  source: z.literal('heuristic-unmeasured'),
  rationale: z.string().optional(),
});

export type PageRangeEstimate = z.infer<typeof PageRangeEstimateSchema>;

export const IssuePlanArticleItemSchema = z.object({
  articleId: z.string().min(1),
  position: z.number().int().positive(),
  sectionLabel: z.string().min(1),
  sectionId: z.string().min(1).optional(),
  archetypeCandidates: z.array(z.string().min(1)).min(1),
  estimatedPages: PageRangeEstimateSchema,
  targetIssueFileId: z.string().nullable().optional(),
  targetStoryId: z.string().nullable().optional(),
  bindingStatus: z.enum(['unassigned', 'inferred', 'confirmed']).default('unassigned'),
  locked: z.boolean(),
  reviewRequired: z.boolean(),
  notes: z.string().optional(),
});

export type IssuePlanArticleItem = z.infer<typeof IssuePlanArticleItemSchema>;

/** Reference only; producer profile content is resolved from a server-owned immutable catalog. */
export const CompositionProfileRefSchema = z.object({
  profileId: z.string().min(1),
  profileVersion: z.number().int().positive(),
  profileContentSha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type CompositionProfileRef = z.infer<typeof CompositionProfileRefSchema>;

export const SAFE_ISSUE_PLAN_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
export const SafeIssuePlanIdSchema = z.string().regex(SAFE_ISSUE_PLAN_ID_PATTERN, 'INVALID_ISSUE_PLAN_ID');

export const VersionedIssuePlanSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  planId: z.string().min(1),
  projectId: z.string().min(1),
  publicationId: z.string().min(1),
  issueTitle: z.string().min(1),
  issueNumber: z.string().min(1),
  version: z.number().int().positive(),
  updatedAt: z.string(),
  status: z.enum(['proposed', 'approved', 'processing', 'structurally-validated', 'native-verified', 'failed']),
  targetPageBudget: z.number().int().positive(),
  articles: z.array(IssuePlanArticleItemSchema),
  sectionConstraints: z.array(IssueSectionConstraintSchema).optional(),
  compositionProfileRef: CompositionProfileRefSchema.optional(),
  createdBy: z.enum(['user-authored', 'user-or-ai-proposal', 'sample-seed']),
  nativeLayoutVerified: z.literal(false),
  isSampleData: z.boolean(),
}).superRefine((plan, ctx) => {
  const constraints = plan.sectionConstraints;
  if (!constraints) {
    plan.articles.forEach((article, index) => {
      if (article.sectionId) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['articles', index, 'sectionId'], message: 'SECTION_CONSTRAINT_MISSING' });
      }
    });
    return;
  }

  const sectionsById = new Map<string, IssueSectionConstraint>();
  const membership = new Map<string, string[]>();
  const sectionLabels = new Set(constraints.map((section) => section.sectionLabel));
  let minimumCommittedPages = 0;
  const orderIndexes = new Set<number>();

  constraints.forEach((section, index) => {
    if (sectionsById.has(section.sectionId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index, 'sectionId'], message: 'DUPLICATE_SECTION_ID' });
    } else {
      sectionsById.set(section.sectionId, section);
    }
    if (section.orderIndex !== undefined) {
      if (orderIndexes.has(section.orderIndex)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index, 'orderIndex'], message: 'DUPLICATE_SECTION_ORDER' });
      }
      orderIndexes.add(section.orderIndex);
    }
    if (section.minPageBudget !== undefined && section.maxPageBudget !== undefined && section.minPageBudget > section.maxPageBudget) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index], message: 'SECTION_MIN_EXCEEDS_MAX' });
    }
    if (section.fixedPageCount !== undefined &&
        ((section.minPageBudget !== undefined && section.fixedPageCount < section.minPageBudget) ||
         (section.maxPageBudget !== undefined && section.fixedPageCount > section.maxPageBudget))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index], message: 'SECTION_FIXED_BUDGET_CONFLICT' });
    }
    const minimum = section.fixedPageCount ?? section.minPageBudget ?? 0;
    minimumCommittedPages += minimum;
    if (minimum > plan.targetPageBudget) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index], message: 'SECTION_MIN_EXCEEDS_ISSUE_BUDGET' });
    }
    if (section.lockedStartPage !== undefined) {
      if (section.lockedStartPage > plan.targetPageBudget) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index, 'lockedStartPage'], message: 'SECTION_START_EXCEEDS_ISSUE_BUDGET' });
      }
      // FolioWeave's issue planner uses one-based logical pages: odd=recto, even=verso.
      const parity = section.startPageParity;
      if ((parity === 'recto' && section.lockedStartPage % 2 === 0) ||
          (parity === 'verso' && section.lockedStartPage % 2 !== 0)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index, 'lockedStartPage'], message: 'SECTION_START_PARITY_CONFLICT' });
      }
    }
  });

  if (minimumCommittedPages > plan.targetPageBudget) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints'], message: 'SECTION_MINIMUMS_EXCEED_ISSUE_BUDGET' });
  }

  plan.articles.forEach((article, index) => {
    if (article.sectionId) {
      const section = sectionsById.get(article.sectionId);
      if (!section) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['articles', index, 'sectionId'], message: 'UNKNOWN_SECTION_ID' });
        return;
      }
      if (article.sectionLabel !== section.sectionLabel) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['articles', index, 'sectionLabel'], message: 'SECTION_LABEL_IDENTITY_MISMATCH' });
      }
      const members = membership.get(section.sectionId) ?? [];
      members.push(article.articleId);
      membership.set(section.sectionId, members);
    } else if (sectionLabels.has(article.sectionLabel)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['articles', index, 'sectionId'], message: 'SECTION_ID_REQUIRED_FOR_CONSTRAINED_LABEL' });
    }
  });

  constraints.forEach((section, index) => {
    if (!membership.has(section.sectionId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index, 'sectionId'], message: 'SECTION_WITHOUT_MEMBERS' });
    }
  });

  const orderedSections = constraints
    .map((section, index) => ({ section, stableOrder: section.orderIndex ?? index }))
    .sort((a, b) => a.stableOrder - b.stableOrder);
  for (let index = 1; index < orderedSections.length; index++) {
    const previous = orderedSections[index - 1].section;
    const current = orderedSections[index].section;
    if (previous.lockedStartPage === undefined || current.lockedStartPage === undefined) continue;
    const earliestNextStart = previous.lockedStartPage + (previous.fixedPageCount ?? 1);
    if (current.lockedStartPage < earliestNextStart) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints'], message: 'SECTION_ORDER_START_CONFLICT' });
    }
  }
});

export type VersionedIssuePlan = z.infer<typeof VersionedIssuePlanSchema>;

export const ReviewedSectionTransitionKindSchema = z.enum([
  'remove-section',
  'reassign-membership',
]);
export type ReviewedSectionTransitionKind = z.infer<typeof ReviewedSectionTransitionKindSchema>;

export const ReviewedSectionTransitionSchema = z.object({
  transitionType: ReviewedSectionTransitionKindSchema,
  affectedSectionIds: z.array(z.string().min(1)).min(1),
  reason: z.string().trim().min(1),
  confirmed: z.literal(true),
}).strict().superRefine((value, ctx) => {
  if (new Set(value.affectedSectionIds).size !== value.affectedSectionIds.length) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['affectedSectionIds'],
      message: 'DUPLICATE_AFFECTED_SECTION_ID',
    });
  }
});
export type ReviewedSectionTransition = z.infer<typeof ReviewedSectionTransitionSchema>;

export const IssuePlanTransitionAuditRecordSchema = z.object({
  transitionId: z.string().min(1),
  planId: z.string().min(1),
  projectId: z.string().min(1),
  priorVersion: z.number().int().positive(),
  nextVersion: z.number().int().positive(),
  transitionType: ReviewedSectionTransitionKindSchema,
  affectedSectionIds: z.array(z.string().min(1)).min(1),
  reason: z.string().min(1),
  recordedAt: z.string().min(1),
}).strict();
export type IssuePlanTransitionAuditRecord = z.infer<typeof IssuePlanTransitionAuditRecordSchema>;

// ---------------------------------------------------------------------------
// 5. STRUCTURED EDIT OPERATION & SEMANTIC VALIDATOR (Section 6.4 & 6.5)
// ---------------------------------------------------------------------------

export const EditOperationSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  operationId: z.string().min(1),
  documentFingerprint: z.string().min(1),
  operation: z.enum([
    'replace_story_content',
    'assign_article_to_layout',
    'replace_linked_asset',
    'inspect_story_frames',
  ]),
  target: z.object({
    storyId: z.string().optional(),
    pageId: z.string().optional(),
    frameId: z.string().optional(),
    archetypeId: z.string().optional(),
  }),
  sourceArticleId: z.string().optional(),
  bindingState: z.enum(['inferred', 'confirmed']).optional(),
  preconditions: z.array(
    z.object({
      field: z.string().min(1),
      operator: z.enum(['equals', 'exists', 'unchanged-hash']),
      value: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    })
  ),
  preserve: z.array(z.string()),
  requiresApproval: z.boolean(),
});

export type EditOperation = z.infer<typeof EditOperationSchema>;

export interface SemanticDocumentContext {
  fingerprint: string;
  /** Current source bytes SHA-256, when available from the trusted repository. */
  sourceSha256?: string;
  /**
   * Values resolved by the server from the exact inspected source. Field names are still
   * checked against the closed allowlist below; this is not an arbitrary property-path API.
   */
  resolvedFieldSnapshot?: ReadonlyMap<string, string | number | boolean | null>;
  activeStoryIds: ReadonlySet<string>;
  orphanStoryIds: ReadonlySet<string>;
  masterOnlyStoryIds?: ReadonlySet<string>;
  hiddenStoryIds?: ReadonlySet<string>;
  unsupportedStoryIds?: ReadonlySet<string>;
  knownFrameIds: ReadonlySet<string>;
  knownArchetypeIds: ReadonlySet<string>;
  approvedOperationIds: ReadonlySet<string>;
}

type ResolvedFieldValue = string | number | boolean | null;
type OperationPrecondition = EditOperation['preconditions'][number];
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function resolveAllowedFieldKind(field: string): 'string' | 'boolean' | 'nullable-string' | 'sha256' | null {
  if (field === 'document.fingerprint') return 'string';
  if (field === 'document.sha256') return 'sha256';
  const match = /^(story|frame):([A-Za-z0-9][A-Za-z0-9._-]*)\.([A-Za-z][A-Za-z0-9]*)$/.exec(field);
  if (!match) return null;
  const [, kind, id, property] = match;
  if (['__proto__', 'constructor', 'prototype'].includes(id)) return null;
  if (kind === 'story' && property === 'active') return 'boolean';
  if (kind === 'story' && (property === 'storyContext' || property === 'editSafety')) return 'string';
  if (kind === 'frame' && property === 'parentStoryId') return 'nullable-string';
  if (kind === 'frame' && property === 'boundsHash') return 'sha256';
  return null;
}

function isValueOfKind(value: ResolvedFieldValue, kind: ReturnType<typeof resolveAllowedFieldKind>): boolean {
  switch (kind) {
    case 'string':
      return typeof value === 'string';
    case 'sha256':
      return typeof value === 'string' && SHA256_PATTERN.test(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'nullable-string':
      return value === null || typeof value === 'string';
    default:
      return false;
  }
}

function assertPreconditionShape(condition: OperationPrecondition): void {
  if (condition.operator === 'exists' && condition.value !== undefined) {
    throw new Error(`ES_ON_KOSUL_SEMASI: exists işleci value kabul etmez (${condition.field}).`);
  }
  if (condition.operator !== 'exists' && condition.value === undefined) {
    throw new Error(`ES_ON_KOSUL_SEMASI: ${condition.operator} işleci için value gereklidir (${condition.field}).`);
  }
  if (condition.operator === 'unchanged-hash' &&
      (typeof condition.value !== 'string' || !SHA256_PATTERN.test(condition.value))) {
    throw new Error(`ES_ON_KOSUL_SEMASI: unchanged-hash için küçük harfli SHA-256 gerekir (${condition.field}).`);
  }
}

/** Evaluate preconditions against one server-resolved pre-operation snapshot. */
export function evaluateOperationPreconditions(
  op: EditOperation,
  resolvedFieldSnapshot: ReadonlyMap<string, ResolvedFieldValue>
): { valid: true; checked: number } {
  const byField = new Map<string, OperationPrecondition[]>();
  for (const condition of op.preconditions) {
    assertPreconditionShape(condition);
    const kind = resolveAllowedFieldKind(condition.field);
    if (!kind) {
      throw new Error(`ES_ON_KOSUL_ALANI_DESTEKLENMIYOR: Alan izinli alanlar listesinde yok (${condition.field}).`);
    }
    if (condition.operator === 'unchanged-hash' && kind !== 'sha256') {
      throw new Error(`ES_ON_KOSUL_ALANI_DESTEKLENMIYOR: unchanged-hash yalnızca hash alanlarında kullanılabilir (${condition.field}).`);
    }
    const fieldConditions = byField.get(condition.field) ?? [];
    fieldConditions.push(condition);
    byField.set(condition.field, fieldConditions);
  }

  for (const [field, conditions] of byField) {
    const values = conditions.filter((condition) => condition.operator === 'equals');
    const hashes = conditions.filter((condition) => condition.operator === 'unchanged-hash');
    const distinctValues = new Set(values.map((condition) => JSON.stringify(condition.value)));
    const distinctHashes = new Set(hashes.map((condition) => condition.value));
    if (distinctValues.size > 1 || distinctHashes.size > 1) {
      throw new Error(`ES_ON_KOSUL_CELISKISI: Aynı alan için birbiriyle çelişen koşullar var (${field}).`);
    }
    if (values.length > 0 && hashes.length > 0 && values[0]!.value !== hashes[0]!.value) {
      throw new Error(`ES_ON_KOSUL_CELISKISI: equals ve unchanged-hash aynı değer için çelişiyor (${field}).`);
    }

    if (!resolvedFieldSnapshot.has(field)) {
      throw new Error(`ES_ON_KOSUL_ALANI_YOK: Alan geçerli kaynak anlık görüntüsünde çözümlenemedi (${field}).`);
    }
    const actual = resolvedFieldSnapshot.get(field)!;
    const kind = resolveAllowedFieldKind(field);
    if (!isValueOfKind(actual, kind)) {
      throw new Error(`ES_ON_KOSUL_TIP_UYUSMAZ: Alanın çözümlenen değeri beklenen türde değil (${field}).`);
    }
    for (const condition of conditions) {
      if (condition.operator === 'exists') continue;
      if (condition.operator === 'equals') {
        if (!isValueOfKind(condition.value as ResolvedFieldValue, kind)) {
          throw new Error(`ES_ON_KOSUL_TIP_UYUSMAZ: Beklenen değer alan türüyle uyuşmuyor (${field}).`);
        }
        if (!Object.is(actual, condition.value)) {
          throw new Error(`ES_ON_KOSUL_UYUSMAZ: Alan beklenen değerle eşleşmiyor (${field}).`);
        }
      } else if (actual !== condition.value) {
        throw new Error(`ES_ON_KOSUL_HASH_UYUSMAZ: Alanın SHA-256 parmak izi değişmiş (${field}).`);
      }
    }
  }
  return { valid: true, checked: op.preconditions.length };
}

function assertSupportedPreserveField(field: string): void {
  if (resolveAllowedFieldKind(field) !== null && field.startsWith('frame:') &&
      (field.endsWith('.parentStoryId') || field.endsWith('.boundsHash'))) return;
  throw new Error(`KORUMA_KOSULU_DESTEKLENMIYOR: Bu koruma alanı desteklenmiyor (${field}).`);
}

/** Compare explicitly allowlisted values captured before and after a derivative operation. */
export function validatePreserveConstraints(
  preserve: readonly string[],
  before: ReadonlyMap<string, ResolvedFieldValue>,
  after?: ReadonlyMap<string, ResolvedFieldValue>
): { valid: true; status: 'pending' | 'verified' } {
  for (const field of preserve) {
    assertSupportedPreserveField(field);
    if (!before.has(field)) {
      throw new Error(`KORUMA_KOSULU_DOGRULANAMADI: Ön işlem değerini kaynak anlık görüntüsünden alamadım (${field}).`);
    }
    const kind = resolveAllowedFieldKind(field);
    if (!isValueOfKind(before.get(field)!, kind)) {
      throw new Error(`KORUMA_KOSULU_DOGRULANAMADI: Ön işlem değeri alan türüyle uyuşmuyor (${field}).`);
    }
    if (!after) continue;
    if (!after.has(field)) {
      throw new Error(`KORUMA_KOSULU_DOGRULANAMADI: Son işlem değerini türev anlık görüntüsünden alamadım (${field}).`);
    }
    if (!isValueOfKind(after.get(field)!, kind)) {
      throw new Error(`KORUMA_KOSULU_DOGRULANAMADI: Son işlem değeri alan türüyle uyuşmuyor (${field}).`);
    }
    if (!Object.is(before.get(field), after.get(field))) {
      throw new Error(`KORUMA_KOSULU_IHLALI: Korunması gereken değer değişti (${field}).`);
    }
  }
  return { valid: true, status: after ? 'verified' : 'pending' };
}

export function validateStoryTarget(
  op: EditOperation,
  document: SemanticDocumentContext
): { valid: true; preservationStatus: 'not-required' | 'pending' | 'verified' } {
  // 1. Zod schema check
  EditOperationSchema.parse(op);

  // 2. Document fingerprint check
  if (op.documentFingerprint !== document.fingerprint) {
    throw new Error(
      `BELGE_PARMAK_IZI_UYUSMAZLIGI: Kaynak belge bu öneriden sonra değişti (beklenen: ${op.documentFingerprint}, mevcut: ${document.fingerprint}).`
    );
  }

  const resolvedFields = document.resolvedFieldSnapshot ?? new Map<string, ResolvedFieldValue>();
  evaluateOperationPreconditions(op, resolvedFields);
  // This is pre-operation validation. Only a separate post-operation comparison may
  // report preservation as verified.
  const preservation = validatePreserveConstraints(op.preserve, resolvedFields);

  // 3. Active Story check (guarding against modifying orphan stories like Self="uc29" or master-only stories)
  if (op.operation === 'replace_story_content' || op.operation === 'assign_article_to_layout') {
    if (!op.target.storyId) {
      throw new Error(`HEDEF_OYKU_EKSIK: ${op.operation} işlemi için geçerli bir storyId gereklidir.`);
    }
    if (document.masterOnlyStoryIds?.has(op.target.storyId)) {
      throw new Error(
        `MASTER_SPREAD_OYKUSU_HEDEFLENDI: Hedeflenen öykü (${op.target.storyId}) yalnızca kalıp sayfada (MasterSpread) yer alıyor; belge makalesi olarak değiştirilemez.`
      );
    }
    if (document.hiddenStoryIds?.has(op.target.storyId)) {
      throw new Error(`GIZLI_OYKU_HEDEFLENDI: Hedeflenen öykü (${op.target.storyId}) yalnızca gizli çerçevelerde referans alınıyor.`);
    }
    if (document.orphanStoryIds.has(op.target.storyId)) {
      throw new Error(
        `YETIM_OYKU_HEDEFLENDI: Hedeflenen öykü (${op.target.storyId}) belge yayılımında hiçbir TextFrame tarafından referans alınmıyor (yetim öykü).`
      );
    }
    if (!document.activeStoryIds.has(op.target.storyId)) {
      throw new Error(
        `AKTIF_OLMAYAN_OYKU: Hedeflenen öykü (${op.target.storyId}) bu belgede aktif değil.`
      );
    }
    if (document.unsupportedStoryIds?.has(op.target.storyId)) {
      throw new Error(
        `DESTEKLENMEYEN_YAPI_KORUMASI: Hedeflenen öykü (${op.target.storyId}) desteklenmeyen veya bozuk zincir yapıları içerdiği için güvenli düzenlenebilir (safe-editable) değil.`
      );
    }
    if (op.bindingState !== 'confirmed') {
      throw new Error(
        'DOGRULANMAMIS_BAGLANTI: Yıkıcı/değiştirici öykü işlemleri için onaylanmış (confirmed) bağlantı zorunludur.'
      );
    }
    if (op.target.frameId) {
      const frameBindingField = `frame:${op.target.frameId}.parentStoryId`;
      if (!document.knownFrameIds.has(op.target.frameId) ||
          !resolvedFields.has(frameBindingField) ||
          resolvedFields.get(frameBindingField) !== op.target.storyId) {
        throw new Error(`HEDEF_CERCEVE_OYKU_ESLESMIYOR: Hedef çerçeve öykü bağlantısıyla uyuşmuyor (${op.target.frameId}).`);
      }
    }
  }

  if (op.operation === 'replace_linked_asset' &&
      (!op.target.frameId || !document.knownFrameIds.has(op.target.frameId))) {
    throw new Error(`HEDEF_CERCEVE_GECERSIZ: replace_linked_asset işlemi için bilinen bir frameId gereklidir.`);
  }

  // 4. Archetype validation
  if (op.operation === 'assign_article_to_layout') {
    if (!op.target.archetypeId || !document.knownArchetypeIds.has(op.target.archetypeId)) {
      throw new Error(
        `BILINMEYEN_ARKETIP: Hedeflenen mizanpaj arketipi (${op.target.archetypeId ?? 'boş'}) kayıtlı değil.`
      );
    }
  }

  // 5. Server-side approval verification
  if (op.requiresApproval && !document.approvedOperationIds.has(op.operationId)) {
    throw new Error(
      `ONAY_GEREKLI: İşlem (${op.operationId}) sunucu tarafında imzalı/kayıtlı kullanıcı onayı gerektiriyor.`
    );
  }

  return {
    valid: true,
    preservationStatus: op.preserve.length === 0 ? 'not-required' : preservation.status,
  };
}

// ---------------------------------------------------------------------------
// 6. RENDERER ADAPTER CONTRACTS (Section 4)
// ---------------------------------------------------------------------------

export type RenderStatus =
  | 'not-configured'
  | 'queued'
  | 'running'
  | 'structurally-validated'
  | 'visually-verified'
  | 'failed';

export interface RenderJobRequest {
  projectId: string;
  issuePlanId: string;
  designProfileVersion: string;
  approvedOperations: ReadonlyArray<EditOperation>;
  outputDirectoryId: string;
}

export interface RenderArtifact {
  kind: 'idml' | 'indd' | 'pdf-proof' | 'png-proof' | 'report';
  fileId: string;
  sha256: string;
  validationStatus: 'unverified' | 'structural' | 'native-app-verified';
}

export interface RendererAdapter {
  id: string;
  label: string;
  capabilities(): Promise<ReadonlyArray<string>>;
  render(request: RenderJobRequest): Promise<{
    jobId: string;
    status: RenderStatus;
    artifacts: ReadonlyArray<RenderArtifact>;
    warnings: ReadonlyArray<string>;
  }>;
}

// ---------------------------------------------------------------------------
// 6.1 DURABLE LOCAL JOB AND ARTIFACT RECORDS (G0-STATE)
// ---------------------------------------------------------------------------

export const NativeJobStateSchema = z.enum([
  'queued', 'running', 'succeeded', 'failed', 'unknown-outcome', 'reconciliation-required',
]);
export type NativeJobState = z.infer<typeof NativeJobStateSchema>;

export const NativeHostChannelSessionSchema = z.object({
  sessionId: z.string().regex(/^[a-f0-9]{32}$/),
  requestId: z.string().min(1).max(128),
  credentialDigest: z.string().regex(/^[a-f0-9]{64}$/),
  nonceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  targetScopeDigest: z.string().regex(/^[a-f0-9]{64}$/),
  activationScopeDigest: z.string().regex(/^[a-f0-9]{64}$/),
  expectedHostVersion: z.string().min(1).max(32).regex(/^\d+\.\d+(?:\.\d+){0,2}$/),
  expectedUxpVersion: z.string().min(1).max(32).regex(/^\d+\.\d+(?:\.\d+){0,2}$/),
  pluginSha256: z.string().regex(/^[a-f0-9]{64}$/),
  phase: z.enum(['pairing-active', 'request-dispatched', 'response-received', 'revoked', 'expired', 'refused', 'unknown-outcome', 'reconciliation-required']),
  issuedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  responseDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict().superRefine((session, ctx) => {
  if (Date.parse(session.expiresAt) <= Date.parse(session.issuedAt)) {
    ctx.addIssue({ code: 'custom', path: ['expiresAt'], message: 'Channel session expiry must follow issue time.' });
  }
  if (Date.parse(session.expiresAt) - Date.parse(session.issuedAt) > 60_000) {
    ctx.addIssue({ code: 'custom', path: ['expiresAt'], message: 'Channel session lifetime exceeds the one-minute bound.' });
  }
});
export type NativeHostChannelSession = z.infer<typeof NativeHostChannelSessionSchema>;

const LineageIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/);
const LineageSha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const LineagePathSchema = z.string().min(1).max(4096).refine((value) => value.startsWith('/') && !value.includes('\0'), 'Path must be an absolute local path.');
const LineageFileIdentitySchema = z.object({
  device: z.number().int().safe().nonnegative(),
  inode: z.number().int().safe().positive(),
  linkCount: z.literal(1),
}).strict();

/** Exact scope approved for a future IDML import / new INDD derivative operation. */
export const IdmlInddLineageScopeSchema = z.object({
  projectId: LineageIdSchema,
  sourceArtifactId: LineageIdSchema,
  sourceSha256: LineageSha256Schema,
  sourceSizeBytes: z.number().int().safe().nonnegative().max(512 * 1024 * 1024),
  sourcePath: LineagePathSchema,
  sourceDevice: z.number().int().safe().nonnegative(),
  sourceInode: z.number().int().safe().positive(),
  derivativeArtifactId: LineageIdSchema,
  derivativeSha256: LineageSha256Schema,
  derivativeSizeBytes: z.number().int().safe().nonnegative().max(512 * 1024 * 1024),
  materializationId: z.string().regex(/^mat_[a-f0-9-]{36}$/),
  materializedPath: LineagePathSchema,
  materializedDevice: z.number().int().safe().nonnegative(),
  materializedInode: z.number().int().safe().positive(),
  issuePlanId: LineageIdSchema,
  issuePlanVersion: z.number().int().positive().max(1_000_000),
  issuePlanDigest: LineageSha256Schema,
  operationDigest: LineageSha256Schema,
  outputArtifactId: LineageIdSchema,
  outputRoot: LineagePathSchema,
  outputPath: LineagePathSchema,
}).strict();
export type IdmlInddLineageScope = z.infer<typeof IdmlInddLineageScopeSchema>;

export const IdmlInddLineageFileSnapshotSchema = z.object({
  path: LineagePathSchema,
  sha256: LineageSha256Schema,
  sizeBytes: z.number().int().safe().nonnegative().max(512 * 1024 * 1024),
  device: LineageFileIdentitySchema.shape.device,
  inode: LineageFileIdentitySchema.shape.inode,
  linkCount: z.literal(1),
  capturedAt: z.string().datetime(),
}).strict();

export const IdmlInddLineageApprovalScopeSchema = z.object({
  projectId: LineageIdSchema,
  documentId: LineageIdSchema,
  sourceSha256: LineageSha256Schema,
  documentFingerprint: z.string().min(1).max(512),
  operationDigest: LineageSha256Schema,
  planId: LineageIdSchema,
  planVersion: z.number().int().positive().max(1_000_000),
  capabilities: z.array(z.string().min(1).max(128)).min(1).max(64)
    .refine((values) => new Set(values).size === values.length),
  idmlInddLineageScopeDigest: LineageSha256Schema,
}).strict();
export type IdmlInddLineageApprovalScope = z.infer<typeof IdmlInddLineageApprovalScopeSchema>;

export const IdmlInddLineageRecordSchema = z.object({
  schemaVersion: z.literal(1),
  classification: z.literal('idml-to-indd-lineage-host-reported-untrusted-v1'),
  jobId: LineageIdSchema,
  scope: IdmlInddLineageScopeSchema,
  approval: z.object({
    approvalId: LineageIdSchema,
    actorId: LineageIdSchema,
    scope: IdmlInddLineageApprovalScopeSchema,
    approvalScopeDigest: LineageSha256Schema,
    scopeDigest: LineageSha256Schema,
    approvedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    consumedAt: z.string().datetime(),
  }).strict(),
  startedAt: z.string().datetime(),
  hostObservation: z.object({
    classification: z.literal('host-reported-untrusted'),
    host: z.literal('InDesign'),
    hostVersion: z.string().min(1).max(64),
    hostDocumentId: z.union([LineageIdSchema, z.number().int().safe().positive()]),
    openedPath: LineagePathSchema,
    openedAt: z.string().datetime(),
    savedAsPath: LineagePathSchema,
    saveObservedAt: z.string().datetime(),
  }).strict(),
  integrity: z.object({
    sourceBefore: IdmlInddLineageFileSnapshotSchema,
    sourceAfter: IdmlInddLineageFileSnapshotSchema,
    materializedIdmlBefore: IdmlInddLineageFileSnapshotSchema,
    materializedIdmlAfter: IdmlInddLineageFileSnapshotSchema,
    outputBefore: z.object({ path: LineagePathSchema, exists: z.boolean(), capturedAt: z.string().datetime() }).strict(),
    outputAfter: IdmlInddLineageFileSnapshotSchema,
  }).strict(),
  output: z.object({
    artifactId: LineageIdSchema,
    path: LineagePathSchema,
    format: z.literal('indd'),
    sha256: LineageSha256Schema,
    sizeBytes: z.number().int().safe().nonnegative().max(512 * 1024 * 1024),
  }).strict(),
}).strict();
export type IdmlInddLineageRecord = z.infer<typeof IdmlInddLineageRecordSchema>;

export const NativeJobRecordSchema = z.object({
  schemaVersion: z.literal(1),
  jobId: z.string().min(1).max(128),
  projectId: z.string().min(1).max(128),
  idempotencyKey: z.string().min(1).max(256),
  requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  mode: z.enum(['inspect', 'mutate', 'compose-idml']),
  documentId: z.string().min(1).max(128),
  sourceArtifactId: z.string().min(1).max(128),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  issuePlanId: z.string().min(1).max(128),
  issuePlanVersion: z.number().int().positive(),
  operationDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  approvalId: z.string().min(1).max(128).optional(),
  compositionMetadata: z.lazy(() => CompositionJobMetadataSchema).optional(),
  idmlInddLineage: IdmlInddLineageRecordSchema.optional(),
  hostChannelSession: NativeHostChannelSessionSchema.optional(),
  workerSession: z.object({
    workerKind: z.literal('synthetic-readiness'),
    sessionId: z.string().regex(/^[a-f0-9]{32,128}$/),
    childPid: z.number().int().positive().optional(),
    requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
    nonceDigest: z.string().regex(/^[a-f0-9]{64}$/),
    phase: z.enum(['starting', 'ready', 'dispatched', 'cancellation-requested', 'termination-acknowledged', 'worker-exited', 'worker-exited-unexpectedly', 'response-received', 'unknown-outcome', 'reconciliation-required']),
    deadlineAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    hostContacted: z.literal(false),
    terminationAcknowledged: z.boolean().optional(),
    exitCode: z.number().int().optional(),
    exitSignal: z.string().regex(/^SIG[A-Z]+$/).max(16).optional(),
    responseDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  }).strict().optional(),
  state: NativeJobStateSchema,
  jobVersion: z.number().int().positive(),
  resultArtifactIds: z.array(z.string().min(1).max(128)).max(128).optional(),
  failureCode: z.string().min(1).max(128).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
}).strict();
export type NativeJobRecord = z.infer<typeof NativeJobRecordSchema>;

export const NativeJobEventSchema = z.object({
  schemaVersion: z.literal(1),
  sequence: z.number().int().positive(),
  eventId: z.string().min(1).max(128),
  eventType: z.enum(['job-created', 'job-transitioned', 'job-recovered', 'worker-lifecycle', 'host-channel-session', 'idml-indd-lineage']),
  jobId: z.string().min(1).max(128),
  jobVersion: z.number().int().positive(),
  state: NativeJobStateSchema,
  occurredAt: z.string().datetime(),
  previousDigest: z.string().regex(/^[a-f0-9]{64}$/),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type NativeJobEvent = z.infer<typeof NativeJobEventSchema>;

export const NativeArtifactMetadataSchema = z.object({
  schemaVersion: z.literal(1),
  artifactId: z.string().min(1).max(128),
  kind: z.enum(['source', 'derivative', 'proof', 'report']),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  sizeBytes: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  projectId: z.string().min(1).max(128),
  sourceArtifactId: z.string().min(1).max(128).optional(),
  jobId: z.string().min(1).max(128).optional(),
  validationStatus: z.enum(['unverified', 'structural', 'native-app-verified']),
  // `pending` is a durable cleanup tombstone. Older manifests without this field
  // remain valid and are treated as active by the artifact store.
  cleanupState: z.enum(['active', 'pending']).optional(),
  cleanupEligible: z.boolean().default(false),
  materializations: z.array(z.object({
    materializationId: z.string().regex(/^mat_[a-f0-9-]{36}$/),
    projectId: z.string().min(1).max(128),
    sourceArtifactId: z.string().min(1).max(128),
    derivativeArtifactId: z.string().min(1).max(128),
    jobId: z.string().min(1).max(128),
    fileName: z.string().regex(/^[a-f0-9-]{36}\.idml$/),
    format: z.literal('idml'),
    sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    sizeBytes: z.number().int().nonnegative(),
    device: z.number().int().nonnegative(),
    inode: z.number().int().nonnegative(),
    linkCount: z.literal(1),
    createdAt: z.string().datetime(),
    state: z.enum(['ready', 'worker-held', 'retained', 'reconciliation-required', 'removed']),
    cleanupEligible: z.literal(false),
  }).strict()).max(128).optional(),
}).strict();
export type NativeArtifactMetadata = z.infer<typeof NativeArtifactMetadataSchema>;

const NATIVE_JOB_TRANSITIONS: Readonly<Record<NativeJobState, readonly NativeJobState[]>> = {
  queued: ['running', 'failed', 'unknown-outcome'],
  running: ['succeeded', 'failed', 'unknown-outcome', 'reconciliation-required'],
  succeeded: [],
  failed: [],
  'unknown-outcome': ['reconciliation-required', 'succeeded', 'failed'],
  'reconciliation-required': ['succeeded', 'failed'],
};

export function isAllowedNativeJobTransition(from: NativeJobState, to: NativeJobState): boolean {
  return NATIVE_JOB_TRANSITIONS[from]?.includes(to) ?? false;
}

// ---------------------------------------------------------------------------
// 6.2 VERSIONED NATIVE INSPECTION CONTRACTS (G1.1)
// ---------------------------------------------------------------------------

const NativeIdSchema = NativeJobRecordSchema.shape.jobId;
const NativeTextSchema = z.string().min(1).max(512);
const NativeSha256Schema = NativeArtifactMetadataSchema.shape.sha256;
const NativeFiniteSchema = z.number().finite();
const NativeStringListSchema = z.array(z.string().min(1).max(256)).max(256);
const NativeMatrixSchema = z.array(NativeFiniteSchema).length(6);
const NativeBoundsSchema = z.object({
  x: NativeFiniteSchema,
  y: NativeFiniteSchema,
  width: NativeFiniteSchema.positive(),
  height: NativeFiniteSchema.positive(),
}).strict();
const NativeObjectBoundsSchema = z.object({
  x: NativeFiniteSchema,
  y: NativeFiniteSchema,
  width: NativeFiniteSchema.nonnegative(),
  height: NativeFiniteSchema.nonnegative(),
}).strict();
function boundedEnumerableKeys(value: object, limit: number): string[] | undefined {
  const keys: string[] = [];
  for (const key in value) {
    keys.push(key);
    if (keys.length > limit) return undefined;
  }
  return keys;
}

export const NativeTargetSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  projectId: NativeJobRecordSchema.shape.projectId,
  sourceArtifactId: NativeArtifactMetadataSchema.shape.artifactId,
  sourceSha256: NativeSha256Schema,
  derivativeArtifactId: NativeArtifactMetadataSchema.shape.artifactId,
  derivativeSha256: NativeSha256Schema,
  expectedIssuePlanId: NativeJobRecordSchema.shape.issuePlanId,
  expectedIssuePlanVersion: NativeJobRecordSchema.shape.issuePlanVersion,
  requestId: NativeIdSchema,
  opaqueTargetId: z.string().min(1).max(512),
  nativeDocumentId: NativeIdSchema.optional(),
}).strict();
export type NativeTarget = z.infer<typeof NativeTargetSchema>;

export const NativeInspectionRequestSchema = NativeTargetSchema.extend({
  mode: z.literal('inspect'),
  capabilities: z.array(z.enum(['inspect-geometry', 'inspect-stories', 'inspect-styles'])).min(1).max(3),
}).strict();
export type NativeInspectionRequest = z.infer<typeof NativeInspectionRequestSchema>;

/** Explicitly bounded page size for future paged native reads. */
export const NativeInspectionLimitsSchema = z.object({
  maxRecords: z.number().int().min(1).max(1000).default(250),
  maxPayloadBytes: z.number().int().min(1024).max(1024 * 1024).default(256 * 1024),
  deadlineMs: z.number().int().min(100).max(30_000).default(5_000),
}).strict();
export type NativeInspectionLimits = z.infer<typeof NativeInspectionLimitsSchema>;

/** Additive A4 request contract; this declaration does not enable a host adapter. */
export const NativeInspectionBoundedRequestSchema = NativeInspectionRequestSchema.extend({
  limits: NativeInspectionLimitsSchema.default({ maxRecords: 250, maxPayloadBytes: 256 * 1024, deadlineMs: 5_000 }),
}).strict();
export type NativeInspectionBoundedRequest = z.infer<typeof NativeInspectionBoundedRequestSchema>;

export const NativeFieldValueSchema = z.object({
  status: z.enum(['measured', 'unknown', 'unsupported', 'not-measured']),
  value: z.union([
    NativeTextSchema,
    NativeFiniteSchema,
    z.boolean(),
    z.null(),
    z.array(z.union([NativeTextSchema, NativeFiniteSchema, z.boolean()])).max(256),
    NativeBoundsSchema,
    NativeObjectBoundsSchema,
  ]).optional(),
}).strict().superRefine((field, ctx) => {
  const hasValue = Object.prototype.hasOwnProperty.call(field, 'value');
  if ((field.status === 'measured') !== hasValue) {
    ctx.addIssue({ code: 'custom', message: 'Measured fields require a value; other availability states must omit it.' });
  }
});
export type NativeFieldValue = z.infer<typeof NativeFieldValueSchema>;
const NativeStringFieldSchema = NativeFieldValueSchema.refine((field) => field.status !== 'measured' || typeof field.value === 'string');
const NativeOptionalStringFieldSchema = NativeFieldValueSchema.refine((field) => field.status !== 'measured' || field.value === null || typeof field.value === 'string');
const NativeBooleanFieldSchema = NativeFieldValueSchema.refine((field) => field.status !== 'measured' || typeof field.value === 'boolean');
const NativeStringListFieldSchema = NativeFieldValueSchema.refine((field) => field.status !== 'measured' || (Array.isArray(field.value) && field.value.every((item) => typeof item === 'string')));

const NativeHostFieldSchema = NativeFieldValueSchema.refine(
  (field) => field.value === undefined || (typeof field.value === 'string' && field.value.length <= 256),
  'Host metadata values must be bounded strings.'
);
export const NativeInspectionProvenanceSchema = z.object({
  kind: z.enum(['mock', 'host-observed']),
  host: NativeHostFieldSchema,
  version: NativeHostFieldSchema,
  capabilities: z.array(z.enum(['inspect-read-only', 'inspect-geometry', 'inspect-stories', 'inspect-styles'])).max(16),
}).strict().superRefine((provenance, ctx) => {
  if (provenance.kind === 'mock' && (provenance.host.status !== 'not-measured' || provenance.version.status !== 'not-measured')) {
    ctx.addIssue({ code: 'custom', message: 'Mock provenance must not claim host or application version observations.' });
  }
  if (provenance.kind === 'host-observed' && (provenance.host.status !== 'measured' || provenance.version.status === 'not-measured')) {
    ctx.addIssue({ code: 'custom', message: 'Host-observed provenance requires an observed host and an explicit version state.' });
  }
});
export type NativeInspectionProvenance = z.infer<typeof NativeInspectionProvenanceSchema>;

export const NativeCoordinateContextSchema = z.object({
  units: NativeStringFieldSchema.refine((v) => v.status !== 'measured' || ['pt', 'mm', 'px'].includes(String(v.value))),
  origin: NativeStringFieldSchema.refine((v) => v.status !== 'measured' || ['top-left', 'bottom-left'].includes(String(v.value))),
  referenceFrame: NativeStringFieldSchema.refine((v) => v.status !== 'measured' || ['document', 'spread', 'page', 'object'].includes(String(v.value))),
  xAxisDirection: NativeStringFieldSchema.refine((v) => v.status !== 'measured' || ['right', 'left'].includes(String(v.value))),
  yAxisDirection: NativeStringFieldSchema.refine((v) => v.status !== 'measured' || ['down', 'up'].includes(String(v.value))),
  transform: NativeFieldValueSchema,
}).strict().superRefine((context, ctx) => {
  if (context.transform.status === 'measured' && !NativeMatrixSchema.safeParse(context.transform.value).success) {
    ctx.addIssue({ code: 'custom', path: ['transform'], message: 'A measured transform must be a finite six-value affine matrix.' });
  }
});
export type NativeCoordinateContext = z.infer<typeof NativeCoordinateContextSchema>;

const NativeMeasuredBoundsSchema = NativeFieldValueSchema.refine(
  (field) => field.status !== 'measured' || NativeBoundsSchema.safeParse(field.value).success,
  'Measured bounds must have finite coordinates and positive dimensions.'
);
const NativeMeasuredObjectBoundsSchema = NativeFieldValueSchema.refine(
  (field) => field.status !== 'measured' || NativeObjectBoundsSchema.safeParse(field.value).success,
  'Measured object bounds must have finite coordinates and nonnegative dimensions.'
);
export const NativeSpreadRecordSchema = z.object({
  id: NativeIdSchema,
  type: z.enum(['document-spread', 'master-spread']),
  pageCount: z.number().int().nonnegative().max(1000),
  bounds: NativeMeasuredBoundsSchema,
  pageIds: NativeStringListSchema,
}).strict();
export type NativeSpreadRecord = z.infer<typeof NativeSpreadRecordSchema>;

export const NativePageRecordSchema = z.object({
  id: NativeIdSchema,
  spreadId: NativeIdSchema,
  index: z.number().int().nonnegative().max(1000),
  type: z.enum(['document-page', 'master-page']),
  bounds: NativeMeasuredBoundsSchema,
  name: NativeOptionalStringFieldSchema.optional(),
  appliedMasterId: NativeOptionalStringFieldSchema.optional(),
  appliedMasterName: NativeOptionalStringFieldSchema.optional(),
}).strict();
export type NativePageRecord = z.infer<typeof NativePageRecordSchema>;

export const NativeObjectRecordSchema = z.object({
  id: NativeIdSchema,
  spreadId: NativeIdSchema,
  pageIds: NativeStringListFieldSchema,
  kind: z.enum(['text-frame', 'image-frame', 'graphic', 'group', 'other']),
  rawBounds: NativeMeasuredObjectBoundsSchema,
  transform: NativeFieldValueSchema,
  geometryInterpretation: z.enum(['raw-object-space', 'approximate-document-space', 'unknown']),
  visible: NativeBooleanFieldSchema,
  hidden: NativeBooleanFieldSchema,
  masterContext: NativeStringFieldSchema.refine((field) => field.status !== 'measured' || ['document', 'master', 'mixed', 'not-applicable'].includes(String(field.value))),
  groupIds: NativeStringListFieldSchema,
}).strict();
export type NativeObjectRecord = z.infer<typeof NativeObjectRecordSchema>;

export const NativeFrameRecordSchema = z.object({
  id: NativeIdSchema,
  objectId: NativeIdSchema,
  spreadId: NativeIdSchema,
  pageIds: NativeStringListFieldSchema,
  storyId: NativeStringFieldSchema,
  styleIds: NativeStringListFieldSchema,
  previousFrameId: NativeOptionalStringFieldSchema,
  nextFrameId: NativeOptionalStringFieldSchema,
}).strict();
export type NativeFrameRecord = z.infer<typeof NativeFrameRecordSchema>;

export const NativeStoryRecordSchema = z.object({
  id: NativeIdSchema,
  context: z.union([IdmlStoryRecordSchema.shape.storyContext, z.literal('unknown')]),
  name: NativeStringFieldSchema,
  overset: NativeBooleanFieldSchema,
  frameIds: NativeStringListFieldSchema,
  styleIds: NativeStringListFieldSchema,
}).strict();
export type NativeStoryRecord = z.infer<typeof NativeStoryRecordSchema>;

export const NativeStyleRecordSchema = z.object({
  id: NativeIdSchema,
  kind: z.enum(['paragraph', 'character', 'object', 'table', 'cell']),
  name: NativeStringFieldSchema.refine(
    (field) => field.status !== 'measured' || (typeof field.value === 'string' && field.value.length > 0 && field.value.length <= 256),
    'Measured style names must be bounded nonempty strings.'
  ),
  basedOn: NativeOptionalStringFieldSchema,
}).strict();
export type NativeStyleRecord = z.infer<typeof NativeStyleRecordSchema>;

export const NativeCollectionSchema = z.object({
  observedCount: z.number().int().nonnegative().max(10000),
  totalCount: z.number().int().nonnegative().max(10000).nullable(),
  completeness: z.enum(['complete', 'partial']),
  cursor: z.string().min(1).max(256).optional(),
}).strict().superRefine((collection, ctx) => {
  if (collection.completeness === 'complete' && (collection.cursor !== undefined || collection.totalCount === null || collection.observedCount !== collection.totalCount)) {
    ctx.addIssue({ code: 'custom', path: ['completeness'], message: 'A complete collection requires equal observed and total counts and no cursor.' });
  }
  if (collection.completeness === 'partial' && (collection.cursor === undefined || (collection.totalCount !== null && collection.observedCount >= collection.totalCount))) {
    ctx.addIssue({ code: 'custom', path: ['completeness'], message: 'A partial collection requires a cursor and an unknown or greater total count.' });
  }
});
export type NativeCollection = z.infer<typeof NativeCollectionSchema>;

export const NativeInspectionErrorSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  code: z.enum(['INVALID_REQUEST', 'IDENTITY_MISMATCH', 'TARGET_UNAVAILABLE', 'UNSUPPORTED_CAPABILITY', 'UNSUPPORTED_HOST_VERSION', 'INCOMPLETE_INSPECTION', 'INSPECTION_UNAVAILABLE', 'PAYLOAD_TOO_LARGE', 'INTERNAL_ERROR']),
  message: NativeTextSchema,
  retryable: z.boolean(),
  requestId: NativeIdSchema.optional(),
}).strict();
export type NativeInspectionError = z.infer<typeof NativeInspectionErrorSchema>;

const NativeCollectionsSchema = z.object({
  spreads: NativeCollectionSchema,
  pages: NativeCollectionSchema,
  objects: NativeCollectionSchema,
  frames: NativeCollectionSchema,
  stories: NativeCollectionSchema,
  styles: NativeCollectionSchema,
}).strict();
const NativeInspectionEnvelopeBaseSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  target: NativeTargetSchema,
  request: NativeInspectionRequestSchema,
  provenance: NativeInspectionProvenanceSchema,
  coordinates: NativeCoordinateContextSchema,
  inspectionCompleteness: z.enum(['complete', 'partial']),
  unresolvedReferences: z.array(z.object({
    sourceCollection: z.enum(['spreads', 'pages', 'objects', 'frames', 'stories', 'styles']),
    sourceId: NativeIdSchema,
    field: z.string().min(1).max(64),
    targetCollection: z.enum(['spreads', 'pages', 'objects', 'frames', 'stories', 'styles']),
    targetId: NativeIdSchema,
  }).strict()).max(10000),
  collections: NativeCollectionsSchema,
  spreads: z.array(NativeSpreadRecordSchema).max(10000),
  pages: z.array(NativePageRecordSchema).max(10000),
  objects: z.array(NativeObjectRecordSchema).max(10000),
  frames: z.array(NativeFrameRecordSchema).max(10000),
  stories: z.array(NativeStoryRecordSchema).max(10000),
  styles: z.array(NativeStyleRecordSchema).max(10000),
  fieldAvailability: z.array(z.object({
    fieldId: z.enum(['coordinates.units', 'coordinates.origin', 'coordinates.referenceFrame', 'coordinates.xAxisDirection', 'coordinates.yAxisDirection', 'coordinates.transform', 'spread.bounds', 'page.bounds', 'page.name', 'page.appliedMasterId', 'page.appliedMasterName', 'object.pageIds', 'object.rawBounds', 'object.transform', 'object.visible', 'object.hidden', 'object.masterContext', 'object.groupIds', 'story.name', 'story.context', 'story.overset', 'story.frameIds', 'story.styleIds', 'style.name', 'style.basedOn', 'frame.pageIds', 'frame.storyId', 'frame.styleIds', 'frame.previousFrameId', 'frame.nextFrameId']),
    status: z.enum(['measured', 'unknown', 'unsupported', 'not-measured']),
    recordId: NativeIdSchema.optional(),
    reason: z.string().min(1).max(256).optional(),
  }).strict()).max(10000),
  capturedAt: z.string().datetime(),
  cursor: z.string().min(1).max(256).nullable(),
}).strict();

function validateNativeInspectionEnvelope(envelope: z.infer<typeof NativeInspectionEnvelopeBaseSchema>, ctx: z.RefinementCtx): void {
  const unresolvedReferences: z.infer<typeof NativeInspectionEnvelopeBaseSchema>['unresolvedReferences'] = [];
  const identityFields: ReadonlyArray<keyof NativeTarget> = [
    'schemaVersion', 'projectId', 'sourceArtifactId', 'sourceSha256', 'derivativeArtifactId',
    'derivativeSha256', 'expectedIssuePlanId', 'expectedIssuePlanVersion', 'requestId', 'opaqueTargetId', 'nativeDocumentId',
  ];
  if (identityFields.some((field) => envelope.target[field] !== envelope.request[field])) {
    ctx.addIssue({ code: 'custom', path: ['request'], message: 'IDENTITY_MISMATCH: request identity differs from the target.' });
  }
  if (envelope.provenance.kind === 'mock' && envelope.target.nativeDocumentId !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['target', 'nativeDocumentId'], message: 'Mock inspection cannot claim a native document identifier.' });
  }
  if (envelope.request.capabilities.some((c) => !envelope.provenance.capabilities.includes(c))) ctx.addIssue({ code: 'custom', path: ['request', 'capabilities'], message: 'UNSUPPORTED_CAPABILITY: response omits a requested capability.' });
  const records = [
    ['spreads', envelope.spreads, envelope.collections.spreads], ['pages', envelope.pages, envelope.collections.pages],
    ['objects', envelope.objects, envelope.collections.objects], ['frames', envelope.frames, envelope.collections.frames],
    ['stories', envelope.stories, envelope.collections.stories], ['styles', envelope.styles, envelope.collections.styles],
  ] as const;
  for (const [name, rows, collection] of records) {
    if (collection.observedCount !== rows.length) {
      ctx.addIssue({ code: 'custom', path: ['collections', name], message: 'Collection count conflicts with records and completeness.' });
    }
  }
  if (envelope.cursor !== null && Object.values(envelope.collections).every((c) => c.completeness === 'complete')) {
    ctx.addIssue({ code: 'custom', path: ['cursor'], message: 'An envelope cursor cannot accompany only complete collections.' });
  }
  const partialCollections = Object.values(envelope.collections).filter((c) => c.completeness === 'partial');
  if ((partialCollections.length > 0) !== (envelope.cursor !== null) ||
      partialCollections.some((c) => c.cursor !== envelope.cursor)) {
    ctx.addIssue({ code: 'custom', path: ['cursor'], message: 'Partial collection cursors must match the envelope cursor.' });
  }
  if (envelope.inspectionCompleteness !== (partialCollections.length ? 'partial' : 'complete')) {
    ctx.addIssue({ code: 'custom', path: ['inspectionCompleteness'], message: 'Inspection completeness must summarize all collection completeness.' });
  }

  const indexById = <T extends { id: string }>(name: string, rows: ReadonlyArray<T>) => {
    const result = new Map<string, T>();
    rows.forEach((row, i) => {
      if (result.has(row.id)) ctx.addIssue({ code: 'custom', path: [name, i, 'id'], message: `Duplicate ${name} ID.` });
      else result.set(row.id, row);
    });
    return result;
  };
  const spreads = indexById('spreads', envelope.spreads), pages = indexById('pages', envelope.pages);
  const objects = indexById('objects', envelope.objects), frames = indexById('frames', envelope.frames);
  const stories = indexById('stories', envelope.stories), styles = indexById('styles', envelope.styles);
  const linkList = (sourceCollection: 'spreads' | 'pages' | 'objects' | 'frames' | 'stories' | 'styles', sourceId: string, field: string,
    path: (string | number)[], values: readonly string[], targetCollection: 'spreads' | 'pages' | 'objects' | 'frames' | 'stories' | 'styles', target: Map<string, unknown>) => {
    const seen = new Set<string>();
    values.forEach((id, i) => {
      if (!target.has(id)) {
        if (envelope.collections[targetCollection].completeness === 'complete') ctx.addIssue({ code: 'custom', path: [...path, i], message: `Dangling reference: ${id}` });
        else unresolvedReferences.push({ sourceCollection, sourceId, field, targetCollection, targetId: id });
      }
      if (seen.has(id)) ctx.addIssue({ code: 'custom', path: [...path, i], message: `Duplicate reference: ${id}` });
      seen.add(id);
    });
  };
  const pageIdsBySpread = new Map<string, Set<string>>();
  for (const spread of envelope.spreads) {
    linkList('spreads', spread.id, 'pageIds', ['spreads', spread.id, 'pageIds'], spread.pageIds, 'pages', pages);
    const ids = new Set(spread.pageIds);
    pageIdsBySpread.set(spread.id, ids);
    const declaredIndex = new Map(spread.pageIds.map((id, index) => [id, index]));
    const spreadPages = spread.pageIds.map((id) => pages.get(id)).filter((page): page is NonNullable<typeof page> => !!page);
    if (spread.pageCount !== spread.pageIds.length || (envelope.collections.pages.completeness === 'complete' && spreadPages.length !== spread.pageIds.length)) ctx.addIssue({ code: 'custom', path: ['spreads', spread.id, 'pageCount'], message: 'Spread pageCount must equal its declared page links.' });
    if (spreadPages.some((page) => page.index !== declaredIndex.get(page.id) || page.spreadId !== spread.id || page.type !== (spread.type === 'master-spread' ? 'master-page' : 'document-page'))) {
      ctx.addIssue({ code: 'custom', path: ['spreads', spread.id, 'pageIds'], message: 'Spread page links must match page ownership, kind, and stable zero-based order.' });
    }
  }
  envelope.pages.forEach((page, i) => {
    if (!spreads.has(page.spreadId)) {
      if (envelope.collections.spreads.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['pages', i, 'spreadId'], message: 'Page references an unknown spread.' });
      else unresolvedReferences.push({ sourceCollection: 'pages', sourceId: page.id, field: 'spreadId', targetCollection: 'spreads', targetId: page.spreadId });
    } else if (!pageIdsBySpread.get(page.spreadId)?.has(page.id)) ctx.addIssue({ code: 'custom', path: ['pages', i, 'spreadId'], message: 'Page/spread links must agree.' });
  });
  const measuredStrings = (field: NativeFieldValue | undefined) => field?.status === 'measured' && Array.isArray(field.value) && field.value.every((value) => typeof value === 'string') ? field.value as string[] : undefined;
  const measuredString = (field: NativeFieldValue) => field.status === 'measured' && typeof field.value === 'string' ? field.value : undefined;
  const groupEdges = new Map<string, string[]>();
  envelope.objects.forEach((object, i) => {
    if (!spreads.has(object.spreadId)) {
      if (envelope.collections.spreads.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['objects', i, 'spreadId'], message: 'Unknown spread.' });
      else unresolvedReferences.push({ sourceCollection: 'objects', sourceId: object.id, field: 'spreadId', targetCollection: 'spreads', targetId: object.spreadId });
    }
    const candidatePages = measuredStrings(object.pageIds);
    if (candidatePages) {
      linkList('objects', object.id, 'pageIds', ['objects', i, 'pageIds'], candidatePages, 'pages', pages);
      for (const id of candidatePages) if (pages.has(id) && pages.get(id)?.spreadId !== object.spreadId) ctx.addIssue({ code: 'custom', path: ['objects', i, 'pageIds'], message: `Mismatched candidate page: ${id}` });
    }
    if (object.transform.status === 'measured' && !NativeMatrixSchema.safeParse(object.transform.value).success) ctx.addIssue({ code: 'custom', path: ['objects', i, 'transform'], message: 'Measured object transform must be a finite affine matrix.' });
    if ((object.visible.status === 'measured' && typeof object.visible.value !== 'boolean') || (object.hidden.status === 'measured' && typeof object.hidden.value !== 'boolean')) ctx.addIssue({ code: 'custom', path: ['objects', i], message: 'Measured visibility values must be boolean.' });
    const groups = measuredStrings(object.groupIds);
    if (groups) {
      groupEdges.set(object.id, groups);
      linkList('objects', object.id, 'groupIds', ['objects', i, 'groupIds'], groups, 'objects', objects);
      for (const groupId of groups) {
        const group = objects.get(groupId);
        if (groupId === object.id || (group !== undefined && group.kind !== 'group')) ctx.addIssue({ code: 'custom', path: ['objects', i, 'groupIds'], message: 'Group references must point to a different group object.' });
        else if (group && group.spreadId !== object.spreadId) ctx.addIssue({ code: 'custom', path: ['objects', i, 'groupIds'], message: 'Containing groups must belong to the same spread.' });
      }
    }
  });
  const groupIndegree = new Map<string, number>(envelope.objects.map((object) => [object.id, 0]));
  for (const groupIds of groupEdges.values()) for (const groupId of groupIds) {
    if (groupIndegree.has(groupId)) groupIndegree.set(groupId, groupIndegree.get(groupId)! + 1);
  }
  const groupRoots = [...groupIndegree].filter(([, degree]) => degree === 0).map(([id]) => id);
  let visitedGroupNodes = 0;
  while (groupRoots.length > 0) {
    const id = groupRoots.pop()!;
    visitedGroupNodes += 1;
    for (const groupId of groupEdges.get(id) ?? []) {
      const degree = groupIndegree.get(groupId);
      if (degree === undefined) continue;
      const nextDegree = degree - 1;
      groupIndegree.set(groupId, nextDegree);
      if (nextDegree === 0) groupRoots.push(groupId);
    }
  }
  if (visitedGroupNodes !== envelope.objects.length) ctx.addIssue({ code: 'custom', path: ['objects'], message: 'Group containment links must form an acyclic graph.' });
  const frameStory = new Map<string, string>();
  for (const [i, frame] of envelope.frames.entries()) {
    const storyId = measuredString(frame.storyId);
    if (storyId) {
      if (!stories.has(storyId)) {
        if (envelope.collections.stories.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['frames', i, 'storyId'], message: 'Unknown story.' });
        else unresolvedReferences.push({ sourceCollection: 'frames', sourceId: frame.id, field: 'storyId', targetCollection: 'stories', targetId: storyId });
      }
      else frameStory.set(frame.id, storyId);
    }
  }
  envelope.frames.forEach((frame, i) => {
    const object = objects.get(frame.objectId);
    if (!object) {
      if (envelope.collections.objects.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['frames', i, 'objectId'], message: 'Unknown object.' });
      else unresolvedReferences.push({ sourceCollection: 'frames', sourceId: frame.id, field: 'objectId', targetCollection: 'objects', targetId: frame.objectId });
    } else if (object.kind !== 'text-frame' || object.spreadId !== frame.spreadId) ctx.addIssue({ code: 'custom', path: ['frames', i, 'objectId'], message: 'Frame owner must be a text-frame object on the same spread.' });
    if (!spreads.has(frame.spreadId)) {
      if (envelope.collections.spreads.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['frames', i, 'spreadId'], message: 'Unknown spread.' });
      else unresolvedReferences.push({ sourceCollection: 'frames', sourceId: frame.id, field: 'spreadId', targetCollection: 'spreads', targetId: frame.spreadId });
    }
    const candidatePages = measuredStrings(frame.pageIds);
    if (candidatePages) {
      linkList('frames', frame.id, 'pageIds', ['frames', i, 'pageIds'], candidatePages, 'pages', pages);
      for (const id of candidatePages) if (pages.has(id) && pages.get(id)?.spreadId !== frame.spreadId) ctx.addIssue({ code: 'custom', path: ['frames', i, 'pageIds'], message: `Mismatched candidate page: ${id}` });
    }
    const objectPages = measuredStrings(object?.pageIds);
    if (candidatePages && objectPages && (candidatePages.length !== objectPages.length || candidatePages.some((id) => !objectPages.includes(id)))) {
      ctx.addIssue({ code: 'custom', path: ['frames', i, 'pageIds'], message: 'Measured frame and owner page candidates must agree.' });
    }
    const storyId = frameStory.get(frame.id);
    const ownerFrameIds = storyId ? measuredStrings(stories.get(storyId)?.frameIds) : undefined;
    if (storyId && ownerFrameIds && !ownerFrameIds.includes(frame.id)) ctx.addIssue({ code: 'custom', path: ['frames', i, 'storyId'], message: 'Measured story/frame membership must agree in both directions.' });
    const frameStyles = measuredStrings(frame.styleIds); if (frameStyles) linkList('frames', frame.id, 'styleIds', ['frames', i, 'styleIds'], frameStyles, 'styles', styles);
    for (const [field, linkedValue] of [['previousFrameId', frame.previousFrameId], ['nextFrameId', frame.nextFrameId]] as const) {
      const linkedId = measuredString(linkedValue);
      if (!linkedId) continue;
      const peer = frames.get(linkedId);
      const reciprocal = peer ? measuredString(field === 'nextFrameId' ? peer.previousFrameId : peer.nextFrameId) : undefined;
      if (!peer) {
        if (envelope.collections.frames.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['frames', i, field], message: 'Thread reference must resolve.' });
        else unresolvedReferences.push({ sourceCollection: 'frames', sourceId: frame.id, field, targetCollection: 'frames', targetId: linkedId });
      } else if (reciprocal !== frame.id) ctx.addIssue({ code: 'custom', path: ['frames', i, field], message: 'Thread reference must be reciprocal.' });
      if (peer && frameStory.get(peer.id) !== storyId) ctx.addIssue({ code: 'custom', path: ['frames', i, field], message: 'Threaded frames must belong to the same measured story.' });
    }
  });
  envelope.stories.forEach((story, i) => {
    const storyFrames = measuredStrings(story.frameIds);
    if (storyFrames) linkList('stories', story.id, 'frameIds', ['stories', i, 'frameIds'], storyFrames, 'frames', frames);
    const storyStyles = measuredStrings(story.styleIds); if (storyStyles) linkList('stories', story.id, 'styleIds', ['stories', i, 'styleIds'], storyStyles, 'styles', styles);
    if (storyFrames) for (const frameId of storyFrames) {
      const measuredStoryId = frameStory.get(frameId);
      if (measuredStoryId !== undefined && measuredStoryId !== story.id) ctx.addIssue({ code: 'custom', path: ['stories', i, 'frameIds'], message: 'Measured story/frame references must agree.' });
    }
    if (story.context === 'document-active') {
      const hasObservedActiveTextFrame = storyFrames?.some((frameId) => {
        const frame = frames.get(frameId);
        const object = frame ? objects.get(frame.objectId) : undefined;
        const spread = frame ? spreads.get(frame.spreadId) : undefined;
        return frame !== undefined && frameStory.get(frame.id) === story.id &&
          object?.kind === 'text-frame' && object.visible.status === 'measured' && object.visible.value === true &&
          object.hidden.status === 'measured' && object.hidden.value === false &&
          spread?.type === 'document-spread';
      }) ?? false;
      if (!hasObservedActiveTextFrame) ctx.addIssue({ code: 'custom', path: ['stories', i, 'context'], message: 'A document-active Story requires an observed, bidirectional visible text frame on a document spread.' });
    }
  });
  envelope.styles.forEach((style, i) => {
    const basedOn = measuredString(style.basedOn);
    if (basedOn && !styles.has(basedOn)) {
      if (envelope.collections.styles.completeness === 'complete') ctx.addIssue({ code: 'custom', path: ['styles', i, 'basedOn'], message: 'Measured based-on style reference must resolve.' });
      else unresolvedReferences.push({ sourceCollection: 'styles', sourceId: style.id, field: 'basedOn', targetCollection: 'styles', targetId: basedOn });
    }
  });
  const canonicalReferences = (refs: typeof unresolvedReferences) => refs.map((ref) => JSON.stringify(ref)).sort();
  if (canonicalReferences(envelope.unresolvedReferences).join('\n') !== canonicalReferences(unresolvedReferences).join('\n')) {
    ctx.addIssue({ code: 'custom', path: ['unresolvedReferences'], message: 'Unresolved references must exactly enumerate links omitted by partial target collections.' });
  }
  const threadState = new Map<string, 1 | 2>();
  for (const frame of envelope.frames) {
    if (threadState.get(frame.id) === 2) continue;
    const path: string[] = [];
    let current: NativeFrameRecord | undefined = frame;
    while (current && threadState.get(current.id) !== 2) {
      if (threadState.get(current.id) === 1) { ctx.addIssue({ code: 'custom', path: ['frames'], message: 'Thread links cannot contain cycles.' }); break; }
      threadState.set(current.id, 1); path.push(current.id);
      const nextId = measuredString(current.nextFrameId);
      current = nextId ? frames.get(nextId) : undefined;
    }
    for (const id of path) threadState.set(id, 2);
  }
  const coverageKeys = new Set<string>();
  const coverageStatuses = new Map<string, NativeFieldValue['status']>();
  const addCoverage = (fieldId: string, recordId: string | undefined, status: NativeFieldValue['status']) => coverageStatuses.set(`${fieldId}:${recordId ?? ''}`, status);
  for (const fieldId of ['units', 'origin', 'referenceFrame', 'xAxisDirection', 'yAxisDirection', 'transform'] as const) addCoverage(`coordinates.${fieldId}`, undefined, envelope.coordinates[fieldId].status);
  for (const row of envelope.spreads) addCoverage('spread.bounds', row.id, row.bounds.status);
  for (const row of envelope.pages) {
    addCoverage('page.bounds', row.id, row.bounds.status);
    if (row.name !== undefined) addCoverage('page.name', row.id, row.name.status);
    if (row.appliedMasterId !== undefined) addCoverage('page.appliedMasterId', row.id, row.appliedMasterId.status);
    if (row.appliedMasterName !== undefined) addCoverage('page.appliedMasterName', row.id, row.appliedMasterName.status);
  }
  for (const row of envelope.objects) for (const fieldId of ['pageIds', 'rawBounds', 'transform', 'visible', 'hidden', 'masterContext', 'groupIds'] as const) addCoverage(`object.${fieldId}`, row.id, row[fieldId].status);
  for (const row of envelope.frames) for (const fieldId of ['pageIds', 'storyId', 'styleIds', 'previousFrameId', 'nextFrameId'] as const) addCoverage(`frame.${fieldId}`, row.id, row[fieldId].status);
  for (const row of envelope.stories) {
    for (const fieldId of ['name', 'overset', 'frameIds', 'styleIds'] as const) addCoverage(`story.${fieldId}`, row.id, row[fieldId].status);
    addCoverage('story.context', row.id, row.context === 'unknown' ? 'unknown' : 'measured');
  }
  for (const row of envelope.styles) for (const fieldId of ['name', 'basedOn'] as const) addCoverage(`style.${fieldId}`, row.id, row[fieldId].status);
  const mapsByPrefix: Record<string, Map<string, unknown>> = { spread: spreads, page: pages, object: objects, frame: frames, story: stories, style: styles };
  envelope.fieldAvailability.forEach((field, i) => {
    const key = `${field.fieldId}:${field.recordId ?? ''}`;
    if (coverageKeys.has(key)) ctx.addIssue({ code: 'custom', path: ['fieldAvailability', i], message: 'Duplicate field availability entry.' });
    coverageKeys.add(key);
    const prefix = field.fieldId.split('.')[0]!;
    const expectedMap = mapsByPrefix[prefix];
    if (expectedMap && (!field.recordId || !expectedMap.has(field.recordId))) ctx.addIssue({ code: 'custom', path: ['fieldAvailability', i, 'recordId'], message: 'Missing or mismatched record ID for field availability.' });
    if (!expectedMap && field.recordId) ctx.addIssue({ code: 'custom', path: ['fieldAvailability', i, 'recordId'], message: 'Global coordinate coverage cannot name a record ID.' });
    if (coverageStatuses.get(key) !== field.status) ctx.addIssue({ code: 'custom', path: ['fieldAvailability', i, 'status'], message: 'Field availability status disagrees with the field record.' });
    if (field.status !== 'measured' && !field.reason) ctx.addIssue({ code: 'custom', path: ['fieldAvailability', i, 'reason'], message: 'Unknown, unsupported, and not-measured coverage requires a reason.' });
    if (field.status === 'measured' && field.reason) ctx.addIssue({ code: 'custom', path: ['fieldAvailability', i, 'reason'], message: 'Measured coverage cannot carry an uncertainty reason.' });
  });
  for (const key of coverageStatuses.keys()) if (!coverageKeys.has(key)) ctx.addIssue({ code: 'custom', path: ['fieldAvailability'], message: `Missing field availability coverage: ${key}` });
}

export const NativeInspectionEnvelopeSchema = NativeInspectionEnvelopeBaseSchema.superRefine(validateNativeInspectionEnvelope);
export type NativeInspectionEnvelope = z.infer<typeof NativeInspectionEnvelopeSchema>;

export function safeParseNativeInspectionEnvelope(
  input: unknown,
  options: { maxBytes?: number; rejectObject?: (value: object) => boolean } = {}
): ReturnType<typeof NativeInspectionEnvelopeSchema.safeParse> {
  const failure = (message: string) => ({
    success: false as const,
    error: new z.ZodError([{ code: 'custom' as const, path: [], message }]),
  }) as ReturnType<typeof NativeInspectionEnvelopeSchema.safeParse>;
  const maxBytes = options.maxBytes ?? 1024 * 1024;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 5 * 1024 * 1024) {
    return failure('Invalid envelope byte limit.');
  }
  const stringJsonBytes = (value: string): number => {
    if (value.length > maxBytes) return maxBytes + 1;
    let bytes = 2;
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) bytes += 2;
      else if (code < 0x20) bytes += 6;
      else if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length && value.charCodeAt(i + 1) >= 0xdc00 && value.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i += 1; }
      else if (code >= 0xd800 && code <= 0xdfff) bytes += 6;
      else bytes += 3;
      if (bytes > maxBytes) return maxBytes + 1;
    }
    return bytes;
  };
  const inspectJsonValue = (root: unknown): boolean => {
    const ancestors = new Set<object>();
    const stack: Array<{ value: unknown; depth: number; exit?: boolean; weight?: number }> = [{ value: root, depth: 0 }];
    let visited = 0;
    let serializedBytes = 0;
    while (stack.length > 0) {
      const entry = stack.pop()!;
      const value = entry.value;
      if (entry.exit) { ancestors.delete(value as object); continue; }
      if (entry.weight) serializedBytes += entry.weight;
      if (++visited > 250000 || entry.depth > 32 || serializedBytes > maxBytes) return false;
      if (value === null) { serializedBytes += 4; continue; }
      if (typeof value === 'string') { serializedBytes += stringJsonBytes(value); if (serializedBytes > maxBytes) return false; continue; }
      if (typeof value === 'boolean') { serializedBytes += value ? 4 : 5; continue; }
      if (typeof value === 'number') { if (!Number.isFinite(value)) return false; serializedBytes += String(value).length; continue; }
      if (typeof value !== 'object' || ancestors.has(value)) return false;
      if (options.rejectObject?.(value)) return false;
      if (Object.getOwnPropertySymbols(value).length > 0) return false;
      ancestors.add(value);
      stack.push({ value, depth: entry.depth, exit: true });
      let keys: string[];
      if (Array.isArray(value)) {
        if (value.length > 10000) return false;
        keys = boundedEnumerableKeys(value, 10000) ?? [];
        if (keys.length !== value.length) return false;
        if (keys.some((key, index) => key !== String(index))) return false;
        serializedBytes += 2 + Math.max(0, keys.length - 1);
        if (serializedBytes > maxBytes) return false;
        for (let i = keys.length - 1; i >= 0; i -= 1) {
          const key = keys[i]!;
          const descriptor = Object.getOwnPropertyDescriptor(value, key);
          if (!descriptor || !('value' in descriptor)) return false;
          stack.push({ value: descriptor.value, depth: entry.depth + 1 });
        }
      } else {
        if (Object.getPrototypeOf(value) !== Object.prototype) return false;
        const boundedKeys = boundedEnumerableKeys(value, 512);
        if (!boundedKeys) return false;
        keys = boundedKeys;
        if (keys.length > 512) return false;
        serializedBytes += 2 + Math.max(0, keys.length - 1);
        if (serializedBytes > maxBytes) return false;
        for (let i = keys.length - 1; i >= 0; i -= 1) {
          const key = keys[i]!;
          const descriptor = Object.getOwnPropertyDescriptor(value, key);
          if (!descriptor || !('value' in descriptor)) return false;
          serializedBytes += stringJsonBytes(key) + 1;
          if (serializedBytes > maxBytes) return false;
          stack.push({ value: descriptor.value, depth: entry.depth + 1 });
        }
      }
    }
    return true;
  };
  try {
    if (!inspectJsonValue(input)) return failure('Envelope must be acyclic JSON data.');
  } catch {
    return failure('Envelope must be acyclic JSON data.');
  }
  let serialized: string;
  try { serialized = JSON.stringify(input); }
  catch { return failure('Envelope is not serializable JSON.'); }
  if (new TextEncoder().encode(serialized).byteLength > maxBytes) return failure('Envelope exceeds the serialized UTF-8 byte limit.');
  try { return NativeInspectionEnvelopeSchema.safeParse(JSON.parse(serialized)); }
  catch { return failure('Envelope JSON normalization failed.'); }
}

// ---------------------------------------------------------------------------
// 7. PROJECT & FILE METADATA CONTRACTS
// ---------------------------------------------------------------------------

export const CanonicalProofKindSchema = z.enum([
  'approximate-structural-idml',
  'source-proof-pdf',
  'native-produced-unreviewed',
  'native-app-verified',
]);

export type CanonicalProofKind = z.infer<typeof CanonicalProofKindSchema>;

export const LegacyUploadedFileProofKindSchema = z.literal('approximate-idml-preview');
export type LegacyUploadedFileProofKind = z.infer<typeof LegacyUploadedFileProofKindSchema>;

export const UploadedFileCanonicalProofKindSchema = CanonicalProofKindSchema.extract([
  'source-proof-pdf',
  'approximate-structural-idml',
]);
export type UploadedFileCanonicalProofKind = z.infer<typeof UploadedFileCanonicalProofKindSchema>;

export const UploadedFileProofKindInputSchema = z.union([
  UploadedFileCanonicalProofKindSchema,
  z.literal('none'),
  LegacyUploadedFileProofKindSchema,
]);
export type UploadedFileProofKindInput = z.infer<typeof UploadedFileProofKindInputSchema>;

export type UploadedFileProofKind = UploadedFileCanonicalProofKind | 'none';

export function normalizeProofKind(
  value:
    | CanonicalProofKind
    | LegacyUploadedFileProofKind
    | 'source-proof'
    | 'structural-approximation',
): CanonicalProofKind {
  if (value === 'approximate-idml-preview' || value === 'structural-approximation') {
    return 'approximate-structural-idml';
  }
  if (value === 'source-proof') {
    return 'source-proof-pdf';
  }
  return value;
}

export function normalizeUploadedFileProofKind(
  value: UploadedFileProofKindInput | 'source-proof' | 'structural-approximation',
): UploadedFileProofKind {
  if (value === 'none') return 'none';
  if (value === 'source-proof' || value === 'source-proof-pdf') return 'source-proof-pdf';
  return 'approximate-structural-idml';
}

export const UploadedFileProofKindSchema = UploadedFileProofKindInputSchema.transform((value) =>
  normalizeUploadedFileProofKind(value),
);

export const UploadedFileKindSchema = z.enum(['idml', 'docx', 'pdf', 'image', 'unsupported']);
export type UploadedFileKind = z.infer<typeof UploadedFileKindSchema>;

export function isConsistentUploadedFileProofKind(
  kind: UploadedFileKind,
  proofKind: UploadedFileProofKind,
): boolean {
  if (proofKind === 'none') return true;
  if (kind === 'idml') return proofKind === 'approximate-structural-idml';
  if (kind === 'pdf') return proofKind === 'source-proof-pdf';
  return false;
}

export const UploadedFileRecordSchema = z
  .object({
    fileId: z.string().min(1),
    projectId: z.string().min(1),
    originalName: z.string().min(1),
    sanitizedName: z.string().min(1),
    kind: UploadedFileKindSchema,
    mimeType: z.string(),
    sizeBytes: z.number().int().nonnegative(),
    sha256: z.string().min(1),
    uploadedAt: z.string(),
    status: z.enum(['importing', 'parsed', 'partially-parsed', 'unsupported', 'rejected']),
    proofKind: UploadedFileProofKindSchema,
    statusMessage: z.string().optional(),
    isSampleData: z.boolean(),
  })
  .superRefine((record, ctx) => {
    if (!isConsistentUploadedFileProofKind(record.kind, record.proofKind)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['proofKind'],
        message: `UploadedFileRecord proofKind "${record.proofKind}" is inconsistent with file kind "${record.kind}"`,
      });
    }
  });

export type UploadedFileRecord = z.input<typeof UploadedFileRecordSchema>;
export type NormalizedUploadedFileRecord = z.output<typeof UploadedFileRecordSchema>;

export const ProjectRecordSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().min(1),
  publicationTitle: z.string().min(1),
  issnOrCode: z.string().optional(),
  createdAt: z.string(),
  isSampleData: z.boolean(),
});

export type ProjectRecord = z.infer<typeof ProjectRecordSchema>;

// ---------------------------------------------------------------------------
// 8. AI PROPOSAL CONTRACTS (Section 6.6 & 16)
// ---------------------------------------------------------------------------

export const AISuggestionSourceSchema = z.enum(['gemini', 'deterministic-offline']);
export type AISuggestionSource = z.infer<typeof AISuggestionSourceSchema>;

export const AISuggestionMatchStatusSchema = z.enum(['matched', 'no-match']);
export type AISuggestionMatchStatus = z.infer<typeof AISuggestionMatchStatusSchema>;

export const AISuggestionJobModeSchema = z.enum(['gemini', 'offline']);
export type AISuggestionJobMode = z.infer<typeof AISuggestionJobModeSchema>;

export const AISuggestionJobStateSchema = z.enum([
  'queued',
  'running',
  'completed',
  'completed-fallback',
  'cancelled',
  'failed',
]);
export type AISuggestionJobState = z.infer<typeof AISuggestionJobStateSchema>;

export const AISuggestionFallbackReasonSchema = z.enum([
  'offline',
  'timeout',
  'provider-error',
  'cancelled',
]);
export type AISuggestionFallbackReason = z.infer<typeof AISuggestionFallbackReasonSchema>;

export const AIArticleProposalSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  articleId: z.string().min(1),
  suggestedEditorialType: EditorialContentRoleSchema,
  recommendedArchetypeIds: z.array(z.string().min(1)),
  rationale: z.string().min(1),
  confidence: z.number().min(0).max(1),
  unknowns: z.array(z.string()),
  reviewRequired: z.literal(true),
  source: AISuggestionSourceSchema.optional(),
  matchStatus: AISuggestionMatchStatusSchema.optional(),
}).superRefine((proposal, ctx) => {
  if (proposal.matchStatus === 'matched' && proposal.recommendedArchetypeIds.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['recommendedArchetypeIds'],
      message: 'Matched AI proposals must include at least one recommended archetype ID.',
    });
  }
  if (proposal.matchStatus === 'no-match' && proposal.recommendedArchetypeIds.length > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['recommendedArchetypeIds'],
      message: 'No-match AI abstentions must not include recommended archetype IDs.',
    });
  }
});

export type AIArticleProposal = z.infer<typeof AIArticleProposalSchema>;

export const AISuggestionJobSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  jobId: z.string().min(1),
  projectId: z.string().min(1),
  articleId: z.string().min(1),
  mode: AISuggestionJobModeSchema,
  state: AISuggestionJobStateSchema,
  stage: z.string().min(1),
  fallbackReason: AISuggestionFallbackReasonSchema.optional(),
  errorCode: z.string().min(1).optional(),
  proposal: AIArticleProposalSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().optional(),
  cancellable: z.boolean(),
});

export type AISuggestionJob = z.infer<typeof AISuggestionJobSchema>;

// ---------------------------------------------------------------------------
// 9. ISSUE COMPOSITION CONTRACTS
// ---------------------------------------------------------------------------

export const IssueCompositionRoleStyleMappingSchema = z.object({
  role: ContentSegmentRoleSchema,
  /** Optional exact source DOCX styleName when multiple source styles share one semantic role. */
  sourceStyleName: z.string().min(1).optional(),
  paragraphStyleId: z.string().min(1).optional(),
  characterStyleId: z.string().min(1).optional(),
}).refine((mapping) => mapping.paragraphStyleId !== undefined || mapping.characterStyleId !== undefined,
  'A role mapping must name at least one target style.');

/**
 * Resolves the target style mapping for a source segment while keeping semantic
 * role separate from source style identity (`styleName`).
 *
 * - Exact `(role, sourceStyleName)` match always takes precedence.
 * - If scoped `sourceStyleName` mappings exist for `segment.role`, a segment
 *   with a non-empty `styleName` must match explicitly and will NOT silently
 *   fall back to an unscoped role default.
 * - Unscoped role defaults (`sourceStyleName === undefined`) apply only when
 *   unambiguous (unnamed source style or legacy role-only mappings).
 */
export function resolveIssueCompositionStyleMapping<
  T extends { role: string; sourceStyleName?: string }
>(
  mappings: readonly T[],
  segment: { role: string; styleName?: string | null }
): T | undefined {
  const styleName =
    typeof segment.styleName === 'string' && segment.styleName.length > 0
      ? segment.styleName
      : undefined;
  if (styleName) {
    const exact = mappings.find(
      (item) => item.role === segment.role && item.sourceStyleName === styleName
    );
    if (exact) return exact;
    const hasScopedMappingsForRole = mappings.some(
      (item) => item.role === segment.role && item.sourceStyleName !== undefined
    );
    if (hasScopedMappingsForRole) {
      return undefined;
    }
  }
  return mappings.find(
    (item) => item.role === segment.role && item.sourceStyleName === undefined
  );
}

export const IssueCompositionBlockSchema = z.object({
  sourceBlockId: z.string().min(1),
  orderIndex: z.number().int().nonnegative(),
  role: ContentSegmentRoleSchema,
  preservationStatus: z.enum(['preserved', 'review-required', 'unsupported']),
});

export const CompositionCapabilityFlagsSchema = z.object({
  inlineRuns: z.boolean().default(true),
  tables: z.boolean().default(false),
  notes: z.boolean().default(false),
  media: z.boolean().default(false),
  hyperlinks: z.boolean().default(false),
}).strict();
export type CompositionCapabilityFlags = z.infer<typeof CompositionCapabilityFlagsSchema>;

export const DEFAULT_COMPOSITION_CAPABILITY_FLAGS: Readonly<CompositionCapabilityFlags> = Object.freeze({
  inlineRuns: true,
  tables: false,
  notes: false,
  media: false,
  hyperlinks: false,
});

export const CompositionEmphasisStyleMappingsSchema = z.object({
  bold: z.string().min(1).optional(),
  italic: z.string().min(1).optional(),
  underline: z.string().min(1).optional(),
  boldItalic: z.string().min(1).optional(),
  boldUnderline: z.string().min(1).optional(),
  italicUnderline: z.string().min(1).optional(),
  boldItalicUnderline: z.string().min(1).optional(),
  characterStyles: z.record(z.string().min(1), z.string().min(1)).optional(),
}).strict();
export type CompositionEmphasisStyleMappings = z.infer<typeof CompositionEmphasisStyleMappingsSchema>;

export const CompiledManuscriptRunFormattingSchema = z.object({
  bold: z.boolean(),
  italic: z.boolean(),
  underline: z.boolean(),
  characterStyle: z.string().nullable(),
}).strict();
export type CompiledManuscriptRunFormatting = z.infer<typeof CompiledManuscriptRunFormattingSchema>;

export const CompiledManuscriptRunSchema = z.object({
  id: z.string().min(1),
  sourceOrder: z.number().int().nonnegative(),
  text: z.string(),
  startUtf16: z.number().int().nonnegative(),
  endUtf16: z.number().int().nonnegative(),
  startCodePoint: z.number().int().nonnegative(),
  endCodePoint: z.number().int().nonnegative(),
  formatting: CompiledManuscriptRunFormattingSchema,
  revision: z.enum(['accepted-insertion', 'deletion']).nullable().optional(),
}).strict();
export type CompiledManuscriptRun = z.infer<typeof CompiledManuscriptRunSchema>;

export const CompiledManuscriptBlockSchema = z.object({
  sourceBlockId: z.string().min(1),
  orderIndex: z.number().int().nonnegative(),
  kind: z.enum(['paragraph', 'table', 'unsupported']),
  role: ContentSegmentRoleSchema,
  text: z.string(),
  codePointCount: z.number().int().nonnegative(),
  classification: z.enum(['supported-text', 'preparation-ready', 'review-required', 'unsupported']),
  runs: z.array(CompiledManuscriptRunSchema),
  unsupportedConstructs: z.array(z.string()),
}).strict();
export type CompiledManuscriptBlock = z.infer<typeof CompiledManuscriptBlockSchema>;

export const CompiledManuscriptIrMetadataSchema = z.object({
  irSchemaVersion: z.literal(SCHEMA_VERSION),
  irFormat: z.literal('folioweave-docx-fidelity-ir'),
  sourceBytesSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  sourceTextSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  representationSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  lossReportDigest: z.string().regex(/^[0-9a-f]{64}$/i),
  lossReportDisposition: z.enum(['supported', 'review-required', 'unsupported']),
}).strict();
export type CompiledManuscriptIrMetadata = z.infer<typeof CompiledManuscriptIrMetadataSchema>;

export const CompiledManuscriptCompositionContractSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  format: z.literal('folioweave-compiled-manuscript-composition-contract'),
  articleId: z.string().min(1),
  docxFileId: z.string().min(1),
  docxSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  irMetadata: CompiledManuscriptIrMetadataSchema,
  blocks: z.array(CompiledManuscriptBlockSchema).min(1)
    .refine((blocks) => new Set(blocks.map((b) => b.sourceBlockId)).size === blocks.length,
      'Compiled block identifiers must be unique within an article.')
    .refine((blocks) => blocks.every((b, i) => b.orderIndex === i),
      'Compiled blocks must account for the source in contiguous order starting at zero.'),
  emphasisStyleMappings: CompositionEmphasisStyleMappingsSchema.optional(),
  capabilities: CompositionCapabilityFlagsSchema,
}).strict();
export type CompiledManuscriptCompositionContract = z.infer<typeof CompiledManuscriptCompositionContractSchema>;

export const CompositionJobMetadataSchema = z.object({
  compiledIrSchemaVersion: z.literal(SCHEMA_VERSION),
  capabilities: CompositionCapabilityFlagsSchema,
  articleLossReportDigests: z.array(z.object({
    articleId: z.string().min(1),
    lossReportDigest: z.string().regex(/^[0-9a-f]{64}$/i),
    irRepresentationSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  }).strict()).min(1),
}).strict();
export type CompositionJobMetadata = z.infer<typeof CompositionJobMetadataSchema>;

// ---------------------------------------------------------------------------
// DESIGN DNA ENGINE CONTRACTS (Package 5: #15, #16, #17, #22)
// ---------------------------------------------------------------------------

export const LayoutProvenanceSchema = z.object({
  issueId: z.string().min(1),
  issueFileName: z.string().min(1),
  sourceSha256: z.string().regex(/^[0-9a-f]{64}$/i, 'Must be a 64-char hex SHA-256 hash'),
  spreadId: z.string().min(1),
  pageId: z.string().min(1).optional(),
  pageNumber: z.number().int().positive().optional(),
  storyId: z.string().optional(),
  frameIds: z.array(z.string().min(1)),
  measurementConfidence: z.number().min(0).max(1).optional(),
  extractedAt: z.string(),
  reviewLifecycleStatus: z.enum(['inferred', 'approved', 'rejected', 'sample']),
  reviewedBy: z.string().optional(),
  reviewNote: z.string().optional(),
});
export type LayoutProvenance = z.infer<typeof LayoutProvenanceSchema>;

export const ArchetypeSlotSchema = z.object({
  slotId: z.string().min(1),
  role: z.enum([
    'headline', 'subtitle', 'byline', 'lead-paragraph', 'body-flow',
    'pullquote', 'author-bio', 'footnote-zone', 'hero-image',
    'secondary-image', 'author-portrait', 'thumbnail', 'caption', 'table-zone'
  ]),
  isRequired: z.boolean(),
  relativeBounds: z.object({
    top: z.number().min(0).max(1),
    left: z.number().min(0).max(1),
    bottom: z.number().min(0).max(1),
    right: z.number().min(0).max(1),
  }).nullable(),
  coordinateSpace: z.enum(['page', 'spread']).optional(),
  columnSpan: z.number().int().positive().optional(),
  targetFrameId: z.string().optional(),
  pageId: z.string().min(1).optional(),
});
export type ArchetypeSlot = z.infer<typeof ArchetypeSlotSchema>;

export const ProvenanceRichLayoutArchetypeSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  archetypeId: z.string().min(1),
  designEraId: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  granularity: z.enum(['single-page', 'spread']),
  pageCount: z.union([z.literal(1), z.literal(2)]),
  contentRole: EditorialContentRoleSchema,
  provenance: LayoutProvenanceSchema,
  secondaryEvidence: z.array(LayoutProvenanceSchema).default([]),

  // Spatial & Grid Metrics
  grid: z.object({
    columnCount: z.number().int().min(1).max(6).optional(),
    columnWidthPt: z.number().positive().optional(),
    gutterWidthPt: z.number().nonnegative().optional(),
    baselineGridPt: z.number().positive().nullable(),
    marginsPt: z.object({
      top: z.number().nonnegative(),
      bottom: z.number().nonnegative(),
      inside: z.number().nonnegative(),
      outside: z.number().nonnegative(),
    }).optional(),
  }),

  // Density & Ratios
  metrics: z.object({
    whitespaceRatio: z.number().min(0).max(1).optional(),
    imageOccupancyRatio: z.number().min(0).max(1).optional(),
    liveAreaRatio: z.number().min(0).max(1).optional(),
    characterCapacityEstimate: z.number().int().positive().optional(),
    wordCapacityEstimate: z.number().int().positive().optional(),
  }),

  // Typography Cascade Profile
  typography: z.object({
    bodyFontFamily: z.string().min(1).optional(),
    bodyPointSizePt: z.number().positive().optional(),
    bodyLeadingPt: z.number().positive().optional(),
    headingFontFamily: z.string().min(1).optional(),
    headingPointSizePt: z.number().positive().optional(),
    appliedParagraphStyles: z.array(z.string()),
    appliedCharacterStyles: z.array(z.string()),
  }),

  // Slots & Constraints
  slots: z.array(ArchetypeSlotSchema),
  hardConstraints: z.object({
    minWords: z.number().int().nonnegative().optional(),
    maxWords: z.number().int().positive().optional(),
    minImages: z.number().int().nonnegative(),
    maxImages: z.number().int().nonnegative(),
    requiresOpener: z.boolean().optional(),
    supportsTables: z.boolean().optional(),
    supportsFootnotes: z.boolean().optional(),
  }),
  softConstraints: z.object({
    optimalWords: z.number().int().positive().optional(),
    targetWhitespaceRatio: z.number().min(0).max(1).optional(),
    preferredImageOrientation: z.enum(['landscape', 'portrait', 'square', 'any']),
  }),

  adjustableGeometry: z.boolean().default(true),
  supportCount: z.number().int().nonnegative().optional(),
  measurementAvailability: z.object({
    pageDimensions: z.enum(['measured', 'unknown']),
    margins: z.enum(['measured', 'unknown']),
    grid: z.enum(['measured', 'unknown']),
    imageOccupancy: z.enum(['measured', 'unknown']),
    whitespace: z.enum(['measured', 'unknown']),
    typography: z.enum(['measured', 'partial', 'unknown']),
    wordCapacity: z.enum(['estimated', 'unknown']),
  }).optional(),
  status: ProvenanceStatusSchema,
});
export type ProvenanceRichLayoutArchetype = z.infer<typeof ProvenanceRichLayoutArchetypeSchema>;

export const SynthesizedDesignRuleSchema = z.object({
  ruleId: z.string().min(1),
  designEraId: z.string().min(1),
  category: z.enum(['typography', 'grid', 'margins', 'folio', 'imagery', 'hierarchy']),
  title: z.string().min(1),
  rationale: z.string().min(1),
  enforcement: z.enum(['hard', 'soft']),
  predicate: z.object({
    metricName: z.string().min(1),
    operator: z.enum(['equals', 'range', 'lessThanOrEqual', 'greaterThanOrEqual', 'oneOf']),
    expectedValue: z.union([z.number(), z.string(), z.array(z.string()), z.tuple([z.number(), z.number()])]),
    unit: z.enum(['pt', 'mm', 'ratio', 'count', 'string']),
  }),
  provenance: LayoutProvenanceSchema,
  supportCount: z.number().int().nonnegative(),
  supportingSources: z.array(ArchetypeSourceEvidenceSchema).optional(),
  confidence: z.number().min(0).max(1).optional(),
  confidenceAvailability: z.enum(['measured', 'uncalibrated']).optional(),
  status: ProvenanceStatusSchema.default('inferred-candidate'),
});
export type SynthesizedDesignRule = z.infer<typeof SynthesizedDesignRuleSchema>;

export const ArchetypeLibrarySchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  libraryId: z.string().min(1),
  publicationName: z.string().min(1),
  updatedAt: z.string(),
  archetypes: z.array(ProvenanceRichLayoutArchetypeSchema),
  rules: z.array(SynthesizedDesignRuleSchema),
});
export type ArchetypeLibrary = z.infer<typeof ArchetypeLibrarySchema>;

export const DesignEraSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  eraId: z.string().min(1),
  publicationName: z.string().min(1),
  label: z.string().min(1),
  startIssueNumber: z.number().int().positive(),
  endIssueNumber: z.number().int().positive().nullable(), // null indicates ongoing current era
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  issueCount: z.number().int().positive(),
  contributingIssueHashes: z.array(z.string().regex(/^[0-9a-f]{64}$/i)),
  baselineGeometry: z.object({
    trimWidthMm: z.number().positive(),
    trimHeightMm: z.number().positive(),
    defaultColumns: z.number().int().min(1).max(6),
    defaultMarginsMm: z.object({
      top: z.number().nonnegative(),
      bottom: z.number().nonnegative(),
      inside: z.number().nonnegative(),
      outside: z.number().nonnegative(),
    }),
  }),
  baselineTypography: z.object({
    primaryBodyFontFamily: z.string().min(1),
    primaryBodySizePt: z.number().positive(),
    primaryLeadingPt: z.number().positive(),
    primaryHeadlineFontFamily: z.string().min(1),
  }),
  archetypeIds: z.array(z.string().min(1)),
  status: z.enum(['active-current', 'historical-locked', 'proposed-regime']),
});
export type DesignEra = z.infer<typeof DesignEraSchema>;

export const StyleDriftReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  reportId: z.string().min(1),
  fromEraId: z.string().min(1),
  toEraId: z.string().min(1),
  calculatedAt: z.string(),
  classification: z.enum([
    'identical',
    'compatible-evolution',
    'breaking-redesign',
  ]),
  geometricDrift: z.number().min(0).max(1),
  typographicDrift: z.number().min(0).max(1),
  layoutDrift: z.number().min(0).max(1),
  compositeDriftScore: z.number().min(0).max(1),
  geometricShift: z.object({
    pageSizeChanged: z.boolean(),
    widthDeltaMm: z.number(),
    heightDeltaMm: z.number(),
    marginsChanged: z.boolean(),
  }),
  gridShift: z.object({
    columnCountChanged: z.boolean(),
    fromColumns: z.number(),
    toColumns: z.number(),
    gutterDeltaMm: z.number(),
  }),
  typographicShift: z.object({
    bodyFontChanged: z.boolean(),
    fromBodyFont: z.string(),
    toBodyFont: z.string(),
    sizeDeltaPt: z.number(),
    leadingDeltaPt: z.number(),
  }),
  warnings: z.array(z.string()),
});
export type StyleDriftReport = z.infer<typeof StyleDriftReportSchema>;

export const ArchetypeRetrievalRequestSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  requestId: z.string().min(1),
  targetDesignEraId: z.string().min(1),
  editorialContentRole: EditorialContentRoleSchema,
  manuscriptMetrics: z.object({
    wordCount: z.number().int().nonnegative(),
    characterCount: z.number().int().nonnegative(),
    paragraphCount: z.number().int().nonnegative(),
    imageCount: z.number().int().nonnegative(),
    tableCount: z.number().int().nonnegative(),
    footnoteCount: z.number().int().nonnegative(),
    hasSubtitle: z.boolean(),
    hasByline: z.boolean(),
    pullquoteCount: z.number().int().nonnegative().default(0),
  }),
  editorialPreferences: z.object({
    targetPageBudget: z.union([
      z.number().int().positive(),
      z.tuple([z.number().int().positive(), z.number().int().positive()]),
    ]),
    allowPageBudgetFlexibility: z.boolean().default(false),
    preferredColumns: z.number().int().min(1).max(6).optional(),
    minimumConfidenceThreshold: z.number().min(0).max(1).default(0.50),
  }),
});
export type ArchetypeRetrievalRequest = z.infer<typeof ArchetypeRetrievalRequestSchema>;

export const ScoredCandidateArchetypeSchema = z.object({
  rank: z.number().int().positive(),
  archetypeId: z.string().min(1),
  label: z.string().min(1),
  overallScore: z.number().min(0).max(1),
  confidence: z.number().min(0).max(1),
  factorBreakdown: z.object({
    roleFit: z.object({ score: z.number().min(0).max(1), weight: z.number(), rationale: z.string() }),
    wordCountFit: z.object({ score: z.number().min(0).max(1), weight: z.number(), optimalWords: z.number().nullable(), manuscriptWords: z.number(), rationale: z.string() }),
    imageFit: z.object({ score: z.number().min(0).max(1), weight: z.number(), slotsAvailable: z.number(), imagesProvided: z.number(), rationale: z.string() }),
    structuralFit: z.object({ score: z.number().min(0).max(1), weight: z.number(), rationale: z.string() }),
    pageBudgetFit: z.object({ score: z.number().min(0).max(1), weight: z.number(), archetypePages: z.number(), budgetPages: z.number(), rationale: z.string() }),
  }),
  provenance: LayoutProvenanceSchema,
  suggestedAdjustments: z.array(z.string()),
});
export type ScoredCandidateArchetype = z.infer<typeof ScoredCandidateArchetypeSchema>;

export const NoMatchDiagnosticReasonSchema = z.object({
  code: z.enum([
    'NO_ARCHETYPES_IN_ERA',
    'HARD_CONSTRAINT_VIOLATION',
    'WORD_OVERSET_EXCESSIVE',
    'WORD_UNDERSET_EXCESSIVE',
    'IMAGE_SLOT_DEFICIT',
    'ROLE_MISMATCH_ALL',
    'SCORE_BELOW_CONFIDENCE_THRESHOLD',
    'TABLES_UNSUPPORTED_IN_ERA',
    'FOOTNOTES_UNSUPPORTED_IN_ERA',
    'PAGE_BUDGET_MISMATCH',
  ]),
  message: z.string().min(1),
  candidateArchetypeId: z.string().optional(),
  disqualificationDetail: z.string().optional(),
});
export type NoMatchDiagnosticReason = z.infer<typeof NoMatchDiagnosticReasonSchema>;

export const ArchetypeRetrievalResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('matched'),
    requestId: z.string().min(1),
    targetDesignEraId: z.string().min(1),
    candidates: z.array(ScoredCandidateArchetypeSchema).min(1),
  }),
  z.object({
    status: z.literal('no-match'),
    requestId: z.string().min(1),
    targetDesignEraId: z.string().min(1),
    diagnosticReasons: z.array(NoMatchDiagnosticReasonSchema).min(1),
    closestDisqualifiedCandidates: z.array(ScoredCandidateArchetypeSchema).max(5),
    recommendedAction: z.string().min(1),
  }),
]);
export type ArchetypeRetrievalResult = z.infer<typeof ArchetypeRetrievalResultSchema>;

export const IssueCompositionArticleSchema = z.object({
  articleId: z.string().min(1),
  docxFileId: z.string().min(1),
  docxSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  targetStoryId: z.string().min(1),
  lossReportDigest: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  roleStyleMappings: z.array(IssueCompositionRoleStyleMappingSchema).min(1)
    .refine(
      (mappings) => new Set(mappings.map((m) => `${m.role}\u0000${m.sourceStyleName ?? ''}`)).size === mappings.length,
      'Role and source style mappings must have unique (role, sourceStyleName) keys.'
    ),
  emphasisStyleMappings: CompositionEmphasisStyleMappingsSchema.optional(),
  compiledManuscript: CompiledManuscriptCompositionContractSchema.optional(),
  blocks: z.array(IssueCompositionBlockSchema).min(1)
    .refine((blocks) => new Set(blocks.map((b) => b.sourceBlockId)).size === blocks.length,
      'Source block identifiers must be unique within an article.')
    .refine((blocks) => blocks.every((b, i) => b.orderIndex === i),
      'Blocks must account for the source in contiguous order starting at zero.'),
});

export const IssueCompositionRequestSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  projectId: z.string().min(1),
  idmlSourceFileId: z.string().min(1),
  idmlSourceSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  planId: z.string().min(1),
  planVersion: z.number().int().positive(),
  mode: z.enum(['single', 'issue']),
  /** Omitted requests retain the original existing-story producer. */
  producer: z.enum(['existing-story-v1', 'overflow-safe-v1']).optional(),
  profileRef: CompositionProfileRefSchema.optional(),
  capabilities: CompositionCapabilityFlagsSchema.optional(),
  articles: z.array(IssueCompositionArticleSchema).min(1),
  proposalDigest: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  idempotencyKey: z.string().min(1),
}).superRefine((request, ctx) => {
  if (request.producer === 'overflow-safe-v1' && !request.profileRef) {
    ctx.addIssue({ code: 'custom', path: ['profileRef'], message: 'OVERFLOW_PROFILE_REFERENCE_REQUIRED' });
  }
  if (request.producer !== 'overflow-safe-v1' && request.profileRef) {
    ctx.addIssue({ code: 'custom', path: ['profileRef'], message: 'PROFILE_REFERENCE_REQUIRES_OVERFLOW_PRODUCER' });
  }
  const unique = (values: string[], label: string) => {
    if (new Set(values).size !== values.length) ctx.addIssue({ code: 'custom', message: `${label} must be unique.` });
  };
  if (request.mode === 'issue' && request.articles.length < 2) ctx.addIssue({ code: 'custom', path: ['articles'], message: 'Issue mode requires multiple articles.' });
  if (request.mode === 'single' && request.articles.length !== 1) ctx.addIssue({ code: 'custom', path: ['articles'], message: 'Single mode requires exactly one article.' });
  unique(request.articles.map((a) => a.articleId), 'Article identifiers');
  unique(request.articles.map((a) => a.targetStoryId), 'Target story identifiers');
  // A source document cannot be claimed as two distinct articles in one operation.
  unique(request.articles.map((a) => a.docxFileId), 'DOCX source file identifiers');
}).strict();

export type IssueCompositionRequest = z.infer<typeof IssueCompositionRequestSchema>;

/**
 * Canonical proposal encoding: recursively sort object keys by JavaScript's
 * UTF-16 code-unit ordering; preserve array order; use JSON.stringify scalar
 * encoding (including JSON's number/string escaping); omit no fields. The
 * returned bytes are UTF-8 hashed by digestIssueCompositionProposal.
 */
export function canonicalizeIssueCompositionProposal(proposal: unknown): string {
  const normalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(normalize);
    if (value !== null && typeof value === 'object') {
      const source = value as Record<string, unknown>;
      return Object.fromEntries(Object.keys(source).sort().map((key) => [key, normalize(source[key])]));
    }
    if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('Proposal numbers must be finite.');
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') throw new TypeError('Proposal contains a non-JSON value.');
    return value;
  };
  return JSON.stringify(normalize(proposal));
}

/** Browser and server helper using Web Crypto; no Node-only dependency. */
export async function digestIssueCompositionProposal(proposal: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalizeIssueCompositionProposal(proposal));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Canonical SHA-256 digest of a DocxLossAccountingReport for pre-composition sign-off. */
export async function digestDocxLossAccountingReport(report: unknown): Promise<string> {
  return digestIssueCompositionProposal(report);
}

export const IssueCompositionLifecycleSchema = z.enum([
  'queued', 'running', 'artifacts-published', 'reconciliation-required', 'completed', 'failed',
]);

export const CompositionProducerBindingSchema = z.object({
  producer: z.literal('overflow-safe-v1'),
  implementationId: z.string().min(1),
  profileRef: CompositionProfileRefSchema,
  sourceTextHash: z.string().regex(/^[a-f0-9]{64}$/),
  frameAssignmentsHash: z.string().regex(/^[a-f0-9]{64}$/),
  typographyHash: z.string().regex(/^[a-f0-9]{64}$/),
  overflowLayoutSha256: z.string().regex(/^[a-f0-9]{64}$/),
  orderedFrameIds: z.array(z.string().min(1)).min(1),
  totalPagesUsed: z.number().int().positive(),
  totalFramesUsed: z.number().int().positive(),
  paragraphCount: z.number().int().nonnegative(),
  characterCount: z.number().int().nonnegative(),
}).strict();
export type CompositionProducerBinding = z.infer<typeof CompositionProducerBindingSchema>;

export const IssueCompositionRecordV2Schema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  compositionId: z.string().min(1),
  jobId: z.string().min(1),
  projectId: z.string().min(1),
  planId: z.string().min(1),
  planVersion: z.number().int().positive(),
  idmlSourceFileId: z.string().min(1),
  idmlSourceSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  articles: z.array(z.object({
    articleId: z.string().min(1),
    docxFileId: z.string().min(1),
    docxSha256: z.string().regex(/^[0-9a-f]{64}$/i),
    targetStoryId: z.string().min(1),
    blocks: z.array(IssueCompositionBlockSchema),
  }).strict()).min(1),
  requestDigest: z.string().regex(/^[0-9a-f]{64}$/i),
  producer: z.enum(['existing-story-v1', 'overflow-safe-v1']).optional(),
  producerBinding: CompositionProducerBindingSchema.optional(),
  compositionMetadata: CompositionJobMetadataSchema.optional(),
  lifecycleStatus: IssueCompositionLifecycleSchema,
  derivativeArtifactId: z.string().min(1).optional(),
  derivativeSha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  qcArtifactId: z.string().min(1).optional(),
  classification: z.enum(['structurally-composed', 'composition-incomplete', 'composition-refused', 'native-layout-unverified']).optional(),
  refusalCode: z.string().min(1).optional(),
  warnings: z.array(z.string()),
  overset: z.literal('not-measured'),
  nativeLayoutVerified: z.literal(false),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
}).strict().superRefine((record, ctx) => {
  const articleIds = record.articles.map((article) => article.articleId);
  const storyIds = record.articles.map((article) => article.targetStoryId);
  if (new Set(articleIds).size !== articleIds.length) ctx.addIssue({ code: 'custom', path: ['articles'], message: 'Composition record article identities must be unique.' });
  if (new Set(storyIds).size !== storyIds.length) ctx.addIssue({ code: 'custom', path: ['articles'], message: 'Composition record target Story identities must be unique.' });
  if (record.lifecycleStatus === 'completed' &&
      (!record.derivativeArtifactId || !record.derivativeSha256 || !record.qcArtifactId || record.classification !== 'structurally-composed')) {
    ctx.addIssue({ code: 'custom', path: ['lifecycleStatus'], message: 'Completed records require verified derivative/QC identities and structural QC.' });
  }
  if (record.lifecycleStatus === 'completed' && record.producer === 'overflow-safe-v1' && !record.producerBinding) {
    ctx.addIssue({ code: 'custom', path: ['producerBinding'], message: 'Overflow-safe completion requires immutable producer and layout provenance.' });
  }
  if (record.producerBinding && record.producerBinding.producer !== 'overflow-safe-v1') {
    ctx.addIssue({ code: 'custom', path: ['producerBinding'], message: 'Unsupported producer binding.' });
  }
  if (record.lifecycleStatus === 'failed' && record.refusalCode &&
      (record.classification !== 'composition-refused' || record.derivativeArtifactId || record.derivativeSha256 || record.qcArtifactId)) {
    ctx.addIssue({ code: 'custom', path: ['refusalCode'], message: 'Refusals cannot contain derivative or QC artifacts.' });
  }
  if (record.lifecycleStatus === 'failed' && record.classification === 'composition-refused' && !record.refusalCode) {
    ctx.addIssue({ code: 'custom', path: ['refusalCode'], message: 'Composition refusal requires an immutable refusal code.' });
  }
});
export type IssueCompositionRecordV2 = z.infer<typeof IssueCompositionRecordV2Schema>;

// Preserve old records for inspection, but the complete predicate below only
// accepts the new lifecycle schema with completed job/artifact identity.
export const LegacyIssueCompositionRecordSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  compositionId: z.string().min(1),
  jobId: z.string().min(1),
  projectId: z.string().min(1),
  issuePlanId: z.string().min(1),
  issuePlanVersion: z.number().int().positive(),
  sourceIdmlFileId: z.string().min(1),
  sourceIdmlSha256: z.string().regex(/^[a-f0-9]{64}$/),
  articleId: z.string().min(1),
  sourceDocxFileId: z.string().min(1),
  sourceDocxSha256: z.string().regex(/^[a-f0-9]{64}$/),
  targetStoryId: z.string().min(1),
  derivativeArtifactId: z.string().min(1),
  derivativeSha256: z.string().regex(/^[a-f0-9]{64}$/),
  qcArtifactId: z.string().min(1),
  requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  classification: z.enum(['structurally-composed', 'composition-incomplete', 'composition-refused', 'native-layout-unverified']),
  blockAccounting: z.array(CompositionBlockAccountingSchema),
  warnings: z.array(z.string()),
  overset: z.literal('not-measured'),
  nativeLayoutVerified: z.literal(false),
  createdAt: z.string().datetime(),
}).passthrough();

export const IssueCompositionRecordSchema = z.union([IssueCompositionRecordV2Schema, LegacyIssueCompositionRecordSchema]);
export type IssueCompositionRecord = z.infer<typeof IssueCompositionRecordSchema>;

export function isIssueCompositionRecordComplete(record: unknown): record is z.infer<typeof IssueCompositionRecordV2Schema> {
  const parsed = IssueCompositionRecordV2Schema.safeParse(record);
  return parsed.success && parsed.data.lifecycleStatus === 'completed' &&
    parsed.data.classification === 'structurally-composed' && Boolean(parsed.data.derivativeArtifactId && parsed.data.qcArtifactId);
}

// ---------------------------------------------------------------------------
// 8. ARTICLE CLASSIFICATION CONTRACTS (Roadmap #31)
// ---------------------------------------------------------------------------

export const ArticleRoleSchema = z.enum([
  'headline',
  'subtitle',
  'byline',
  'lead',
  'heading',
  'body',
  'pullQuote',
  'caption',
  'table',
  'footnote',
  'endnote',
  'reference',
  'unsupported',
]);
export type ArticleRole = z.infer<typeof ArticleRoleSchema>;

export const ArticleClassificationStatusSchema = z.enum([
  'classified',
  'uncertain',
  'not-found',
  'unsupported',
  'review-required',
]);
export type ArticleClassificationStatus = z.infer<typeof ArticleClassificationStatusSchema>;

export const ArticleClassificationEvidenceSchema = z.object({
  sourceBlockId: z.string().min(1),
  orderIndex: z.number().int().nonnegative(),
  parentSourceBlockId: z.string().optional(),
  ledgerBlockId: z.string().optional(),
  sourcePath: z.string().optional(),
  basis: z.string().min(1),
});
export type ArticleClassificationEvidence = z.infer<typeof ArticleClassificationEvidenceSchema>;

export function ArticleClassificationFieldSchema<T extends z.ZodTypeAny>(valueSchema: T) {
  return z.object({
    value: valueSchema.nullable(),
    status: ArticleClassificationStatusSchema,
    confidence: z.number().min(0).max(1).nullable(),
    evidence: z.array(ArticleClassificationEvidenceSchema),
    rationale: z.string(),
  });
}

export interface ArticleClassificationField<T> {
  value: T | null;
  status: ArticleClassificationStatus;
  confidence: number | null;
  evidence: ArticleClassificationEvidence[];
  rationale: string;
}

export const ArticleRoleAssignmentSchema = z.object({
  sourceBlockId: z.string().min(1),
  orderIndex: z.number().int().nonnegative(),
  role: ArticleRoleSchema,
  status: ArticleClassificationStatusSchema,
  confidence: z.number().min(0).max(1).nullable(),
  evidence: z.array(ArticleClassificationEvidenceSchema),
});
export type ArticleRoleAssignment = z.infer<typeof ArticleRoleAssignmentSchema>;

export const ArticleImageClassificationSchema = z.object({
  imageId: z.string().min(1),
  targetPath: z.string().min(1),
  sourceBlockIds: z.array(z.string()),
  relationship: z.enum(['linked', 'ambiguous', 'unlinked']),
  relationshipStatus: z.enum(['linked', 'ambiguous', 'unlinked']).optional(),
});
export type ArticleImageClassification = z.infer<typeof ArticleImageClassificationSchema>;

export const ManuscriptMetricsSchema = z.object({
  wordCount: z.number().int().nonnegative(),
  characterCount: z.number().int().nonnegative(),
  paragraphCount: z.number().int().nonnegative(),
  imageCount: z.number().int().nonnegative(),
  tableCount: z.number().int().nonnegative(),
  footnoteCount: z.number().int().nonnegative(),
  hasSubtitle: z.boolean(),
  hasByline: z.boolean(),
  pullquoteCount: z.number().int().nonnegative().default(0),
  referenceCount: z.number().int().nonnegative().default(0),
});
export type ManuscriptMetrics = z.infer<typeof ManuscriptMetricsSchema>;

export const ArticleClassificationReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  articleId: z.string().min(1),
  sourceSha256: z.string().min(1),
  articleType: ArticleClassificationFieldSchema(z.string()),
  sectionRole: ArticleClassificationFieldSchema(z.string()).optional(),
  headline: ArticleClassificationFieldSchema(z.string()),
  subtitleSpot: ArticleClassificationFieldSchema(z.string()).optional(),
  byline: ArticleClassificationFieldSchema(z.string()).optional(),
  body: ArticleClassificationFieldSchema(z.array(z.string())),
  manuscriptMetrics: ManuscriptMetricsSchema,
  images: z.array(ArticleImageClassificationSchema),
  captions: ArticleClassificationFieldSchema(
    z.union([
      z.array(z.string()),
      z.array(z.object({ sourceBlockId: z.string(), text: z.string() })),
    ])
  ),
  editorialRoles: z.array(ArticleRoleAssignmentSchema),
  reviewRequired: z.boolean(),
  refusalReasons: z.array(z.string()).optional(),
  // Additive compatibility fields
  source: z.object({
    fileId: z.string(),
    fileName: z.string(),
    sha256: z.string(),
  }),
  traceability: z.object({
    sourceByteSha256: z.string(),
    sourceTextSha256: z.string().nullable(),
    ledgerFingerprint: z.string().nullable(),
  }),
  fields: z.record(z.string(), z.any()),
  coverage: z.object({
    totalFields: z.number(),
    classifiedFields: z.number(),
    uncertainFields: z.number(),
    notFoundFields: z.number(),
    percent: z.number(),
    totalSourceBlocks: z.number(),
    blocksWithClassifiedRole: z.number(),
    sourceBlockPercent: z.number(),
  }),
  uncertainty: z.array(z.object({
    field: z.string(),
    reason: z.string(),
    sourceBlockIds: z.array(z.string()),
  })),
});
export type ArticleClassificationReport = z.infer<typeof ArticleClassificationReportSchema>;

// ---------------------------------------------------------------------------
// 9. PACKAGE 6 — WHOLE-ISSUE PLANNING, DESIGN DNA ADAPTER, PAGE-FIT & BUDGET
//    OPTIMIZATION CONTRACTS (Roadmap #32, #33 Offline Foundation, #34)
// ---------------------------------------------------------------------------

/**
 * Honest evidence classification for page-fit and layout measurements (#33).
 * Offline engines may ONLY emit 'heuristic-unmeasured' or 'approximate-structural-idml'.
 * 'native-app-verified' requires verified Adobe InDesign host execution evidence.
 */
export const PageFitEvidenceClassificationSchema = z.enum([
  'heuristic-unmeasured',
  ...CanonicalProofKindSchema.options,
]);
export type PageFitEvidenceClassification = z.infer<typeof PageFitEvidenceClassificationSchema>;

export const OfflinePageFitEvidenceClassificationSchema = z.enum([
  'heuristic-unmeasured',
  'approximate-structural-idml',
]);
export type OfflinePageFitEvidenceClassification = z.infer<typeof OfflinePageFitEvidenceClassificationSchema>;

export const HeuristicOversetRiskSchema = z.enum([
  'unknown-unmeasured',
  'low-heuristic',
  'moderate-heuristic',
  'high-heuristic',
]);
export type HeuristicOversetRisk = z.infer<typeof HeuristicOversetRiskSchema>;

export const PageFitMeasurementRecordSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  articleId: z.string().min(1),
  archetypeId: z.string().min(1).optional(),
  estimatedPages: PageRangeEstimateSchema,
  evidenceClassification: OfflinePageFitEvidenceClassificationSchema,
  oversetRisk: HeuristicOversetRiskSchema,
  wordCount: z.number().int().nonnegative(),
  imageCount: z.number().int().nonnegative(),
  tableCount: z.number().int().nonnegative(),
  footnoteCount: z.number().int().nonnegative(),
  uncalibratedDesignDnaAffinity: z.number().min(0).max(1).nullable().optional(),
  nativeLayoutVerified: z.literal(false),
  rationale: z.string().min(1),
  warnings: z.array(z.string()).default([]),
});
export type PageFitMeasurementRecord = z.infer<typeof PageFitMeasurementRecordSchema>;

export const DesignDnaLifecycleStatusSchema = z.enum([
  'inferred',
  'approved',
  'rejected',
  'sample',
]);
export type DesignDnaLifecycleStatus = z.infer<typeof DesignDnaLifecycleStatusSchema>;

export const DesignDnaRecommendationSchema = z.object({
  archetypeId: z.string().min(1),
  label: z.string().min(1),
  pageCount: z.number().int().min(1).max(16),
  heuristicAffinityScore: z.number().min(0).max(1),
  sourceIssueId: z.string().min(1),
  sourceSha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  designEraId: z.string().min(1),
  reviewLifecycleStatus: DesignDnaLifecycleStatusSchema,
  supportCount: z.number().int().nonnegative().optional(),
  factorRationales: z.array(z.string()),
});
export type DesignDnaRecommendation = z.infer<typeof DesignDnaRecommendationSchema>;

export const DesignDnaDiagnosticReasonSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  candidateArchetypeId: z.string().optional(),
  disqualificationDetail: z.string().optional(),
});
export type DesignDnaDiagnosticReason = z.infer<typeof DesignDnaDiagnosticReasonSchema>;

export const DesignDnaRetrievalResultSchema = z.object({
  status: z.enum(['matched', 'no-match']),
  targetDesignEraId: z.string().min(1),
  recommendations: z.array(DesignDnaRecommendationSchema),
  diagnosticReasons: z.array(DesignDnaDiagnosticReasonSchema),
  recommendedAction: z.string().optional(),
});
export type DesignDnaRetrievalResult = z.infer<typeof DesignDnaRetrievalResultSchema>;

export const LockedArticleConstraintSchema = z.object({
  articleId: z.string().min(1),
  lockedPosition: z.number().int().positive().optional(),
  lockedStartPage: z.number().int().positive().optional(),
  startPageParity: SectionStartPageParitySchema.optional(),
  lockedSectionLabel: z.string().min(1).optional(),
  lockedArchetypeId: z.string().min(1).optional(),
  fixedPageCount: z.number().int().positive().optional(),
  targetIssueFileId: z.string().min(1).nullable().optional(),
  targetStoryId: z.string().min(1).nullable().optional(),
});
export type LockedArticleConstraint = z.infer<typeof LockedArticleConstraintSchema>;

export const PlannedArticlePlacementSchema = z.object({
  articleId: z.string().min(1),
  position: z.number().int().positive(),
  sectionId: z.string().min(1),
  sectionLabel: z.string().min(1),
  sectionRole: EditorialSectionRoleSchema,
  startPageMin: z.number().int().positive(),
  endPageMin: z.number().int().positive(),
  startPageMax: z.number().int().positive(),
  endPageMax: z.number().int().positive(),
  parityPaddingBeforeMin: z.number().int().nonnegative().default(0),
  estimatedPages: PageRangeEstimateSchema,
  pageFitRecord: PageFitMeasurementRecordSchema,
  archetypeCandidates: z.array(z.string().min(1)).min(1),
  bindingStatus: z.enum(['unassigned', 'inferred', 'confirmed']),
  locked: z.boolean(),
  reviewRequired: z.boolean(),
  noMatchDiagnostics: z.array(DesignDnaDiagnosticReasonSchema).default([]),
  provenanceVerified: z.boolean(),
  notes: z.string().optional(),
});
export type PlannedArticlePlacement = z.infer<typeof PlannedArticlePlacementSchema>;

export const PlannedSectionSummarySchema = z.object({
  sectionId: z.string().min(1),
  sectionLabel: z.string().min(1),
  sectionRole: EditorialSectionRoleSchema,
  orderIndex: z.number().int().nonnegative(),
  articleIds: z.array(z.string().min(1)),
  startPageMin: z.number().int().positive(),
  endPageMin: z.number().int().positive(),
  startPageMax: z.number().int().positive(),
  endPageMax: z.number().int().positive(),
  estimatedMinPages: z.number().int().nonnegative(),
  estimatedMaxPages: z.number().int().nonnegative(),
  parityPaddingPages: z.number().int().nonnegative(),
  locked: z.boolean(),
  lockedStartPage: z.number().int().positive().optional(),
  fixedPageCount: z.number().int().positive().optional(),
  minPageBudget: z.number().int().positive().optional(),
  maxPageBudget: z.number().int().positive().optional(),
  startPageParity: SectionStartPageParitySchema,
});
export type PlannedSectionSummary = z.infer<typeof PlannedSectionSummarySchema>;

export const ConstraintViolationCodeSchema = z.enum([
  'CONFLICTING_LOCKED_SECTIONS',
  'CONFLICTING_LOCKED_ARTICLES',
  'LOCKED_POSITION_OUT_OF_BOUNDS',
  'SECTION_PAGE_BUDGET_VIOLATION',
  'LOCKED_START_PAGE_OUT_OF_BOUNDS',
  'LOCKED_START_PAGE_PARITY_CONFLICT',
  'LOCKED_START_PAGE_PRECEDING_OVERFLOW',
  'FIXED_SECTION_EXCEEDS_CAPACITY',
  'FIXED_SECTION_UNDERFLOW',
  'OVERSUBSCRIBED_PAGE_BUDGET',
  'HEURISTIC_MAX_EXCEEDS_BUDGET',
  'INVALID_PAGE_RANGE',
  'DUPLICATE_ARTICLE_ID',
  'MISSING_KNOWN_ARTICLE',
  'UNKNOWN_ARTICLE_ID',
  'MISSING_OR_UNSUPPORTED_ARCHETYPE',
  'CROSS_ERA_CONTAMINATION_PREVENTED',
  'STALE_PLAN_VERSION',
  'UNSUPPORTED_DOCX_CONTENT',
  'UNCALIBRATED_DESIGN_DNA_CONFIDENCE_REJECTED',
  'HUMAN_APPROVAL_REQUIRED_FOR_PLAN',
]);
export type ConstraintViolationCode = z.infer<typeof ConstraintViolationCodeSchema>;

export const ConstraintDiagnosticSchema = z.object({
  code: ConstraintViolationCodeSchema,
  severity: z.enum(['error', 'warning']),
  message: z.string().min(1),
  affectedArticleIds: z.array(z.string()).default([]),
  affectedSectionIds: z.array(z.string()).default([]),
});
export type ConstraintDiagnostic = z.infer<typeof ConstraintDiagnosticSchema>;

export const AlternativeIssuePlanProposalSchema = z.object({
  candidateId: z.string().min(1),
  strategy: z.enum([
    'primary-balanced',
    'compact-minimum-pages',
    'parity-packed',
    'defer-unlocked-overflow',
    'conservative-review-gated',
  ]),
  label: z.string().min(1),
  explanation: z.string().min(1),
  tradeoffs: z.array(z.string()),
  resolvedViolationCodes: z.array(ConstraintViolationCodeSchema),
  deferredArticleIds: z.array(z.string()).default([]),
  totalMinPages: z.number().int().nonnegative(),
  totalMaxPages: z.number().int().nonnegative(),
  fitsTargetBudgetAtMin: z.boolean(),
  fitsTargetBudgetAtMax: z.boolean(),
  plan: VersionedIssuePlanSchema,
  placements: z.array(PlannedArticlePlacementSchema),
  sections: z.array(PlannedSectionSummarySchema),
});
export type AlternativeIssuePlanProposal = z.infer<typeof AlternativeIssuePlanProposalSchema>;

export const BudgetValidationAndOptimizationReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  valid: z.boolean(),
  feasible: z.boolean(),
  targetPageBudget: z.number().int().positive(),
  totalMinPages: z.number().int().nonnegative(),
  totalMaxPages: z.number().int().nonnegative(),
  totalParityPaddingPages: z.number().int().nonnegative(),
  remainingMinBudgetPages: z.number().int(),
  remainingMaxBudgetPages: z.number().int(),
  evidenceClassification: z.literal('heuristic-unmeasured'),
  nativeLayoutVerified: z.literal(false),
  diagnostics: z.array(ConstraintDiagnosticSchema),
  warnings: z.array(z.string()),
  alternativePlans: z.array(AlternativeIssuePlanProposalSchema),
});
export type BudgetValidationAndOptimizationReport = z.infer<typeof BudgetValidationAndOptimizationReportSchema>;

export const WholeIssuePlanningResultSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  plan: VersionedIssuePlanSchema,
  placements: z.array(PlannedArticlePlacementSchema),
  sections: z.array(PlannedSectionSummarySchema),
  classifications: z.array(ArticleClassificationReportSchema),
  budgetReport: BudgetValidationAndOptimizationReportSchema,
  candidatePlans: z.array(AlternativeIssuePlanProposalSchema).min(1),
  humanApprovalRequired: z.literal(true),
  nativeLayoutVerified: z.literal(false),
  targetDesignEraId: z.string().optional(),
});
export type WholeIssuePlanningResult = z.infer<typeof WholeIssuePlanningResultSchema>;

export const StoryContinuationAlternativeKindSchema = z.enum([
  'preserve-existing-threading',
  'review-required-continuation-page',
]);
export const StoryFlowFitEvidenceSchema = z.enum([
  'measured', 'heuristic-unmeasured', 'unknown', 'requires-native-verification',
]);
export const StoryContinuationAlternativeSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  proposalId: z.string().regex(/^[0-9a-f]{64}$/),
  rank: z.number().int().positive().max(2),
  kind: StoryContinuationAlternativeKindSchema,
  articleId: z.string().min(1),
  sourceArticleSha256: z.string().regex(/^[0-9a-f]{64}$/),
  sourcePlanId: z.string().min(1),
  sourcePlanVersion: z.number().int().positive(),
  sourcePlanDigest: z.string().regex(/^[0-9a-f]{64}$/),
  sourceIdmlSha256: z.string().regex(/^[0-9a-f]{64}$/),
  targetStoryId: z.string().min(1),
  observedStructure: z.object({
    frameIds: z.array(z.string().min(1)),
    pageIds: z.array(z.string().min(1)),
    spreadIds: z.array(z.string().min(1)),
    pageAssignmentStatus: z.enum(['resolved', 'ambiguous', 'unsupported', 'unavailable']),
    geometryEvidenceStatus: z.enum(['available', 'approximate', 'ambiguous', 'unsupported', 'unavailable']),
  }),
  proposedStructure: z.object({
    kind: z.enum(['preserve-observed', 'hypothetical-continuation']),
    hypotheticalFrameSlots: z.array(z.string().min(1)),
    hypotheticalPageSlots: z.array(z.string().min(1)),
  }),
  budgetImpact: z.object({
    pageDelta: z.number().int().nonnegative(),
    projectedTotalMaxPages: z.number().int().nonnegative(),
    targetPageBudget: z.number().int().positive(),
    fitsHeuristicMaximum: z.boolean(),
  }),
  fitEvidence: StoryFlowFitEvidenceSchema,
  oversetRisk: HeuristicOversetRiskSchema,
  constraints: z.array(z.string()),
  unknownMeasurements: z.array(z.string().min(1)),
  rationale: z.string().min(1),
  humanReviewRequired: z.literal(true),
  nativeVerificationRequired: z.boolean(),
});
export const StoryContinuationDiagnosticSchema = z.object({
  code: z.enum([
    'stale-plan-version', 'source-hash-mismatch', 'article-not-in-plan', 'unconfirmed-story-binding',
    'article-hash-mismatch', 'story-binding-mismatch', 'plan-digest-mismatch',
    'unsupported-docx-content', 'story-flow-not-verified', 'locked-article', 'locked-section',
    'page-budget-exhausted', 'section-budget-exceeded', 'whole-issue-schedule-required', 'whole-issue-schedule-mismatch', 'section-constraint-conflict', 'optimizer-infeasible',
  ]),
  message: z.string().min(1),
});
export const StoryContinuationPlanningResultSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  status: z.enum(['proposed', 'refused']),
  sourcePlanVersion: z.number().int().positive(),
  sourceIdmlSha256: z.string().min(1),
  alternatives: z.array(StoryContinuationAlternativeSchema).max(2),
  diagnostics: z.array(StoryContinuationDiagnosticSchema),
  nativeLayoutVerified: z.literal(false),
});
export type StoryContinuationAlternativeKind = z.infer<typeof StoryContinuationAlternativeKindSchema>;
export type StoryFlowFitEvidence = z.infer<typeof StoryFlowFitEvidenceSchema>;
export type StoryContinuationAlternative = z.infer<typeof StoryContinuationAlternativeSchema>;
export type StoryContinuationDiagnostic = z.infer<typeof StoryContinuationDiagnosticSchema>;
export type StoryContinuationPlanningResult = z.infer<typeof StoryContinuationPlanningResultSchema>;

// ---------------------------------------------------------------------------
// 10. CANONICALIZATION, APPROVAL CONSUMPTION & ADMISSION CONTRACTS
//     (FW-1.1.2 AC-NATIVE-01..05 & FW-1.3.1 C:FW-0.4.2>FW-1.3.1)
// ---------------------------------------------------------------------------

export const APPROVAL_CONSUMPTION_CONTRACT_ID = 'C:FW-0.4.2>FW-1.3.1' as const;
export const APPROVAL_CONSUMPTION_CONTRACT_VERSION = '1.2.0' as const;
export const APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT =
  '465e535683487244efcc1ef0a6950f1520ffec7d6b326723bc92be30c6a62575' as const;

export const NATIVE_AUTHORITY_CONTRACT_ID = 'C:FW-0.4.2>FW-1.1.2' as const;
export const NATIVE_AUTHORITY_CONTRACT_VERSION = 2 as const;
export const NATIVE_AUTHORITY_SCHEMA_FINGERPRINT =
  'bdffed307226c328e8e0a30c4f1b63fea51336eba1739233c43a80b499115810' as const;

export type NativeAuthorityContractReference = {
  contractId: string;
  contractVersion: number;
  schemaFingerprint: string;
};
export type NativePublishingProducer = 'existing-story-v1' | 'overflow-safe-v1';
export function haveMatchingNativeAuthorityContractReferences(
  left?: NativeAuthorityContractReference,
  right?: NativeAuthorityContractReference,
): boolean {
  if (left === undefined || right === undefined) return left === undefined && right === undefined;
  return left.contractId === right.contractId &&
    left.contractVersion === right.contractVersion &&
    left.schemaFingerprint === right.schemaFingerprint;
}
export function isValidNativeProducerAuthority(input: {
  contract?: NativeAuthorityContractReference;
  producer?: NativePublishingProducer;
  producerBindingSha256?: string;
  allowLegacyV1?: boolean;
}): boolean {
  if (input.allowLegacyV1 && input.contract === undefined && input.producer === undefined && input.producerBindingSha256 === undefined) return true;
  if (input.contract?.contractId !== NATIVE_AUTHORITY_CONTRACT_ID ||
      input.contract.contractVersion !== NATIVE_AUTHORITY_CONTRACT_VERSION ||
      input.contract.schemaFingerprint !== NATIVE_AUTHORITY_SCHEMA_FINGERPRINT) return false;
  if (input.producer === 'overflow-safe-v1') return /^[a-f0-9]{64}$/.test(input.producerBindingSha256 ?? '');
  if (input.producer === 'existing-story-v1') return input.producerBindingSha256 === undefined;
  return false;
}
export function isValidNativeProducerAuthorityPair(input: {
  approval: { contract?: NativeAuthorityContractReference; producer?: NativePublishingProducer; producerBindingSha256?: string };
  claim: { contract?: NativeAuthorityContractReference; producer?: NativePublishingProducer; producerBindingSha256?: string };
}): boolean {
  return haveMatchingNativeAuthorityContractReferences(input.approval.contract, input.claim.contract) &&
    isValidNativeProducerAuthority({ ...input.approval, allowLegacyV1: true }) &&
    isValidNativeProducerAuthority({ ...input.claim, allowLegacyV1: true }) &&
    (input.approval.producer ?? 'existing-story-v1') === (input.claim.producer ?? 'existing-story-v1') &&
    (input.approval.producerBindingSha256 ?? null) === (input.claim.producerBindingSha256 ?? null);
}

export type CanonicalizationErrorCode =
  | 'ERR_CANONICALIZATION_NEGATIVE_ZERO'
  | 'ERR_CANONICALIZATION_NON_NFC_STRING'
  | 'ERR_CANONICALIZATION_UNSUPPORTED_TYPE'
  | 'ERR_CANONICALIZATION_FORBIDDEN_KEY'
  | 'ERR_CANONICALIZATION_DUPLICATE_RAW_KEY'
  | 'ERR_CANONICALIZATION_CYCLIC_VALUE';

export class CanonicalizationError extends Error {
  constructor(
    readonly code: CanonicalizationErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'CanonicalizationError';
  }
}

export type NegativePredicateErrorCode =
  | 'ERR_CONTRACT_IDENTITY_UNSUPPORTED'
  | 'ERR_SCHEMA_FINGERPRINT_MISMATCH'
  | 'ERR_SCHEMA_FIELD_VIOLATION'
  | 'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED'
  | 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE'
  | 'ERR_STALE_SOURCE_OR_PLAN_IDENTITY'
  | 'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED'
  | 'ERR_APPROVAL_NOT_ACTIVE'
  | 'ERR_IDEMPOTENCY_CONFLICT'
  | 'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED';

export interface CanonicalizeOptions {
  isProxy?: (value: object) => boolean;
  allowNegativeZero?: boolean;
}

function isWellFormedUtf16(input: string): boolean {
  const maybeWellFormed = (input as unknown as { isWellFormed?: () => boolean }).isWellFormed;
  if (typeof maybeWellFormed === 'function') {
    return maybeWellFormed.call(input);
  }
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function validateCanonicalString(value: string, label: string): void {
  if (!isWellFormedUtf16(value)) {
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Lone UTF-16 surrogate at ${label}`);
  }
  if (value.includes('\u0000')) {
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `NUL byte rejected at ${label}`);
  }
  if (value !== value.normalize('NFC')) {
    throw new CanonicalizationError('ERR_CANONICALIZATION_NON_NFC_STRING', `Non-NFC string rejected at ${label}`);
  }
}

/**
 * Deterministic UTF-8 NFC recursive key-sorted canonical JSON (`folioweave-canonical-json-utf8-nfc-v1`).
 * Browser- and server-safe (no Node-only dependencies; pass `options.isProxy` from `node:util` on server).
 */
export function canonicalizeUtf8NfcJson(value: unknown, options: CanonicalizeOptions = {}): string {
  const seen = new Set<object>();

  const encode = (current: unknown, trail: string): string => {
    if (current === null) return 'null';
    if (typeof current === 'boolean') return current ? 'true' : 'false';
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) {
        throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Non-finite number at ${trail}`);
      }
      if (Object.is(current, -0)) {
        if (options.allowNegativeZero) return '0';
        throw new CanonicalizationError('ERR_CANONICALIZATION_NEGATIVE_ZERO', `Negative zero rejected at ${trail}`);
      }
      return JSON.stringify(current);
    }
    if (typeof current === 'string') {
      validateCanonicalString(current, trail);
      return JSON.stringify(current);
    }
    if (typeof current !== 'object') {
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Unsupported type ${typeof current} at ${trail}`);
    }
    if (options.isProxy?.(current)) {
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Proxy rejected at ${trail}`);
    }
    if (seen.has(current)) {
      throw new CanonicalizationError('ERR_CANONICALIZATION_CYCLIC_VALUE', `Cyclic reference at ${trail}`);
    }
    if (Object.getOwnPropertySymbols(current).length > 0) {
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Symbol property rejected at ${trail}`);
    }

    seen.add(current);
    try {
      if (Array.isArray(current)) {
        const items: string[] = [];
        for (let i = 0; i < current.length; i += 1) {
          if (!Object.prototype.hasOwnProperty.call(current, i)) {
            throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Sparse array hole at ${trail}[${i}]`);
          }
          items.push(encode(current[i], `${trail}[${i}]`));
        }
        return `[${items.join(',')}]`;
      }

      const proto = Object.getPrototypeOf(current);
      if (proto !== Object.prototype && proto !== null) {
        throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Non-plain object rejected at ${trail}`);
      }

      const record = current as Record<string, unknown>;
      const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const parts: string[] = [];
      for (const key of keys) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
          throw new CanonicalizationError('ERR_CANONICALIZATION_FORBIDDEN_KEY', `Forbidden key ${key} at ${trail}`);
        }
        validateCanonicalString(key, `${trail}<key:${key}>`);
        const val = record[key];
        if (val === undefined) {
          throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Undefined field ${trail}.${key}`);
        }
        parts.push(`${JSON.stringify(key)}:${encode(val, `${trail}.${key}`)}`);
      }
      return `{${parts.join(',')}}`;
    } finally {
      seen.delete(current);
    }
  };

  return encode(value, '$');
}

/** Rejects duplicate keys in raw JSON text before `JSON.parse` collapses them. */
export function assertNoDuplicateRawJsonKeys(rawJson: string): void {
  if (typeof rawJson !== 'string' || rawJson.length === 0) {
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'JSON payload must be a non-empty string');
  }
  let index = 0;
  const len = rawJson.length;
  const skipWs = () => {
    while (index < len) {
      const code = rawJson.charCodeAt(index);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) index += 1;
      else break;
    }
  };
  const readString = (): string => {
    if (rawJson[index] !== '"') {
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Expected JSON string');
    }
    index += 1;
    let out = '';
    while (index < len) {
      const ch = rawJson[index]!;
      if (ch === '"') {
        index += 1;
        return out;
      }
      if (ch === '\\') {
        index += 1;
        if (index >= len) throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Unterminated escape');
        const esc = rawJson[index++]!;
        switch (esc) {
          case '"': out += '"'; break;
          case '\\': out += '\\'; break;
          case '/': out += '/'; break;
          case 'b': out += '\b'; break;
          case 'f': out += '\f'; break;
          case 'n': out += '\n'; break;
          case 'r': out += '\r'; break;
          case 't': out += '\t'; break;
          case 'u': {
            const hex = rawJson.slice(index, index + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
              throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Invalid unicode escape');
            }
            out += String.fromCharCode(Number.parseInt(hex, 16));
            index += 4;
            break;
          }
          default:
            throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Invalid JSON escape \\${esc}`);
        }
      } else {
        out += ch;
        index += 1;
      }
    }
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Unterminated JSON string');
  };

  const readValue = (depth: number): void => {
    if (depth > 128) {
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'JSON nesting depth exceeded');
    }
    skipWs();
    if (index >= len) {
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Unexpected end of JSON');
    }
    const ch = rawJson[index]!;
    if (ch === '{') {
      index += 1;
      skipWs();
      if (rawJson[index] === '}') {
        index += 1;
        return;
      }
      const seen = new Set<string>();
      while (index < len) {
        skipWs();
        const key = readString();
        if (seen.has(key)) {
          throw new CanonicalizationError('ERR_CANONICALIZATION_DUPLICATE_RAW_KEY', `Duplicate raw JSON key: ${key}`);
        }
        seen.add(key);
        skipWs();
        if (rawJson[index] !== ':') {
          throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Expected colon after JSON key');
        }
        index += 1;
        readValue(depth + 1);
        skipWs();
        if (rawJson[index] === ',') {
          index += 1;
          continue;
        }
        if (rawJson[index] === '}') {
          index += 1;
          return;
        }
        throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Expected comma or closing brace');
      }
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Unterminated JSON object');
    }
    if (ch === '[') {
      index += 1;
      skipWs();
      if (rawJson[index] === ']') {
        index += 1;
        return;
      }
      while (index < len) {
        readValue(depth + 1);
        skipWs();
        if (rawJson[index] === ',') {
          index += 1;
          continue;
        }
        if (rawJson[index] === ']') {
          index += 1;
          return;
        }
        throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Expected comma or closing bracket');
      }
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Unterminated JSON array');
    }
    if (ch === '"') {
      readString();
      return;
    }
    const start = index;
    while (index < len && !',]} \t\n\r'.includes(rawJson[index]!)) {
      index += 1;
    }
    if (index === start) {
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Unexpected JSON token');
    }
  };

  readValue(0);
  skipWs();
  if (index !== len) {
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Trailing bytes after JSON value');
  }
}

export async function sha256Utf8NfcJson(value: unknown, options: CanonicalizeOptions = {}): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalizeUtf8NfcJson(value, options));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function parseAndValidateCanonicalJson(rawJson: string, options: CanonicalizeOptions = {}): unknown {
  assertNoDuplicateRawJsonKeys(rawJson);
  const parsed: unknown = JSON.parse(rawJson);
  canonicalizeUtf8NfcJson(parsed, options);
  return parsed;
}

export const ApprovalClaimStateSchema = z.enum([
  'claim_pending',
  'approval_consumed',
  'job_admitted',
  'dispatched',
  'unknown_outcome',
  'reconciliation_required',
  'reconciled_completed',
  'reconciled_aborted',
  'rejected_before_consume',
]);
export type ApprovalClaimState = z.infer<typeof ApprovalClaimStateSchema>;

const APPROVAL_CLAIM_TRANSITIONS: Readonly<Record<ApprovalClaimState, readonly ApprovalClaimState[]>> = {
  claim_pending: ['approval_consumed', 'rejected_before_consume'],
  approval_consumed: ['job_admitted', 'reconciled_aborted'],
  job_admitted: ['dispatched', 'reconciled_aborted', 'reconciliation_required'],
  dispatched: ['reconciled_completed', 'reconciled_aborted', 'unknown_outcome', 'reconciliation_required'],
  unknown_outcome: ['reconciliation_required'],
  reconciliation_required: ['reconciled_completed', 'reconciled_aborted'],
  reconciled_completed: [],
  reconciled_aborted: [],
  rejected_before_consume: [],
};

export function isAllowedApprovalClaimTransition(from: ApprovalClaimState, to: ApprovalClaimState): boolean {
  return APPROVAL_CLAIM_TRANSITIONS[from]?.includes(to) ?? false;
}

const ContractSha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

export const StrictEditOperationSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  operationId: z.string().min(1),
  documentFingerprint: z.string().min(1),
  operation: z.enum([
    'replace_story_content',
    'assign_article_to_layout',
    'replace_linked_asset',
    'inspect_story_frames',
  ]),
  target: z.object({
    storyId: z.string().min(1).optional(),
    pageId: z.string().min(1).optional(),
    frameId: z.string().min(1).optional(),
    archetypeId: z.string().min(1).optional(),
  }).strict(),
  sourceArticleId: z.string().min(1).optional(),
  bindingState: z.enum(['inferred', 'confirmed']).optional(),
  preconditions: z.array(
    z.object({
      field: z.string().min(1),
      operator: z.enum(['equals', 'exists', 'unchanged-hash']),
      value: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    }).strict()
  ),
  preserve: z.array(z.string().min(1)).refine((values) => new Set(values).size === values.length, 'Duplicate preserve constraint'),
  requiresApproval: z.boolean(),
}).strict();

const ApprovalScopeContractBaseSchema = z.object({
  projectId: z.string().min(1),
  documentId: z.string().min(1),
  sourceSha256: ContractSha256Schema,
  documentFingerprint: z.string().min(1),
  operationDigest: ContractSha256Schema,
  planId: z.string().min(1),
  planVersion: z.number().int().positive(),
  capabilities: z.array(z.string().min(1)).min(1)
    .refine((values) => new Set(values).size === values.length, 'Approval capabilities must be unique'),
  idmlInddLineageScopeDigest: ContractSha256Schema.optional(),
  sourceArtifactId: z.string().min(1).optional(),
  resolvedTargetDigest: ContractSha256Schema.optional(),
  nativePublish: z.boolean().optional(),
  nativeCompositionId: z.string().min(1).optional(),
  nativeSourceDocxSha256: ContractSha256Schema.optional(),
  nativeComposedIdmlSha256: ContractSha256Schema.optional(),
  nativeProducerBindingSha256: ContractSha256Schema.optional(),
  nativeRunId: z.string().min(1).optional(),
  nativePdfExportPreset: z.string().min(1).optional(),
}).strict();

function validateNativeApprovalScope(
  value: {
    capabilities: readonly string[];
    nativePublish?: boolean;
    nativeCompositionId?: string;
    nativeSourceDocxSha256?: string;
    nativeComposedIdmlSha256?: string;
    nativeProducerBindingSha256?: string;
    nativeRunId?: string;
    nativePdfExportPreset?: string;
  },
  context: z.RefinementCtx,
): void {
  const nativeFields = [
    value.nativeCompositionId,
    value.nativeSourceDocxSha256,
    value.nativeComposedIdmlSha256,
    value.nativeRunId,
    value.nativePdfExportPreset,
  ];
  if (value.nativePublish === true) {
    if (!value.capabilities.includes('native-publish')) {
      context.addIssue({ code: 'custom', path: ['capabilities'], message: 'Native publishing requires the native-publish capability.' });
    }
    for (const [index, field] of nativeFields.entries()) {
      if (field === undefined || field.length === 0) {
        const path = [
          'nativeCompositionId',
          'nativeSourceDocxSha256',
          'nativeComposedIdmlSha256',
          'nativeRunId',
          'nativePdfExportPreset',
        ][index]!;
        context.addIssue({ code: 'custom', path: [path], message: 'Native publishing scope is incomplete.' });
      }
    }
  } else if (value.nativePublish !== undefined || value.nativeProducerBindingSha256 !== undefined || nativeFields.some((field) => field !== undefined) ||
    value.capabilities.includes('native-publish')) {
    context.addIssue({
      code: 'custom',
      path: ['nativePublish'],
      message: 'Native scope fields require nativePublish=true.',
    });
  }
}

export const ApprovalScopeContractSchema = ApprovalScopeContractBaseSchema.superRefine(validateNativeApprovalScope);

export const ApprovalScopeStrictAdmissionSchema = ApprovalScopeContractBaseSchema.extend({
  sourceArtifactId: z.string().min(1),
  resolvedTargetDigest: ContractSha256Schema,
}).superRefine(validateNativeApprovalScope);

export const TargetSafetyFactsSchema = z.object({
  storyActive: z.boolean(),
  storyContext: z.enum(['document-active', 'master-spread-only', 'hidden-only', 'orphan']),
  editSafety: z.enum(['safe-editable', 'review-required', 'unsupported-read-only']),
  frameKnown: z.boolean(),
  frameParentStoryId: z.string().nullable(),
  articleBindingStatus: z.enum(['unassigned', 'inferred', 'confirmed']),
}).strict();
export type TargetSafetyFacts = z.infer<typeof TargetSafetyFactsSchema>;

export const ApprovalAdmissionEnvelopeSchema = z.object({
  contractRef: z.object({
    contractId: z.literal(APPROVAL_CONSUMPTION_CONTRACT_ID),
    contractVersion: z.literal(APPROVAL_CONSUMPTION_CONTRACT_VERSION),
    schemaFingerprint: z.literal(APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT),
    bindingDigest: ContractSha256Schema,
  }).strict(),
  approvalBinding: z.object({
    approvalId: z.string().min(1),
    actorId: z.string().min(1),
    createdAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    revokedAt: z.string().datetime().nullable(),
    consumedAt: z.string().datetime().nullable(),
    scope: ApprovalScopeContractSchema,
  }).strict(),
  admissionTarget: z.object({
    sourceArtifactId: z.string().min(1),
    sourceSha256: ContractSha256Schema,
    documentFingerprint: z.string().min(1),
    planId: z.string().min(1),
    planVersion: z.number().int().positive(),
    operationDigest: ContractSha256Schema,
    resolvedTargetDigest: ContractSha256Schema,
  }).strict(),
  jobAdmission: z.object({
    projectId: z.string().min(1),
    idempotencyKey: z.string().min(1).max(256),
    requestDigest: ContractSha256Schema,
    mode: z.enum(['inspect', 'mutate', 'compose-idml']),
    documentId: z.string().min(1),
    issuePlanId: z.string().min(1),
    issuePlanVersion: z.number().int().positive(),
  }).strict(),
  claimLifecyclePolicy: z.object({
    claimId: z.string().min(1),
    claimState: ApprovalClaimStateSchema,
    singleUseRequired: z.literal(true),
    unknownOutcomeHaltRequired: z.literal(true),
  }).strict(),
}).strict();
export type ApprovalAdmissionEnvelope = z.infer<typeof ApprovalAdmissionEnvelopeSchema>;

export function buildResolvedTargetProjection(input: {
  projectId: string;
  documentId: string;
  documentFingerprint: string;
  sourceArtifactId: string;
  sourceSha256: string;
  planId: string;
  planVersion: number;
  operationDigest: string;
  operation: EditOperation['operation'];
  target: EditOperation['target'];
  sourceArticleId?: string;
  bindingState?: EditOperation['bindingState'];
  targetSafetyFacts: TargetSafetyFacts;
}): Record<string, unknown> {
  return {
    projectId: input.projectId,
    documentId: input.documentId,
    documentFingerprint: input.documentFingerprint,
    sourceArtifactId: input.sourceArtifactId,
    sourceSha256: input.sourceSha256,
    planId: input.planId,
    planVersion: input.planVersion,
    operationDigest: input.operationDigest,
    operation: input.operation,
    target: input.target,
    ...(input.sourceArticleId !== undefined ? { sourceArticleId: input.sourceArticleId } : {}),
    ...(input.bindingState !== undefined ? { bindingState: input.bindingState } : {}),
    targetSafetyFacts: input.targetSafetyFacts,
  };
}

export function buildAdmissionRequestDigestPayload(input: {
  projectId: string;
  mode: 'inspect' | 'mutate' | 'compose-idml';
  documentId: string;
  sourceArtifactId: string;
  sourceSha256: string;
  issuePlanId: string;
  issuePlanVersion: number;
  operationDigest: string;
  resolvedTargetDigest: string;
  approvalId: string;
}): Record<string, unknown> {
  return {
    contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
    projectId: input.projectId,
    mode: input.mode,
    documentId: input.documentId,
    sourceArtifactId: input.sourceArtifactId,
    sourceSha256: input.sourceSha256,
    issuePlanId: input.issuePlanId,
    issuePlanVersion: input.issuePlanVersion,
    operationDigest: input.operationDigest,
    resolvedTargetDigest: input.resolvedTargetDigest,
    approvalId: input.approvalId,
  };
}

export function buildAdmissionBindingDigestPayload(input: {
  contractVersion?: string;
  schemaFingerprint?: string;
  approvalId: string;
  actorId: string;
  projectId: string;
  documentId: string;
  sourceArtifactId: string;
  sourceSha256: string;
  documentFingerprint: string;
  planId: string;
  planVersion: number;
  capabilities: readonly string[];
  operationDigest: string;
  resolvedTargetDigest: string;
  idempotencyKey: string;
  requestDigest: string;
  expiresAt: string;
}): Record<string, unknown> {
  return {
    contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
    contractVersion: input.contractVersion ?? APPROVAL_CONSUMPTION_CONTRACT_VERSION,
    schemaFingerprint: input.schemaFingerprint ?? APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
    approvalId: input.approvalId,
    actorId: input.actorId,
    projectId: input.projectId,
    documentId: input.documentId,
    sourceArtifactId: input.sourceArtifactId,
    sourceSha256: input.sourceSha256,
    documentFingerprint: input.documentFingerprint,
    planId: input.planId,
    planVersion: input.planVersion,
    capabilities: [...input.capabilities].sort(),
    operationDigest: input.operationDigest,
    resolvedTargetDigest: input.resolvedTargetDigest,
    idempotencyKey: input.idempotencyKey,
    requestDigest: input.requestDigest,
    expiresAt: input.expiresAt,
  };
}

export const APPROVAL_CONSUMPTION_SCHEMA_DESCRIPTOR = {
  contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
  contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
  edgeKind: 'contract',
  canonicalization: 'FW-CANON-JSON-v1',
  digestAlgorithm: 'SHA-256',
  architectureSelection: 'OPTION_B_RECOVERABLE_CLAIM_JOURNAL',
  lockOrder: ['claims.writer-lock', 'approval.writer-lock', 'jobs.writer-lock'],
  envelopeFields: {
    contractRef: {
      required: ['contractId', 'contractVersion', 'schemaFingerprint', 'bindingDigest'],
      strict: true,
    },
    approvalBinding: {
      required: ['approvalId', 'actorId', 'createdAt', 'expiresAt', 'revokedAt', 'consumedAt', 'scope'],
      optional: [],
      strict: true,
    },
    approvalScope: {
      required: ['projectId', 'documentId', 'sourceSha256', 'documentFingerprint', 'operationDigest', 'planId', 'planVersion', 'capabilities'],
      optional: [
        'idmlInddLineageScopeDigest',
        'sourceArtifactId',
        'resolvedTargetDigest',
        'nativePublish',
        'nativeCompositionId',
        'nativeSourceDocxSha256',
        'nativeComposedIdmlSha256',
        'nativeProducerBindingSha256',
        'nativeRunId',
        'nativePdfExportPreset',
      ],
      strict: true,
      nativePublishRule: 'true-requires-all-native-bindings; false-or-absent-forbids-native-bindings',
      nativePublishCapabilityRule: 'native-publish-capability-present-if-and-only-if-nativePublish-is-true',
    },
    admissionTarget: {
      required: [
        'sourceArtifactId',
        'sourceSha256',
        'documentFingerprint',
        'planId',
        'planVersion',
        'operationDigest',
        'resolvedTargetDigest',
      ],
      strict: true,
    },
    jobAdmission: {
      required: [
        'projectId',
        'idempotencyKey',
        'requestDigest',
        'mode',
        'documentId',
        'issuePlanId',
        'issuePlanVersion',
      ],
      strict: true,
    },
    claimLifecyclePolicy: {
      required: ['claimId', 'claimState', 'singleUseRequired', 'unknownOutcomeHaltRequired'],
      strict: true,
    },
  },
  resolvedTargetDigestInputOrder: [
    'projectId',
    'documentId',
    'documentFingerprint',
    'sourceArtifactId',
    'sourceSha256',
    'planId',
    'planVersion',
    'operationDigest',
    'operation',
    'target',
    'sourceArticleId',
    'bindingState',
    'targetSafetyFacts',
  ],
  requestDigestInputOrder: [
    'contractId',
    'projectId',
    'mode',
    'documentId',
    'sourceArtifactId',
    'sourceSha256',
    'issuePlanId',
    'issuePlanVersion',
    'operationDigest',
    'resolvedTargetDigest',
    'approvalId',
  ],
  bindingDigestInputOrder: [
    'contractId',
    'contractVersion',
    'schemaFingerprint',
    'approvalId',
    'actorId',
    'projectId',
    'documentId',
    'sourceArtifactId',
    'sourceSha256',
    'documentFingerprint',
    'planId',
    'planVersion',
    'capabilities',
    'operationDigest',
    'resolvedTargetDigest',
    'idempotencyKey',
    'requestDigest',
    'expiresAt',
  ],
  claimStates: [
    'claim_pending',
    'approval_consumed',
    'job_admitted',
    'dispatched',
    'unknown_outcome',
    'reconciliation_required',
    'reconciled_completed',
    'reconciled_aborted',
    'rejected_before_consume',
  ],
  claimTransitions: {
    claim_pending: ['approval_consumed', 'rejected_before_consume'],
    approval_consumed: ['job_admitted', 'reconciled_aborted'],
    job_admitted: ['dispatched', 'reconciled_aborted'],
    dispatched: ['reconciled_completed', 'reconciled_aborted', 'unknown_outcome'],
    unknown_outcome: ['reconciliation_required'],
    reconciliation_required: ['reconciled_completed', 'reconciled_aborted'],
    reconciled_completed: [],
    reconciled_aborted: [],
    rejected_before_consume: [],
  },
  jobStates: ['queued', 'running', 'succeeded', 'failed', 'unknown-outcome', 'reconciliation-required'],
  negativeCaseIds: [
    'AC-CONSUME-01',
    'AC-CONSUME-02',
    'AC-CONSUME-03',
    'AC-CONSUME-04',
    'AC-CONSUME-05',
    'AC-CONSUME-06',
    'AC-CONSUME-07',
    'AC-CONSUME-08',
    'AC-CONSUME-09',
    'AC-CONSUME-10',
    'AC-CONSUME-11',
    'AC-CONSUME-12',
  ],
} as const;
