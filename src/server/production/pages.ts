import type { VersionedIssuePlan } from '../../../packages/contracts/src/index.ts';
import { z } from 'zod';

export const PagePolicy = z.object({
  reservedPages: z.array(z.number().int().min(1).max(2000)).max(500).default([]),
  fixedPageAssets: z.array(z.object({
    page: z.number().int().min(1).max(2000),
    fileId: z.string().min(1).max(160),
    sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
    role: z.enum(['cover', 'advertisement']),
    pageAnchor: z.enum(['physical', 'last-page', 'inside-back-cover']).optional(),
  }).strict()).max(500).optional(),
  fixedStarts: z.array(
    z.object({ position: z.number().int().positive(), page: z.number().int().positive().max(2000) }).strict(),
  ).max(100).default([]),
  scenario: z.enum(['compact', 'conservative']).default('conservative'),
}).strict();

export type Policy = z.infer<typeof PagePolicy>;
export type FixedPageSelection = Pick<Policy, 'reservedPages' | 'fixedPageAssets'> & Partial<Pick<Policy, 'fixedStarts'>>;

export function validFixedPageReservations(policy: FixedPageSelection): boolean {
  const reserved = new Set(policy.reservedPages);
  const anchors = new Set<string>();
  if (reserved.size !== policy.reservedPages.length) return false;
  for (const asset of policy.fixedPageAssets ?? []) {
    if (!reserved.delete(asset.page)) return false;
    if (!asset.pageAnchor || asset.pageAnchor === 'physical') continue;
    if (anchors.has(asset.pageAnchor)) return false;
    anchors.add(asset.pageAnchor);
  }
  return true;
}

// Keep planned slots for structural scheduling. Only the measured document
// determines end-relative targets. Free all moving slots before checking overlaps.
export function inspectFinalFixedPages(policy: FixedPageSelection, physicalPages: number) {
  if (!Number.isSafeInteger(physicalPages) || physicalPages < 1) throw new Error('FIXED_PAGE_COUNT_INVALID');
  const used = new Set(policy.reservedPages);
  const pinned = new Set(policy.fixedStarts?.map(item => item.page));
  const issues = new Set<string>();
  const shiftedFixedPages: { plannedPage: number; physicalPage: number }[] = [];
  const valid = validFixedPageReservations(policy);
  if (!valid) issues.add('FIXED_PAGE_RESERVATION_INVALID');
  const assets = valid ? policy.fixedPageAssets ?? [] : [];
  for (const asset of assets) used.delete(asset.page);
  const rows = assets.map(asset => {
    const page = asset.pageAnchor === 'last-page' ? physicalPages :
      asset.pageAnchor === 'inside-back-cover' ? physicalPages - 1 : asset.page;
    if (page < 1 || page > physicalPages || used.has(page) || pinned.has(page)) issues.add('FIXED_PAGE_TARGET_CONFLICT');
    if (page !== asset.page) shiftedFixedPages.push({ plannedPage: asset.page, physicalPage: page });
    used.add(page);
    return { ...asset, page };
  });
  if ([...used].some(page => page < 1 || page > physicalPages)) issues.add('RESERVED_PAGE_ABSENT');
  return { rows, reservedPages: [...used].sort((a, b) => a - b), issues: [...issues], shiftedFixedPages };
}

export function resolveFinalFixedPages(policy: FixedPageSelection, physicalPages: number) {
  const { rows, reservedPages, issues } = inspectFinalFixedPages(policy, physicalPages);
  if (issues.length) throw new Error(issues[0]);
  return { rows, reservedPages };
}

type PlanArticle = VersionedIssuePlan['articles'][number];
type SectionConstraint = NonNullable<VersionedIssuePlan['sectionConstraints']>[number];
export type Span = { position: number; start: number; end: number; locked: boolean };
export type Conflict = {
  code: string;
  position?: number;
  page?: number;
  sectionId?: string;
  conflictingRules?: string[];
  message?: string;
  suggestedResolution?: string;
};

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

function hasInvalidPlanStructure(budget: number, items: readonly PlanArticle[]): boolean {
  const invalidBudget = budget > 2000 || budget < 1;
  const invalidItemCount = items.length === 0 || items.length > 100;
  if (invalidBudget || invalidItemCount) return true;
  if (new Set(items.map((item) => item.position)).size !== items.length) return true;
  return items.some((item) => item.estimatedPages.min > item.estimatedPages.max);
}

function hasInvalidReservationsOrPlan(
  budget: number,
  items: readonly PlanArticle[],
  policy: Policy,
  maps: { fixed: ReadonlyMap<number, number>; blocked: ReadonlySet<number> },
): boolean {
  if (hasInvalidPlanStructure(budget, items)) return true;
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
    const article = ctx.group[k]!;
    const resolvedStart = resolveArticleStart(ctx.fixed.get(article.position), next, start, k === 0);
    if (resolvedStart === null) return null;
    const end = resolvedStart + ctx.sizes[k]! - 1;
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

function findLockedContiguousSlot(ctx: SlotSearchContext, lockedStart: number): { spans: Span[]; after: number } | null {
  if (lockedStart + ctx.length - 1 > ctx.budget || !isValidCandidateStart(lockedStart, ctx)) return null;
  return tryPlaceGroupAtStart(ctx, lockedStart);
}

function findContiguousSlot(ctx: SlotSearchContext): { spans: Span[]; after: number } | null {
  const lockedStart = ctx.section?.lockedStartPage;
  if (lockedStart !== undefined) return findLockedContiguousSlot(ctx, lockedStart);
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

function collectLockedStartRules(ctx: SlotSearchContext): string[] {
  const lockedStart = ctx.section?.lockedStartPage;
  if (lockedStart === undefined) return [];
  const rules: string[] = [];
  if (hasStartParityMismatch(lockedStart, ctx.section?.startPageParity)) {
    rules.push(`lockedStartPage=${lockedStart} conflicts with startPageParity=${ctx.section?.startPageParity}`);
  }
  if (lockedStart < ctx.cursor) {
    rules.push(`lockedStartPage=${lockedStart} precedes current cursor=${ctx.cursor}`);
  }
  return rules;
}

function collectSlotRules(ctx: SlotSearchContext, page: number): string[] {
  const rules = collectLockedStartRules(ctx);
  if (rangeHasBlockedPage(page, Math.min(ctx.budget + 1, page + ctx.length), ctx.blocked)) {
    rules.push(`slot [${page}..${page + ctx.length - 1}] overlaps reserved ad/fixed pages`);
  }
  if (page + ctx.length - 1 > ctx.budget) {
    rules.push(`required span (${ctx.length}p starting at p.${page}) exceeds targetPageBudget=${ctx.budget}`);
  }
  const fixedConflict = ctx.group.find((a) => ctx.fixed.has(a.position));
  if (fixedConflict) {
    rules.push(`fixedStart(position=${fixedConflict.position}, page=${ctx.fixed.get(fixedConflict.position)}) cannot align contiguously`);
  }
  return rules.length > 0 ? rules : [`no contiguous ${ctx.length}-page window fits remaining non-reserved pages`];
}

function diagnoseNoContiguousSlot(ctx: SlotSearchContext): Conflict {
  const position = ctx.group[0]!.position;
  const page = ctx.section?.lockedStartPage ?? ctx.fixed.get(position) ?? ctx.cursor;
  const rules = collectSlotRules(ctx, page);
  return {
    code: 'NO_CONTIGUOUS_SLOT',
    position,
    page,
    ...(ctx.section?.sectionId ? { sectionId: ctx.section.sectionId } : {}),
    conflictingRules: rules,
    message: `No contiguous slot for position ${position}: ${rules.join('; ')}.`,
    suggestedResolution: 'Relax lockedStartPage, adjust recto/verso parity, relocate reserved pages, or expand targetPageBudget.',
  };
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
  const trailingReservations = policy.reservedPages.filter((page) => page > end).length;
  const articleDemand = state.items.reduce((sum, item) =>
    sum + (policy.scenario === 'compact' ? item.estimatedPages.min : item.estimatedPages.max), 0);
  return {
    cost: {
      articleDemand,
      minimumShortfall: Math.max(0, articleDemand + blockedCount - budget),
      unassignedNonReserved: complete ? budget - blockedCount - allocated : null,
      gapsBeforeLastArticle: complete ? end - allocated - (blockedCount - trailingReservations) : null,
    },
    evidence: 'heuristic-unmeasured' as const,
    scenario: policy.scenario,
    budget,
    reserved: blockedCount,
    allocated,
    complete,
    unplaced: state.items.length - state.spans.length,
    placements: state.spans,
    conflicts: state.conflicts,
    nativeFitMeasured: false as const,
  };
}

function collectNextSectionGroup(
  items: readonly PlanArticle[],
  startIndex: number,
  sectionMap: ReadonlyMap<string, SectionConstraint>,
  seen: Set<string>,
): { nextIndex: number; group: PlanArticle[]; section: SectionConstraint | undefined; conflict: Conflict | null } {
  const first = items[startIndex]!;
  const id = first.sectionId;
  const section = id ? sectionMap.get(id) : undefined;
  if (id && (!section || seen.has(id))) {
    return {
      nextIndex: startIndex,
      group: [],
      section: undefined,
      conflict: {
        code: 'UNKNOWN_OR_DISCONTIGUOUS_SECTION',
        position: first.position,
        sectionId: id,
        conflictingRules: [`sectionId=${id} is unknown or split across non-contiguous articles`],
        message: `Article ${first.position} references unknown or discontiguous section "${id}".`,
      },
    };
  }
  if (id) seen.add(id);
  let endIndex = startIndex + 1;
  while (id && endIndex < items.length && items[endIndex]!.sectionId === id) endIndex++;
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
  const position = group[0]!.position;
  const sizes = group.map((a) => (policy.scenario === 'compact' ? a.estimatedPages.min : a.estimatedPages.max));
  const required = sizes.reduce((a, b) => a + b, 0);
  const { length, withinLimits } = computeGroupLength(section, required, budget);
  if (!withinLimits) {
    return {
      spans: [],
      after: cursor,
      conflict: {
        code: 'SECTION_PAGE_LIMIT',
        position,
        ...(section?.sectionId ? { sectionId: section.sectionId } : {}),
        conflictingRules: [`requiredPages=${required} violates section limits (fixed=${section?.fixedPageCount ?? '-'}, min=${section?.minPageBudget ?? '-'}, max=${section?.maxPageBudget ?? '-'})`],
        message: `Section "${section?.sectionLabel ?? section?.sectionId ?? position}" requires ${required} pages, violating its page limits.`,
        suggestedResolution: 'Adjust section min/max/fixed page count or article estimates.',
      },
    };
  }
  const slotCtx: SlotSearchContext = { group, sizes, section, length, budget, cursor, fixed, blocked };
  const placed = findContiguousSlot(slotCtx);
  if (!placed) return { spans: [], after: cursor, conflict: diagnoseNoContiguousSlot(slotCtx) };
  return { spans: placed.spans, after: placed.after, conflict: null };
}

function buildSectionOrderConflict(
  section: SectionConstraint | undefined,
  position: number,
  order: number,
  lastOrder: number,
): Conflict {
  return {
    code: 'SECTION_ORDER_CONFLICT',
    position,
    ...(section?.sectionId ? { sectionId: section.sectionId } : {}),
    conflictingRules: [`orderIndex=${order} <= prior orderIndex=${lastOrder}`],
    message: `Section "${section?.sectionLabel ?? section?.sectionId}" orderIndex (${order}) precedes or collides with prior section (${lastOrder}).`,
  };
}

function scheduleAllGroups(params: {
  items: readonly PlanArticle[];
  sectionMap: ReadonlyMap<string, SectionConstraint>;
  policy: Policy;
  budget: number;
  fixed: ReadonlyMap<number, number>;
  blocked: ReadonlySet<number>;
}): { spans: Span[]; conflicts: Conflict[]; seen: Set<string> } {
  const { items, sectionMap, policy, budget, fixed, blocked } = params;
  const spans: Span[] = [];
  const conflicts: Conflict[] = [];
  const seen = new Set<string>();
  let lastOrder = -1;
  let cursor = 1;

  for (let i = 0; i < items.length;) {
    const nextGroup = collectNextSectionGroup(items, i, sectionMap, seen);
    if (nextGroup.conflict) { conflicts.push(nextGroup.conflict); break; }
    const order = nextGroup.section?.orderIndex;
    if (order !== undefined && order <= lastOrder) {
      conflicts.push(buildSectionOrderConflict(nextGroup.section, items[i]!.position, order, lastOrder));
      break;
    }
    if (order !== undefined) lastOrder = order;
    const scheduled = scheduleSectionGroup({ group: nextGroup.group, section: nextGroup.section, policy, budget, cursor, fixed, blocked });
    if (scheduled.conflict) { conflicts.push(scheduled.conflict); break; }
    spans.push(...scheduled.spans);
    cursor = scheduled.after;
    i = nextGroup.nextIndex;
  }
  return { spans, conflicts, seen };
}

// Reserve physical pages before allocating contiguous article spans. Never silently defer a story.
export function planPages(plan: VersionedIssuePlan, policy: Policy) {
  const budget = plan.targetPageBudget;
  const items = [...plan.articles].sort((a, b) => a.position - b.position);
  const sections = plan.sectionConstraints ?? [];
  const fixed = new Map(policy.fixedStarts.map((p) => [p.position, p.page]));
  const blocked = new Set(policy.reservedPages);

  if (!validFixedPageReservations(policy) || hasInvalidReservationsOrPlan(budget, items, policy, { fixed, blocked })) {
    return buildPlanPagesResult(policy, budget, blocked.size, {
      items,
      spans: [],
      conflicts: [{
        code: 'INVALID_RESERVATIONS_OR_PLAN',
        conflictingRules: ['reservedPages/fixedStarts out of budget, duplicate positions, or min > max estimates'],
        message: 'Issue plan or page reservation policy contains invalid bounds or duplicate positions.',
      }],
    });
  }

  const sectionMap = new Map(sections.map((s) => [s.sectionId, s]));
  if (sectionMap.size !== sections.length) {
    return buildPlanPagesResult(policy, budget, blocked.size, {
      items,
      spans: [],
      conflicts: [{ code: 'DUPLICATE_SECTION_ID', message: 'Duplicate sectionId in sectionConstraints.' }],
    });
  }

  const { spans, conflicts, seen } = scheduleAllGroups({ items, sectionMap, policy, budget, fixed, blocked });
  for (const s of sections) {
    if (!seen.has(s.sectionId)) {
      conflicts.push({
        code: 'SECTION_NOT_SCHEDULED',
        page: s.lockedStartPage,
        sectionId: s.sectionId,
        message: `Section "${s.sectionLabel}" has no scheduled articles.`,
      });
    }
  }
  return buildPlanPagesResult(policy, budget, blocked.size, { items, spans, conflicts });
}
