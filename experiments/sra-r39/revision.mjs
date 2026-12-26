const fail = (code) => { throw new Error(code); };
function validRevision(expected, current, planId, plan) {
  if (!current || expected.incarnation !== current.incarnation || expected.generation !== current.generation || plan.version !== expected.version) fail('REVISION_CONFLICT');
}

// Process-local publication prototype. It cannot establish disk/restart or cross-process atomicity.
export class RevisionLedgerPrototype {
  #generation = 0; #incarnation; #plans = new Map();
  constructor(incarnation, plans = []) { if (typeof incarnation !== 'string' || !incarnation) fail('INCARNATION_REQUIRED'); this.#incarnation = incarnation; for (const plan of plans) this.#plans.set(plan.planId, structuredClone(plan)); }
  read(planId) { const plan = this.#plans.get(planId); return plan ? { plan: structuredClone(plan), revision: { incarnation: this.#incarnation, generation: this.#generation } } : null; }
  commit(planId, expected, nextPlan, outcome = 'committed') {
    if (outcome === 'failed') fail('COMMIT_FAILED');
    const current = this.#plans.get(planId); validRevision(expected, { incarnation: this.#incarnation, generation: this.#generation }, planId, current);
    if (nextPlan.planId !== planId || nextPlan.projectId !== current.projectId || nextPlan.version !== current.version + 1) fail('PLAN_IDENTITY_OR_VERSION_INVALID');
    if (outcome === 'uncertain-before') fail('COMMIT_OUTCOME_UNCERTAIN');
    this.#plans.set(planId, structuredClone(nextPlan)); this.#generation += 1;
    if (outcome === 'uncertain-after') fail('COMMIT_OUTCOME_UNCERTAIN');
    return this.read(planId);
  }
  reconcile(planId, expected, intendedPlan) {
    const current = this.read(planId);
    if (!current) return { outcome: 'missing' };
    if (current.plan.version === expected.version && current.revision.generation === expected.generation && current.revision.incarnation === expected.incarnation) return { outcome: 'not-committed', current };
    if (current.plan.version === intendedPlan.version && current.plan.projectId === intendedPlan.projectId && current.revision.generation === expected.generation + 1 && current.revision.incarnation === expected.incarnation) return { outcome: 'committed', current };
    return { outcome: 'indeterminate', current };
  }
  restore(snapshot, newIncarnation) {
    if (!newIncarnation || newIncarnation === this.#incarnation) fail('RESTORE_MUST_ADVANCE_INCARNATION');
    this.#plans = new Map(snapshot.map((plan) => [plan.planId, structuredClone(plan)])); this.#incarnation = newIncarnation; this.#generation += 1;
  }
}

// Synthetic shared authoritative store: compare, plan data and generation publish atomically.
export class TransactionBoundStorePrototype {
  #generation = 0; #incarnation; #plans = new Map();
  constructor(incarnation, plans = []) { this.#incarnation = incarnation; for (const plan of plans) this.#plans.set(plan.planId, structuredClone(plan)); }
  read(planId) { const plan = this.#plans.get(planId); return plan ? { plan: structuredClone(plan), revision: { incarnation: this.#incarnation, generation: this.#generation } } : null; }
  commit(planId, expected, nextPlan) {
    const current = this.#plans.get(planId); validRevision(expected, { incarnation: this.#incarnation, generation: this.#generation }, planId, current);
    if (!current || nextPlan.planId !== planId || nextPlan.projectId !== current.projectId || nextPlan.version !== current.version + 1) fail('PLAN_IDENTITY_OR_VERSION_INVALID');
    this.#plans.set(planId, structuredClone(nextPlan)); this.#generation += 1; return this.read(planId);
  }
  restore(snapshot, newIncarnation) {
    if (!newIncarnation || newIncarnation === this.#incarnation) fail('RESTORE_MUST_ADVANCE_INCARNATION');
    this.#plans = new Map(snapshot.map((plan) => [plan.planId, structuredClone(plan)])); this.#incarnation = newIncarnation; this.#generation += 1;
  }
}
