import { recurringOpenings } from './recurring-openings.ts';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { LayoutSelection, ProposalHash, ProposalId } from '../../packages/contracts/src/agent-proposals.ts';
import { normalizeStyleName, type IdmlInspectionReport } from '../../packages/contracts/src/index.ts';
import { eligibleStories, sourceForPlan, storyRef } from './agent-layout.ts';
import { fingerprint } from './agent-proposal-store.ts';
import type { ProjectRepository } from './repository.ts';

export const TemplateComparison = LayoutSelection.pick({ projectId: true, planId: true, expectedVersion: true }).extend({
  references: z.array(z.object({ fileId: ProposalId, sourceSha256: ProposalHash }).strict()).min(2).max(6),
  view: z.enum(['ranking', 'rules', 'openings']).default('ranking'),
  offset: z.number().int().nonnegative().max(100000).default(0), expectedSnapshot: ProposalHash.optional(),
});

export function designSignals(report: IdmlInspectionReport) {
  const rules = new Map<string, { kind: string; untrustedLabel: string; occurrences: number }>();
  function add(kind: string, name: string, metric: unknown) {
    const key = fingerprint([kind, name, metric]);
    const existing = rules.get(key);
    if (existing) existing.occurrences++;
    else rules.set(key, { kind, untrustedLabel: name.slice(0, 100), occurrences: 1 });
  }
  const activeStyles = new Set(report.stories.filter(s => s.storyContext === 'document-active' && s.isActive)
    .flatMap(s => [...s.appliedParagraphStyles, ...s.appliedCharacterStyles]));
  for (const s of report.styles) {
    if (!activeStyles.has(s.styleId) && !activeStyles.has(s.name)) continue;
    add(s.kind + '-style', normalizeStyleName(s.name), [s.fontFamily, s.pointSize, s.leading, s.basedOn]);
  }
  for (const spread of report.spreads) {
    if (spread.spreadType !== 'document-spread') continue;
    for (const page of spread.pages) {
      const b = page.rawBounds ?? page.geometricBounds;
      if (!b || b.right <= b.left || b.bottom <= b.top) continue;
      add('page-size', (b.right - b.left).toFixed(2) + ' × ' + (b.bottom - b.top).toFixed(2) + ' pt', null);
    }
  }
  for (const f of report.textFrames) {
    if (!f.isVisible || !f.parentStoryResolved || f.spreadType !== 'document-spread' || f.resolutionConfidence !== 'exact') continue;
    const b = f.worldBounds;
    if (!b || b.right <= b.left || b.bottom <= b.top) continue;
    add('text-frame', Math.round(b.right - b.left) + ' × ' + Math.round(b.bottom - b.top) + ' pt · ' +
      (f.columnCount ?? '?') + ' columns', null);
  }
  return rules;
}

export function rankIssueTemplates(repo: ProjectRepository, input: z.infer<typeof TemplateComparison>) {
  const { projectId, planId, expectedVersion, references } = input;
  const plan = repo.getIssuePlan(planId);
  if (!plan || plan.version !== expectedVersion || plan.projectId !== projectId || plan.isSampleData ||
      !plan.articles.length || plan.articles.length > 100 || new Set(references.map(r => r.sourceSha256)).size !== references.length) {
    throw new Error('INVALID_TEMPLATE_COMPARISON');
  }
  const manuscripts = plan.articles.map(item => {
    const { file, article } = sourceForPlan(repo, projectId, item.articleId);
    return { item, sha256: file.sha256, length: article.segments.reduce((n, s) => n + s.text.length, 0) };
  }).sort((a, b) => b.length - a.length || a.item.position - b.item.position);
  const layouts = references.map(ref => {
    const file = repo.getFile(ref.fileId);
    const report = repo.getIdmlReport(ref.fileId);
    const bytes = repo.getFileBuffer(ref.fileId);
    if (!file || !report || !bytes || file.projectId !== projectId || file.kind !== 'idml' || file.isSampleData ||
        file.status !== 'parsed' || report.fileId !== file.fileId || report.status !== 'parsed' || report.isSampleData ||
        report.sha256 !== ref.sourceSha256 || file.sha256 !== ref.sourceSha256 || file.sizeBytes !== bytes.length ||
        createHash('sha256').update(bytes).digest('hex') !== ref.sourceSha256) throw new Error('REFERENCE_UNAVAILABLE');
    return { report, signals: designSignals(report) };
  });
  if (input.view === 'openings') {
    const openings = recurringOpenings(layouts.map(l => l.report));
    const snapshot = fingerprint([plan, references, input.view, openings]);
    if ((input.offset || input.expectedSnapshot) && snapshot !== input.expectedSnapshot) throw new Error('RESTART_PAGINATION');
    const end = input.offset + 5;
    return { snapshot, total: openings.length, items: openings.slice(input.offset, end),
      nextOffset: end < openings.length ? end : null, referenceCount: layouts.length,
      coordinates: 'percent-left-top-right-bottom', evidence: 'approximate-structural-idml',
      pageImagesAssignedToStory: false, nativeLayoutVerified: false, editorApprovalRequired: true };
  }
  const shared = new Map<string, { kind: string; untrustedLabel: string; sources: number[]; occurrences: number }>();
  layouts.forEach(({ signals }, index) => {
    for (const [key, signal] of signals) {
      const group = shared.get(key) ?? { ...signal, sources: [], occurrences: 0 };
      group.sources.push(index + 1);
      group.occurrences += signal.occurrences;
      shared.set(key, group);
    }
  });
  const recurring = [...shared].filter(([, v]) => v.sources.length > layouts.length / 2)
    .sort(([a, x], [b, y]) => y.sources.length - x.sources.length || a.localeCompare(b));
  const ranking = layouts.map(({ report, signals }) => {
    const slots = eligibleStories(report);
    let conflicts = 0, fixed = 0, similar = 0;
    const remaining: number[] = [];
    for (const { item, length } of manuscripts) {
      const locked = item.locked || plan.sectionConstraints?.some(s => s.sectionId === item.sectionId && s.locked);
      if (!locked && item.bindingStatus !== 'confirmed') { remaining.push(length); continue; }
      const key = item.targetStoryId && storyRef(report, item.targetStoryId);
      if (!key || item.targetIssueFileId !== report.fileId || !slots.delete(key)) conflicts++;
      else fixed++;
    }
    const sizes = [...slots.values()].map(t => t.story.characterCount).filter(n => n > 0).sort((a, b) => b - a);
    let cursor = 0;
    for (const length of remaining) {
      if (!length) continue;
      while (cursor < sizes.length && sizes[cursor] > length * 2) cursor++;
      if (cursor < sizes.length && sizes[cursor] >= length / 2) { similar++; cursor++; }
    }
    return { fileId: report.fileId, layoutSha256: report.sha256, pages: report.counts.pages,
      exceedsBudget: report.counts.pages > plan.targetPageBudget, conflicts, fixed,
      comparableStoryLengths: similar, unpaired: manuscripts.length - fixed - similar,
      sharedSignals: recurring.filter(([key]) => signals.has(key)).length,
      imageFrames: report.imageFrames.filter(f => f.isVisible && f.spreadType === 'document-spread').length,
      pageDistance: Math.abs(report.counts.pages - plan.targetPageBudget) };
  }).sort((a, b) => a.conflicts - b.conflicts || Number(a.exceedsBudget) - Number(b.exceedsBudget) ||
    a.unpaired - b.unpaired || b.sharedSignals - a.sharedSignals || a.pageDistance - b.pageDistance ||
    a.layoutSha256.localeCompare(b.layoutSha256));
  const snapshot = fingerprint([plan, manuscripts.map(a => a.sha256), references, input.view, ranking, recurring]);
  if ((input.offset || input.expectedSnapshot) && snapshot !== input.expectedSnapshot) throw new Error('RESTART_PAGINATION');
  const rows = input.view === 'ranking' ? ranking : recurring.map(([reference, value]) => ({ reference, ...value }));
  const end = input.offset + 10;
  return { snapshot, total: rows.length, items: rows.slice(input.offset, end), nextOffset: end < rows.length ? end : null,
    referenceCount: layouts.length, recurringSignals: recurring.length, articleCount: manuscripts.length,
    evidence: 'heuristic-unmeasured', editorialRolesChecked: false, orderChecked: false,
    nativeLayoutVerified: false, editorApprovalRequired: true };
}
