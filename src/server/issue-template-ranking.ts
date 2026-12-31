import { recurringOpenings } from './recurring-openings.ts';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { LayoutSelection, ProposalHash, ProposalId } from '../../packages/contracts/src/agent-proposals.ts';
import { normalizeStyleName } from '../../packages/contracts/src/style-normalization.ts';
import type { IdmlInspectionReport } from '../../packages/contracts/src/r14/idml-inspection.ts';
import type { UploadedFileRecord } from '../../packages/contracts/src/r14/project-files-and-ai.ts';
import type { VersionedIssuePlan } from '../../packages/contracts/src/r14/issue-plan.ts';
import { eligibleStories, sourceForPlan, storyRef } from './agent-layout.ts';
import { fingerprint } from './agent-proposal-store.ts';
import type { ProjectRepository } from './repository.ts';

export const TemplateComparison = LayoutSelection.pick({ projectId: true, planId: true, expectedVersion: true }).extend({
  references: z.array(z.object({ fileId: ProposalId, sourceSha256: ProposalHash }).strict()).min(2).max(6),
  view: z.enum(['ranking', 'rules', 'openings']).default('ranking'),
  offset: z.number().int().nonnegative().max(100000).default(0),
  expectedSnapshot: ProposalHash.optional(),
});

type TemplateComparisonInput = z.infer<typeof TemplateComparison>;
type DesignSignalRule = { kind: string; untrustedLabel: string; occurrences: number };
type AddSignalFn = (kind: string, name: string, metric: unknown) => void;
type BoundsLike = { left: number; top: number; right: number; bottom: number };

function hasPositiveBounds(bounds: BoundsLike | null | undefined): bounds is BoundsLike {
  return Boolean(bounds && bounds.right > bounds.left && bounds.bottom > bounds.top);
}

function collectActiveStyleSignals(report: IdmlInspectionReport, add: AddSignalFn): void {
  const activeStyles = new Set(
    report.stories
      .filter((s) => s.storyContext === 'document-active' && s.isActive)
      .flatMap((s) => [...s.appliedParagraphStyles, ...s.appliedCharacterStyles]),
  );
  for (const s of report.styles) {
    if (!activeStyles.has(s.styleId) && !activeStyles.has(s.name)) continue;
    add(`${s.kind}-style`, normalizeStyleName(s.name), [s.fontFamily, s.pointSize, s.leading, s.basedOn]);
  }
}

function collectDocumentPageSizeSignals(report: IdmlInspectionReport, add: AddSignalFn): void {
  const pages = report.spreads
    .filter((spread) => spread.spreadType === 'document-spread')
    .flatMap((spread) => spread.pages);
  for (const page of pages) {
    const b = page.rawBounds ?? page.geometricBounds;
    if (!hasPositiveBounds(b)) continue;
    add('page-size', `${(b.right - b.left).toFixed(2)} × ${(b.bottom - b.top).toFixed(2)} pt`, null);
  }
}

function isExactVisibleDocumentTextFrame(frame: IdmlInspectionReport['textFrames'][number]): boolean {
  if (!frame.isVisible || !frame.parentStoryResolved) return false;
  return frame.spreadType === 'document-spread' && frame.resolutionConfidence === 'exact';
}

function collectTextFrameSignals(report: IdmlInspectionReport, add: AddSignalFn): void {
  for (const frame of report.textFrames) {
    if (!isExactVisibleDocumentTextFrame(frame)) continue;
    const b = frame.worldBounds;
    if (!hasPositiveBounds(b)) continue;
    add(
      'text-frame',
      `${Math.round(b.right - b.left)} × ${Math.round(b.bottom - b.top)} pt · ${frame.columnCount ?? '?'} columns`,
      null,
    );
  }
}

export function designSignals(report: IdmlInspectionReport) {
  const rules = new Map<string, DesignSignalRule>();
  const add: AddSignalFn = (kind, name, metric) => {
    const key = fingerprint([kind, name, metric]);
    const existing = rules.get(key);
    if (existing) existing.occurrences++;
    else rules.set(key, { kind, untrustedLabel: name.slice(0, 100), occurrences: 1 });
  };
  collectActiveStyleSignals(report, add);
  collectDocumentPageSizeSignals(report, add);
  collectTextFrameSignals(report, add);
  return rules;
}

function assertValidComparisonPlan(
  plan: VersionedIssuePlan | undefined,
  input: TemplateComparisonInput,
): asserts plan is VersionedIssuePlan {
  if (!plan || plan.isSampleData) throw new Error('INVALID_TEMPLATE_COMPARISON');
  if (plan.version !== input.expectedVersion || plan.projectId !== input.projectId) {
    throw new Error('INVALID_TEMPLATE_COMPARISON');
  }
  if (plan.articles.length === 0 || plan.articles.length > 100) {
    throw new Error('INVALID_TEMPLATE_COMPARISON');
  }
  const uniqueRefs = new Set(input.references.map((r) => r.sourceSha256)).size === input.references.length;
  if (!uniqueRefs) throw new Error('INVALID_TEMPLATE_COMPARISON');
}

function isValidReferenceIdmlFile(
  file: UploadedFileRecord | undefined,
  projectId: string,
  sourceSha256: string,
  byteLength: number,
): file is UploadedFileRecord {
  if (!file || file.projectId !== projectId) return false;
  if (file.kind !== 'idml' || file.isSampleData) return false;
  if (file.status !== 'parsed') return false;
  return file.sha256 === sourceSha256 && file.sizeBytes === byteLength;
}

function isValidReferenceIdmlReport(
  report: IdmlInspectionReport | undefined,
  fileId: string,
  sourceSha256: string,
): report is IdmlInspectionReport {
  if (!report || report.fileId !== fileId) return false;
  if (report.status !== 'parsed' || report.isSampleData) return false;
  return report.sha256 === sourceSha256;
}

function loadVerifiedReferenceLayout(
  repo: ProjectRepository,
  projectId: string,
  ref: TemplateComparisonInput['references'][number],
) {
  const file = repo.getFile(ref.fileId);
  const report = repo.getIdmlReport(ref.fileId);
  const bytes = repo.getFileBuffer(ref.fileId);
  if (bytes === undefined || !isValidReferenceIdmlFile(file, projectId, ref.sourceSha256, bytes.length)) {
    throw new Error('REFERENCE_UNAVAILABLE');
  }
  if (!isValidReferenceIdmlReport(report, file.fileId, ref.sourceSha256)) {
    throw new Error('REFERENCE_UNAVAILABLE');
  }
  if (createHash('sha256').update(bytes).digest('hex') !== ref.sourceSha256) {
    throw new Error('REFERENCE_UNAVAILABLE');
  }
  return { report, signals: designSignals(report) };
}

function assertPaginationSnapshot(snapshot: string, input: TemplateComparisonInput): void {
  const requiresSnapshot = input.offset > 0 || Boolean(input.expectedSnapshot);
  if (requiresSnapshot && snapshot !== input.expectedSnapshot) {
    throw new Error('RESTART_PAGINATION');
  }
}

function buildOpeningsViewResponse(
  plan: VersionedIssuePlan,
  layouts: ReadonlyArray<{ report: IdmlInspectionReport }>,
  input: TemplateComparisonInput,
) {
  const openings = recurringOpenings(layouts.map((l) => l.report));
  const snapshot = fingerprint([plan, input.references, input.view, openings]);
  assertPaginationSnapshot(snapshot, input);
  const end = input.offset + 5;
  return {
    snapshot,
    total: openings.length,
    items: openings.slice(input.offset, end),
    nextOffset: end < openings.length ? end : null,
    referenceCount: layouts.length,
    coordinates: 'percent-left-top-right-bottom',
    evidence: 'approximate-structural-idml',
    pageImagesAssignedToStory: false,
    nativeLayoutVerified: false,
    editorApprovalRequired: true,
  };
}

function collectRecurringSignals(layouts: ReadonlyArray<{ signals: Map<string, DesignSignalRule> }>) {
  const shared = new Map<string, { kind: string; untrustedLabel: string; sources: number[]; occurrences: number }>();
  layouts.forEach(({ signals }, index) => {
    for (const [key, signal] of signals) {
      const group = shared.get(key) ?? { ...signal, sources: [], occurrences: 0 };
      group.sources.push(index + 1);
      group.occurrences += signal.occurrences;
      shared.set(key, group);
    }
  });
  return [...shared]
    .filter(([, v]) => v.sources.length > layouts.length / 2)
    .sort(([a, x], [b, y]) => y.sources.length - x.sources.length || a.localeCompare(b));
}

export function countComparableStoryLengths(remaining: readonly number[], sizes: readonly number[]): number {
  let similar = 0;
  let cursor = 0;
  for (const length of remaining) {
    if (!length) continue;
    while (cursor < sizes.length && sizes[cursor]! > length * 2) cursor++;
    if (cursor < sizes.length && sizes[cursor]! >= length / 2) {
      similar++;
      cursor++;
    }
  }
  return similar;
}

interface ManuscriptMetric {
  item: VersionedIssuePlan['articles'][number];
  sha256: string;
  length: number;
}

function isPinnedManuscript(item: ManuscriptMetric['item'], plan: VersionedIssuePlan): boolean {
  if (item.locked || item.bindingStatus === 'confirmed') return true;
  return Boolean(plan.sectionConstraints?.some((s) => s.sectionId === item.sectionId && s.locked));
}

function consumePinnedManuscriptSlot(
  item: ManuscriptMetric['item'],
  report: IdmlInspectionReport,
  slots: ReturnType<typeof eligibleStories>,
): boolean {
  if (!item.targetStoryId || item.targetIssueFileId !== report.fileId) return false;
  return slots.delete(storyRef(report, item.targetStoryId));
}

function partitionManuscriptSlots(
  manuscripts: readonly ManuscriptMetric[],
  plan: VersionedIssuePlan,
  report: IdmlInspectionReport,
  slots: ReturnType<typeof eligibleStories>,
) {
  let conflicts = 0;
  let fixed = 0;
  const remaining: number[] = [];
  for (const { item, length } of manuscripts) {
    if (!isPinnedManuscript(item, plan)) {
      remaining.push(length);
      continue;
    }
    if (consumePinnedManuscriptSlot(item, report, slots)) fixed++;
    else conflicts++;
  }
  return { conflicts, fixed, remaining };
}

function scoreTemplateLayout(
  layout: { report: IdmlInspectionReport; signals: Map<string, DesignSignalRule> },
  plan: VersionedIssuePlan,
  manuscripts: readonly ManuscriptMetric[],
  recurring: ReadonlyArray<[string, unknown]>,
) {
  const { report, signals } = layout;
  const slots = eligibleStories(report);
  const { conflicts, fixed, remaining } = partitionManuscriptSlots(manuscripts, plan, report, slots);
  const sizes = [...slots.values()]
    .map((t) => t.story.characterCount)
    .filter((n) => n > 0)
    .sort((a, b) => b - a);
  const similar = countComparableStoryLengths(remaining, sizes);
  const unpaired = manuscripts.length - fixed - similar;
  const sharedSignals = recurring.filter(([key]) => signals.has(key)).length;
  const pageDistance = Math.abs(report.counts.pages - plan.targetPageBudget);
  const exceedsBudget = report.counts.pages > plan.targetPageBudget;
  return {
    fileId: report.fileId,
    layoutSha256: report.sha256,
    pages: report.counts.pages,
    exceedsBudget,
    conflicts,
    fixed,
    comparableStoryLengths: similar,
    unpaired,
    sharedSignals,
    imageFrames: report.imageFrames.filter((f) => f.isVisible && f.spreadType === 'document-spread').length,
    pageDistance,
    selectionExplanation: `conflicts=${conflicts}, exceedsBudget=${exceedsBudget}, unpaired=${unpaired}, sharedSignals=${sharedSignals}, pageDistance=${pageDistance}`,
  };
}

type RankedLayoutScore = ReturnType<typeof scoreTemplateLayout>;

function compareRankedLayouts(a: RankedLayoutScore, b: RankedLayoutScore): number {
  return (
    a.conflicts - b.conflicts ||
    Number(a.exceedsBudget) - Number(b.exceedsBudget) ||
    a.unpaired - b.unpaired ||
    b.sharedSignals - a.sharedSignals ||
    a.pageDistance - b.pageDistance ||
    a.layoutSha256.localeCompare(b.layoutSha256)
  );
}

export function rankIssueTemplates(repo: ProjectRepository, input: TemplateComparisonInput) {
  const { projectId, planId, references } = input;
  const plan = repo.getIssuePlan(planId);
  assertValidComparisonPlan(plan, input);

  const manuscripts: ManuscriptMetric[] = plan.articles
    .map((item) => {
      const { file, article } = sourceForPlan(repo, projectId, item.articleId);
      return { item, sha256: file.sha256, length: article.segments.reduce((n, s) => n + s.text.length, 0) };
    })
    .sort((a, b) => b.length - a.length || a.item.position - b.item.position);

  const layouts = references.map((ref) => loadVerifiedReferenceLayout(repo, projectId, ref));
  if (input.view === 'openings') {
    return buildOpeningsViewResponse(plan, layouts, input);
  }

  const recurring = collectRecurringSignals(layouts);
  const ranking = layouts
    .map((layout) => scoreTemplateLayout(layout, plan, manuscripts, recurring))
    .sort(compareRankedLayouts);

  const snapshot = fingerprint([plan, manuscripts.map((a) => a.sha256), references, input.view, ranking, recurring]);
  assertPaginationSnapshot(snapshot, input);
  const rows = input.view === 'ranking' ? ranking : recurring.map(([reference, value]) => ({ reference, ...value }));
  const end = input.offset + 10;
  return {
    snapshot,
    total: rows.length,
    items: rows.slice(input.offset, end),
    nextOffset: end < rows.length ? end : null,
    referenceCount: layouts.length,
    recurringSignals: recurring.length,
    articleCount: manuscripts.length,
    evidence: 'heuristic-unmeasured',
    editorialRolesChecked: false,
    orderChecked: false,
    nativeLayoutVerified: false,
    editorApprovalRequired: true,
  };
}
