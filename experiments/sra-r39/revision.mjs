const fail = (code) => { throw new Error(code); };
// Prototype only. Durable generation/incarnation advancement must share the mutation transaction.
export class RevisionLedgerPrototype {
  #generation = 0; #incarnation; #plans = new Map();
  constructor(incarnation, plans = []) { if (typeof incarnation !== 'string' || !incarnation) fail('INCARNATION_REQUIRED'); this.#incarnation = incarnation; for (const plan of plans) this.#plans.set(plan.planId, structuredClone(plan)); }
  read(planId) { const plan = this.#plans.get(planId); return plan ? { plan: structuredClone(plan), revision: { incarnation: this.#incarnation, generation: this.#generation } } : null; }
  commit(planId, expected, nextPlan, outcome = 'committed') {
    if (outcome === 'uncertain') fail('COMMIT_OUTCOME_UNCERTAIN'); if (outcome === 'failed') fail('COMMIT_FAILED');
    const current = this.#plans.get(planId);
    if (!current || expected.incarnation !== this.#incarnation || expected.generation !== this.#generation || current.version !== expected.version) fail('REVISION_CONFLICT');
    if (nextPlan.planId !== planId || nextPlan.projectId !== current.projectId || nextPlan.version !== current.version + 1) fail('PLAN_IDENTITY_OR_VERSION_INVALID');
    this.#plans.set(planId, structuredClone(nextPlan)); this.#generation += 1; return this.read(planId);
  }
  restore(snapshot, newIncarnation) {
    if (!newIncarnation || newIncarnation === this.#incarnation) fail('RESTORE_MUST_ADVANCE_INCARNATION');
    this.#plans = new Map(snapshot.map((plan) => [plan.planId, structuredClone(plan)])); this.#incarnation = newIncarnation; this.#generation += 1;
  }
}
