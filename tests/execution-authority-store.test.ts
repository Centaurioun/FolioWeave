import test from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, cpSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fork, type ChildProcess } from 'node:child_process';
import { openExecutionAuthority, executionAdmissionRequestDigest } from '../src/server/execution-authority-store.ts';

type Store = ReturnType<typeof openExecutionAuthority>;
const digest = (c: string) => c.repeat(64);
const actorId = 'actor-1';
function root(t: test.TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fw-r59-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function prepare(store: Store) {
  const run = store.createRun({ actorId, scope: { productionRunId: randomUUID(), projectId: 'synthetic', operation: 'inspect' } });
  const approval = store.issueApproval({ runId: run.runId, actorId, expiresAt: Date.now() + 600_000 });
  const admission = store.admit({ runId: run.runId, actorId, approvalId: approval.approvalId,
    idempotencyKey: 'key-1', requestDigest: executionAdmissionRequestDigest(run.runId, run.scopeDigest, approval.approvalId, 'key-1') });
  return { ...run, ...approval, ...admission };
}
type Action = 'reserve' | 'retire' | 'beginDispatch';
type Reply = { type: string; ok: boolean; result?: Record<string, string>; error?: string };
function child(dataRoot: string, action: Action, args: Record<string, string>) {
  const proc = fork(new URL('./fixtures/r59-authority-child.ts', import.meta.url),
    [JSON.stringify({ dataRoot, action, args })], { execArgv: ['--experimental-strip-types'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  proc.stderr?.on('data', chunk => { stderr += String(chunk); });
  let readyResolve!: () => void;
  let resultResolve!: (r: Reply) => void;
  let readyReject!: (e: Error) => void;
  let resultReject!: (e: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const result = new Promise<Reply>((resolve, reject) => { resultResolve = resolve; resultReject = reject; });
  // A killed child may never produce a result.
  void result.catch(() => {});
  const timer = setTimeout(() => { proc.kill('SIGKILL'); }, 20_000);
  proc.on('message', (message: unknown) => {
    const msg = message as Reply;
    if (msg.type === 'ready') readyResolve();
    if (msg.type === 'result') resultResolve(msg);
  });
  proc.on('exit', (code, signal) => {
    clearTimeout(timer);
    const error = new Error(`child exited ${code ?? signal}: ${stderr}`);
    readyReject(error);
    resultReject(error);
  });
  proc.on('error', error => { readyReject(error); resultReject(error); });
  return { proc, ready, result, go: () => proc.send('go') };
}
async function killAtBarrier(proc: ChildProcess) {
  if (proc.exitCode !== null || proc.signalCode !== null) throw new Error('child exited before crash barrier');
  await new Promise<void>((resolve, reject) => {
    proc.once('exit', (_code, signal) => signal === 'SIGKILL' ? resolve() : reject(new Error('unexpected child exit')));
    if (!proc.kill('SIGKILL')) reject(new Error('could not kill child'));
  });
}
async function race(dir: string, actions: { action: Action; args: Record<string, string> }[]) {
  const children = actions.map(a => child(dir, a.action, a.args));
  try {
    await Promise.all(children.map(c => c.ready));
    children.forEach(c => c.go());
    return await Promise.all(children.map(c => c.result));
  } finally {
    children.forEach(c => c.proc.kill());
  }
}

test('production run identity is mandatory and unique', t => {
  const store = openExecutionAuthority({ dataRoot: root(t), initialize: true });
  try {
    assert.throws(() => store.createRun({ actorId, scope: { projectId: 'synthetic' } }));
    const scope = { productionRunId: randomUUID(), projectId: 'synthetic' };
    const run = store.createRun({ actorId, scope });
    assert.deepEqual(store.createRun({ actorId, scope }), run);
    assert.throws(() => store.createRun({ actorId: 'other', scope }));
    assert.throws(() => store.createRun({ actorId, scope: { ...scope, projectId: 'different' } }));
  } finally { store.close(); }
});

test('admission replay is stable and conflicting payload or actor cannot reuse authority', t => {
  const dir = root(t);
  const store = openExecutionAuthority({ dataRoot: dir, initialize: true });
  try {
    const run = prepare(store);
    const input = { runId: run.runId, actorId, approvalId: run.approvalId, idempotencyKey: 'key-1',
      requestDigest: executionAdmissionRequestDigest(run.runId, run.scopeDigest, run.approvalId, 'key-1') };
    assert.deepEqual(store.admit(input), { admissionId: run.admissionId, jobId: run.jobId });
    assert.throws(() => store.admit({ ...input, requestDigest: digest('b') }));
    assert.throws(() => store.admit({ ...input, actorId: 'other' }));
    assert.throws(() => store.getRun(run.runId, 'other'));
  } finally { store.close(); }
});

test('retired authority requires its exact causal successor digest', t => {
  const dir = root(t);
  const store = openExecutionAuthority({ dataRoot: dir, initialize: true });
  try {
    const run = prepare(store);
    const retirement = store.retire({ runId: run.runId, actorId, admissionId: run.admissionId });
    assert.throws(() => store.reserve({ runId: run.runId, actorId, admissionId: run.admissionId }));
    assert.throws(() => store.issueApproval({ runId: run.runId, actorId, expiresAt: Date.now() + 600_000, retirementDigest: digest('f') }));
    const approval = store.issueApproval({ runId: run.runId, actorId, expiresAt: Date.now() + 600_000,
      retirementDigest: retirement.retirementDigest });
    const successor = store.admit({ runId: run.runId, actorId, approvalId: approval.approvalId,
      idempotencyKey: 'key-2',
      requestDigest: executionAdmissionRequestDigest(run.runId, run.scopeDigest, approval.approvalId, 'key-2') });
    assert.notEqual(successor.admissionId, run.admissionId);
    assert.throws(() => store.reserve({ runId: run.runId, actorId, admissionId: run.admissionId }));
  } finally { store.close(); }
});

test('competing processes cannot reserve twice or dispatch twice', async t => {
  const dir = root(t);
  const store = openExecutionAuthority({ dataRoot: dir, initialize: true });
  const run = prepare(store);
  store.close();
  const args = { runId: run.runId, actorId, admissionId: run.admissionId };
  const reservations = await race(dir, [{ action: 'reserve', args }, { action: 'reserve', args }]);
  assert.equal(reservations.filter(r => r.ok).length, 1, JSON.stringify(reservations));
  const reservationId = reservations.find(r => r.ok)!.result!.reservationId;
  const dispatch = { runId: run.runId, reservationId, jobId: run.jobId };
  const results = await race(dir, [{ action: 'beginDispatch', args: dispatch }, { action: 'beginDispatch', args: dispatch }]);
  assert.equal(results.filter(r => r.ok).length, 1, JSON.stringify(results));
});

test('retirement and reservation serialize across processes', async t => {
  const dir = root(t);
  const store = openExecutionAuthority({ dataRoot: dir, initialize: true });
  const run = prepare(store);
  store.close();
  const args = { runId: run.runId, actorId, admissionId: run.admissionId };
  const results = await race(dir, [{ action: 'reserve', args }, { action: 'retire', args }]);
  assert.equal(results.filter(r => r.ok).length, 1, JSON.stringify(results));
});

for (const phase of ['reservation', 'intent'] as const) {
  test(`process death after ${phase} requires explicit recovery and never retries dispatch`, async t => {
    const dir = root(t);
    const initial = openExecutionAuthority({ dataRoot: dir, initialize: true });
    const run = prepare(initial);
    initial.close();
    const c = child(dir, 'reserve', { runId: run.runId, actorId, admissionId: run.admissionId });
    await c.ready;
    c.go();
    const reservation = await c.result;
    assert.equal(reservation.ok, true);
    const reservationId = reservation.result!.reservationId;
    await killAtBarrier(c.proc);
    if (phase === 'intent') {
      const d = child(dir, 'beginDispatch', { runId: run.runId, reservationId, jobId: run.jobId });
      await d.ready;
      d.go();
      assert.equal((await d.result).ok, true);
      await killAtBarrier(d.proc);
    }
    const reopened = openExecutionAuthority({ dataRoot: dir });
    try {
      assert.throws(() => reopened.reserve({ runId: run.runId, actorId, admissionId: run.admissionId }));
      if (phase === 'intent') assert.throws(() => reopened.beginDispatch({ runId: run.runId, reservationId, hostBinding: { jobId: run.jobId, hostLockId: 'synthetic-lock', runDir: '/tmp/r59-synthetic-run' } }));
      if (phase === 'intent') {
        assert.throws(() => reopened.recoverReservation({ runId: run.runId, actorId, reservationId }), /NOT_RETIRABLE/);
        assert.equal(reopened.getRun(run.runId, actorId).state, 'dispatching');
        return;
      }
      const recovery = reopened.recoverReservation({ runId: run.runId, actorId, reservationId });
      assert.ok(recovery.retirementDigest);
      assert.throws(() => reopened.beginDispatch({ runId: run.runId, reservationId, hostBinding: { jobId: run.jobId, hostLockId: 'synthetic-lock', runDir: '/tmp/r59-synthetic-run' } }));
    } finally { reopened.close(); }
  });
}

test('path aliases share authority and copied databases cannot acquire independent authority', t => {
  const base = root(t);
  const dir = join(base, 'original');
  const initial = openExecutionAuthority({ dataRoot: dir, initialize: true });
  const run = prepare(initial);
  initial.close();
  const alias = join(base, 'alias');
  symlinkSync(dir, alias, 'dir');
  const first = openExecutionAuthority({ dataRoot: dir });
  try {
    const reservation = first.reserve({ runId: run.runId, actorId, admissionId: run.admissionId });
    assert.ok(reservation.reservationId);
  } finally { first.close(); }
  let aliasStore: Store | undefined;
  try { aliasStore = openExecutionAuthority({ dataRoot: alias }); } catch { /* rejecting aliases is safe */ }
  if (aliasStore) {
    try { assert.throws(() => aliasStore!.reserve({ runId: run.runId, actorId, admissionId: run.admissionId })); }
    finally { aliasStore.close(); }
  }
  const copy = join(base, 'copy');
  cpSync(dir, copy, { recursive: true });
  assert.throws(() => openExecutionAuthority({ dataRoot: copy }));
});
