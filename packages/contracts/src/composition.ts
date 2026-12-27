import { z } from 'zod';
import { CompositionProfileRefSchema, SCHEMA_VERSION } from './common.ts';
import { CompositionCapabilityFlagsSchema, IssueCompositionArticleSchema, IssueCompositionBlockSchema } from './browser.ts';

export {
  IssueCompositionRoleStyleMappingSchema,
  resolveIssueCompositionStyleMapping,
  IssueCompositionBlockSchema,
  CompositionCapabilityFlagsSchema,
  type CompositionCapabilityFlags,
  DEFAULT_COMPOSITION_CAPABILITY_FLAGS,
  CompositionEmphasisStyleMappingsSchema,
  type CompositionEmphasisStyleMappings,
  CompiledManuscriptRunFormattingSchema,
  type CompiledManuscriptRunFormatting,
  CompiledManuscriptRunSchema,
  type CompiledManuscriptRun,
  CompiledManuscriptBlockSchema,
  type CompiledManuscriptBlock,
  CompiledManuscriptIrMetadataSchema,
  type CompiledManuscriptIrMetadata,
  CompiledManuscriptCompositionContractSchema,
  type CompiledManuscriptCompositionContract,
  IssueCompositionArticleSchema,
  IssueCompositionRequestSchema,
  type IssueCompositionRequest,
  canonicalizeIssueCompositionProposal,
  digestIssueCompositionProposal,
  digestDocxLossAccountingReport,
} from './browser.ts';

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

