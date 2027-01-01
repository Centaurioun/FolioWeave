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

function anchoredPage(asset: NonNullable<Policy['fixedPageAssets']>[number], physicalPages: number): number {
  if (asset.pageAnchor === 'last-page') return physicalPages;
  if (asset.pageAnchor === 'inside-back-cover') return physicalPages - 1;
  return asset.page;
}

function outOfRange(page: number, physicalPages: number) {
  return page < 1 || page > physicalPages;
}

function hasFixedTargetConflict(page: number, physicalPages: number, used: Set<number>, pinned: Set<number>) {
  return outOfRange(page, physicalPages) || used.has(page) || pinned.has(page);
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
    const page = anchoredPage(asset, physicalPages);
    if (hasFixedTargetConflict(page, physicalPages, used, pinned)) issues.add('FIXED_PAGE_TARGET_CONFLICT');
    if (page !== asset.page) shiftedFixedPages.push({ plannedPage: asset.page, physicalPage: page });
    used.add(page);
    return { ...asset, page };
  });
  if ([...used].some(page => outOfRange(page, physicalPages))) issues.add('RESERVED_PAGE_ABSENT');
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

function invalidArticle({ position, estimatedPages: { min, max } }: PlanArticle, i: number): boolean {
  return position !== i + 1 || !Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 1 || min > max;
}

function planStructureConflict(budget: number, items: readonly PlanArticle[]): string | null {
  if (!Number.isSafeInteger(budget) || outOfRange(budget, 2000)) return 'targetPageBudget must be 1..2000';
  if (outOfRange(items.length, 100)) return 'expected 1..100 selected articles';
  const ids = items.map(item => item.articleId).filter(id => id !== undefined);
  if (new Set(ids).size !== ids.length) return 'each articleId must occur exactly once';
  return items.some(invalidArticle) ? 'positions must run from 1..N with positive min <= max estimates' : null;
}

function reservationConflict(
  budget: number,
  items: readonly PlanArticle[],
  policy: Policy,
  maps: { fixed: ReadonlyMap<number, number>; blocked: ReadonlySet<number> },
): string | null {
  if (!validFixedPageReservations(policy)) return 'each fixed asset needs a distinct reserved page and unique relative anchor';
  if (maps.fixed.size !== policy.fixedStarts.length) return 'an article cannot have multiple fixed starts';
  const outside = [...maps.blocked].find(page => outOfRange(page, budget));
  if (outside !== undefined) return `reserved page ${outside} outside targetPageBudget=${budget}`;
  for (const [position, page] of maps.fixed) {
    if (outOfRange(position, items.length)) return `no article at fixedStart position=${position}`;
    if (outOfRange(page, budget)) return `fixedStart page ${page} outside targetPageBudget=${budget}`;
  }
  return null;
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
): { length: number; withinLimits: boolean } {
  const length = section?.fixedPageCount ?? Math.max(section?.minPageBudget ?? 0, required);
  const withinLimits =
    required <= length &&
    length <= (section?.maxPageBudget ?? Infinity) &&
    length >= (section?.minPageBudget ?? 0);
  return { length, withinLimits };
}

function startRules(ctx: SlotSearchContext, key: string, page?: number): string[] {
  if (page === undefined) return [];
  const rules: string[] = [];
  if (hasStartParityMismatch(page, ctx.section?.startPageParity)) {
    rules.push(`${key}=${page} conflicts with startPageParity=${ctx.section?.startPageParity}`);
  }
  if (page < ctx.cursor) rules.push(`${key}=${page} precedes current cursor=${ctx.cursor}`);
  return rules;
}

function collectSlotRules(ctx: SlotSearchContext, page: number): string[] {
  const lock = ctx.section?.lockedStartPage;
  const pin = ctx.fixed.get(ctx.group[0]!.position);
  const rules = [...startRules(ctx, 'lockedStartPage', lock), ...startRules(ctx, 'fixedStart', pin)];
  if (lock && pin && lock !== pin) rules.push(`lockedStartPage=${lock} conflicts with fixedStart=${pin}`);
  const blocked = [...ctx.blocked].filter(p => p >= page && p < page + ctx.length).sort((a, b) => a - b);
  if (blocked.length) {
    rules.push(`slot [${page}..${page + ctx.length - 1}] overlaps reserved pages ${blocked.slice(0, 8).join(', ')}`);
  }
  if (page + ctx.length - 1 > ctx.budget) {
    rules.push(`required span (${ctx.length}p starting at p.${page}) exceeds targetPageBudget=${ctx.budget}`);
  }
  rules.push(...fixedStartRules(ctx));
  return rules.length > 0 ? rules : [`no contiguous ${ctx.length}-page window fits remaining non-reserved pages`];
}

function fixedStartRules(ctx: SlotSearchContext): string[] {
  const pins = ctx.group.filter(item => ctx.fixed.has(item.position));
  const item = pins.find(article => ctx.blocked.has(ctx.fixed.get(article.position)!)) ?? pins[0];
  if (!item) return [];
  const page = ctx.fixed.get(item.position)!;
  const cause = ctx.blocked.has(page) ? 'is reserved' : 'cannot align contiguously';
  return [`fixedStart(position=${item.position}, page=${page}) ${cause}`];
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

function pageDemand(items: readonly PlanArticle[], sections: readonly SectionConstraint[], policy: Policy) {
  const demands = new Map<string, number>();
  let articleDemand = 0;
  for (const item of items) {
    const pages = policy.scenario === 'compact' ? item.estimatedPages.min : item.estimatedPages.max;
    articleDemand += pages;
    if (item.sectionId) demands.set(item.sectionId, (demands.get(item.sectionId) ?? 0) + pages);
  }
  const minimumPadding = sections.reduce((sum, section) => sum +
    Math.max(0, (section.fixedPageCount ?? section.minPageBudget ?? 0) - (demands.get(section.sectionId) ?? 0)), 0);
  return { articleDemand, minimumPadding };
}

function buildPlanPagesResult(
  policy: Policy,
  budget: number,
  blockedCount: number,
  state: { items: readonly PlanArticle[]; spans: Span[]; conflicts: Conflict[];
    sections?: readonly SectionConstraint[]; sectionPadding?: number; lastSectionPage?: number },
) {
  const allocated = state.spans.reduce((n, x) => n + x.end - x.start + 1, 0);
  const complete = state.spans.length === state.items.length && !state.conflicts.length && state.items.length > 0;
  const end = state.spans.at(-1)?.end ?? 0;
  const trailingReservations = policy.reservedPages.filter((page) => page > end).length;
  const { articleDemand, minimumPadding } = pageDemand(state.items, state.sections ?? [], policy);
  const padding = state.sectionPadding ?? 0;
  return {
    cost: {
      articleDemand,
      minimumShortfall: Math.max(0, articleDemand + minimumPadding + blockedCount - budget),
      unassignedNonReserved: complete ? budget - blockedCount - allocated - padding : null,
      gapsBeforeLastArticle: complete ? end - allocated - (blockedCount - trailingReservations) : null,
    },
    evidence: 'heuristic-unmeasured' as const,
    scenario: policy.scenario,
    budget,
    reserved: blockedCount,
    sectionPaddingPages: complete ? padding : null,
    lastCommittedPage: complete ? Math.max(state.lastSectionPage ?? end, ...policy.reservedPages) : null,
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
  if (!id) return { nextIndex: startIndex + 1, group: [first], section: undefined, conflict: null };
  const section = sectionMap.get(id);
  if (!section || seen.has(id)) {
    return {
      nextIndex: startIndex,
      group: [],
      section: undefined,
      conflict: {
        code: 'UNKNOWN_OR_DISCONTIGUOUS_SECTION',
        position: first.position,
        sectionId: id,
        conflictingRules: ['sectionId is unknown or split across non-contiguous articles'],
        message: `Article ${first.position} references unknown or discontiguous section "${id}".`,
        suggestedResolution: 'Check section membership and keep section articles together.',
      },
    };
  }
  seen.add(id);
  let endIndex = startIndex + 1;
  while (items[endIndex]?.sectionId === id) endIndex++;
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
  const { length, withinLimits } = computeGroupLength(section, required);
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
    suggestedResolution: 'Align section order with the saved article positions.',
  };
}

function scheduleAllGroups(params: {
  items: readonly PlanArticle[];
  sectionMap: ReadonlyMap<string, SectionConstraint>;
  policy: Policy;
  budget: number;
  fixed: ReadonlyMap<number, number>;
  blocked: ReadonlySet<number>;
}) {
  const { items, sectionMap, policy, budget, fixed, blocked } = params;
  const spans: Span[] = [];
  const conflicts: Conflict[] = [];
  const seen = new Set<string>();
  let lastOrder = -1;
  let cursor = 1;
  let sectionPadding = 0;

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
    const articlePages = scheduled.spans.reduce((n, span) => n + span.end - span.start + 1, 0);
    sectionPadding += scheduled.after - scheduled.spans[0]!.start - articlePages;
    spans.push(...scheduled.spans);
    cursor = scheduled.after;
    i = nextGroup.nextIndex;
  }
  return { spans, conflicts, seen, sectionPadding, lastSectionPage: cursor - 1 };
}

// Reserve physical pages before allocating contiguous article spans. Never silently defer a story.
export function planPages(plan: VersionedIssuePlan, policy: Policy) {
  const budget = plan.targetPageBudget;
  const items = [...plan.articles].sort((a, b) => a.position - b.position);
  const sections = plan.sectionConstraints ?? [];
  const fixed = new Map(policy.fixedStarts.map((p) => [p.position, p.page]));
  const blocked = new Set(policy.reservedPages);

  const problem = planStructureConflict(budget, items) ?? reservationConflict(budget, items, policy, { fixed, blocked });
  if (problem) {
    return buildPlanPagesResult(policy, budget, blocked.size, {
      items,
      spans: [],
      conflicts: [{
        code: 'INVALID_RESERVATIONS_OR_PLAN',
        conflictingRules: [problem],
        message: 'Issue plan or page reservation policy contains invalid bounds or duplicate positions.',
        suggestedResolution: 'Check article identities and positions, page ranges, reservation slots and fixed asset anchors.',
      }],
    });
  }

  const sectionMap = new Map(sections.map((s) => [s.sectionId, s]));
  if (sectionMap.size !== sections.length) {
    return buildPlanPagesResult(policy, budget, blocked.size, {
      items,
      spans: [],
      conflicts: [{ code: 'DUPLICATE_SECTION_ID', message: 'Duplicate sectionId in sectionConstraints.',
        suggestedResolution: 'Use a unique stable identifier per section.' }],
    });
  }

  const { spans, conflicts, seen, sectionPadding, lastSectionPage } = scheduleAllGroups({ items, sectionMap, policy, budget, fixed, blocked });
  for (const s of sections) {
    if (!seen.has(s.sectionId)) {
      conflicts.push({
        code: 'SECTION_NOT_SCHEDULED',
        page: s.lockedStartPage,
        sectionId: s.sectionId,
        message: `Section "${s.sectionLabel}" has no scheduled articles.`,
        suggestedResolution: 'Resolve earlier placement conflicts and check section membership.',
      });
    }
  }
  return buildPlanPagesResult(policy, budget, blocked.size, { items, spans, conflicts, sections, sectionPadding, lastSectionPage });
}
