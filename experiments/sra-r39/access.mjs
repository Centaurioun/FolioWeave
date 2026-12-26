const fail = (code) => { throw new Error(code); };
const compare = (a, b) => a.localeCompare(b);
function metrics(items, total, visits, indexVisits, cursor, limit) {
  const selected = items.slice(cursor, cursor + limit);
  return { items: selected.map((item) => structuredClone(item)), total, nextCursor: cursor + selected.length < total ? cursor + selected.length : null,
    recordsVisited: visits, recordsReturned: selected.length, indexEntriesVisited: indexVisits, bytesSerialized: Buffer.byteLength(JSON.stringify(selected)) };
}

// Baseline matching repository-wide Map iteration followed by project filtering.
export class GlobalScanPrototype {
  #records;
  constructor(plans = []) { this.#records = new Map(plans.map((plan) => [plan.planId, structuredClone(plan)])); }
  page(projectId, { cursor = 0, limit = 50 } = {}) {
    validate(projectId, cursor, limit);
    const selected = [];
    for (const plan of this.#records.values()) if (plan.projectId === projectId) selected.push(plan);
    selected.sort((a, b) => compare(a.planId, b.planId));
    return metrics(selected, selected.length, this.#records.size, selected.length, cursor, limit);
  }
  upsert(plan) { this.#records.set(plan.planId, structuredClone(plan)); }
  get size() { return this.#records.size; }
}

// Project-local ordered index: O(log n) insertion search + O(n) array shift, page reads O(page size).
export class SortedBucketPrototype {
  #byProject = new Map(); #idsByProject = new Map();
  constructor(plans = []) { for (const plan of plans) this.upsert(plan); }
  upsert(plan) {
    validatePlan(plan); const bucket = this.#byProject.get(plan.projectId) ?? new Map();
    if (!bucket.has(plan.planId)) {
      const ids = this.#idsByProject.get(plan.projectId) ?? []; let low = 0, high = ids.length;
      while (low < high) { const mid = (low + high) >>> 1; if (compare(ids[mid], plan.planId) < 0) low = mid + 1; else high = mid; }
      ids.splice(low, 0, plan.planId); this.#idsByProject.set(plan.projectId, ids);
    }
    bucket.set(plan.planId, structuredClone(plan)); this.#byProject.set(plan.projectId, bucket);
  }
  page(projectId, { cursor = 0, limit = 50 } = {}) {
    validate(projectId, cursor, limit); const bucket = this.#byProject.get(projectId); const ids = this.#idsByProject.get(projectId) ?? [];
    const selectedIds = ids.slice(cursor, cursor + limit); const items = selectedIds.map((id) => structuredClone(bucket.get(id)));
    return { items, total: ids.length, nextCursor: cursor + items.length < ids.length ? cursor + items.length : null,
      recordsVisited: items.length, recordsReturned: items.length, indexEntriesVisited: items.length, bytesSerialized: Buffer.byteLength(JSON.stringify(items)) };
  }
  get size() { let count = 0; for (const bucket of this.#byProject.values()) count += bucket.size; return count; }
}

// Lower mutation cost; sorts the complete selected-project bucket on every read.
export class MapSortOnReadPrototype {
  #byProject = new Map();
  constructor(plans = []) { for (const plan of plans) this.upsert(plan); }
  upsert(plan) { validatePlan(plan); const bucket = this.#byProject.get(plan.projectId) ?? new Map(); bucket.set(plan.planId, structuredClone(plan)); this.#byProject.set(plan.projectId, bucket); }
  page(projectId, { cursor = 0, limit = 50 } = {}) {
    validate(projectId, cursor, limit); const bucket = this.#byProject.get(projectId); const all = bucket ? [...bucket.values()] : [];
    all.sort((a, b) => compare(a.planId, b.planId));
    return metrics(all, all.length, all.length, all.length, cursor, limit);
  }
  get size() { let count = 0; for (const bucket of this.#byProject.values()) count += bucket.size; return count; }
}
function validate(projectId, cursor, limit) {
  if (typeof projectId !== 'string' || !projectId || !Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('PAGE_REQUEST_INVALID');
}
function validatePlan(plan) { if (!plan || typeof plan.projectId !== 'string' || typeof plan.planId !== 'string') fail('PLAN_IDENTITY_INVALID'); }
