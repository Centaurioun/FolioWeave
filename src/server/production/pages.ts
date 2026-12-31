import type { VersionedIssuePlan } from '../../../packages/contracts/src/r14/issue-plan.ts';
import { z } from 'zod';

export const PagePolicy = z.object({
  reservedPages: z.array(z.number().int().min(1).max(2000)).max(500).default([]),
  fixedStarts: z.array(
    z.object({ position: z.number().int().positive(), page: z.number().int().positive().max(2000) }).strict(),
  ).max(100).default([]),
  scenario: z.enum(['compact', 'conservative']).default('conservative'),
}).strict();

type Policy = z.infer<typeof PagePolicy>;
type PlanArticle = VersionedIssuePlan['articles'][number];
type SectionConstraint = NonNullable<VersionedIssuePlan['sectionConstraints']>[number];
type Span = { position: number; start: number; end: number; locked: boolean };
type Conflict = { code: string; position?: number; page?: number };

interface SlotSearchContext {
  group: readonly PlanArticle[];
  sizes: readonly number[];
  section: SectionConstraint | undefined;
  length: number;
  budget: number;
  cursor: number;
  fixed: ReadonlyMap<number, number>;
  blocked: ReadonlySet<number>;
}

function hasInvalidFixedStarts(
  fixed: ReadonlyMap<number, number>,
  items: readonly PlanArticle[],
  budget: number,
): boolean {
  for (const [pos, page] of fixed) {
    if (page > budget || !items.some((a) => a.position === pos)) return true;
  }
  return false;
}

function hasInvalidReservationsOrPlan(
  budget: number,
  items: readonly PlanArticle[],
  policy: Policy,
  maps: { fixed: ReadonlyMap<number, number>; blocked: ReadonlySet<number> },
): boolean {
  if (budget > 2000 || budget < 1) return true;
  if (new Set(items.map(item => item.position)).size !== items.length) return true;
  if (items.some(item => item.estimatedPages.min > item.estimatedPages.max)) return true;
  if (!items.length || items.length > 100) return true;
  if (maps.fixed.size !== policy.fixedStarts.length || maps.blocked.size !== policy.reservedPages.length) {
    return true;
  }
  if ([...maps.blocked].some((p) => p > budget)) return true;
  return hasInvalidFixedStarts(maps.fixed, items, budget);
}

function hasStartParityMismatch(start: number, parity: SectionConstraint['startPageParity']): boolean {
  if (parity === 'recto') return start % 2 === 0;
  if (parity === 'verso') return start % 2 === 1;
  return false;
}

function rangeHasBlockedPage(start: number, endExclusive: number, blocked: ReadonlySet<number>): boolean {
  for (let page = start; page < endExclusive; page++) {
    if (blocked.has(page)) return true;
  }
  return false;
}

function resolveArticleStart(
  pin: number | undefined,
  next: number,
  start: number,
  isFirst: boolean,
): number | null {
  if (pin === undefined) return next;
  if (pin < next) return null;
  if (isFirst && pin !== start) return null;
  return pin;
}

function exceedsGroupBounds(end: number, start: number, ctx: SlotSearchContext): boolean {
  if (end > ctx.budget) return true;
  return Boolean(ctx.section?.fixedPageCount && end >= start + ctx.length);
}

function tryPlaceGroupAtStart(
  ctx: SlotSearchContext,
  start: number,
): { spans: Span[]; after: number } | null {
  const trial: Span[] = [];
  let next = start;
  for (let k = 0; k < ctx.group.length; k++) {
    const article = ctx.group[k];
    const resolvedStart = resolveArticleStart(ctx.fixed.get(article.position), next, start, k === 0);
    if (resolvedStart === null) return null;
    const end = resolvedStart + ctx.sizes[k] - 1;
    if (exceedsGroupBounds(end, start, ctx)) return null;
    trial.push({ position: article.position, start: resolvedStart, end, locked: Boolean(article.locked || ctx.section?.locked) });
    next = end + 1;
  }
  next = Math.max(next, start + ctx.length);
  if (next - start > (ctx.section?.maxPageBudget ?? ctx.budget)) return null;
  if (rangeHasBlockedPage(start, next, ctx.blocked)) return null;
  return { spans: trial, after: next };
}

function isValidCandidateStart(start: number, ctx: SlotSearchContext): boolean {
  if (start < ctx.cursor) return false;
  return !hasStartParityMismatch(start, ctx.section?.startPageParity);
}

function findContiguousSlot(ctx: SlotSearchContext): { spans: Span[]; after: number } | null {
  const lockedStart = ctx.section?.lockedStartPage;
  if (lockedStart !== undefined) {
    if (lockedStart + ctx.length - 1 > ctx.budget || !isValidCandidateStart(lockedStart, ctx)) return null;
    return tryPlaceGroupAtStart(ctx, lockedStart);
  }
  return searchUnlockedSlots(ctx);
}

function searchUnlockedSlots(ctx: SlotSearchContext): { spans: Span[]; after: number } | null {
  for (let start = ctx.cursor; start + ctx.length - 1 <= ctx.budget; start++) {
    if (!isValidCandidateStart(start, ctx)) continue;
    const placed = tryPlaceGroupAtStart(ctx, start);
    if (placed) return placed;
  }
  return null;
}

function computeGroupLength(
  section: SectionConstraint | undefined,
  required: number,
  budget: number,
): { length: number; withinLimits: boolean } {
  const length = section?.fixedPageCount ?? Math.max(section?.minPageBudget ?? 0, required);
  const withinLimits =
    required <= length &&
    length <= (section?.maxPageBudget ?? budget) &&
    length >= (section?.minPageBudget ?? 0);
  return { length, withinLimits };
}

function buildPlanPagesResult(
  policy: Policy,
  budget: number,
  blockedCount: number,
  state: { items: readonly PlanArticle[]; spans: Span[]; conflicts: Conflict[] },
) {
  const allocated = state.spans.reduce((n, x) => n + x.end - x.start + 1, 0);
  const complete = state.spans.length === state.items.length && !state.conflicts.length && state.items.length > 0;
  const end = state.spans.at(-1)?.end ?? 0;
  const trailingReservations = policy.reservedPages.filter(page => page > end).length;
  const articleDemand = state.items.reduce((sum, item) => sum +
    (policy.scenario === 'compact' ? item.estimatedPages.min : item.estimatedPages.max), 0);
  return {
    cost: {
      articleDemand,
      minimumShortfall: Math.max(0, articleDemand + blockedCount - budget),
      unassignedNonReserved: complete ? budget - blockedCount - allocated : null,
      gapsBeforeLastArticle: complete ? end - allocated - (blockedCount - trailingReservations) : null,
    },
    evidence: 'heuristic-unmeasured',
    scenario: policy.scenario,
    budget,
    reserved: blockedCount,
    allocated,
    complete,
    unplaced: state.items.length - state.spans.length,
    placements: state.spans,
    conflicts: state.conflicts,
    nativeFitMeasured: false,
  };
}

function collectNextSectionGroup(
  items: readonly PlanArticle[],
  startIndex: number,
  sectionMap: ReadonlyMap<string, SectionConstraint>,
  seen: Set<string>,
): { nextIndex: number; group: PlanArticle[]; section: SectionConstraint | undefined; conflict: Conflict | null } {
  const first = items[startIndex];
  const id = first.sectionId;
  const section = id ? sectionMap.get(id) : undefined;
  const invalidSection = Boolean(id) && (!section || seen.has(id!));
  if (invalidSection) {
    return { nextIndex: startIndex, group: [], section: undefined, conflict: { code: 'UNKNOWN_OR_DISCONTIGUOUS_SECTION', position: first.position } };
  }
  if (id) seen.add(id);
  let endIndex = startIndex + 1;
  while (id && endIndex < items.length && items[endIndex].sectionId === id) endIndex++;
  return { nextIndex: endIndex, group: items.slice(startIndex, endIndex), section, conflict: null };
}

function scheduleSectionGroup(ctx: {
  group: readonly PlanArticle[];
  section: SectionConstraint | undefined;
  policy: Policy;
  budget: number;
  cursor: number;
  fixed: ReadonlyMap<number, number>;
  blocked: ReadonlySet<number>;
}): { spans: Span[]; after: number; conflict: Conflict | null } {
  const { group, section, policy, budget, cursor, fixed, blocked } = ctx;
  const position = group[0].position;
  const sizes = group.map((a) => (policy.scenario === 'compact' ? a.estimatedPages.min : a.estimatedPages.max));
  const required = sizes.reduce((a, b) => a + b, 0);
  const { length, withinLimits } = computeGroupLength(section, required, budget);
  if (!withinLimits) {
    return { spans: [], after: cursor, conflict: { code: 'SECTION_PAGE_LIMIT', position } };
  }
  const placed = findContiguousSlot({ group, sizes, section, length, budget, cursor, fixed, blocked });
  if (!placed) {
    const page = section?.lockedStartPage ?? fixed.get(position) ?? cursor;
    return { spans: [], after: cursor, conflict: { code: 'NO_CONTIGUOUS_SLOT', position, page } };
  }
  return { spans: placed.spans, after: placed.after, conflict: null };
}

// Reserve physical pages before allocating contiguous article spans. Never silently defer a story.
export function planPages(plan: VersionedIssuePlan, policy: Policy) {
  const budget = plan.targetPageBudget;
  const items = [...plan.articles].sort((a, b) => a.position - b.position);
  const sections = plan.sectionConstraints ?? [];
  const fixed = new Map(policy.fixedStarts.map((p) => [p.position, p.page]));
  const blocked = new Set(policy.reservedPages);
  const spans: Span[] = [];
  const conflicts: Conflict[] = [];

  if (hasInvalidReservationsOrPlan(budget, items, policy, { fixed, blocked })) {
    conflicts.push({ code: 'INVALID_RESERVATIONS_OR_PLAN' });
    return buildPlanPagesResult(policy, budget, blocked.size, { items, spans, conflicts });
  }

  const sectionMap = new Map(sections.map((s) => [s.sectionId, s]));
  if (sectionMap.size !== sections.length) {
    conflicts.push({code:'DUPLICATE_SECTION_ID'});
    return buildPlanPagesResult(policy, budget, blocked.size, { items, spans, conflicts });
  }
  let lastOrder = -1;
  const seen = new Set<string>();
  let cursor = 1;
  for (let i = 0; i < items.length;) {
    const nextGroup = collectNextSectionGroup(items, i, sectionMap, seen);
    if (nextGroup.conflict) {
      conflicts.push(nextGroup.conflict);
      break;
    }
    const order = nextGroup.section?.orderIndex;
    if (order !== undefined && order <= lastOrder) {
      conflicts.push({ code:'SECTION_ORDER_CONFLICT', position:items[i].position });
      break;
    }
    if (order !== undefined) lastOrder = order;
    const scheduled = scheduleSectionGroup({
      group: nextGroup.group,
      section: nextGroup.section,
      policy,
      budget,
      cursor,
      fixed,
      blocked,
    });
    if (scheduled.conflict) {
      conflicts.push(scheduled.conflict);
      break;
    }
    spans.push(...scheduled.spans);
    cursor = scheduled.after;
    i = nextGroup.nextIndex;
  }

  for (const s of sections) {
    if (!seen.has(s.sectionId)) conflicts.push({ code: 'SECTION_NOT_SCHEDULED', page: s.lockedStartPage });
  }
  return buildPlanPagesResult(policy, budget, blocked.size, { items, spans, conflicts });
}
