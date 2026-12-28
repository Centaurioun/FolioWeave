import type {
  IdmlInspectionReport,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import type { DesignerWorkspaceSelection } from '../components/DesignerContextSummary.tsx';
import type { WorkspaceSnapshot } from './api.ts';

type IdmlStorySummary = IdmlInspectionReport['stories'][number];

export function isSafeEditableStory(story: IdmlStorySummary | undefined): story is IdmlStorySummary {
  return Boolean(
    story &&
      story.isActive === true &&
      story.storyContext === 'document-active' &&
      story.editSafety === 'safe-editable'
  );
}

export function resolvePlanBoundArticleId(
  explicitArticleId: string | undefined,
  fileId: string,
  safeStoryId: string | undefined,
  plan: VersionedIssuePlan | null | undefined
): string | undefined {
  if (!fileId || !safeStoryId || !plan) return undefined;
  const matchingArticleIds = Array.from(
    new Set(
      plan.articles
        .filter((item) => item.targetIssueFileId === fileId && item.targetStoryId === safeStoryId)
        .map((item) => item.articleId)
    )
  );
  if (matchingArticleIds.length === 0) return undefined;
  if (explicitArticleId && matchingArticleIds.includes(explicitArticleId)) {
    return explicitArticleId;
  }
  return matchingArticleIds.length === 1 ? matchingArticleIds[0] : undefined;
}

export function resolveSupportedWorkspaceArticleId(
  articleId: string | undefined,
  fileId: string,
  storyId: string | undefined,
  plan: VersionedIssuePlan | null | undefined,
  report: IdmlInspectionReport | undefined
): string | undefined {
  if (!fileId || !storyId || !plan || !report || report.fileId !== fileId) return undefined;
  const story = report.stories.find((item) => item.storyId === storyId);
  if (!isSafeEditableStory(story)) return undefined;
  return resolvePlanBoundArticleId(articleId, fileId, storyId, plan);
}

export function resolvePreservedReadOnlyStoryId(
  pendingReadOnly: { fileId: string; storyId: string } | null,
  report: IdmlInspectionReport,
  hasRequestedStory: boolean,
  hasSelectedFrame: boolean
): string | null {
  if (
    hasRequestedStory ||
    hasSelectedFrame ||
    !pendingReadOnly ||
    pendingReadOnly.fileId !== report.fileId
  ) {
    return null;
  }
  return report.stories.some((story) => story.storyId === pendingReadOnly.storyId)
    ? pendingReadOnly.storyId
    : null;
}

export function resolveSafeDesignerSelection(
  snapshot: WorkspaceSnapshot | null,
  target: DesignerWorkspaceSelection,
  activeIssuePlan?: VersionedIssuePlan | null
): DesignerWorkspaceSelection | null {
  if (!snapshot) return null;
  const file = snapshot.files.find(
    (candidate) => candidate.fileId === target.fileId && candidate.kind === 'idml'
  );
  const report = snapshot.idmlReports[target.fileId];
  if (!file || !report) return null;

  const frame = target.frameId
    ? [...report.textFrames, ...report.imageFrames].find(
        (candidate) => candidate.frameId === target.frameId
      )
    : undefined;
  const spread = target.spreadId
    ? report.spreads.find((candidate) => candidate.spreadId === target.spreadId)
    : undefined;

  if (
    target.frameId &&
    (!frame || !report.spreads.some((candidate) => candidate.spreadId === frame.spreadId))
  ) {
    return null;
  }
  if (target.spreadId && !spread && !frame) return null;

  const story = target.storyId
    ? report.stories.find((candidate) => candidate.storyId === target.storyId)
    : undefined;

  const targetStoryMatches =
    !frame || ('parentStoryId' in frame && frame.parentStoryId === story?.storyId);
  const safeStoryId =
    targetStoryMatches && isSafeEditableStory(story) ? story.storyId : undefined;

  let resolvedArticleId: string | undefined;
  if (safeStoryId && (!report.fileId || report.fileId === file.fileId)) {
    const planProvided = activeIssuePlan !== undefined;
    const effectivePlan = planProvided ? activeIssuePlan : (snapshot.issuePlans[0] ?? null);
    const candidateArticleId = effectivePlan
      ? resolvePlanBoundArticleId(target.articleId, file.fileId, safeStoryId, effectivePlan)
      : !planProvided
        ? target.articleId
        : undefined;
    if (
      candidateArticleId &&
      snapshot.articles.some((candidate) => candidate.articleId === candidateArticleId)
    ) {
      resolvedArticleId = candidateArticleId;
    }
  }

  const matchingSpreadId = frame?.spreadId ?? spread?.spreadId;

  return {
    fileId: file.fileId,
    ...(matchingSpreadId ? { spreadId: matchingSpreadId } : {}),
    ...(frame ? { frameId: frame.frameId } : {}),
    ...(safeStoryId ? { storyId: safeStoryId } : {}),
    ...(resolvedArticleId ? { articleId: resolvedArticleId } : {}),
  };
}
