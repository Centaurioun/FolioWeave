import {
  SCHEMA_VERSION,
  type EditOperation,
  type IdmlInspectionReport,
  type VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';

export type WorkspaceArticleBindingStatus =
  | 'bound'
  | 'unbound'
  | 'ambiguous'
  | 'unsafe-story'
  | 'no-story';

export type WorkspaceArticleBindingResolution =
  | {
      status: 'bound';
      articleId: string;
      candidateArticleIds: string[];
    }
  | {
      status: 'unbound' | 'ambiguous' | 'unsafe-story' | 'no-story';
      articleId?: undefined;
      candidateArticleIds: string[];
    };

export function resolveWorkspaceArticleBinding(
  articleId: string | undefined,
  fileId: string,
  storyId: string | undefined,
  plan: VersionedIssuePlan | null | undefined,
  report: IdmlInspectionReport | undefined,
): WorkspaceArticleBindingResolution {
  if (!storyId || !fileId || !report || report.fileId !== fileId) {
    return { status: 'no-story', candidateArticleIds: [] };
  }

  const story = report.stories.find((item) => item.storyId === storyId);
  if (!story) {
    return { status: 'no-story', candidateArticleIds: [] };
  }

  const isSafeStory =
    story.isActive === true &&
    story.storyContext === 'document-active' &&
    story.editSafety === 'safe-editable';
  if (!isSafeStory) {
    return { status: 'unsafe-story', candidateArticleIds: [] };
  }

  if (!plan) {
    return { status: 'unbound', candidateArticleIds: [] };
  }

  const candidateArticleIds = Array.from(
    new Set(
      plan.articles
        .filter((item) => item.targetIssueFileId === fileId && item.targetStoryId === storyId)
        .map((item) => item.articleId),
    ),
  );

  if (candidateArticleIds.length === 0) {
    return { status: 'unbound', candidateArticleIds: [] };
  }

  if (articleId && candidateArticleIds.includes(articleId)) {
    return { status: 'bound', articleId, candidateArticleIds };
  }

  if (candidateArticleIds.length === 1) {
    return { status: 'bound', articleId: candidateArticleIds[0]!, candidateArticleIds };
  }

  return { status: 'ambiguous', candidateArticleIds };
}

export function resolveSupportedWorkspaceArticleId(
  articleId: string | undefined,
  fileId: string,
  storyId: string | undefined,
  plan: VersionedIssuePlan | null | undefined,
  report: IdmlInspectionReport | undefined,
): string | undefined {
  const resolution = resolveWorkspaceArticleBinding(articleId, fileId, storyId, plan, report);
  return resolution.status === 'bound' ? resolution.articleId : undefined;
}

export function buildSemanticTestEditOperation(params: {
  report: IdmlInspectionReport;
  targetStoryId: string;
  selectedFrameId?: string | null;
  explicitArticleId?: string;
  plan?: VersionedIssuePlan | null;
  bindingConfirmed: boolean;
}): EditOperation {
  const { report, targetStoryId, selectedFrameId, explicitArticleId, plan, bindingConfirmed } = params;
  const preservedFrame = report.textFrames.find((frame) => frame.parentStoryId === targetStoryId);
  const resolvedSourceArticleId = resolveSupportedWorkspaceArticleId(
    explicitArticleId,
    report.fileId,
    targetStoryId,
    plan,
    report,
  );
  return {
    schemaVersion: SCHEMA_VERSION,
    operationId: `op-test-${targetStoryId}`,
    documentFingerprint: report.documentFingerprint,
    operation: 'replace_story_content',
    target: {
      storyId: targetStoryId,
      frameId: selectedFrameId ?? undefined,
    },
    ...(resolvedSourceArticleId ? { sourceArticleId: resolvedSourceArticleId } : {}),
    bindingState: bindingConfirmed ? 'confirmed' : 'inferred',
    preconditions: [
      {
        field: 'document.sha256',
        operator: 'unchanged-hash',
        value: report.sha256,
      },
    ],
    preserve: preservedFrame ? [`frame:${preservedFrame.frameId}.parentStoryId`] : [],
    requiresApproval: true,
  };
}
