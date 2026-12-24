import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openExecutionAuthority, executionAdmissionRequestDigest } from '../src/server/execution-authority-store.js';

const actorId = 'synthetic-actor';
function root(t: test.TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fw-r59-fault-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function prepare(store: ReturnType<typeof openExecutionAuthority>) {
  const run = store.createRun({ actorId, scope: { productionRunId: randomUUID(), operation: 'synthetic' } });
  const approval = store.issueApproval({ runId: run.runId, actorId, expiresAt: Date.now() + 600_000 });
  const input = { runId: run.runId, actorId, approvalId: approval.approvalId, idempotencyKey: 'fault-key',
    requestDigest: executionAdmissionRequestDigest(run.runId, run.scopeDigest, approval.approvalId, 'fault-key') };
  const admission = store.admit(input);
  const reservation = store.reserve({ runId: run.runId, actorId, admissionId: admission.admissionId });
  return { ...run, ...admission, ...reservation, input };
}
function inspect(dir: string, runId: string) {
  const db = new DatabaseSync(join(dir, 'execution-authority-v1.sqlite'));
  try {
    return {
      run: db.prepare('SELECT state,retirement_digest FROM runs WHERE run_id=?').get(runId),
      admissions: db.prepare('SELECT admission_id,state FROM admissions WHERE run_id=?').all(runId),
      reservations: db.prepare('SELECT reservation_id,state,host_slot FROM reservations WHERE run_id=?').all(runId),
      retirements: db.prepare('SELECT * FROM retirements WHERE run_id=?').all(runId),
      audit: db.prepare('SELECT seq,event,detail FROM audit WHERE run_id=? ORDER BY seq').all(runId),
    };
  } finally { db.close(); }
}
function trigger(dir: string, sql: string) {
  const db = new DatabaseSync(join(dir, 'execution-authority-v1.sqlite'));
  try { db.exec(sql); } finally { db.close(); }
}

for (const event of ['dispatch-intent', 'retired', 'finished'] as const) {
  test(`audit failure at ${event} rolls back the entire transition`, t => {
    const dir = root(t);
    const store = openExecutionAuthority({ dataRoot: dir, initialize: true });
    try {
      const r = prepare(store);
      if (event !== 'retired') store.prepareHostLock({ runId: r.runId, reservationId: r.reservationId, hostBinding: { jobId: r.jobId, hostLockId: 'synthetic-lock', runDir: '/tmp/r59-synthetic-run' } });
      if (event === 'finished') store.beginDispatch({ runId: r.runId, reservationId: r.reservationId, hostBinding: { jobId: r.jobId, hostLockId: 'synthetic-lock', runDir: '/tmp/r59-synthetic-run' } });
      const before = inspect(dir, r.runId);
      trigger(dir, `CREATE TRIGGER inject_fault BEFORE INSERT ON audit WHEN NEW.event='${event}'
        BEGIN SELECT RAISE(ABORT,'SYNTHETIC_AUDIT_FAILURE'); END;`);
      const transition = () => {
        if (event === 'dispatch-intent') store.beginDispatch({ runId: r.runId, reservationId: r.reservationId, hostBinding: { jobId: r.jobId, hostLockId: 'synthetic-lock', runDir: '/tmp/r59-synthetic-run' } });
        else if (event === 'retired') store.recoverReservation({ runId: r.runId, actorId, reservationId: r.reservationId });
        else store.finish({ runId: r.runId, reservationId: r.reservationId, outcome: 'succeeded' });
      };
      assert.throws(transition, /SYNTHETIC_AUDIT_FAILURE/);
      assert.deepEqual(inspect(dir, r.runId), before);
      trigger(dir, 'DROP TRIGGER inject_fault');
      transition();
      const after = inspect(dir, r.runId);
      assert.equal(after.audit.length, before.audit.length + 1);
      assert.equal(after.audit.at(-1)?.event, event);
      assert.equal(store.getRun(r.runId, actorId).state,
        event === 'dispatch-intent' ? 'dispatching' : event === 'retired' ? 'retired' : 'succeeded');
      assert.throws(transition);
      assert.deepEqual(store.admit(r.input), { admissionId: r.admissionId, jobId: r.jobId });
      assert.deepEqual(inspect(dir, r.runId), after);
    } finally { store.close(); }
  });
}

test('killed uncommitted SQLite writer leaves no transition or audit and reservation can be recovered', async t => {
  const dir = root(t);
  const store = openExecutionAuthority({ dataRoot: dir, initialize: true });
  const r = prepare(store);
  store.close();
  const before = inspect(dir, r.runId);
  const child = fork(new URL('./fixtures/r59-uncommitted-writer.mjs', import.meta.url),
    [dir, r.runId], { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr?.on('data', c => { stderr += String(c); });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 15_000);
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('message', m => m === 'uncommitted' ? resolve() : reject(new Error('unexpected barrier')));
      child.once('error', reject);
      child.once('exit', (code, signal) => reject(new Error(`writer exited ${code ?? signal}: ${stderr}`)));
    });
    await new Promise<void>((resolve, reject) => {
      child.once('exit', (_code, signal) => signal === 'SIGKILL' ? resolve() : reject(new Error('unexpected exit')));
      if (!child.kill('SIGKILL')) reject(new Error('kill failed'));
    });
  } finally { clearTimeout(timeout); child.kill('SIGKILL'); }
  const reopened = openExecutionAuthority({ dataRoot: dir });
  try {
    assert.deepEqual(inspect(dir, r.runId), before);
    assert.equal(reopened.getRun(r.runId, actorId).state, 'reserved');
    const recovery = reopened.recoverReservation({ runId: r.runId, actorId, reservationId: r.reservationId });
    assert.ok(recovery.retirementDigest);
    assert.throws(() => reopened.beginDispatch({ runId: r.runId, reservationId: r.reservationId, hostBinding: { jobId: r.jobId, hostLockId: 'synthetic-lock', runDir: '/tmp/r59-synthetic-run' } }), /STALE_RESERVATION/);
    assert.deepEqual(reopened.admit(r.input), { admissionId: r.admissionId, jobId: r.jobId });
    assert.equal(reopened.getRun(r.runId, actorId).state, 'retired');
  } finally { reopened.close(); }
});
