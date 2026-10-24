import { z } from 'zod';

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
  footnoteId: z.string().nullable().optional(),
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
    })
  ),
  lossAccounting: DocxLossAccountingSchema,
  classificationMethod: z.enum(['deterministic-heuristic', 'ai-suggested', 'user-confirmed']),
  classificationReviewRequired: z.boolean(),
  isSampleData: z.boolean(),
});

export type StructuredArticle = z.infer<typeof StructuredArticleSchema>;

// ---------------------------------------------------------------------------
// 4. VERSIONED ISSUE PLAN CONTRACTS (Section 6.3 & 7)
// ---------------------------------------------------------------------------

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
  createdBy: z.enum(['user-authored', 'user-or-ai-proposal', 'sample-seed']),
  nativeLayoutVerified: z.literal(false),
  isSampleData: z.boolean(),
});

export type VersionedIssuePlan = z.infer<typeof VersionedIssuePlanSchema>;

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

export const NativeJobRecordSchema = z.object({
  schemaVersion: z.literal(1),
  jobId: z.string().min(1).max(128),
  projectId: z.string().min(1).max(128),
  idempotencyKey: z.string().min(1).max(256),
  requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  mode: z.enum(['inspect', 'mutate']),
  documentId: z.string().min(1).max(128),
  sourceArtifactId: z.string().min(1).max(128),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  issuePlanId: z.string().min(1).max(128),
  issuePlanVersion: z.number().int().positive(),
  operationDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  approvalId: z.string().min(1).max(128).optional(),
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
  eventType: z.enum(['job-created', 'job-transitioned', 'job-recovered']),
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
// 7. PROJECT & FILE METADATA CONTRACTS
// ---------------------------------------------------------------------------

export const UploadedFileRecordSchema = z.object({
  fileId: z.string().min(1),
  projectId: z.string().min(1),
  originalName: z.string().min(1),
  sanitizedName: z.string().min(1),
  kind: z.enum(['idml', 'docx', 'pdf', 'image', 'unsupported']),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().min(1),
  uploadedAt: z.string(),
  status: z.enum(['importing', 'parsed', 'partially-parsed', 'unsupported', 'rejected']),
  proofKind: z.enum(['source-proof-pdf', 'approximate-idml-preview', 'none']),
  statusMessage: z.string().optional(),
  isSampleData: z.boolean(),
});

export type UploadedFileRecord = z.infer<typeof UploadedFileRecordSchema>;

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

export const AIArticleProposalSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  articleId: z.string().min(1),
  suggestedEditorialType: EditorialContentRoleSchema,
  recommendedArchetypeIds: z.array(z.string().min(1)).min(1),
  rationale: z.string().min(1),
  confidence: z.number().min(0).max(1),
  unknowns: z.array(z.string()),
  reviewRequired: z.literal(true),
});

export type AIArticleProposal = z.infer<typeof AIArticleProposalSchema>;
