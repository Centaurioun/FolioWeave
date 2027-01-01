import type { IssuePlanArticleItem } from '../../contracts/src/index.ts';

export interface ExistingArticleBinding {
  targetIssueFileId?: string | null;
  targetStoryId?: string | null;
  bindingStatus?: IssuePlanArticleItem['bindingStatus'];
  notes?: string;
}

// A target change requires a new decision. Never carry approval across files or Stories.
export function assertBindingContinuity(
  previous: ExistingArticleBinding | undefined,
  target: Pick<ExistingArticleBinding, 'targetIssueFileId' | 'targetStoryId'>,
): void {
  if (previous?.bindingStatus !== 'confirmed') return;
  if ((previous.targetIssueFileId ?? null) !== (target.targetIssueFileId ?? null) ||
      (previous.targetStoryId ?? null) !== (target.targetStoryId ?? null)) {
    throw new Error('CONFIRMED_ARTICLE_TARGET_CHANGED');
  }
}
