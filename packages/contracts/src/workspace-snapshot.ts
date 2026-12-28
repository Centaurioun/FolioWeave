import { z } from 'zod';

export const ProjectRecordSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().min(1),
  publicationTitle: z.string().min(1),
  issnOrCode: z.string().optional(),
  createdAt: z.string(),
  isSampleData: z.boolean(),
  activeIssuePlanId: z.string().min(1).optional(),
});

export type ProjectRecord = z.infer<typeof ProjectRecordSchema>;

export function buildProjectWorkspaceSnapshotSchema<
  TFile extends z.ZodTypeAny,
  TIdmlReport extends z.ZodTypeAny,
  TArticle extends z.ZodTypeAny,
  TIssuePlan extends z.ZodTypeAny,
  TIssueComposition extends z.ZodTypeAny,
  TDesignProfile extends z.ZodTypeAny,
  TArchetype extends z.ZodTypeAny,
  TTransitionAudit extends z.ZodTypeAny,
>(deps: {
  UploadedFileRecordSchema: TFile;
  IdmlInspectionReportSchema: TIdmlReport;
  StructuredArticleSchema: TArticle;
  VersionedIssuePlanSchema: TIssuePlan;
  IssueCompositionRecordSchema: TIssueComposition;
  DesignProfileSchema: TDesignProfile;
  LayoutArchetypeSchema: TArchetype;
  IssuePlanTransitionAuditRecordSchema: TTransitionAudit;
}) {
  return z.object({
    project: ProjectRecordSchema,
    files: z.array(deps.UploadedFileRecordSchema),
    idmlReports: z.record(z.string(), deps.IdmlInspectionReportSchema),
    articles: z.array(deps.StructuredArticleSchema),
    issuePlans: z.array(deps.VersionedIssuePlanSchema),
    issueCompositions: z.array(deps.IssueCompositionRecordSchema),
    designProfile: deps.DesignProfileSchema,
    archetypes: z.array(deps.LayoutArchetypeSchema),
    designDna: z.unknown().optional(),
    issuePlanTransitionsByPlanId: z
      .record(z.string(), z.array(deps.IssuePlanTransitionAuditRecordSchema))
      .optional(),
  });
}
