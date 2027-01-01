import { z } from 'zod';
import { BindingDraft, LayoutSelection, ProposalHash } from '../../packages/contracts/src/agent-proposals.ts';
import { eligibleStories, loadLayout, prepareBindings, sourceForPlan, storyRef } from './agent-layout.ts';
import { fingerprint } from './agent-proposal-store.ts';
import { alignTemplateStories, manuscriptRequirements } from './template-alignment.ts';
import { templateStorySlots } from './template-story-slots.ts';
import { articlePlaceholder } from './template-targets.ts';
import type { ProjectRepository } from './repository.ts';

export const AllocationSelection = LayoutSelection.extend({
  orderedStoryRefs: z.array(ProposalHash).min(1).max(200),
  positions: z.array(z.number().int().positive()).min(1).max(100).optional(),
  offset: z.number().int().min(0).max(100).default(0),
  expectedSnapshot: ProposalHash.optional(),
});

export function allocateStories(repo: ProjectRepository, input: z.infer<typeof AllocationSelection>,
  allowedSlots?: ReadonlyMap<number,ReadonlySet<string>>) {
  const selection = LayoutSelection.parse({
    projectId: input.projectId, planId: input.planId, expectedVersion: input.expectedVersion,
    layoutFileId: input.layoutFileId, layoutSha256: input.layoutSha256,
  });
  const { plan, report } = loadLayout(repo, selection);
  if (plan.status !== 'proposed' || plan.compositionProfileRef) throw new Error('PLAN_NOT_EDITABLE');
  const targets = eligibleStories(report);
  const occupied = new Set(plan.articles.flatMap(a => a.targetIssueFileId === report.fileId && a.targetStoryId
    ? [storyRef(report, a.targetStoryId)] : []));
  if (new Set(input.orderedStoryRefs).size !== input.orderedStoryRefs.length) throw new Error('REPEATED_TARGET');
  const measured = new Map(templateStorySlots(report).map(slot => [slot.ref, slot]));
  const slots = input.orderedStoryRefs.flatMap(ref => {
    const target = targets.get(ref);
    if (!target || occupied.has(ref)) throw new Error('TARGET_UNAVAILABLE');
    const slot = measured.get(ref);
    return slot ? [slot] : [];
  });
  const requested = input.positions && new Set(input.positions);
  const articles = [...plan.articles].sort((a, b) => a.position - b.position).filter(item => {
    if (requested && !requested.has(item.position)) return false;
    const section = plan.sectionConstraints?.find(s => s.sectionId === item.sectionId);
    return !item.locked && !section?.locked && item.bindingStatus === 'unassigned' &&
      !item.targetStoryId && !item.targetIssueFileId;
  }).map(item => {
    const { file, article } = sourceForPlan(repo, plan.projectId, item.articleId);
    return { ...manuscriptRequirements(article, item.position), fileId: file.fileId,
      estimatedPages: [item.estimatedPages.min, item.estimatedPages.max] };
  });
  if (input.positions && (requested?.size !== input.positions.length || articles.length !== input.positions.length)) {
    throw new Error('POSITION_UNAVAILABLE');
  }
  if (!articles.length) throw new Error('NO_UNASSIGNED_ARTICLES');
  const alignment = alignTemplateStories(articles, slots, allowedSlots, report.stories.map(articlePlaceholder));
  const snapshot = fingerprint([selection, plan, articles, input.orderedStoryRefs,
    alignment.map(row => [row.reason, row.slot?.ref, row.score]),
    ...(allowedSlots?[[...allowedSlots].map(([position,refs])=>[position,[...refs]])]:[])]);
  if ((input.offset || input.expectedSnapshot) && snapshot !== input.expectedSnapshot) throw new Error('RESTART_PAGINATION');

  const n = articles.length;
  const assignments: z.infer<typeof BindingDraft>['assignments'] = [];
  const items = articles.map((article, i) => {
    const { slot, reason, alternativeCount, score } = alignment[i];
    if (!slot) return { ...article, assignment: null, reason, alternativeCount };
    const assignment = { fileId: article.fileId, sourceSha256: article.sourceSha256, storyRef: slot.ref };
    assignments.push(assignment);
    return { ...article, assignment, reason, alternativeCount, priorCharacters: slot.story.characterCount,
      basis: slot.position ? 'numbered-placeholder' : 'ordered-structural-match', score,
      characterDelta: article.characters - slot.story.characterCount,
      untrustedPages: slot.pages.slice(0, 6), pageLabelCount: slot.pages.length,
      frameCount: slot.story.referencedByFrameIds.length };
  });
  if (assignments.length) prepareBindings(repo, BindingDraft.parse({ ...selection, assignments }));
  const end = input.offset + 8;
  return { snapshot, total: n, suggested: assignments.length, unmatched: n - assignments.length,
    unusedTargets: input.orderedStoryRefs.length - assignments.length, omittedPlanItems: plan.articles.length - n,
    items: items.slice(input.offset, end), nextOffset: end < n ? end : null,
    evidence: 'heuristic-unmeasured', minimumLengthSimilarity: 0.5, nativeFitMeasured: false,
    pageConstraintsVerified: false, editorialRoleVerified: false, requiresEditorApproval: true };
}
