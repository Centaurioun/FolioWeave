import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openExecutionAuthority, executionAdmissionRequestDigest } from '../src/server/execution-authority-store.ts';
import { preIntentBindingDigest } from '../src/server/execution-authority-reconciliation.ts';

const actorId = 'synthetic-actor';
function setup(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fw-r59-preintent-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = openExecutionAuthority({ dataRoot: root, initialize: true });
  const run = store.createRun({ actorId, scope: { productionRunId: 'synthetic-production' } });
  const { approvalId } = store.issueApproval({ runId: run.runId, actorId, expiresAt: Date.now() + 60_000 });
  const admission = store.admit({ runId: run.runId, actorId, approvalId, idempotencyKey: 'key',
    requestDigest: executionAdmissionRequestDigest(run.runId, run.scopeDigest, approvalId, 'key') });
  const reservation = store.reserve({ runId: run.runId, actorId, admissionId: admission.admissionId });
  return { root, store, ...run, ...admission, ...reservation };
}

test('owned status discovers a reservation after a lost execute response', t => {
  const x = setup(t);
  try {
    const status = x.store.getRunStatus(x.runId, actorId);
    assert.equal(status.admissionId, x.admissionId);
    assert.equal(status.reservationId, x.reservationId);
    assert.equal(status.reservationState, 'reserved');
    assert.throws(() => x.store.getRunStatus(x.runId, 'other'), /RUN_NOT_FOUND/);
    assert.ok(x.store.recoverReservation({ runId: x.runId, actorId, reservationId: x.reservationId }).retirementDigest);
  } finally { x.store.close(); }
});

test('death after prebinding requires fenced, authenticated release before retirement', async t => {
  const x = setup(t);
  x.store.close();
  const child = fork(new URL('./fixtures/r59-preintent-child.ts', import.meta.url),
    [JSON.stringify({ dataRoot: x.root, runId: x.runId, reservationId: x.reservationId, jobId: x.jobId })],
    { execArgv: ['--experimental-strip-types'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr?.on('data', chunk => { stderr += String(chunk); });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 15_000);
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('message', () => resolve());
      child.once('error', reject);
      child.once('exit', () => reject(new Error('child exited: ' + stderr)));
    });
    await new Promise<void>((resolve, reject) => {
      child.once('exit', (_code, signal) => signal === 'SIGKILL' ? resolve() : reject(new Error('unexpected exit')));
      if (!child.kill('SIGKILL')) reject(new Error('kill failed'));
    });
  } finally { clearTimeout(timeout); child.kill('SIGKILL'); }
  const identity = { runId: x.runId, actorId, reservationId: x.reservationId };
  const denied = openExecutionAuthority({ dataRoot: x.root });
  try {
    assert.throws(() => denied.recoverReservation(identity), /PRE_INTENT_RECOVERY_REQUIRED/);
    const binding = denied.beginPreIntentRecovery(identity);
    assert.equal(binding.ownerPid, child.pid);
    assert.equal(denied.getRunStatus(x.runId, actorId).state, 'retiring');
    assert.throws(() => denied.beginDispatch({ runId: x.runId, reservationId: x.reservationId,
      hostBinding: { jobId: x.jobId, hostLockId: 'synthetic-host-lock', runDir: '/tmp/r59-preintent-synthetic' } }), /STALE_RESERVATION/);
    assert.throws(() => denied.recoverReservation(identity), /PRE_INTENT_RECOVERY_REQUIRED/);
    await assert.rejects(denied.completePreIntentRecovery(identity), /PRE_INTENT_VERIFIER_REQUIRED/);
  } finally { denied.close(); }
  const reopened = openExecutionAuthority({ dataRoot: x.root, preIntentVerifier: {
    async verifyPreIntentReleased(binding) {
      assert.throws(() => process.kill(binding.ownerPid, 0), { code: 'ESRCH' });
      return { bindingDigest: preIntentBindingDigest(binding), releaseReceiptDigest: 'a'.repeat(64) };
    },
  } });
  try {
    assert.ok((await reopened.completePreIntentRecovery(identity)).retirementDigest);
    assert.equal(reopened.getRunStatus(x.runId, actorId).state, 'retired');
  } finally { reopened.close(); }
});
