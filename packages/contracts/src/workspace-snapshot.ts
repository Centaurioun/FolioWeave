import { z } from 'zod';
import { DesignProfileSchema, LayoutArchetypeSchema } from './r14/archetype-design-profile.ts';
import { StructuredArticleSchema } from './r14/docx-content.ts';
import { IdmlInspectionReportSchema } from './r14/idml-inspection.ts';
import { IssueCompositionRecordSchema } from './r14/issue-composition.ts';
import {
  IssuePlanTransitionAuditRecordSchema,
  VersionedIssuePlanSchema,
} from './r14/issue-plan.ts';
import { ProjectRecordSchema, UploadedFileRecordSchema } from './r14/project-files-and-ai.ts';

export const ProjectWorkspaceSnapshotSchema = z.object({
  project: ProjectRecordSchema,
  files: z.array(UploadedFileRecordSchema),
  idmlReports: z.record(z.string(), IdmlInspectionReportSchema),
  articles: z.array(StructuredArticleSchema),
  issuePlans: z.array(VersionedIssuePlanSchema),
  issueCompositions: z.array(IssueCompositionRecordSchema),
  designProfile: DesignProfileSchema,
  archetypes: z.array(LayoutArchetypeSchema),
  designDna: z.unknown().optional(),
  issuePlanTransitionsByPlanId: z
    .record(z.string(), z.array(IssuePlanTransitionAuditRecordSchema))
    .optional(),
});

export type ProjectWorkspaceSnapshot = z.infer<typeof ProjectWorkspaceSnapshotSchema>;
