import type {
  IdmlInspectionReport,
  IssuePlanArticleItem,
  IssuePlanTransitionAuditRecord,
  IssueSectionConstraint,
  LayoutArchetype,
  ReviewedSectionTransition,
  StructuredArticle,
  VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import type {
  IssuePlanOptimizePreviewPayload,
  IssuePlanOptimizePreviewResponse,
} from '../../lib/api.ts';
import type { DesignerWorkspaceSelection } from '../../components/DesignerContextSummary.tsx';

export type PendingReviewedTransition =
  | {
      kind: 'remove-section';
      sectionId: string;
      targetSectionId: string;
    }
  | {
      kind: 'reassign-membership';
      articleId: string;
      targetSectionId: string;
    };

export interface PendingTransitionSummary {
  nextSectionConstraints: IssueSectionConstraint[];
  nextArticles: IssuePlanArticleItem[];
  affectedSectionIds: string[];
  emptyRemainingSections: IssueSectionConstraint[];
  changedArticles: Array<{
    articleId: string;
    title: string;
    fromSectionId: string | null;
    toSectionId: string | null;
  }>;
}

export interface IssuePlannerViewProps {
  plan: VersionedIssuePlan | null;
  articles: StructuredArticle[];
  archetypes: LayoutArchetype[];
  idmlReports: Record<string, IdmlInspectionReport>;
  onSavePlan: (
    planId: string,
    payload: {
      expectedVersion: number;
      issueTitle: string;
      issueNumber: string;
      targetPageBudget: number;
      status: VersionedIssuePlan['status'];
      articles: IssuePlanArticleItem[];
      sectionConstraints?: IssueSectionConstraint[];
      reviewedTransition?: ReviewedSectionTransition;
    }
  ) => Promise<{
    warnings: string[];
    plan?: VersionedIssuePlan;
    transitionRecord?: IssuePlanTransitionAuditRecord;
  }>;
  onPreviewOptimization?: (
    payload: IssuePlanOptimizePreviewPayload
  ) => Promise<IssuePlanOptimizePreviewResponse>;
  onUnsavedChangesChange?: (hasUnsavedChanges: boolean) => void;
  isBusy: boolean;
  onOpenLayoutSelection?: (selection: DesignerWorkspaceSelection) => void;
}
