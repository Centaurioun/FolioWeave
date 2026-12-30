import { z } from 'zod';
import { DesignProfileSchema } from './r14/archetype-design-profile.ts';
import { ContentSegmentRoleSchema, StructuredArticleSchema } from './r14/docx-content.ts';
import { IdmlInspectionReportSchema } from './r14/idml-inspection.ts';
import { IssueCompositionRecordSchema } from './r14/issue-composition.ts';
import { VersionedIssuePlanSchema } from './r14/issue-plan.ts';
import { ProjectRecordSchema, UploadedFileRecordSchema } from './r14/project-files-and-ai.ts';

export const ArticleSummarySchema = StructuredArticleSchema.omit({ segments: true }).extend({
  segmentCount: z.number().int().nonnegative(),
  segmentRoles: z.array(ContentSegmentRoleSchema),
});
export type ArticleSummary = z.infer<typeof ArticleSummarySchema>;

export const IdmlInspectionReportSummarySchema = IdmlInspectionReportSchema.omit({
  zipManifest: true,
  spreads: true,
  stories: true,
  textFrames: true,
  imageFrames: true,
});
export type IdmlInspectionReportSummary = z.infer<typeof IdmlInspectionReportSummarySchema>;

export const PaginationMetaSchema = z.object({
  projectRevision: z.string().min(1),
  hasMore: z.boolean(),
  nextCursor: z.string().min(1).nullable(),
  returnedRecords: z.number().int().nonnegative(),
  maxRecords: z.number().int().positive(),
  maxBytes: z.number().int().positive(),
  totals: z.record(z.string(), z.number().int().nonnegative()),
});
export type PaginationMeta = z.infer<typeof PaginationMetaSchema>;

export const WorkspaceSummarySchema = z.object({
  project: ProjectRecordSchema,
  files: z.array(UploadedFileRecordSchema),
  idmlReports: z.record(z.string(), IdmlInspectionReportSummarySchema),
  articles: z.array(ArticleSummarySchema),
  issuePlans: z.array(VersionedIssuePlanSchema),
  issueCompositions: z.array(IssueCompositionRecordSchema),
  designProfile: DesignProfileSchema,
  pagination: PaginationMetaSchema.optional(),
});
export type WorkspaceSummary = z.infer<typeof WorkspaceSummarySchema>;

export const PaginatedArticleDetailSchema = StructuredArticleSchema.extend({
  pagination: PaginationMetaSchema,
});
export type PaginatedArticleDetail = z.infer<typeof PaginatedArticleDetailSchema>;

export const PaginatedIdmlInspectionReportSchema = IdmlInspectionReportSchema.extend({
  pagination: PaginationMetaSchema,
});
export type PaginatedIdmlInspectionReport = z.infer<typeof PaginatedIdmlInspectionReportSchema>;
