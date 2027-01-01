import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openExecutionAuthority, executionAdmissionRequestDigest } from '../src/server/execution-authority-store.js';
import { recoveryBindingDigest, COORDINATED_HOST_LOCK_PATH, type TrustedRecoveryVerifier } from '../src/server/execution-authority-reconciliation.js';

function setup(t: test.TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fw-recovery-')));
  let released = false, badProof = false, clock = 1000;
  const verifier: TrustedRecoveryVerifier = {
    async verifyRecovery(binding) {
      assert.equal(binding.lockPath, COORDINATED_HOST_LOCK_PATH);
      return { bindingDigest: badProof ? '0'.repeat(64) : recoveryBindingDigest(binding),
        outcome: 'failed', reconciledAt: clock, sealedProofDigest: 'a'.repeat(64) };
    },
    async verifyReleased(binding, proof) {
      if (!released) throw new Error('LOCK_NOT_RELEASED');
      return { bindingDigest: recoveryBindingDigest(binding), sealedProofDigest: proof.sealedProofDigest,
        releasedAt: clock, releaseReceiptDigest: 'b'.repeat(64) };
    },
  };
  const store = openExecutionAuthority({ dataRoot: dir, initialize: true, now: () => clock, recoveryVerifier: verifier });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const actorId = 'test-actor';
  const run = store.createRun({ actorId, scope: { productionRunId: randomUUID() } });
  const { approvalId } = store.issueApproval({ runId: run.runId, actorId, expiresAt: 10000 });
  const admission = store.admit({ runId: run.runId, actorId, approvalId, idempotencyKey: 'key',
    requestDigest: executionAdmissionRequestDigest(run.runId, run.scopeDigest, approvalId, 'key') });
  const { reservationId } = store.reserve({ runId: run.runId, actorId, admissionId: admission.admissionId });
  const input = { runId: run.runId, actorId, reservationId };
  const hostBinding = { jobId: admission.jobId, hostLockId: 'lock-1', runDir: '/synthetic/run' };
  return { store, input, hostBinding, release: () => { released = true; },
    invalidate: () => { badProof = true; }, advance: () => { clock += 600000; } };
}

test('recovery requires exact binding, trusted seal and separately verified release', async t => {
  const f = setup(t);
  assert.throws(() => f.store.beginDispatch({ ...f.input, hostBinding: { ...f.hostBinding, jobId: 'other' } } as never));
  const { runId, reservationId } = f.input;
  f.store.prepareHostLock({ runId, reservationId, hostBinding: f.hostBinding });
  f.store.beginDispatch({ runId, reservationId, hostBinding: f.hostBinding });
  await assert.rejects(f.store.prepareRecovery({ ...f.input, actorId: 'other' }));
  await assert.rejects(f.store.completeRecovery(f.input), /NOT_PREPARED/);
  f.invalidate();
  await assert.rejects(f.store.prepareRecovery(f.input), /PROOF_INVALID/);
});

test('prepared recovery keeps slot until release and resumes idempotently', async t => {
  const f = setup(t);
  const { runId, reservationId } = f.input;
  f.store.prepareHostLock({ runId, reservationId, hostBinding: f.hostBinding });
  f.store.beginDispatch({ runId, reservationId, hostBinding: f.hostBinding });
  f.store.finish({ runId, reservationId, outcome: 'unknown' });
  const prepared = await f.store.prepareRecovery(f.input);
  assert.equal(prepared.binding.hostLockId, f.hostBinding.hostLockId);
  await assert.rejects(f.store.completeRecovery(f.input), /LOCK_NOT_RELEASED/);
  assert.equal(f.store.getRun(runId, f.input.actorId).state, 'unknown');
  f.release();
  f.advance();
  // Fresh release observation can be made after a process restart. The
  // original sealed proof was fresh when it was durably prepared.
  assert.deepEqual(await f.store.completeRecovery(f.input), { outcome: 'failed', completed: true });
  assert.deepEqual(await f.store.completeRecovery(f.input), { outcome: 'failed', completed: true });
  assert.equal(f.store.getRun(runId, f.input.actorId).state, 'failed');
  assert.throws(() => f.store.finish({ runId, reservationId, outcome: 'succeeded' }), /RECOVERY_IN_PROGRESS/);
});

test('cold backup refuses unresolved native execution', async t => {
  const {assertBackupReady} = await import('../src/server/r03/backup-readiness.ts');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fw-cold-')));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const dataRoot = join(dir,'execution-authority-v1');
  const store = openExecutionAuthority({dataRoot,initialize:true});
  store.close();
  mkdirSync(join(dataRoot,'recovery-receipts'),{mode:0o700});
  await assertBackupReady(dir);
  const pending = openExecutionAuthority({dataRoot});
  try {
    const actorId = 'test-actor';
    const {runId,scopeDigest} = pending.createRun({actorId,scope:{productionRunId:randomUUID()}});
    const {approvalId} = pending.issueApproval({runId,actorId,expiresAt:Date.now()+60000});
    pending.admit({runId,actorId,approvalId,idempotencyKey:'key',
      requestDigest:executionAdmissionRequestDigest(runId,scopeDigest,approvalId,'key')});
  } finally {
    pending.close();
  }
  await assert.rejects(assertBackupReady(dir),/BACKUP_NATIVE_WORK_PENDING/);
});
