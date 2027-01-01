import type {
  IssueSectionConstraint,
  VersionedIssuePlan,
  WholeIssuePlanningResult,
} from '../../contracts/src/issue-plan.ts';

type PlanArticle = VersionedIssuePlan['articles'][number];
type Placement = WholeIssuePlanningResult['placements'][number];
type SectionSummary = WholeIssuePlanningResult['sections'][number];

function indexPlannedArticles(
  plan: VersionedIssuePlan,
  issues: string[],
): Map<string, PlanArticle> {
  const plannedById = new Map<string, PlanArticle>();
  for (const planned of plan.articles) {
    if (plannedById.has(planned.articleId)) {
      issues.push(`Issue plan repeats article ${planned.articleId}.`);
    }
    plannedById.set(planned.articleId, planned);
  }
  return plannedById;
}

function isPlacementIntervalValid(placement: Placement): boolean {
  const minSpan = placement.endPageMin - placement.startPageMin + 1 === placement.estimatedPages.min;
  const maxSpan = placement.endPageMax - placement.startPageMax + 1 === placement.estimatedPages.max;
  return minSpan && maxSpan && placement.startPageMax >= placement.startPageMin && placement.endPageMax >= placement.endPageMin;
}

function isPlacementSectionValid(placement: Placement, planned: PlanArticle, plan: VersionedIssuePlan): boolean {
  const allowLegacy = Boolean(plan.sectionConstraints?.length && planned.sectionId === undefined);
  if (placement.sectionLabel !== planned.sectionLabel && !allowLegacy) return false;
  return planned.sectionId === undefined || placement.sectionId === planned.sectionId;
}

function candidatesEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((val, i) => val === b[i]);
}

function checkPlacementAgainstPlan(
  placement: Placement,
  planned: PlanArticle,
  plan: VersionedIssuePlan,
  issues: string[],
): void {
  if (placement.position !== planned.position) {
    issues.push(`Placement order for ${placement.articleId} differs from the current issue plan.`);
  }
  if (!isPlacementSectionValid(placement, planned, plan)) {
    issues.push(`Section assignment or identity for ${placement.articleId} differs from the current issue plan.`);
  }
  if (placement.locked !== planned.locked) {
    issues.push(`Lock state for ${placement.articleId} differs from the current issue plan.`);
  }
  if (!candidatesEqual(placement.archetypeCandidates, planned.archetypeCandidates)) {
    issues.push(`Archetype candidates for ${placement.articleId} differ from the current issue plan.`);
  }
  const rangeKey = (v: { min: number; max: number; source: string }) => `${v.min}:${v.max}:${v.source}`;
  if (rangeKey(placement.estimatedPages) !== rangeKey(planned.estimatedPages)) {
    issues.push(`Scheduled heuristic page range for ${placement.articleId} differs between plan and placement.`);
  }
  if (!isPlacementIntervalValid(placement)) {
    issues.push(`Scheduled page intervals for ${placement.articleId} disagree with its heuristic range.`);
  }
}

function hasContiguousPlacements(placements: readonly Placement[]): boolean {
  for (let i = 1; i < placements.length; i += 1) {
    const prev = placements[i - 1]!;
    const curr = placements[i]!;
    if (curr.startPageMin <= prev.endPageMin || curr.startPageMax <= prev.endPageMax) return false;
  }
  return true;
}

function registerPlacementEntry(params: {
  placement: Placement;
  plan: VersionedIssuePlan;
  plannedById: ReadonlyMap<string, PlanArticle>;
  placementById: Map<string, Placement>;
  groups: Map<string, Placement[]>;
  issues: string[];
}): void {
  const { placement, plan, plannedById, placementById, groups, issues } = params;
  if (placementById.has(placement.articleId)) issues.push(`Schedule repeats placement for ${placement.articleId}.`);
  placementById.set(placement.articleId, placement);

  const planned = plannedById.get(placement.articleId);
  if (!planned) {
    issues.push(`Schedule placement ${placement.articleId} is absent from the current issue plan.`);
    return;
  }
  checkPlacementAgainstPlan(placement, planned, plan, issues);
  const bucket = groups.get(placement.sectionId) ?? [];
  bucket.push(placement);
  groups.set(placement.sectionId, bucket);
}

function collectPlacementGroups(
  plan: VersionedIssuePlan,
  result: WholeIssuePlanningResult,
  plannedById: ReadonlyMap<string, PlanArticle>,
  issues: string[],
): Map<string, Placement[]> {
  const placementById = new Map<string, Placement>();
  const groups = new Map<string, Placement[]>();

  for (const placement of result.placements) {
    registerPlacementEntry({ placement, plan, plannedById, placementById, groups, issues });
  }
  for (const planned of plan.articles) {
    if (!placementById.has(planned.articleId)) {
      issues.push(`Current issue-plan article ${planned.articleId} has no scheduled placement.`);
    }
  }
  if (result.placements.length !== plan.articles.length) {
    issues.push('Schedule placement count differs from the current issue plan.');
  }
  if (!hasContiguousPlacements(result.placements)) {
    issues.push('Schedule page intervals overlap or reverse between placements.');
  }
  return groups;
}

function isWithinBudgetLimits(section: SectionSummary): boolean {
  const minOk = section.minPageBudget === undefined || section.estimatedMinPages >= section.minPageBudget;
  const maxOk = section.maxPageBudget === undefined || section.estimatedMaxPages <= section.maxPageBudget;
  const rangeOk =
    section.minPageBudget === undefined ||
    section.maxPageBudget === undefined ||
    section.minPageBudget <= section.maxPageBudget;
  return minOk && maxOk && rangeOk;
}

function isStartPageAndParityValid(section: SectionSummary, first: Placement): boolean {
  if (section.lockedStartPage !== undefined && section.lockedStartPage !== first.startPageMin) return false;
  if (section.startPageParity === 'recto') return first.startPageMin % 2 === 1;
  if (section.startPageParity === 'verso') return first.startPageMin % 2 === 0;
  return true;
}

function hasValidSectionBudgetAndStart(section: SectionSummary, first: Placement): boolean {
  return isWithinBudgetLimits(section) && isStartPageAndParityValid(section, first);
}

function isGroupPageSummaryAligned(
  section: SectionSummary,
  first: Placement,
  last: Placement,
  placements: readonly Placement[],
): boolean {
  const minPages = placements.reduce((sum, p) => sum + p.estimatedPages.min, 0);
  const maxPages = placements.reduce((sum, p) => sum + p.estimatedPages.max, 0);
  const effectiveMin = Math.max(minPages, section.fixedPageCount ?? 0);
  const effectiveMax = Math.max(maxPages, section.fixedPageCount ?? 0);
  const totalParity = placements.reduce((sum, p) => sum + p.parityPaddingBeforeMin, 0);
  const spanOk = section.startPageMin === first.startPageMin && section.startPageMax === first.startPageMax;
  const endOk = section.endPageMin === first.startPageMin + effectiveMin - 1 &&
    section.endPageMax === Math.max(last.endPageMax, first.startPageMax + effectiveMax - 1);
  return spanOk && endOk && section.estimatedMinPages === effectiveMin &&
    section.estimatedMaxPages === effectiveMax && section.parityPaddingPages === totalParity;
}

function hasValidSectionPages(section: SectionSummary, placements: readonly Placement[]): boolean {
  return isGroupPageSummaryAligned(section, placements[0]!, placements[placements.length - 1]!, placements);
}

function validateSectionGroupSummary(
  sectionId: string,
  placements: readonly Placement[],
  section: SectionSummary,
  issues: string[],
): void {
  const first = placements[0]!;
  const identityOk =
    section.sectionLabel === first.sectionLabel &&
    section.sectionRole === first.sectionRole &&
    placements.every((p) => p.sectionLabel === section.sectionLabel && p.sectionRole === section.sectionRole);
  if (!identityOk) issues.push(`Section ${sectionId} identity conflicts with its placements.`);

  const membersOk =
    section.articleIds.length === placements.length &&
    section.articleIds.every((id, idx) => id === placements[idx]!.articleId);
  if (!membersOk) issues.push(`Section ${sectionId} article membership/order conflicts with its placements.`);

  if (!hasValidSectionPages(section, placements)) {
    issues.push(`Section ${sectionId} page summary conflicts with its placements.`);
  }
  if (!hasValidSectionBudgetAndStart(section, first)) {
    issues.push(`Section ${sectionId} budget or start-page constraint conflicts with its placements.`);
  }
}

function isPersistedConstraintPreserved(constraint: IssueSectionConstraint, summary: SectionSummary): boolean {
  const roleOk = constraint.sectionRole === undefined || summary.sectionRole === constraint.sectionRole;
  const orderOk = constraint.orderIndex === undefined || summary.orderIndex === constraint.orderIndex;
  const parityOk = summary.startPageParity === (constraint.startPageParity ?? 'any');
  return (
    summary.sectionLabel === constraint.sectionLabel &&
    roleOk &&
    orderOk &&
    parityOk &&
    summary.locked === Boolean(constraint.locked) &&
    summary.lockedStartPage === constraint.lockedStartPage &&
    summary.fixedPageCount === constraint.fixedPageCount &&
    summary.minPageBudget === constraint.minPageBudget &&
    summary.maxPageBudget === constraint.maxPageBudget
  );
}

function checkPersistedSectionConstraints(
  plan: VersionedIssuePlan,
  sectionsById: ReadonlyMap<string, SectionSummary>,
  issues: string[],
): void {
  for (const constraint of plan.sectionConstraints ?? []) {
    const summary = sectionsById.get(constraint.sectionId);
    if (!summary) {
      issues.push(`Persisted section ${constraint.sectionId} is absent from the recomputed schedule.`);
      continue;
    }
    if (!isPersistedConstraintPreserved(constraint, summary)) {
      issues.push(`Recomputed schedule for persisted section ${constraint.sectionId} does not preserve its exact constraints.`);
    }
  }
}

function checkBudgetTotalsMatch(
  plan: VersionedIssuePlan,
  result: WholeIssuePlanningResult,
  issues: string[],
): void {
  const totalMinPages = result.sections.reduce((m, s) => Math.max(m, s.endPageMin), 0);
  const totalMaxPages = result.sections.reduce((m, s) => Math.max(m, s.endPageMax), 0);
  const totalParityPadding = result.placements.reduce((sum, p) => sum + p.parityPaddingBeforeMin, 0);
  const budget = result.budgetReport;
  const totalsOk =
    budget.targetPageBudget === plan.targetPageBudget &&
    budget.totalMinPages === totalMinPages &&
    budget.totalMaxPages === totalMaxPages &&
    budget.totalParityPaddingPages === totalParityPadding &&
    budget.remainingMinBudgetPages === plan.targetPageBudget - totalMinPages &&
    budget.remainingMaxBudgetPages === plan.targetPageBudget - totalMaxPages;
  if (!totalsOk) {
    issues.push('Whole-issue budget totals do not reconcile with the validated placement and section schedule.');
  }
}

function indexSectionSummaries(
  sections: readonly SectionSummary[],
  issues: string[],
): Map<string, SectionSummary> {
  const sectionsById = new Map<string, SectionSummary>();
  for (const section of sections) {
    if (sectionsById.has(section.sectionId)) issues.push(`Section summary repeats ${section.sectionId}.`);
    sectionsById.set(section.sectionId, section);
  }
  return sectionsById;
}

function checkSectionSummariesAndTotals(
  plan: VersionedIssuePlan,
  result: WholeIssuePlanningResult,
  groups: ReadonlyMap<string, Placement[]>,
  issues: string[],
): void {
  const sectionsById = indexSectionSummaries(result.sections, issues);
  if (sectionsById.size !== groups.size) {
    issues.push('Section summaries do not cover exactly the scheduled section groups.');
  }
  const sectionOrder = [...groups.keys()];
  if (result.sections.length !== sectionOrder.length || result.sections.some((s, i) => s.sectionId !== sectionOrder[i])) {
    issues.push('Section summary order differs from the first-occurrence order in scheduled placements.');
  }
  for (const [sectionId, placements] of groups) {
    const section = sectionsById.get(sectionId);
    if (!section) issues.push(`Section ${sectionId} has placements but no summary.`);
    else validateSectionGroupSummary(sectionId, placements, section, issues);
  }
  checkPersistedSectionConstraints(plan, sectionsById, issues);
  checkBudgetTotalsMatch(plan, result, issues);
}

export function scheduleConsistencyIssues(plan: VersionedIssuePlan, result: WholeIssuePlanningResult): string[] {
  const issues: string[] = [];
  const plannedById = indexPlannedArticles(plan, issues);
  const groups = collectPlacementGroups(plan, result, plannedById, issues);
  checkSectionSummariesAndTotals(plan, result, groups, issues);
  return issues;
}

function hasExplicitFieldConflict<T>(a: T | undefined, b: T | undefined): boolean {
  return a !== undefined && b !== undefined && a !== b;
}

function hasIncompatibleSectionFields(existing: IssueSectionConstraint, incoming: IssueSectionConstraint): boolean {
  if (existing.sectionLabel !== incoming.sectionLabel) return true;
  if (hasExplicitFieldConflict(existing.sectionRole, incoming.sectionRole)) return true;
  if (hasExplicitFieldConflict(existing.orderIndex, incoming.orderIndex)) return true;
  if (hasExplicitFieldConflict(existing.lockedStartPage, incoming.lockedStartPage)) return true;
  if (hasExplicitFieldConflict(existing.fixedPageCount, incoming.fixedPageCount)) return true;
  const bothParityExplicit =
    existing.startPageParity !== undefined &&
    existing.startPageParity !== 'any' &&
    incoming.startPageParity !== undefined &&
    incoming.startPageParity !== 'any';
  return bothParityExplicit && existing.startPageParity !== incoming.startPageParity;
}

function pickDefined<T>(primary: T | undefined, fallback: T | undefined): T | undefined {
  return primary !== undefined ? primary : fallback;
}

function resolveMergedParity(
  existingParity: IssueSectionConstraint['startPageParity'],
  incomingParity: IssueSectionConstraint['startPageParity'],
): NonNullable<IssueSectionConstraint['startPageParity']> {
  if (existingParity === 'any' || existingParity === undefined) {
    return incomingParity ?? existingParity ?? 'any';
  }
  return existingParity;
}

function mergeSectionBudgetBounds(
  existing: IssueSectionConstraint,
  incoming: IssueSectionConstraint,
  conflicts: string[],
): { minPageBudget: number | undefined; maxPageBudget: number } {
  const minPageBudget = Math.max(existing.minPageBudget ?? 0, incoming.minPageBudget ?? 0) || undefined;
  const maxPageBudget = Math.min(
    existing.maxPageBudget ?? Number.POSITIVE_INFINITY,
    incoming.maxPageBudget ?? Number.POSITIVE_INFINITY,
  );
  if (minPageBudget !== undefined && maxPageBudget !== Number.POSITIVE_INFINITY && minPageBudget > maxPageBudget) {
    conflicts.push('Merged section minimum exceeds its maximum page budget.');
  }
  return { minPageBudget, maxPageBudget };
}

export function mergeSectionConstraints(
  existing: IssueSectionConstraint,
  incoming: IssueSectionConstraint,
): { merged: IssueSectionConstraint; conflicts: string[] } {
  const conflicts: string[] = [];
  if (hasIncompatibleSectionFields(existing, incoming)) {
    conflicts.push('Caller section constraints conflict with the existing whole-issue schedule.');
  }
  const { minPageBudget, maxPageBudget } = mergeSectionBudgetBounds(existing, incoming, conflicts);
  const sectionRole = pickDefined(existing.sectionRole, incoming.sectionRole);
  const orderIndex = pickDefined(existing.orderIndex, incoming.orderIndex);
  const lockedStartPage = pickDefined(existing.lockedStartPage, incoming.lockedStartPage);
  const fixedPageCount = pickDefined(existing.fixedPageCount, incoming.fixedPageCount);

  return {
    merged: {
      sectionId: existing.sectionId,
      sectionLabel: existing.sectionLabel,
      ...(sectionRole !== undefined ? { sectionRole } : {}),
      ...(orderIndex !== undefined ? { orderIndex } : {}),
      locked: Boolean(existing.locked || incoming.locked),
      ...(lockedStartPage !== undefined ? { lockedStartPage } : {}),
      startPageParity: resolveMergedParity(existing.startPageParity, incoming.startPageParity),
      ...(fixedPageCount !== undefined ? { fixedPageCount } : {}),
      ...(minPageBudget !== undefined ? { minPageBudget } : {}),
      ...(maxPageBudget !== Number.POSITIVE_INFINITY ? { maxPageBudget } : {}),
    },
    conflicts,
  };
}
