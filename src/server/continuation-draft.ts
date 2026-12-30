import type { z } from 'zod';
import { VersionedIssuePlanSchema } from '../../packages/contracts/src/index.ts';
import type { LayoutSelection } from '../../packages/contracts/src/agent-proposals.ts';
import { validateIssuePlanProposal } from '../../packages/issue-planner/src/index.ts';
import { analyzeStoryFlows } from '../../packages/story-flow/src/index.ts';
import { eligibleStories, loadLayout, sourceForPlan, storyRef } from './agent-layout.ts';
import { fingerprint } from './agent-proposal-store.ts';
import { OVERFLOW_SAFE_V1_PROFILE_REF } from './overflow-composition-profile.ts';
import type { ProjectRepository } from './repository.ts';

export function continuationDraft(repo: ProjectRepository, selection: z.infer<typeof LayoutSelection>) {
  const { plan, report, review } = loadLayout(repo, selection);
  const item = plan.articles[0];
  if (plan.articles.length !== 1 || plan.compositionProfileRef || plan.status !== 'proposed' ||
      plan.sectionConstraints?.length || item.locked || item.bindingStatus !== 'confirmed' ||
      item.targetIssueFileId !== report.fileId || !item.targetStoryId ||
      !eligibleStories(report).has(storyRef(report, item.targetStoryId))) throw new Error('CONTINUATION_NOT_ELIGIBLE');
  const flow = analyzeStoryFlows(report).find(f => f.storyId === item.targetStoryId);
  if (!flow || flow.status !== 'verified-structural-chain' || !flow.orderedFrameIds.length ||
      !flow.pageIds.length || flow.orderedFrameIds.some(id => !report.textFrames.some(f => f.frameId === id &&
        f.parentStoryId === item.targetStoryId && f.isVisible && f.parentStoryResolved && !f.nestingDepth &&
        f.resolutionConfidence === 'exact' && f.worldBounds)) || report.counts.pages > plan.targetPageBudget) throw new Error('CONTINUATION_FRAME_UNAVAILABLE');
  const { file } = sourceForPlan(repo, plan.projectId, item.articleId);
  const digest = fingerprint([plan, file.sha256, report.sha256, OVERFLOW_SAFE_V1_PROFILE_REF]);
  const planId = 'flow-' + digest.slice(0, 32);
  if (repo.getIssuePlan(planId)) throw new Error('CONTINUATION_DRAFT_EXISTS');
  const draft = VersionedIssuePlanSchema.parse({ ...plan, planId, version: 1,
    derivedFrom: { planId: plan.planId, version: plan.version, purpose: 'continuation', changes: [] },
    issueTitle: plan.issueTitle.slice(0, 120) + ' · Devam sayfaları', updatedAt: new Date().toISOString(),
    compositionProfileRef: OVERFLOW_SAFE_V1_PROFILE_REF, createdBy: 'user-or-ai-proposal', nativeLayoutVerified: false });
  validateIssuePlanProposal(draft, repo.getValidationContextForProject(plan.projectId));
  return { plan: draft, digest, titles: [review.issue, review.layout, file.sanitizedName.slice(0, 160)],
    sourcePages: report.counts.pages, budget: plan.targetPageBudget };
}
