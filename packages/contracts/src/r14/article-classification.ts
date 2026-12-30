import { z } from 'zod';
import { SCHEMA_VERSION } from './schema-version.ts';

// ---------------------------------------------------------------------------
// ARTICLE CLASSIFICATION CONTRACTS (Roadmap #31)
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
