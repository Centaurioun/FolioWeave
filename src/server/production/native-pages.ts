import type { VersionedIssuePlan } from '../../../packages/contracts/src/index.ts';
import { z } from 'zod';
import { inspectFinalFixedPages, PagePolicy, planPages } from './pages.ts';

const index = z.number().int().nonnegative();
export const NativePageEvidence = z.object({
  pdfSha256: z.string().regex(/^[0-9a-f]{64}$/),
  pages: z.number().int().positive().max(10000),
  pageLabels: z.array(z.string().max(128).nullable()).max(10000).optional(),
  articles: z.array(z.object({
    position: z.number().int().positive(),
    firstComposedPageIndex: index.nullable(),
    lastComposedPageIndex: index.nullable(),
    occupiedPageIndices: z.array(index).max(10000).optional(),
    unmeasuredFrameCount: index,
  })).min(1).max(100),
  imagePageIndices: z.array(index).max(100),
});

type ProofEvidence = z.infer<typeof NativePageEvidence>;
type ProofArticle = ProofEvidence['articles'][number];
type Policy = z.infer<typeof PagePolicy>;
type PageSchedule = ReturnType<typeof planPages>;
type PlanArticle = VersionedIssuePlan['articles'][number];
type SectionConstraint = NonNullable<VersionedIssuePlan['sectionConstraints']>[number];

interface ArticleEvaluationContext {
  readonly proofPages: number;
  readonly actual: ReadonlyMap<number, ProofArticle>;
  readonly schedule: PageSchedule;
  readonly reserved: ReadonlySet<number>;
  readonly fixed: ReadonlyMap<number, number>;
  readonly labels: readonly (string | null)[] | undefined;
  readonly sectionConstraints: readonly SectionConstraint[] | undefined;
  readonly occupied: Map<string, Set<number>>;
}

function toPhysicalPage(value: number, pageCount: number): number {
  if (value >= pageCount) throw new Error('PAGE_OUTSIDE_PROOF');
  return value + 1;
}

function collectPageLabelIssues(
  labels: readonly (string | null)[] | undefined,
  pageCount: number,
): string[] {
  const issues: string[] = [];
  const known = labels?.filter((v): v is string => !!v?.trim()) ?? [];
  if (known.length !== pageCount) issues.push('PAGE_LABELS_INCOMPLETE');
  if (new Set(known).size !== known.length) issues.push('REPEATED_PAGE_LABELS');
  return issues;
}

function collectGlobalIssues(options: {
  readonly proof: ProofEvidence;
  readonly plan: VersionedIssuePlan;
  readonly reservationIssues: readonly string[];
  readonly schedule: PageSchedule;
  readonly labels: readonly (string | null)[] | undefined;
  readonly imageConflicts: readonly number[];
}): string[] {
  const { proof, plan, reservationIssues, schedule, labels, imageConflicts } = options;
  const issues = collectPageLabelIssues(labels, proof.pages);
  if (!schedule.complete) issues.push('INCOMPLETE_ESTIMATE');
  if (proof.pages > plan.targetPageBudget) issues.push('PAGE_BUDGET_EXCEEDED');
  issues.push(...reservationIssues);
  if (imageConflicts.length) issues.push('IMAGE_ON_RESERVED_PAGE');
  return issues;
}

function hasIncompleteMeasurement(
  start: number | null,
  end: number | null,
  pages: readonly number[] | undefined,
  unmeasuredFrameCount: number,
): boolean {
  if (start === null || end === null) return true;
  if (!pages || pages.length === 0) return true;
  return unmeasuredFrameCount > 0;
}

function isOutOfReadingOrder(
  start: number,
  end: number,
  previous: number,
  pages: readonly number[] | undefined,
): boolean {
  if (start < previous || end < start) return true;
  return pages ? pages.some((p, i) => i > 0 && p < pages[i - 1]!) : false;
}

function isPageInLockedOtherSection(
  section: SectionConstraint,
  articleSectionId: string | null | undefined,
  page: number,
): boolean {
  if (section.sectionId === articleSectionId) return false;
  if (!section.lockedStartPage || !section.fixedPageCount) return false;
  return page >= section.lockedStartPage && page < section.lockedStartPage + section.fixedPageCount;
}

function recordSectionOccupancy(
  occupied: Map<string, Set<number>>,
  sectionId: string | null | undefined,
  page: number,
): void {
  if (!sectionId) return;
  const set = occupied.get(sectionId) ?? new Set<number>();
  set.add(page);
  occupied.set(sectionId, set);
}

function inspectArticleSectionPages(options: {
  readonly pages: readonly number[] | undefined;
  readonly sectionConstraints: readonly SectionConstraint[] | undefined;
  readonly articleSectionId: string | null | undefined;
  readonly occupied: Map<string, Set<number>>;
}): boolean {
  const { pages, sectionConstraints, articleSectionId, occupied } = options;
  let usedLockedSection = false;
  for (const page of pages ?? []) {
    if (sectionConstraints?.some((s) => isPageInLockedOtherSection(s, articleSectionId, page))) {
      usedLockedSection = true;
    }
    recordSectionOccupancy(occupied, articleSectionId, page);
  }
  return usedLockedSection;
}

function isArticleShifted(
  estimate: PageSchedule['placements'][number] | undefined,
  start: number | null,
  end: number | null,
): boolean | null {
  if (!estimate) return null;
  if (!start || !end) return null;
  return estimate.start !== start || estimate.end !== end;
}

function resolveUntrustedLabel(
  page: number | null,
  labels: readonly (string | null)[] | undefined,
): string | null {
  if (!page || !labels) return null;
  return labels[page - 1] ?? null;
}

function collectReadingOrderFindings(options: {
  readonly start: number | null;
  readonly end: number | null;
  readonly previous: number;
  readonly pages: readonly number[] | undefined;
  readonly pinnedStart: number | undefined;
}): { readonly findings: string[]; readonly nextPrevious: number } {
  const { start, end, previous, pages, pinnedStart } = options;
  if (start === null || end === null) {
    return { findings: [], nextPrevious: previous };
  }
  const findings: string[] = [];
  if (isOutOfReadingOrder(start, end, previous, pages)) findings.push('CHECK_READING_ORDER');
  if (pinnedStart !== undefined && pinnedStart !== start) findings.push('PINNED_START_MOVED');
  if (pages?.length && (pages[0] !== start || pages[pages.length - 1] !== end ||
      pages.some(page => page < start || page > end))) findings.push('OCCUPANCY_RANGE_MISMATCH');
  return { findings, nextPrevious: Math.max(previous, start, end, ...(pages ?? [])) };
}

function resolveArticlePageBounds(measured: ProofArticle, proofPages: number) {
  const start = measured.firstComposedPageIndex === null
    ? null
    : toPhysicalPage(measured.firstComposedPageIndex, proofPages);
  const end = measured.lastComposedPageIndex === null
    ? null
    : toPhysicalPage(measured.lastComposedPageIndex, proofPages);
  const pages = measured.occupiedPageIndices?.map((v) => toPhysicalPage(v, proofPages));
  return { start, end, pages };
}

function evaluateMeasuredArticle(
  context: ArticleEvaluationContext,
  item: PlanArticle,
  previous: number,
) {
  const measured = context.actual.get(item.position);
  if (!measured) throw new Error('ARTICLE_NOT_MEASURED');
  const estimate = context.schedule.placements.find((p) => p.position === item.position);
  const { start, end, pages } = resolveArticlePageBounds(measured, context.proofPages);
  const findings: string[] = [];
  if (hasIncompleteMeasurement(start, end, pages, measured.unmeasuredFrameCount)) {
    findings.push('INCOMPLETE_MEASUREMENT');
  }
  const readingOrder = collectReadingOrderFindings({
    start,
    end,
    previous,
    pages,
    pinnedStart: context.fixed.get(item.position),
  });
  findings.push(...readingOrder.findings);
  const knownPages = [...new Set([...(pages ?? []), start, end].filter((page): page is number => page !== null))];
  const collisions = knownPages.filter((p) => context.reserved.has(p));
  if (collisions.length) findings.push('RESERVED_PAGE_USED');
  const usedLockedSection = inspectArticleSectionPages({
    pages:knownPages,
    sectionConstraints: context.sectionConstraints,
    articleSectionId: item.sectionId,
    occupied: context.occupied,
  });
  if (usedLockedSection) findings.push('FIXED_SECTION_USED');

  return {
    nextPrevious: readingOrder.nextPrevious,
    row: {
      kind: 'article',
      position: item.position,
      start,
      end,
      untrustedStartLabel: resolveUntrustedLabel(start, context.labels),
      untrustedEndLabel: resolveUntrustedLabel(end, context.labels),
      estimatedStart: estimate?.start,
      estimatedEnd: estimate?.end,
      shifted: isArticleShifted(estimate, start, end),
      firstReservedPages: collisions.slice(0, 8),
      reservedCount: collisions.length,
      findings,
    },
  };
}

function hasSectionParityMismatch(
  parity: SectionConstraint['startPageParity'],
  start: number | null,
): boolean {
  if (!start) return false;
  if (parity === 'recto') return start % 2 === 0;
  if (parity === 'verso') return start % 2 === 1;
  return false;
}

function hasSectionSpanMismatch(section: SectionConstraint, span: number): boolean {
  if (section.fixedPageCount && span !== section.fixedPageCount) return true;
  if (section.minPageBudget && span < section.minPageBudget) return true;
  if (section.maxPageBudget && span > section.maxPageBudget) return true;
  return false;
}

function evaluateMeasuredSection(
  section: SectionConstraint,
  sectionIndex: number,
  occupied: ReadonlyMap<string, Set<number>>,
) {
  const rows = [...(occupied.get(section.sectionId) ?? [])].sort((a, b) => a - b);
  const start = rows[0] ?? null;
  const end = rows.at(-1) ?? null;
  const span = start && end ? end - start + 1 : 0;
  const findings: string[] = [];
  if (!span) findings.push('SECTION_NOT_MEASURED');
  if (section.lockedStartPage && section.lockedStartPage !== start) findings.push('SECTION_START_MOVED');
  if (hasSectionParityMismatch(section.startPageParity, start)) findings.push('SECTION_PARITY');
  if (hasSectionSpanMismatch(section, span)) findings.push('SECTION_SPAN');
  return { kind: 'section', sectionIndex, start, end, findings };
}

export function measuredPagePlan(plan: VersionedIssuePlan, policy: Policy, data: unknown) {
  const proof = NativePageEvidence.parse(data);
  const actual = new Map(proof.articles.map((a) => [a.position, a]));
  if (actual.size !== proof.articles.length || actual.size !== plan.articles.length) {
    throw new Error('ARTICLE_COUNT_CHANGED');
  }
  const schedule = planPages(plan, policy);
  const targets = inspectFinalFixedPages(policy, proof.pages);
  const reserved = new Set(targets.reservedPages);
  const fixed = new Map(policy.fixedStarts.map((p) => [p.position, p.page]));
  const occupied = new Map<string, Set<number>>();
  const labels = proof.pageLabels?.length === proof.pages ? proof.pageLabels : undefined;
  const imageConflicts = proof.imagePageIndices
    .map((v) => toPhysicalPage(v, proof.pages))
    .filter((page) => reserved.has(page));
  const issues = collectGlobalIssues({ proof, plan, reservationIssues: targets.issues, schedule, labels, imageConflicts });
  const { shiftedFixedPages } = targets;

  const context: ArticleEvaluationContext = {
    proofPages: proof.pages,
    actual,
    schedule,
    reserved,
    fixed,
    labels,
    sectionConstraints: plan.sectionConstraints,
    occupied,
  };
  let previous = 0;
  const articles = [...plan.articles]
    .sort((a, b) => a.position - b.position)
    .map((item) => {
      const evaluated = evaluateMeasuredArticle(context, item, previous);
      previous = evaluated.nextPrevious;
      return evaluated.row;
    });
  const sections = (plan.sectionConstraints ?? []).map((section, i) =>
    evaluateMeasuredSection(section, i, occupied),
  );
  const rows = [...articles, ...sections];
  return {
    rows,
    summary: {
      pdfSha256: proof.pdfSha256,
      physicalPages: proof.pages,
      budget: plan.targetPageBudget,
      pageNumbers: 'one-based-physical',
      printedFoliosVerified: false,
      issues,
      ...(shiftedFixedPages.length && !targets.issues.length ? { shiftedFixedPages } : {}),
      conflictingImagePages: imageConflicts,
      articlesShifted: articles.filter((a) => a.shifted).length,
      rowsNeedingReview: rows.filter((r) => r.findings.length).length,
      evidence: 'native-composition',
      visualApprovalRequired: true,
      printReady: false,
    },
  };
}
