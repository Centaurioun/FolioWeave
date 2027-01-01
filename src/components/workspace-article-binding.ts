import {
  SCHEMA_VERSION,
  type EditOperation,
  type IdmlInspectionReport,
  type VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';

type Frame = IdmlInspectionReport['textFrames'][number];

function onDocumentSpread(report: IdmlInspectionReport, frame: Frame) {
  return frame.isVisible && frame.spreadType === 'document-spread' &&
    report.spreads.some((spread) => spread.spreadType === 'document-spread' && spread.spreadId === frame.spreadId);
}

function visibleStoryFrame(report: IdmlInspectionReport, storyId: string, frameId?: string | null) {
  const story = report.stories.find((item) => item.storyId === storyId);
  if (!story?.isActive) return undefined;
  if (story.storyContext !== 'document-active' || story.editSafety !== 'safe-editable') return undefined;
  return report.textFrames.find((frame) => {
    if (frameId && frame.frameId !== frameId) return false;
    if (frame.parentStoryId !== storyId || !frame.parentStoryResolved) return false;
    return story.referencedByFrameIds.includes(frame.frameId) &&
      story.referencedOnSpreadIds.includes(frame.spreadId) && onDocumentSpread(report, frame);
  });
}

export function isSafeWorkspaceStory(report?: IdmlInspectionReport, storyId?: string, frameId?: string | null): boolean {
  return Boolean(report && storyId && visibleStoryFrame(report, storyId, frameId));
}

export function resolveWorkspaceBinding({ articleId, fileId, storyId, plan, report, frameId }: {
  articleId?: string;
  fileId: string;
  storyId?: string;
  frameId?: string | null;
  plan?: VersionedIssuePlan | null;
  report?: IdmlInspectionReport;
}) {
  if (!plan || !fileId || report?.fileId !== fileId) return undefined;
  if (!isSafeWorkspaceStory(report, storyId, frameId)) return undefined;
  const matches = plan.articles.filter((item) => item.targetIssueFileId === fileId && item.targetStoryId === storyId);
  if (matches.length === 1) return matches[0];
  return matches.find((item) => item.articleId === articleId);
}

export function buildWorkspaceTestEditOperation(params: {
  report: IdmlInspectionReport;
  targetStoryId: string;
  selectedFrameId: string | null;
  bindingConfirmed: boolean;
  workspaceArticleId?: string;
  plan?: VersionedIssuePlan | null;
}): EditOperation {
  const { report, targetStoryId, selectedFrameId, bindingConfirmed, workspaceArticleId, plan } = params;
  const preservedFrame = visibleStoryFrame(report, targetStoryId, selectedFrameId);
  const binding = resolveWorkspaceBinding({
    articleId: workspaceArticleId, fileId: report.fileId, storyId: targetStoryId, frameId: selectedFrameId, plan, report,
  });
  return {
    schemaVersion: SCHEMA_VERSION,
    operationId: `op-test-${targetStoryId}`,
    documentFingerprint: report.documentFingerprint,
    operation: 'replace_story_content',
    target: {
      storyId: targetStoryId,
      frameId: selectedFrameId && preservedFrame ? selectedFrameId : undefined,
    },
    sourceArticleId: binding?.articleId,
    bindingState: bindingConfirmed && binding?.bindingStatus === 'confirmed' ? 'confirmed' : 'inferred',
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
