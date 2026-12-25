import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openExecutionAuthority, executionAdmissionRequestDigest } from '../src/server/execution-authority-store.ts';

type Store = ReturnType<typeof openExecutionAuthority>;
const hostBinding = (jobId: string) => ({ jobId, hostLockId: 'synthetic-lock', runDir: '/tmp/r59-synthetic-run' });
const actorId = 'synthetic-actor';
function setup(t: test.TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fw-lifecycle-')));
  let clock = 1000;
  const store = openExecutionAuthority({ dataRoot: dir, initialize: true, now: () => clock });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, advance: () => { clock = 2000; } };
}
function approved(store: Store) {
  const run = store.createRun({ actorId, scope: { productionRunId: randomUUID(), operation: 'synthetic' } });
  const approval = store.issueApproval({ runId: run.runId, actorId, expiresAt: 2000 });
  return { ...run, ...approval };
}
function admit(store: Store, run: ReturnType<typeof approved>, key = 'key-1') {
  return store.admit({ runId: run.runId, actorId, approvalId: run.approvalId, idempotencyKey: key,
    requestDigest: executionAdmissionRequestDigest(run.runId, run.scopeDigest, run.approvalId, key) });
}

for (const reason of ['revoke', 'expire'] as const) {
  test(`${reason} before admission prevents use and requires exact successor digest`, t => {
    const { store, advance } = setup(t);
    const run = approved(store);
    if (reason === 'expire') {
      assert.throws(() => store.expireApproval({ ...runIdentity(run), approvalId: run.approvalId }), /NOT_EXPIRED/);
      advance();
      assert.throws(() => admit(store, run), /EXPIRED/);
    }
    const retirement = reason === 'revoke'
      ? store.revokeApproval({ ...runIdentity(run), approvalId: run.approvalId })
      : store.expireApproval({ ...runIdentity(run), approvalId: run.approvalId });
    assert.equal(store.getRun(run.runId, actorId).state, 'retired');
    assert.throws(() => admit(store, run), /INVALID_APPROVAL/);
    assert.throws(() => store.issueApproval({ ...runIdentity(run), expiresAt: 3000 }), /RETIREMENT_MISMATCH/);
    assert.throws(() => store.issueApproval({ ...runIdentity(run), expiresAt: 3000, retirementDigest: 'f'.repeat(64) }), /RETIREMENT_MISMATCH/);
    const successor = store.issueApproval({ ...runIdentity(run), expiresAt: 3000, ...retirement });
    assert.notEqual(successor.approvalId, run.approvalId);
    assert.equal(store.getRun(run.runId, actorId).retirementDigest, retirement.retirementDigest);
  });
}
function runIdentity(run: { runId: string }) { return { runId: run.runId, actorId }; }

for (const reason of ['revoke', 'expire'] as const) {
  test(`${reason} queued admission prevents reservation and replay cannot resurrect it`, t => {
    const { store, advance } = setup(t);
    const run = approved(store), admission = admit(store, run);
    if (reason === 'expire') {
      advance();
      assert.throws(() => store.reserve({ ...runIdentity(run), admissionId: admission.admissionId }), /EXPIRED/);
    }
    const retirement = reason === 'revoke'
      ? store.revokeApproval({ ...runIdentity(run), approvalId: run.approvalId })
      : store.expireApproval({ ...runIdentity(run), approvalId: run.approvalId });
    assert.ok(retirement.retirementDigest);
    assert.deepEqual(admit(store, run), admission);
    assert.equal(store.getAdmission(run.runId, actorId, admission.admissionId).state, 'retired');
    assert.throws(() => store.reserve({ ...runIdentity(run), admissionId: admission.admissionId }), /INVALID_STATE/);
  });
}

test('reserved work can be retired before intent and stale dispatch is refused', t => {
  const { store } = setup(t);
  const run = approved(store), a = admit(store, run);
  const r = store.reserve({ ...runIdentity(run), admissionId: a.admissionId });
  const retirement = store.recoverReservation({ ...runIdentity(run), ...r });
  assert.throws(() => store.beginDispatch({ runId: run.runId, ...r, hostBinding: hostBinding(a.jobId) }), /STALE_RESERVATION/);
  const p = store.issueApproval({ ...runIdentity(run), expiresAt: 3000, ...retirement });
  const successor = admit(store, { ...run, ...p }, 'key-2');
  const next = store.reserve({ ...runIdentity(run), admissionId: successor.admissionId });
  store.prepareHostLock({ runId: run.runId, ...next, hostBinding: hostBinding(successor.jobId) });
  store.beginDispatch({ runId: run.runId, ...next, hostBinding: hostBinding(successor.jobId) });
  assert.throws(() => store.recoverReservation({ ...runIdentity(run), ...next }), /NOT_RETIRABLE/);
  assert.throws(() => store.revokeApproval({ ...runIdentity(run), ...p }), /NOT_RETIRABLE/);
  assert.throws(() => store.beginDispatch({ runId: run.runId, ...next, hostBinding: hostBinding(successor.jobId) }), /STALE_RESERVATION/);
});

test('expiry at reserved boundary prevents dispatch and allows explicit retirement', t => {
  const { store, advance } = setup(t);
  const run = approved(store), a = admit(store, run);
  const r = store.reserve({ ...runIdentity(run), admissionId: a.admissionId });
  advance();
  assert.throws(() => store.beginDispatch({ runId: run.runId, ...r, hostBinding: hostBinding(a.jobId) }), /EXPIRED/);
  store.expireApproval({ ...runIdentity(run), approvalId: run.approvalId });
  assert.throws(() => store.beginDispatch({ runId: run.runId, ...r, hostBinding: hostBinding(a.jobId) }), /STALE_RESERVATION/);
});

test('actor mismatch cannot revoke, expire, recover, or inspect authority', t => {
  const { store, advance } = setup(t);
  const run = approved(store), a = admit(store, run);
  const r = store.reserve({ ...runIdentity(run), admissionId: a.admissionId });
  const wrong = { runId: run.runId, actorId: 'other-actor' };
  assert.throws(() => store.revokeApproval({ ...wrong, approvalId: run.approvalId }), /RUN_NOT_FOUND/);
  assert.throws(() => store.recoverReservation({ ...wrong, ...r }), /RUN_NOT_FOUND/);
  assert.throws(() => store.getAdmission(run.runId, wrong.actorId, a.admissionId), /RUN_NOT_FOUND/);
  advance();
  assert.throws(() => store.expireApproval({ ...wrong, approvalId: run.approvalId }), /RUN_NOT_FOUND/);
  assert.equal(store.getRun(run.runId, actorId).state, 'reserved');
});

test('unknown after dispatch retains host slot and cannot be recovered or retired', t => {
  const { store } = setup(t);
  const run = approved(store), a = admit(store, run);
  const r = store.reserve({ ...runIdentity(run), admissionId: a.admissionId });
  store.prepareHostLock({ runId: run.runId, ...r, hostBinding: hostBinding(a.jobId) });
  store.beginDispatch({ runId: run.runId, ...r, hostBinding: hostBinding(a.jobId) });
  store.finish({ runId: run.runId, ...r, outcome: 'unknown' });
  assert.equal(store.getRun(run.runId, actorId).state, 'unknown');
  assert.throws(() => store.recoverReservation({ ...runIdentity(run), ...r }), /NOT_RETIRABLE/);
  assert.throws(() => store.revokeApproval({ ...runIdentity(run), approvalId: run.approvalId }), /NOT_RETIRABLE/);
  const other = approved(store), queued = admit(store, other);
  assert.throws(() => store.reserve({ ...runIdentity(other), admissionId: queued.admissionId }), /HOST_BUSY/);
});
