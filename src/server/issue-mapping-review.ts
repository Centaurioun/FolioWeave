import { z } from 'zod';
import { CompositionDraft, LayoutSelection, ProposalHash } from '../../packages/contracts/src/agent-proposals.ts';
import { eligibleStories, loadLayout, storyRef, styleRef } from './agent-layout.ts';
import { fingerprint } from './agent-proposal-store.ts';
import { previewTransfer } from './issue-transfer-preview.ts';
import type { ProjectRepository } from './repository.ts';

export const MappingReview = LayoutSelection.extend({
  styles: CompositionDraft.shape.styles.optional(),
  characterStyles: CompositionDraft.shape.characterStyles,
  emphasis: CompositionDraft.shape.emphasis,
  templateTypography: CompositionDraft.shape.templateTypography,
  offset: z.number().int().min(0).max(99).default(0),
  expectedSnapshot: ProposalHash.optional(),
});

export async function reviewIssueMappings(repo: ProjectRepository, input: z.infer<typeof MappingReview>) {
  const layout = loadLayout(repo, input);
  const { plan, report } = layout;
  const { offset, expectedSnapshot, ...draft } = input;
  const snapshot = fingerprint([draft, plan, report.sha256, plan.articles.map(item =>
    repo.getArticle(item.articleId)?.sourceSha256 ?? null)]);
  if ((offset || expectedSnapshot) && expectedSnapshot !== snapshot) throw new Error('RESTART_PAGINATION');
  const paragraph = new Map(input.styles?.map(s => [s.sourceRef, s.paragraphRef] as const));
  const character = new Map(input.characterStyles?.map(s => [s.sourceRef, s.characterRef] as const));
  if (paragraph.size !== (input.styles?.length ?? 0) || character.size !== (input.characterStyles?.length ?? 0)) {
    throw new Error('DUPLICATE_STYLE_MAPPING');
  }
  const valid = new Map<string, number>();
  for (const style of report.styles) {
    const key = style.kind + '/' + styleRef(report, style);
    valid.set(key, (valid.get(key) ?? 0) + 1);
  }
  const available = (kind: string, ref?: string) => !!ref && valid.get(kind + '/' + ref) === 1;
  const spacer = input.templateTypography?.spacerParagraphRef;
  const targets = eligibleStories(report);
  const reserved = new Set<string>(), repeated = new Set<string>();
  for (const item of plan.articles) {
    if (item.targetIssueFileId !== report.fileId || !item.targetStoryId) continue;
    if (reserved.has(item.targetStoryId)) repeated.add(item.targetStoryId);
    reserved.add(item.targetStoryId);
  }
  const items = [];
  const ordered = [...plan.articles].sort((a, b) => a.position - b.position);
  const end = offset + 5;
  for (const item of ordered.slice(offset, end)) {
    const issues: string[] = [];
    const { position, targetStoryId } = item;
    if (item.bindingStatus !== 'confirmed' || !targetStoryId) issues.push('CONFIRM_BINDING');
    if (item.targetIssueFileId && item.targetIssueFileId !== report.fileId) issues.push('OTHER_LAYOUT');
    if (targetStoryId && item.targetIssueFileId === report.fileId) {
      if (repeated.has(targetStoryId)) issues.push('DUPLICATE_TARGET');
      if (!targets.has(storyRef(report, targetStoryId))) issues.push('UNSAFE_TARGET');
    } else if (item.bindingStatus === 'confirmed') issues.push('INCOMPLETE_TARGET');
    try {
      const row = await previewTransfer(repo, input, position, available('paragraph', spacer) ? spacer : undefined, layout);
      const missing = row.styles.filter(s => !available(s.kind,
        (s.kind === 'paragraph' ? paragraph : character).get(s.sourceRef)));
      const emphasis = new Map(Object.entries(input.emphasis ?? {}));
      const missingEmphasis = row.emphasis.filter(key => !available('character', emphasis.get(key)));
      if (missing.length) issues.push('MAP_STYLES');
      if (missingEmphasis.length) issues.push('REVIEW_EMPHASIS');
      if (input.templateTypography && row.transfer === 'manual') issues.push('MANUAL_TRANSFER_REVIEW');
      if (row.blankPositions.length && !available('paragraph', spacer)) issues.push('REVIEW_BLANK_PARAGRAPHS');
      items.push({ position, issues, disposition: row.sourceDisposition, transfer: row.transfer,
        blankCount: row.blankPositions.length, missingEmphasis, missingCount: missing.length,
        missing: missing.slice(0, 4).map(s => ({ kind: s.kind, sourceRef: s.sourceRef,
          suggestedRef: s.reference, match: s.match, occurrences: s.occurrences })) });
    } catch {
      items.push({ position, issues: [...issues, 'SOURCE_INSPECTION_UNAVAILABLE'] });
    }
  }
  const planIssues = [];
  if ((plan.compositionProfileRef && (plan.compositionProfileRef.profileId !== 'overflow-safe-v1' || plan.articles.length !== 1 || input.templateTypography)) || !['proposed', 'approved'].includes(plan.status)) planIssues.push('PLAN_NOT_ELIGIBLE');
  if (spacer && !available('paragraph', spacer)) planIssues.push('INVALID_SPACER_STYLE');
  if (repo.getIssuePlan(plan.planId)?.version !== plan.version) throw new Error('RESTART_PAGINATION');
  return { snapshot, planIssues, total: ordered.length, items, nextOffset: end < ordered.length ? end : null,
    scope: 'mapping-inventory', nativeFitMeasured: false, compositionValidated: false };
}
