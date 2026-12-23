import assert from 'node:assert/strict';
import test from 'node:test';

type Binding = { actor: string; approval: string; operation: string; document: string; story: string; source: string; targetVersion: number };
type Claim = { binding: Binding; state: 'claimed' | 'reconciling' | 'completed' };

function claimOnce(existing: Claim | undefined, requested: Binding): { claim?: Claim; error?: string } {
  if (existing) return { error: existing.state === 'completed' ? 'ALREADY_COMPLETED' : 'RECONCILIATION_REQUIRED' };
  return { claim: { binding: structuredClone(requested), state: 'claimed' } };
}

function validateFreshBinding(approved: Binding, current: Binding): boolean {
  return JSON.stringify(approved) === JSON.stringify(current);
}

const base: Binding = { actor: 'actor-synthetic', approval: 'approval-synthetic', operation: 'operation-synthetic', document: 'document-synthetic', story: 'story-synthetic', source: 'sha256-synthetic-v1', targetVersion: 4 };

test('FW-1.1.2 design model: exact document and Story are bound', () => {
  assert.equal(validateFreshBinding(base, { ...base, document: 'other-document' }), false);
  assert.equal(validateFreshBinding(base, { ...base, story: 'other-story' }), false);
});

test('FW-1.1.2 design model: stale target version is rejected', () => {
  assert.equal(validateFreshBinding(base, { ...base, targetVersion: 5 }), false);
});

test('FW-1.1.2 design model: serialized in-memory claim admits only the first request', () => {
  const winner = claimOnce(undefined, base);
  const concurrent = claimOnce(winner.claim, base);
  assert.ok(winner.claim);
  assert.equal(concurrent.error, 'RECONCILIATION_REQUIRED');
});

test('FW-1.1.2 design model: crash after durable claim requires reconciliation', () => {
  const afterClaim: Claim = { binding: base, state: 'reconciling' };
  assert.equal(claimOnce(afterClaim, base).error, 'RECONCILIATION_REQUIRED');
});

test('FW-1.1.2 design model: unknown outcome cannot be blindly retried', () => {
  const unknown: Claim = { binding: base, state: 'reconciling' };
  assert.equal(claimOnce(unknown, base).error, 'RECONCILIATION_REQUIRED');
});

test('FW-1.1.2 design model: altered actor, operation, approval or source binding is rejected', () => {
  for (const changed of [
    { ...base, actor: 'other-actor' },
    { ...base, approval: 'other-approval' },
    { ...base, operation: 'other-operation' },
    { ...base, source: 'sha256-synthetic-v2' },
  ]) assert.equal(validateFreshBinding(base, changed), false);
});
