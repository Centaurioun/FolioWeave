import test from 'node:test'; import assert from 'node:assert/strict';
import { ClientCursorSchema, CursorClaimsSchema, PlanDetailSchema, PlanSummarySchema, StructuredErrorSchema, decodeClientCursor, encodeClientCursor, queryFingerprint, reconstructRecords } from '../../experiments/sra-r39/contracts.mjs';
import { issueAuthenticatedCursor, TraversalStatePrototype, verifyAuthenticatedCursor } from '../../experiments/sra-r39/cursor-modes.mjs';
import { RevisionLedgerPrototype, TransactionBoundStorePrototype } from '../../experiments/sra-r39/revision.mjs';
import { SortedBucketPrototype } from '../../experiments/sra-r39/access.mjs';
const err = (code) => (error) => error.message === code;
const plan = (planId, projectId, version = 1) => ({ planId, projectId, version, text: 'synthetic' });
const revision = { incarnation: 'inc-a', generation: 8 };
const queryHash = queryFingerprint({ projectId: 'p1', filters: { status: 'proposed', title: 'öykü' } });
const claims = { projectId: 'p1', resource: 'issue-plans', revision, queryHash, sort: 'planId-ascending', afterPlanId: 'plan-4', limit: 25 };
const current = { projectId: 'p1', resource: 'issue-plans', revision, queryHash, sort: 'planId-ascending' };

test('EXP-01 schemas, canonical query binding, stale/scope rejection and lossless reconstruction', () => {
  assert.equal(PlanSummarySchema.parse({ projectId: 'p1', planId: 'i1', issueTitle: 'Demo', issueNumber: '48', version: 2, status: 'proposed', targetPageBudget: 64, updatedAt: '2026-12-26T00:00:00Z' }).planId, 'i1');
  const detail = { projectId: 'p1', planId: 'i1', revision, plan: { large: 'x'.repeat(1_000_000), unicode: 'İstanbul 📰', blocks: [null, 0, { ordered: true }] } };
  assert.deepEqual(PlanDetailSchema.parse(detail), detail);
  assert.throws(() => PlanDetailSchema.parse({ ...detail, plan: { nonJson: 1n } }), /bigint|expected/i);
  assert.deepEqual(StructuredErrorSchema.parse({ code: 'CURSOR_STALE', retryable: true, message: 'Refresh traversal.' }).code, 'CURSOR_STALE');
  assert.throws(() => StructuredErrorSchema.parse({ code: 'SECRET_LEAK', retryable: false, message: 'x' }), /Invalid option/);
  const token = encodeClientCursor(claims);
  assert.deepEqual(decodeClientCursor(token, current), claims);
  assert.equal(CursorClaimsSchema.parse(claims).limit, 25);
  assert.equal(ClientCursorSchema.parse(JSON.parse(Buffer.from(token, 'base64url'))).integrity, 'none');
  assert.equal(queryFingerprint({ projectId: 'p1', filters: { title: 'öykü', status: 'proposed' } }), queryHash);
  assert.throws(() => decodeClientCursor(token, { ...current, projectId: 'p2' }), err('CURSOR_SCOPE_MISMATCH'));
  assert.throws(() => decodeClientCursor(token, { ...current, revision: { incarnation: 'inc-a', generation: 9 } }), err('CURSOR_STALE'));
  assert.throws(() => decodeClientCursor(token, { ...current, sort: 'createdAt-desc' }), err('CURSOR_SCOPE_MISMATCH'));
  assert.throws(() => decodeClientCursor(token, { ...current, queryHash: '0'.repeat(64) }), err('QUERY_MISMATCH'));
  const editableClaims = { ...claims, afterPlanId: 'forged-skip-is-parseable' };
  const forged = Buffer.from(JSON.stringify({ version: 1, claims: editableClaims, integrity: 'none' })).toString('base64url');
  assert.equal(decodeClientCursor(forged, current).afterPlanId, 'forged-skip-is-parseable', 'client-carried state is alterable; authorization and result completeness remain server responsibilities');
  assert.throws(() => decodeClientCursor('x'.repeat(2049), current), err('INVALID_CURSOR'));
  assert.throws(() => encodeClientCursor({ ...claims, limit: 101 }), /Too big/);
  const records = [{ id: 'a', body: 'x'.repeat(1_000_000), rich: { unicode: 'Ā' } }, { id: 'b', body: 'synthetic' }];
  assert.deepEqual(reconstructRecords({ records, pageSize: 2, expected: { total: 2, pageCount: 1 } }), records);
  assert.throws(() => reconstructRecords({ records: records.slice(0, 1), pageSize: 2, expected: { total: 2, pageCount: 1 } }), err('INCOMPLETE_RESULT'));
  assert.throws(() => reconstructRecords({ records: [{ id: 'a' }, { id: 'a' }], pageSize: 2, expected: { total: 2, pageCount: 1 } }), err('RECORD_IDENTITY_INVALID'));
});

test('EXP-01 cursor integrity alternatives distinguish authority and lifecycle', () => {
  const signer = (value) => `test-signed:${Buffer.from(value).toString('base64url')}`;
  const verifier = (token) => { if (!token.startsWith('test-signed:')) throw new Error('bad signature'); return Buffer.from(token.slice(12), 'base64url').toString(); };
  const authenticated = issueAuthenticatedCursor(claims, signer);
  assert.deepEqual(verifyAuthenticatedCursor(authenticated, verifier, current), claims);
  assert.throws(() => verifyAuthenticatedCursor('forged', verifier, current), /bad signature/);
  let now = 1000; const stateStore = new TraversalStatePrototype({ now: () => now, ttlMs: 50 });
  const id = stateStore.issue(claims); assert.deepEqual(stateStore.resolve(id, current), claims); assert.equal(stateStore.size, 1);
  now += 51; assert.throws(() => stateStore.resolve(id, current), err('CURSOR_STATE_EXPIRED_OR_MISSING')); assert.equal(stateStore.size, 0);
  assert.throws(() => issueAuthenticatedCursor(claims), err('AUTHORITY_CALLBACK_REQUIRED'));
});

test('EXP-02 stale writes, failure/uncertain state, identity changes and restore ABA reject', () => {
  const ledger = new RevisionLedgerPrototype('inc-a', [plan('i1', 'p1')]); const read = ledger.read('i1');
  const next = ledger.commit('i1', { ...read.revision, version: 1 }, plan('i1', 'p1', 2)); assert.equal(next.plan.version, 2);
  assert.throws(() => ledger.commit('i1', { ...read.revision, version: 1 }, plan('i1', 'p1', 2)), err('REVISION_CONFLICT'));
  assert.throws(() => ledger.commit('i1', { ...next.revision, version: 2 }, plan('i1', 'p2', 3)), err('PLAN_IDENTITY_OR_VERSION_INVALID'));
  assert.throws(() => ledger.commit('i1', { ...next.revision, version: 2 }, plan('i1', 'p1', 3), 'failed'), err('COMMIT_FAILED'));
  const intended = plan('i1', 'p1', 3);
  assert.throws(() => ledger.commit('i1', { ...next.revision, version: 2 }, intended, 'uncertain-before'), err('COMMIT_OUTCOME_UNCERTAIN'));
  assert.equal(ledger.reconcile('i1', { ...next.revision, version: 2 }, intended).outcome, 'not-committed');
  assert.throws(() => ledger.commit('i1', { ...next.revision, version: 2 }, intended, 'uncertain-after'), err('COMMIT_OUTCOME_UNCERTAIN'));
  assert.equal(ledger.reconcile('i1', { ...next.revision, version: 2 }, intended).outcome, 'committed');
  const before = ledger.read('i1'); ledger.restore([plan('i1', 'p1')], 'inc-b');
  assert.throws(() => ledger.commit('i1', { ...before.revision, version: 2 }, plan('i1', 'p1', 3)), err('REVISION_CONFLICT'));
});

test('EXP-03 project-scoped page record counters remain independent of unrelated projects', () => {
  const plans = Array.from({ length: 10_000 }, (_, i) => plan(`plan-${String(i).padStart(5, '0')}`, i % 10 === 0 ? 'selected' : `other-${i % 20}`));
  const index = new SortedBucketPrototype(plans); const page = index.page('selected', { cursor: 100, limit: 25 });
  assert.equal(page.total, 1_000); assert.equal(page.recordsVisited, 25); assert.equal(page.recordsReturned, 25); assert.ok(page.indexEntriesVisited <= 35);
  assert.ok(page.bytesSerialized > 0); assert.ok(page.items.every((item) => item.projectId === 'selected'));
  assert.equal(index.page('missing').total, 0); assert.throws(() => index.page('selected', { cursor: -1 }), err('PAGE_REQUEST_INVALID'));
});

test('EXP-02 transaction-bound shared store rejects a concurrent stale writer and restore ABA', () => {
  const store = new TransactionBoundStorePrototype('inc-a', [plan('i1', 'p1')]);
  const writerA = store.read('i1'); const writerB = store.read('i1');
  const committed = store.commit('i1', { ...writerA.revision, version: 1 }, plan('i1', 'p1', 2));
  assert.equal(committed.plan.version, 2);
  assert.throws(() => store.commit('i1', { ...writerB.revision, version: 1 }, plan('i1', 'p1', 2)), err('REVISION_CONFLICT'));
  store.restore([plan('i1', 'p1')], 'inc-b');
  assert.throws(() => store.commit('i1', { ...writerA.revision, version: 1 }, plan('i1', 'p1', 2)), err('REVISION_CONFLICT'));
});
