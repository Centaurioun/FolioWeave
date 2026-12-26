import test from 'node:test'; import assert from 'node:assert/strict';
import { assertContinuationBinding, decodeContinuation, encodeContinuation, reconstructRecords } from '../../experiments/sra-r39/contracts.mjs';
import { RevisionLedgerPrototype } from '../../experiments/sra-r39/revision.mjs';
import { ProjectPlanIndexPrototype } from '../../experiments/sra-r39/access.mjs';
const err = (code) => (error) => error.message === code;
const plan = (planId, projectId, version = 1) => ({ planId, projectId, version, text: 'synthetic' });
test('contract: bound continuation and exact reconstruction reject hostile or incomplete input', () => {
  const token = encodeContinuation({ projectId: 'p1', planId: 'i1', version: 4, cursor: 10, limit: 25 }); const decoded = decodeContinuation(token);
  assert.deepEqual(assertContinuationBinding(decoded, { projectId: 'p1', planId: 'i1', version: 4 }), { cursor: 10, limit: 25 });
  assert.throws(() => assertContinuationBinding(decoded, { projectId: 'p2', planId: 'i1', version: 4 }), err('CURSOR_SCOPE_MISMATCH'));
  assert.throws(() => assertContinuationBinding(decoded, { projectId: 'p1', planId: 'i1', version: 5 }), err('CURSOR_STALE'));
  assert.throws(() => decodeContinuation('%%%'), err('CURSOR_INVALID'));
  const altered = Buffer.from(JSON.stringify({ projectId: 'p1', planId: 'i1', version: 4, cursor: 10, limit: 100000 })).toString('base64url');
  assert.throws(() => assertContinuationBinding(decodeContinuation(altered), { projectId: 'p1', planId: 'i1', version: 4 }), err('CURSOR_INVALID'));
  assert.throws(() => encodeContinuation({ projectId: 'p1', planId: 'i1', version: 4, cursor: -1, limit: 25 }), err('PAGE_BOUNDS_INVALID'));
  const records = [{ id: 'a', body: 'x'.repeat(1_000_000) }, { id: 'b', body: 'synthetic' }];
  assert.deepEqual(reconstructRecords({ records, pageSize: 2, expected: { total: 2, pageCount: 1 } }), records);
  assert.throws(() => reconstructRecords({ records: records.slice(0, 1), pageSize: 2, expected: { total: 2, pageCount: 1 } }), err('INCOMPLETE_RESULT'));
  assert.throws(() => reconstructRecords({ records: [{ id: 'a' }, { id: 'a' }], pageSize: 2, expected: { total: 2, pageCount: 1 } }), err('RECORD_IDENTITY_INVALID'));
});
test('revision: stale writes, failed or uncertain mutations, identity change and restore ABA reject', () => {
  const ledger = new RevisionLedgerPrototype('inc-a', [plan('i1', 'p1')]); const read = ledger.read('i1');
  const next = ledger.commit('i1', { ...read.revision, version: 1 }, plan('i1', 'p1', 2)); assert.equal(next.plan.version, 2);
  assert.throws(() => ledger.commit('i1', { ...read.revision, version: 1 }, plan('i1', 'p1', 2)), err('REVISION_CONFLICT'));
  assert.throws(() => ledger.commit('i1', { ...next.revision, version: 2 }, plan('i1', 'p2', 3)), err('PLAN_IDENTITY_OR_VERSION_INVALID'));
  assert.throws(() => ledger.commit('i1', { ...next.revision, version: 2 }, plan('i1', 'p1', 3), 'failed'), err('COMMIT_FAILED'));
  assert.throws(() => ledger.commit('i1', { ...next.revision, version: 2 }, plan('i1', 'p1', 3), 'uncertain'), err('COMMIT_OUTCOME_UNCERTAIN'));
  const before = ledger.read('i1'); ledger.restore([plan('i1', 'p1')], 'inc-b');
  assert.throws(() => ledger.commit('i1', { ...before.revision, version: 2 }, plan('i1', 'p1', 3)), err('REVISION_CONFLICT'));
});
test('access: project scope and bounded page work hold across unrelated cardinality', () => {
  const plans = Array.from({ length: 10_000 }, (_, i) => plan(`plan-${String(i).padStart(5, '0')}`, i % 10 === 0 ? 'selected' : 'other'));
  const index = new ProjectPlanIndexPrototype(plans); const page = index.page('selected', { cursor: 100, limit: 25 });
  assert.equal(page.total, 1_000); assert.equal(page.recordsVisited, 25); assert.equal(page.recordsReturned, 25); assert.ok(page.indexEntriesVisited <= 35);
  assert.ok(page.bytesSerialized > 0); assert.ok(page.items.every((item) => item.projectId === 'selected'));
  assert.equal(index.page('missing').total, 0); assert.throws(() => index.page('selected', { cursor: -1 }), err('PAGE_REQUEST_INVALID'));
});
