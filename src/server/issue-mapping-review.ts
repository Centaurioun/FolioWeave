import { z } from 'zod';
import { CompositionDraft, LayoutSelection, ProposalHash } from '../../packages/contracts/src/agent-proposals.ts';
import type { IdmlInspectionReport } from '../../packages/contracts/src/r14/idml-inspection.ts';
import type { VersionedIssuePlan } from '../../packages/contracts/src/r14/issue-plan.ts';
import { eligibleStories, loadLayout, storyRef, styleRef } from './agent-layout.ts';
import { fingerprint } from './agent-proposal-store.ts';
import { detectBylineSignatureDuplication } from './design-slot-mapping.ts';
import { previewTransfer } from './issue-transfer-preview.ts';
import type { ProjectRepository } from './repository.ts';
import { templateRemainders } from './template-remainders.ts';

export const MappingReview = LayoutSelection.extend({
  styles: CompositionDraft.shape.styles.optional(),
  characterStyles: CompositionDraft.shape.characterStyles,
  emphasis: CompositionDraft.shape.emphasis,
  templateTypography: CompositionDraft.shape.templateTypography,
  offset: z.number().int().min(0).max(99).default(0),
  expectedSnapshot: ProposalHash.optional(),
});

function collectStoryAssignmentCounts(plan: VersionedIssuePlan, fileId: string) {
  const reserved = new Set<string>();
  const repeated = new Set<string>();
  for (const item of plan.articles) {
    if (item.targetIssueFileId !== fileId || !item.targetStoryId) continue;
    if (reserved.has(item.targetStoryId)) repeated.add(item.targetStoryId);
    reserved.add(item.targetStoryId);
  }
  return { reserved, repeated };
}

function buildValidStyleIndex(report: IdmlInspectionReport): Map<string, number> {
  const valid = new Map<string, number>();
  for (const style of report.styles) {
    const key = style.kind + '/' + styleRef(report, style);
    valid.set(key, (valid.get(key) ?? 0) + 1);
  }
  return valid;
}

function evaluateBindingIssues(
  item: VersionedIssuePlan['articles'][number],
  report: IdmlInspectionReport,
  repeated: ReadonlySet<string>,
  targets: ReturnType<typeof eligibleStories>,
): string[] {
  const issues: string[] = [];
  if (item.bindingStatus !== 'confirmed' || !item.targetStoryId) issues.push('CONFIRM_BINDING');
  if (item.targetIssueFileId && item.targetIssueFileId !== report.fileId) issues.push('OTHER_LAYOUT');
  if (item.targetStoryId && item.targetIssueFileId === report.fileId) {
    if (repeated.has(item.targetStoryId)) issues.push('DUPLICATE_TARGET');
    if (!targets.has(storyRef(report, item.targetStoryId))) issues.push('UNSAFE_TARGET');
  } else if (item.bindingStatus === 'confirmed') {
    issues.push('INCOMPLETE_TARGET');
  }
  return issues;
}

function checkBylineSignatureForArticle(
  repo: ProjectRepository,
  articleId: string,
  report: IdmlInspectionReport,
  targetStoryId: string | null | undefined,
) {
  const article = repo.getArticle(articleId);
  const segStyles = article?.segments.map((s) => s.styleName || s.role) ?? [];
  const storyStyles =
    targetStoryId
      ? report.stories.find((s) => s.storyId === targetStoryId)?.appliedParagraphStyles ?? []
      : [];
  return detectBylineSignatureDuplication([...segStyles, ...storyStyles]);
}

export async function reviewIssueMappings(repo: ProjectRepository, input: z.infer<typeof MappingReview>) {
  const layout = loadLayout(repo, input);
  const { plan, report } = layout;
  const { offset, expectedSnapshot, ...draft } = input;
  const snapshot = fingerprint([
    draft,
    plan,
    report.sha256,
    plan.articles.map((item) => repo.getArticle(item.articleId)?.sourceSha256 ?? null),
  ]);
  if ((offset || expectedSnapshot) && expectedSnapshot !== snapshot) throw new Error('RESTART_PAGINATION');

  const paragraph = new Map(input.styles?.map((s) => [s.sourceRef, s.paragraphRef] as const));
  const character = new Map(input.characterStyles?.map((s) => [s.sourceRef, s.characterRef] as const));
  if (paragraph.size !== (input.styles?.length ?? 0) || character.size !== (input.characterStyles?.length ?? 0)) {
    throw new Error('DUPLICATE_STYLE_MAPPING');
  }

  const valid = buildValidStyleIndex(report);
  const available = (kind: string, ref?: string) => Boolean(ref) && valid.get(kind + '/' + ref) === 1;
  const spacer = input.templateTypography?.spacerParagraphRef;
  const targets = eligibleStories(report);
  const { reserved, repeated } = collectStoryAssignmentCounts(plan, report.fileId);

  const items = [];
  const ordered = [...plan.articles].sort((a, b) => a.position - b.position);
  const end = offset + 5;
  const emphasis = new Map(Object.entries(input.emphasis ?? {}));

  for (const item of ordered.slice(offset, end)) {
    const issues = evaluateBindingIssues(item, report, repeated, targets);
    const bylineDuplication = checkBylineSignatureForArticle(repo, item.articleId, report, item.targetStoryId);
    if (bylineDuplication.detected) issues.push('BYLINE_SIGNATURE_DUPLICATION_REVIEW');

    try {
      const row = await previewTransfer(
        repo,
        input,
        item.position,
        available('paragraph', spacer) ? spacer : undefined,
        layout,
      );
      const missing = row.styles.filter(
        (s) => !available(s.kind, (s.kind === 'paragraph' ? paragraph : character).get(s.sourceRef)),
      );
      const missingEmphasis = row.emphasis.filter((key) => !available('character', emphasis.get(key)));
      if (missing.length) issues.push('MAP_STYLES');
      if (missingEmphasis.length) issues.push('REVIEW_EMPHASIS');
      if (input.templateTypography && row.transfer === 'manual') issues.push('MANUAL_TRANSFER_REVIEW');
      if (row.blankPositions.length && !available('paragraph', spacer)) issues.push('REVIEW_BLANK_PARAGRAPHS');

      items.push({
        position: item.position,
        issues,
        disposition: row.sourceDisposition,
        transfer: row.transfer,
        blankCount: row.blankPositions.length,
        missingEmphasis,
        missingCount: missing.length,
        bylineDuplication,
        missing: missing.slice(0, 4).map((s) => ({
          kind: s.kind,
          sourceRef: s.sourceRef,
          suggestedRef: s.reference,
          match: s.match,
          occurrences: s.occurrences,
        })),
      });
    } catch {
      items.push({ position: item.position, issues: [...issues, 'SOURCE_INSPECTION_UNAVAILABLE'], bylineDuplication });
    }
  }

  const remainders = templateRemainders(report, reserved, {
    confirmedImageFrameRefs: plan.plannedImages?.map((img) => img.frameRef),
  });
  const planIssues: string[] = [];
  const profileInvalid =
    plan.compositionProfileRef &&
    (plan.compositionProfileRef.profileId !== 'overflow-safe-v1' ||
      plan.articles.length !== 1 ||
      Boolean(input.templateTypography));
  if (profileInvalid || !['proposed', 'approved'].includes(plan.status)) planIssues.push('PLAN_NOT_ELIGIBLE');
  if (spacer && !available('paragraph', spacer)) planIssues.push('INVALID_SPACER_STYLE');
  if (remainders.summary.placementBlocked) planIssues.push('UNEXPLAINED_TEMPLATE_LEFTOVERS');
  if (repo.getIssuePlan(plan.planId)?.version !== plan.version) throw new Error('RESTART_PAGINATION');

  return {
    snapshot,
    planIssues,
    leftoverSummary: remainders.summary,
    total: ordered.length,
    items,
    nextOffset: end < ordered.length ? end : null,
    scope: 'mapping-inventory',
    nativeFitMeasured: false,
    compositionValidated: false,
  };
}
