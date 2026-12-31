import {
  SCHEMA_VERSION,
  VersionedIssuePlanSchema,
  WholeIssuePlanningResultSchema,
  type IssueSectionConstraint,
  type LockedArticleConstraint,
  type PlannedArticlePlacement,
  type PlannedSectionSummary,
  type VersionedIssuePlan,
  type WholeIssuePlanningResult,
} from '@folioweave/contracts';
import { validateAndOptimizeIssueBudget } from '@folioweave/issue-planner';

export interface SavedPlanScheduleProjectionOptions {
  readonly knownArticleIds?: ReadonlySet<string>;
  readonly knownArchetypeIds?: ReadonlySet<string>;
  readonly lockedArticles?: readonly LockedArticleConstraint[];
}

export class SavedPlanProjectionError extends Error {
  readonly code:
    | 'SAVED_PLAN_EMPTY'
    | 'SAVED_PLAN_DUPLICATE_ARTICLE'
    | 'SAVED_PLAN_NON_CONTIGUOUS_POSITION'
    | 'SAVED_PLAN_INVALID_PAGE_RANGE'
    | 'SAVED_PLAN_SECTION_MISMATCH';

  constructor(
    code:
      | 'SAVED_PLAN_EMPTY'
      | 'SAVED_PLAN_DUPLICATE_ARTICLE'
      | 'SAVED_PLAN_NON_CONTIGUOUS_POSITION'
      | 'SAVED_PLAN_INVALID_PAGE_RANGE'
      | 'SAVED_PLAN_SECTION_MISMATCH',
    message: string,
  ) {
    super(message);
    this.name = 'SavedPlanProjectionError';
    this.code = code;
  }
}

type PlanArticle = VersionedIssuePlan['articles'][number];

function assertOrderedPlanArticles(articles: readonly PlanArticle[]): PlanArticle[] {
  if (articles.length === 0) {
    throw new SavedPlanProjectionError('SAVED_PLAN_EMPTY', 'Saved issue plan has no articles to project.');
  }
  const ordered = [...articles].sort((a, b) => a.position - b.position);
  const seenIds = new Set<string>();
  for (let i = 0; i < ordered.length; i += 1) {
    const item = ordered[i]!;
    if (seenIds.has(item.articleId)) {
      throw new SavedPlanProjectionError('SAVED_PLAN_DUPLICATE_ARTICLE', `Duplicate article ${item.articleId} in saved plan.`);
    }
    seenIds.add(item.articleId);
    if (item.position !== i + 1) {
      throw new SavedPlanProjectionError(
        'SAVED_PLAN_NON_CONTIGUOUS_POSITION',
        `Saved plan article ${item.articleId} has non-contiguous position ${item.position} (expected ${i + 1}).`,
      );
    }
    if (item.estimatedPages.min > item.estimatedPages.max) {
      throw new SavedPlanProjectionError(
        'SAVED_PLAN_INVALID_PAGE_RANGE',
        `Saved plan article ${item.articleId} has reversed page estimate (${item.estimatedPages.min} > ${item.estimatedPages.max}).`,
      );
    }
  }
  return ordered;
}

function buildSectionConstraintLookup(plan: VersionedIssuePlan): Map<string, IssueSectionConstraint> {
  const byId = new Map<string, IssueSectionConstraint>();
  for (const constraint of plan.sectionConstraints ?? []) {
    if (byId.has(constraint.sectionId)) {
      throw new SavedPlanProjectionError(
        'SAVED_PLAN_SECTION_MISMATCH',
        `Duplicate section constraint ${constraint.sectionId}.`,
      );
    }
    byId.set(constraint.sectionId, constraint);
  }
  return byId;
}

interface SectionGroup {
  readonly sectionId: string;
  readonly sectionLabel: string;
  readonly sectionRole: PlannedSectionSummary['sectionRole'];
  readonly orderIndex: number;
  readonly constraint: IssueSectionConstraint | undefined;
  readonly articles: PlanArticle[];
}

function collectContiguousMembers(
  ordered: readonly PlanArticle[],
  startIdx: number,
  first: PlanArticle,
): PlanArticle[] {
  const members: PlanArticle[] = [];
  for (let idx = startIdx; idx < ordered.length; idx += 1) {
    const candidate = ordered[idx]!;
    const sameGroup = first.sectionId
      ? candidate.sectionId === first.sectionId
      : !candidate.sectionId && candidate.sectionLabel === first.sectionLabel;
    if (!sameGroup) break;
    members.push(candidate);
  }
  return members;
}

function validateSectionEntry(
  first: PlanArticle,
  sectionId: string,
  constraintsById: ReadonlyMap<string, IssueSectionConstraint>,
  seenSectionIds: ReadonlySet<string>,
): void {
  if (first.sectionId && constraintsById.size > 0 && !constraintsById.has(first.sectionId)) {
    throw new SavedPlanProjectionError(
      'SAVED_PLAN_SECTION_MISMATCH',
      `Article ${first.articleId} references unknown section ${first.sectionId}.`,
    );
  }
  if (seenSectionIds.has(sectionId)) {
    throw new SavedPlanProjectionError(
      'SAVED_PLAN_SECTION_MISMATCH',
      `Section ${sectionId} appears discontiguously in saved plan article order.`,
    );
  }
}

function groupArticlesBySection(
  ordered: readonly PlanArticle[],
  constraintsById: ReadonlyMap<string, IssueSectionConstraint>,
): SectionGroup[] {
  const groups: SectionGroup[] = [];
  const seenSectionIds = new Set<string>();
  let orderCounter = 0;

  for (let idx = 0; idx < ordered.length; ) {
    const first = ordered[idx]!;
    const sectionId = first.sectionId ?? `custom-section-${orderCounter + 1}`;
    validateSectionEntry(first, sectionId, constraintsById, seenSectionIds);
    seenSectionIds.add(sectionId);
    const constraint = first.sectionId ? constraintsById.get(first.sectionId) : undefined;
    const members = collectContiguousMembers(ordered, idx, first);
    groups.push({
      sectionId,
      sectionLabel: constraint?.sectionLabel ?? first.sectionLabel,
      sectionRole: constraint?.sectionRole ?? 'essay',
      orderIndex: constraint?.orderIndex ?? orderCounter,
      constraint,
      articles: members,
    });
    idx += members.length;
    orderCounter += 1;
  }

  for (const id of constraintsById.keys()) {
    if (!seenSectionIds.has(id)) {
      throw new SavedPlanProjectionError(
        'SAVED_PLAN_SECTION_MISMATCH',
        `Persisted section constraint ${id} has no assigned articles.`,
      );
    }
  }
  return groups;
}

function alignToParity(page: number, parity: 'recto' | 'verso' | 'any'): number {
  if (parity === 'recto' && page % 2 === 0) return page + 1;
  if (parity === 'verso' && page % 2 === 1) return page + 1;
  return page;
}

function resolveGroupStartPages(
  cursorMin: number,
  cursorMax: number,
  constraint: IssueSectionConstraint | undefined,
): { startMin: number; startMax: number; paddingMin: number } {
  const targetStart = constraint?.lockedStartPage;
  const baseMin = targetStart !== undefined ? Math.max(cursorMin, targetStart) : cursorMin;
  const baseMax = targetStart !== undefined ? Math.max(cursorMax, targetStart) : cursorMax;
  const parity = constraint?.startPageParity ?? 'any';
  const startMin = alignToParity(baseMin, parity);
  const startMax = alignToParity(baseMax, parity);
  return { startMin, startMax, paddingMin: Math.max(0, startMin - cursorMin) };
}

function projectGroupPlacementsAndSummary(
  group: SectionGroup,
  cursor: { min: number; max: number },
): {
  placements: PlannedArticlePlacement[];
  summary: PlannedSectionSummary;
  nextMin: number;
  nextMax: number;
} {
  const { startMin, startMax, paddingMin } = resolveGroupStartPages(cursor.min, cursor.max, group.constraint);
  const placements: PlannedArticlePlacement[] = [];
  let pageMin = startMin;
  let pageMax = startMax;

  for (let i = 0; i < group.articles.length; i += 1) {
    const item = group.articles[i]!;
    const endMin = pageMin + item.estimatedPages.min - 1;
    const endMax = pageMax + item.estimatedPages.max - 1;
    placements.push({
      articleId: item.articleId,
      position: item.position,
      sectionId: group.sectionId,
      sectionLabel: group.sectionLabel,
      sectionRole: group.sectionRole,
      archetypeCandidates: [...item.archetypeCandidates],
      estimatedPages: item.estimatedPages,
      startPageMin: pageMin,
      endPageMin: endMin,
      startPageMax: pageMax,
      endPageMax: endMax,
      parityPaddingBeforeMin: i === 0 ? paddingMin : 0,
      bindingStatus: item.bindingStatus,
      locked: item.locked,
      reviewRequired: item.reviewRequired,
      noMatchDiagnostics: [],
      provenanceVerified: false,
      pageFitRecord: {
        schemaVersion: SCHEMA_VERSION,
        articleId: item.articleId,
        archetypeId: item.archetypeCandidates[0] ?? 'unassigned-archetype',
        estimatedPages: item.estimatedPages,
        evidenceClassification: 'heuristic-unmeasured',
        oversetRisk: 'unknown-unmeasured',
        wordCount: 0,
        imageCount: 0,
        tableCount: 0,
        footnoteCount: 0,
        rationale: item.estimatedPages.rationale ?? 'Projected deterministically from saved customized issue plan.',
        nativeLayoutVerified: false,
        warnings: [],
      },
    });
    pageMin = endMin + 1;
    pageMax = endMax + 1;
  }

  const minSum = group.articles.reduce((sum, a) => sum + a.estimatedPages.min, 0);
  const maxSum = group.articles.reduce((sum, a) => sum + a.estimatedPages.max, 0);
  const effectiveMin = Math.max(minSum, group.constraint?.fixedPageCount ?? 0);
  const effectiveMax = Math.max(maxSum, group.constraint?.fixedPageCount ?? 0);
  const endMin = startMin + effectiveMin - 1;
  const endMax = Math.max(placements.at(-1)!.endPageMax, startMax + effectiveMax - 1);

  const summary: PlannedSectionSummary = {
    sectionId: group.sectionId,
    sectionLabel: group.sectionLabel,
    sectionRole: group.sectionRole,
    orderIndex: group.orderIndex,
    locked: Boolean(group.constraint?.locked),
    ...(group.constraint?.lockedStartPage !== undefined ? { lockedStartPage: group.constraint.lockedStartPage } : {}),
    startPageParity: group.constraint?.startPageParity ?? 'any',
    ...(group.constraint?.fixedPageCount !== undefined ? { fixedPageCount: group.constraint.fixedPageCount } : {}),
    ...(group.constraint?.minPageBudget !== undefined ? { minPageBudget: group.constraint.minPageBudget } : {}),
    ...(group.constraint?.maxPageBudget !== undefined ? { maxPageBudget: group.constraint.maxPageBudget } : {}),
    articleIds: group.articles.map((a) => a.articleId),
    estimatedMinPages: effectiveMin,
    estimatedMaxPages: effectiveMax,
    startPageMin: startMin,
    endPageMin: endMin,
    startPageMax: startMax,
    endPageMax: endMax,
    parityPaddingPages: paddingMin,
  };

  return { placements, summary, nextMin: endMin + 1, nextMax: endMax + 1 };
}

/**
 * Projects a deterministic `WholeIssuePlanningResult` directly from a saved,
 * editor-customized `VersionedIssuePlan` (#371/#378 pattern). Unlike `planWholeIssue`,
 * this preserves custom article order, section labels, and selected archetypes
 * instead of failing with `whole-issue-schedule-mismatch`.
 */
export function projectSavedPlanSchedule(
  rawPlan: VersionedIssuePlan,
  options: SavedPlanScheduleProjectionOptions = {},
): WholeIssuePlanningResult {
  const plan = VersionedIssuePlanSchema.parse(rawPlan);
  const ordered = assertOrderedPlanArticles(plan.articles);
  const constraintsById = buildSectionConstraintLookup(plan);
  const groups = groupArticlesBySection(ordered, constraintsById);

  const placements: PlannedArticlePlacement[] = [];
  const sections: PlannedSectionSummary[] = [];
  let cursorMin = 1;
  let cursorMax = 1;

  for (const group of groups) {
    const projected = projectGroupPlacementsAndSummary(group, { min: cursorMin, max: cursorMax });
    placements.push(...projected.placements);
    sections.push(projected.summary);
    cursorMin = projected.nextMin;
    cursorMax = projected.nextMax;
  }

  const lockedArticles: LockedArticleConstraint[] = [
    ...ordered
      .filter((item) => item.locked)
      .map((item) => ({
        articleId: item.articleId,
        lockedPosition: item.position,
        lockedSectionLabel: item.sectionLabel,
        ...(item.targetIssueFileId ? { targetIssueFileId: item.targetIssueFileId } : {}),
        ...(item.targetStoryId ? { targetStoryId: item.targetStoryId } : {}),
      })),
    ...(options.lockedArticles ?? []),
  ];

  const budgetReport = validateAndOptimizeIssueBudget({
    plan,
    placements,
    sectionConstraints: plan.sectionConstraints,
    sectionConstraintsUseStableIds: Boolean(plan.sectionConstraints?.length),
    lockedArticles,
    knownArticleIds: options.knownArticleIds ?? new Set(ordered.map((item) => item.articleId)),
    requireAllKnownArticles: false,
    knownArchetypeIds: options.knownArchetypeIds,
    expectedVersion: plan.version,
    humanApprovalGranted: plan.status === 'approved',
  });

  return WholeIssuePlanningResultSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    plan,
    placements,
    sections,
    classifications: [],
    budgetReport,
    candidatePlans: budgetReport.alternativePlans,
    humanApprovalRequired: true,
    nativeLayoutVerified: false,
  });
}
