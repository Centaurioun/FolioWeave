import type {
  IssuePlanArticleItem,
  IssueSectionConstraint,
  ReviewedSectionTransition,
  VersionedIssuePlan,
} from '../../../packages/contracts/src/r14/issue-plan.ts';
import type { LayoutArchetype } from '../../../packages/contracts/src/r14/archetype-design-profile.ts';
import type { StructuredArticle } from '../../../packages/contracts/src/r14/docx-content.ts';
import {
  estimateHeuristicPageRange,
  UNASSIGNED_ARCHETYPE_ID,
} from '../../../packages/issue-planner/src/index.ts';
import type {
  OptionalSectionNumberField,
  PendingReviewedTransition,
  PendingTransitionSummary,
} from './issuePlannerModel.ts';

export interface SaveIssuePlanPayload {
  expectedVersion: number;
  issueTitle: string;
  issueNumber: string;
  targetPageBudget: number;
  status: VersionedIssuePlan['status'];
  articles: IssuePlanArticleItem[];
  sectionConstraints?: IssueSectionConstraint[];
  reviewedTransition?: ReviewedSectionTransition;
}

export function computeHasUnsavedPlanChanges(
  baseline: VersionedIssuePlan | null,
  draft: {
    issueTitle: string;
    issueNumber: string;
    targetPageBudget: number;
    items: readonly IssuePlanArticleItem[];
    sectionConstraints: readonly IssueSectionConstraint[];
    sectionConstraintsTouched: boolean;
  }
): boolean {
  return Boolean(
    baseline &&
      (draft.issueTitle !== baseline.issueTitle ||
        draft.issueNumber !== baseline.issueNumber ||
        draft.targetPageBudget !== baseline.targetPageBudget ||
        JSON.stringify(draft.items) !== JSON.stringify(baseline.articles) ||
        JSON.stringify(draft.sectionConstraints) !==
          JSON.stringify(baseline.sectionConstraints ?? []) ||
        (draft.sectionConstraintsTouched && baseline.sectionConstraints === undefined))
  );
}

export function applyOptionalSectionNumber(
  previous: readonly IssueSectionConstraint[],
  sectionId: string,
  field: OptionalSectionNumberField,
  value: string
): IssueSectionConstraint[] {
  return previous.map((section) => {
    if (section.sectionId !== sectionId || section.locked) return section;
    const next = { ...section };
    if (value === '') delete next[field];
    else next[field] = Number(value);
    return next;
  });
}

export function applyArticleSectionChange(
  previous: readonly IssuePlanArticleItem[],
  index: number,
  sectionId: string,
  destination: IssueSectionConstraint | undefined
): IssuePlanArticleItem[] {
  return previous.map((item, itemIndex) =>
    itemIndex === index
      ? {
          ...item,
          sectionId: sectionId || undefined,
          ...(destination ? { sectionLabel: destination.sectionLabel } : {}),
        }
      : item
  );
}

export function reorderArticleItems(
  items: readonly IssuePlanArticleItem[],
  index: number,
  direction: -1 | 1
): IssuePlanArticleItem[] | null {
  const targetIdx = index + direction;
  if (targetIdx < 0 || targetIdx >= items.length) return null;
  if (items[index].locked || items[targetIdx].locked) return null;

  const copy = [...items];
  const [moved] = copy.splice(index, 1);
  copy.splice(targetIdx, 0, moved);
  return copy.map((item, idx) => ({ ...item, position: idx + 1 }));
}

export function createArticlePlanItem(
  article: StructuredArticle,
  archetypes: readonly LayoutArchetype[],
  currentLength: number
): IssuePlanArticleItem {
  const defaultArch =
    archetypes.find((a) => a.contentRole === article.editorialType) ?? archetypes[0];
  const estimate = estimateHeuristicPageRange(article, defaultArch);

  return {
    articleId: article.articleId,
    position: currentLength + 1,
    sectionLabel:
      article.editorialType === 'interview'
        ? 'Söyleşi'
        : article.editorialType === 'dossier'
        ? 'Dosya'
        : 'Deneme & İnceleme',
    archetypeCandidates: [defaultArch?.archetypeId ?? UNASSIGNED_ARCHETYPE_ID],
    estimatedPages: estimate,
    targetIssueFileId: null,
    targetStoryId: null,
    bindingStatus: 'unassigned',
    locked: false,
    reviewRequired: true,
  };
}

export function buildSavePlanPayload(
  plan: VersionedIssuePlan,
  draft: {
    issueTitle: string;
    issueNumber: string;
    targetPageBudget: number;
    items: IssuePlanArticleItem[];
    sectionConstraints: IssueSectionConstraint[];
    sectionConstraintsTouched: boolean;
  }
): SaveIssuePlanPayload {
  const includeSectionConstraints =
    plan.sectionConstraints !== undefined ||
    draft.sectionConstraintsTouched ||
    draft.sectionConstraints.length > 0;

  return {
    expectedVersion: plan.version,
    issueTitle: draft.issueTitle,
    issueNumber: draft.issueNumber,
    targetPageBudget: draft.targetPageBudget,
    status: plan.status,
    articles: draft.items,
    ...(includeSectionConstraints ? { sectionConstraints: draft.sectionConstraints } : {}),
  };
}

export function resolvePostTransitionStatus(
  status: VersionedIssuePlan['status']
): VersionedIssuePlan['status'] {
  return ['approved', 'processing', 'structurally-validated', 'native-verified'].includes(status)
    ? 'proposed'
    : status;
}

export function buildReviewedTransitionPayload(
  plan: VersionedIssuePlan,
  pendingTransition: PendingReviewedTransition,
  summary: PendingTransitionSummary,
  draft: {
    issueTitle: string;
    issueNumber: string;
    targetPageBudget: number;
    trimmedReason: string;
  }
): SaveIssuePlanPayload {
  return {
    expectedVersion: plan.version,
    issueTitle: draft.issueTitle,
    issueNumber: draft.issueNumber,
    targetPageBudget: draft.targetPageBudget,
    status: resolvePostTransitionStatus(plan.status),
    articles: summary.nextArticles,
    sectionConstraints: summary.nextSectionConstraints,
    reviewedTransition: {
      transitionType: pendingTransition.kind,
      affectedSectionIds: summary.affectedSectionIds,
      reason: draft.trimmedReason,
      confirmed: true,
    },
  };
}
