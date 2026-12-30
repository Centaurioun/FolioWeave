import { z } from 'zod';
import { BindingDraft, LayoutSelection, ProposalHash } from '../../packages/contracts/src/agent-proposals.ts';
import { eligibleStories, loadLayout, prepareBindings, sourceForPlan, storyRef } from './agent-layout.ts';
import { fingerprint } from './agent-proposal-store.ts';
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
  const slots = input.orderedStoryRefs.map(ref => {
    const target = targets.get(ref);
    if (!target || occupied.has(ref)) throw new Error('TARGET_UNAVAILABLE');
    return { ref, ...target };
  });
  const requested = input.positions && new Set(input.positions);
  const articles = [...plan.articles].sort((a, b) => a.position - b.position).filter(item => {
    if (requested && !requested.has(item.position)) return false;
    const section = plan.sectionConstraints?.find(s => s.sectionId === item.sectionId);
    return !item.locked && !section?.locked && item.bindingStatus === 'unassigned' &&
      !item.targetStoryId && !item.targetIssueFileId;
  }).map(item => {
    const { file, article } = sourceForPlan(repo, plan.projectId, item.articleId);
    const characters = article.segments.reduce((sum, s) => sum + s.text.length, 0);
    return { position: item.position, fileId: file.fileId, sourceSha256: file.sha256, characters,
      estimatedPages: [item.estimatedPages.min, item.estimatedPages.max] };
  });
  if (input.positions && (requested?.size !== input.positions.length || articles.length !== input.positions.length)) {
    throw new Error('POSITION_UNAVAILABLE');
  }
  if (!articles.length) throw new Error('NO_UNASSIGNED_ARTICLES');
  const snapshot = fingerprint([selection, plan, articles, input.orderedStoryRefs,
    ...(allowedSlots?[[...allowedSlots].map(([position,refs])=>[position,[...refs]])]:[])]);
  if ((input.offset || input.expectedSnapshot) && snapshot !== input.expectedSnapshot) throw new Error('RESTART_PAGINATION');

  // Align two ordered sequences. Maximize plausible pairs, then minimize total
  // proportional length difference. Skipping either side preserves relative order.
  const n = articles.length, m = slots.length;
  const scores = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  const steps = Array.from({ length: n }, () => new Uint8Array(m));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const a = articles[i].characters, b = slots[j].story.characterCount;
      const similarity = a && b ? Math.min(a, b) / Math.max(a, b) : 0;
      const restriction = allowedSlots?.get(articles[i].position);
      const pair = similarity >= 0.5 && (!restriction || restriction.has(slots[j].ref)) ? n + 1 + similarity + scores[i + 1][j + 1] : -1;
      const skipSlot = scores[i][j + 1], skipArticle = scores[i + 1][j];
      scores[i][j] = Math.max(pair, skipSlot, skipArticle);
      steps[i][j] = scores[i][j] === pair ? 1 : skipSlot >= skipArticle ? 2 : 3;
    }
  }
  let cursor = 0;
  const assignments: z.infer<typeof BindingDraft>['assignments'] = [];
  const items = articles.map((article, i) => {
    while (cursor < m && steps[i][cursor] === 2) cursor++;
    if (cursor === m || steps[i][cursor] !== 1) return { ...article, assignment: null,
      reason: article.characters ? 'NO_ORDERED_LENGTH_MATCH' : 'NO_PROJECTED_TEXT' };
    const slot = slots[cursor++];
    const assignment = { fileId: article.fileId, sourceSha256: article.sourceSha256, storyRef: slot.ref };
    assignments.push(assignment);
    return { ...article, assignment, priorCharacters: slot.story.characterCount,
      characterDelta: article.characters - slot.story.characterCount,
      untrustedPages: slot.pages.slice(0, 6), pageLabelCount: slot.pages.length,
      frameCount: slot.story.referencedByFrameIds.length };
  });
  if (assignments.length) prepareBindings(repo, BindingDraft.parse({ ...selection, assignments }));
  const end = input.offset + 8;
  return { snapshot, total: n, suggested: assignments.length, unmatched: n - assignments.length,
    unusedTargets: m - assignments.length, omittedPlanItems: plan.articles.length - n,
    items: items.slice(input.offset, end), nextOffset: end < n ? end : null,
    evidence: 'heuristic-unmeasured', minimumLengthSimilarity: 0.5, nativeFitMeasured: false,
    pageConstraintsVerified: false, editorialRoleVerified: false, requiresEditorApproval: true };
}
