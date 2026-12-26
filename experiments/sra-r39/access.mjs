const fail = (code) => { throw new Error(code); };
// Synthetic project index. Cursor is a position hint only and grants no authority.
export class ProjectPlanIndexPrototype {
  #byProject = new Map(); #idsByProject = new Map();
  constructor(plans = []) { for (const plan of plans) this.upsert(plan); }
  upsert(plan) {
    if (!plan || typeof plan.projectId !== 'string' || typeof plan.planId !== 'string') fail('PLAN_IDENTITY_INVALID');
    const bucket = this.#byProject.get(plan.projectId) ?? new Map();
    if (!bucket.has(plan.planId)) {
      const ids = this.#idsByProject.get(plan.projectId) ?? []; let low = 0, high = ids.length;
      while (low < high) { const mid = (low + high) >>> 1; if (ids[mid].localeCompare(plan.planId) < 0) low = mid + 1; else high = mid; }
      ids.splice(low, 0, plan.planId); this.#idsByProject.set(plan.projectId, ids);
    }
    bucket.set(plan.planId, structuredClone(plan)); this.#byProject.set(plan.projectId, bucket);
  }
  page(projectId, { cursor = 0, limit = 50 } = {}) {
    if (typeof projectId !== 'string' || !projectId || !Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('PAGE_REQUEST_INVALID');
    const bucket = this.#byProject.get(projectId); const ids = this.#idsByProject.get(projectId) ?? [];
    const selectedIds = ids.slice(cursor, cursor + limit); const items = selectedIds.map((id) => structuredClone(bucket.get(id)));
    return { items, nextCursor: cursor + items.length < ids.length ? cursor + items.length : null, total: ids.length, recordsVisited: items.length, recordsReturned: items.length, indexEntriesVisited: Math.ceil(Math.log2(ids.length + 1)) + items.length, bytesSerialized: Buffer.byteLength(JSON.stringify(items)) };
  }
  projectCount(projectId) { return this.#byProject.get(projectId)?.size ?? 0; }
}
