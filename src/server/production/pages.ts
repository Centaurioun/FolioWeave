import type { VersionedIssuePlan } from '../../../packages/contracts/src/index.ts';
import { z } from 'zod';

export const PagePolicy = z.object({
  reservedPages: z.array(z.number().int().min(1).max(2000)).max(500).default([]),
  fixedStarts: z.array(z.object({ position: z.number().int().positive(), page: z.number().int().positive().max(2000) }).strict()).max(100).default([]),
  scenario: z.enum(['compact','conservative']).default('conservative'),
}).strict();

type Policy = z.infer<typeof PagePolicy>;
type Span = { position: number; start: number; end: number; locked: boolean };
type Conflict = { code: string; position?: number; page?: number };

// Reserve physical pages before allocating contiguous article spans. Never silently defer a story.
export function planPages(plan: VersionedIssuePlan, policy: Policy) {
  const budget = plan.targetPageBudget;
  const items = [...plan.articles].sort((a,b) => a.position - b.position);
  const sections = plan.sectionConstraints ?? [];
  const fixed = new Map(policy.fixedStarts.map(p => [p.position,p.page]));
  const blocked = new Set(policy.reservedPages);
  const spans: Span[] = [];
  const conflicts: Conflict[] = [];
  const finish = () => ({
    evidence: 'heuristic-unmeasured', scenario: policy.scenario, budget, reserved: blocked.size,
    allocated: spans.reduce((n,x) => n + x.end - x.start + 1, 0),
    complete: spans.length === items.length && conflicts.length === 0 && items.length > 0,
    unplaced: items.length - spans.length, placements: spans, conflicts, nativeFitMeasured: false,
  });
  if (budget > 2000 || items.length > 100 || !items.length || fixed.size !== policy.fixedStarts.length ||
      blocked.size !== policy.reservedPages.length || [...blocked].some(p => p > budget) ||
      [...fixed].some(([pos,page]) => page > budget || !items.some(a => a.position === pos))) {
    conflicts.push({ code: 'INVALID_RESERVATIONS_OR_PLAN' });
    return finish();
  }
  const sectionMap = new Map(sections.map(s => [s.sectionId,s]));
  const seen = new Set<string>();
  let cursor = 1;
  for (let i = 0; i < items.length;) {
    const first = items[i];
    const id = first.sectionId;
    const section = id ? sectionMap.get(id) : undefined;
    const position = first.position;
    if (id && (!section || seen.has(id))) {
      conflicts.push({ code: 'UNKNOWN_OR_DISCONTIGUOUS_SECTION', position });
      break;
    }
    if (id) seen.add(id);
    let j = i + 1;
    while (id && j < items.length && items[j].sectionId === id) j++;
    const group = items.slice(i,j);
    const sizes = group.map(a => policy.scenario === 'compact' ? a.estimatedPages.min : a.estimatedPages.max);
    const required = sizes.reduce((a,b) => a+b,0);
    const length = section?.fixedPageCount ?? Math.max(section?.minPageBudget ?? 0, required);
    if (required > length || length > (section?.maxPageBudget ?? budget) || length < (section?.minPageBudget ?? 0)) {
      conflicts.push({ code: 'SECTION_PAGE_LIMIT', position });
      break;
    }
    const lockedStart = section?.lockedStartPage;
    const parity = section?.startPageParity;
    let selected: Span[] | undefined;
    let after = cursor;
    for (let start = lockedStart ?? cursor; start + length - 1 <= budget; start++) {
      if (lockedStart && start !== lockedStart) break;
      if (start < cursor || (parity === 'recto' && start % 2 === 0) || (parity === 'verso' && start % 2 === 1)) continue;
      const trial: Span[] = [];
      let next = start;
      for (let k = 0; k < group.length; k++) {
        const a = group[k];
        const pin = fixed.get(a.position);
        if (pin !== undefined && (pin < next || (!k && pin !== start))) break;
        next = pin ?? next;
        const end = next + sizes[k] - 1;
        if (end > budget || (section?.fixedPageCount && end >= start + length)) break;
        trial.push({ position: a.position, start: next, end, locked: Boolean(a.locked || section?.locked) });
        next = end + 1;
      }
      if (trial.length !== group.length) continue;
      next = Math.max(next,start + length);
      if (next - start > (section?.maxPageBudget ?? budget)) continue;
      let occupied = false;
      for (let page = start; page < next; page++) if (blocked.has(page)) { occupied = true; break; }
      if (occupied) continue;
      selected = trial;
      after = next;
      break;
    }
    if (!selected) {
      conflicts.push({ code: 'NO_CONTIGUOUS_SLOT', position, page: lockedStart ?? fixed.get(position) ?? cursor });
      break;
    }
    spans.push(...selected);
    cursor = after;
    i = j;
  }
  for (const s of sections) if (!seen.has(s.sectionId)) conflicts.push({ code: 'SECTION_NOT_SCHEDULED', page: s.lockedStartPage });
  return finish();
}
