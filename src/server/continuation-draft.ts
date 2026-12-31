import type { z } from 'zod';
import { VersionedIssuePlanSchema } from '../../packages/contracts/src/r14/issue-plan.ts';
import type { LayoutSelection } from '../../packages/contracts/src/agent-proposals.ts';
import { validateIssuePlanProposal } from '../../packages/issue-planner/src/index.ts';
import { analyzeStoryFlows } from '../../packages/story-flow/src/index.ts';
import { eligibleStories, loadLayout, sourceForPlan, storyRef } from './agent-layout.ts';
import { fingerprint } from './agent-proposal-store.ts';
import { OVERFLOW_SAFE_V1_PROFILE_REF } from './overflow-composition-profile.ts';
import type { ProjectRepository } from './repository.ts';

type LoadedLayout = ReturnType<typeof loadLayout>;

function isEligibleContinuationPlan(plan: LoadedLayout['plan']): boolean {
  if (plan.articles.length !== 1) return false;
  if (plan.compositionProfileRef) return false;
  if (plan.status !== 'proposed') return false;
  return !plan.sectionConstraints?.length;
}

function resolveEligibleContinuationStoryId(
  item: LoadedLayout['plan']['articles'][number],
  report: LoadedLayout['report'],
): string | null {
  if (item.locked || item.bindingStatus !== 'confirmed') return null;
  if (item.targetIssueFileId !== report.fileId) return null;
  if (!item.targetStoryId) return null;
  return eligibleStories(report).has(storyRef(report, item.targetStoryId)) ? item.targetStoryId : null;
}

function isValidContinuationFrame(
  frame: LoadedLayout['report']['textFrames'][number],
  frameId: string,
  storyId: string,
): boolean {
  if (frame.frameId !== frameId || frame.parentStoryId !== storyId) return false;
  if (!frame.isVisible || !frame.parentStoryResolved) return false;
  if (frame.nestingDepth) return false;
  return frame.resolutionConfidence === 'exact' && Boolean(frame.worldBounds);
}

function hasVerifiedContinuationFlow(
  report: LoadedLayout['report'],
  storyId: string,
  targetPageBudget: number,
): boolean {
  if (report.counts.pages > targetPageBudget) return false;
  const flow = analyzeStoryFlows(report).find((f) => f.storyId === storyId);
  if (!flow || flow.status !== 'verified-structural-chain') return false;
  if (!flow.orderedFrameIds.length || !flow.pageIds.length) return false;
  return flow.orderedFrameIds.every((id) =>
    report.textFrames.some((frame) => isValidContinuationFrame(frame, id, storyId)),
  );
}

export function continuationDraft(repo: ProjectRepository, selection: z.infer<typeof LayoutSelection>) {
  const { plan, report, review } = loadLayout(repo, selection);
  if (!isEligibleContinuationPlan(plan)) throw new Error('CONTINUATION_NOT_ELIGIBLE');
  const item = plan.articles[0];
  const storyId = resolveEligibleContinuationStoryId(item, report);
  if (!storyId) throw new Error('CONTINUATION_NOT_ELIGIBLE');
  if (!hasVerifiedContinuationFlow(report, storyId, plan.targetPageBudget)) {
    throw new Error('CONTINUATION_FRAME_UNAVAILABLE');
  }

  const { file } = sourceForPlan(repo, plan.projectId, item.articleId);
  const digest = fingerprint([plan, file.sha256, report.sha256, OVERFLOW_SAFE_V1_PROFILE_REF]);
  const planId = 'flow-' + digest.slice(0, 32);
  if (repo.getIssuePlan(planId)) throw new Error('CONTINUATION_DRAFT_EXISTS');

  const draft = VersionedIssuePlanSchema.parse({
    ...plan,
    planId,
    version: 1,
    derivedFrom: { planId: plan.planId, version: plan.version, purpose: 'continuation', changes: [] },
    issueTitle: plan.issueTitle.slice(0, 120) + ' · Devam sayfaları',
    updatedAt: new Date().toISOString(),
    compositionProfileRef: OVERFLOW_SAFE_V1_PROFILE_REF,
    createdBy: 'user-or-ai-proposal',
    nativeLayoutVerified: false,
  });
  validateIssuePlanProposal(draft, repo.getValidationContextForProject(plan.projectId));
  return {
    plan: draft,
    digest,
    titles: [review.issue, review.layout, file.sanitizedName.slice(0, 160)],
    sourcePages: report.counts.pages,
    budget: plan.targetPageBudget,
  };
}
