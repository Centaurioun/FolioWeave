import { z } from 'zod';
import { SCHEMA_VERSION } from './schema-version.ts';
import { ContentSegmentRoleSchema } from './docx-content.ts';
import { CompositionProfileRefSchema } from './issue-plan.ts';

// ---------------------------------------------------------------------------
// EDITABLE ISSUE COMPOSITION CONTRACTS (Legacy + V2)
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

const NonBlankStyleIdSchema = z.string().min(1).refine(
  (value) => value.trim().length > 0,
  'Character style ID must not be blank.',
);

export const IssueCompositionEmphasisStyleMappingsSchema = z.object({
  bold: NonBlankStyleIdSchema.optional(),
  italic: NonBlankStyleIdSchema.optional(),
  underline: NonBlankStyleIdSchema.optional(),
  boldItalic: NonBlankStyleIdSchema.optional(),
}).strict();
export type IssueCompositionEmphasisStyleMappings = z.infer<typeof IssueCompositionEmphasisStyleMappingsSchema>;

export const CompositionEmphasisStyleMappingsSchema = z.object({
  bold: NonBlankStyleIdSchema.optional(),
  italic: NonBlankStyleIdSchema.optional(),
  underline: NonBlankStyleIdSchema.optional(),
  boldItalic: NonBlankStyleIdSchema.optional(),
  boldUnderline: NonBlankStyleIdSchema.optional(),
  italicUnderline: NonBlankStyleIdSchema.optional(),
  boldItalicUnderline: NonBlankStyleIdSchema.optional(),
  characterStyles: z.record(NonBlankStyleIdSchema, NonBlankStyleIdSchema).optional(),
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
