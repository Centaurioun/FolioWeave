import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COORDINATED_HOST_LOCK_PATH, recoveryBindingDigest, preIntentBindingDigest, type RecoveryBinding } from '../src/server/execution-authority-reconciliation.js';
import { validateRecoveryAttestation } from '../tools/native-inspector/reconcile-coordinated-execution.js';
import { readQuiescenceAttestation, runCoordinatedRecovery } from '../tools/native-inspector/run-coordinated-recovery.js';

const binding: RecoveryBinding = { generation: 'g', runId: 'r', actorId: 'actor', admissionId: 'a',
  reservationId: 'res', scopeDigest: 'a'.repeat(64), jobId: 'job', hostLockId: 'lock',
  runDir: '/synthetic/run', lockPath: COORDINATED_HOST_LOCK_PATH };
const now = Date.now();
const proof = { jobId: 'job', lockId: 'lock', operatorId: 'actor', method: 'manual-quit-and-relaunch' as const,
  confirmedAt: new Date(now).toISOString(), hostName: 'InDesign', hostVersion: '1', hostIdentity: 'host' };
const started = { state: 'EXECUTING' as const, transitions: [{ state: 'EXECUTING' as const, timestamp: new Date(now).toISOString() }] };
const lock = { state: 'dispatched', hostIdentity: 'host' };

test('post-dispatch claim requires fresh exact operator attestation', () => {
  assert.throws(() => validateRecoveryAttestation(binding, started, lock, 'actor', undefined, now));
  for (const p of [{ ...proof, operatorId: 'other' }, { ...proof, lockId: 'other' },
    { ...proof, hostIdentity: 'other' }, { ...proof, confirmedAt: new Date(now - 300001).toISOString() },
    { ...proof, confirmedAt: new Date(now + 1).toISOString() }]) {
    assert.throws(() => validateRecoveryAttestation(binding, started, lock, 'actor', p, now));
  }
  validateRecoveryAttestation(binding, started, lock, 'actor', proof, now);
  validateRecoveryAttestation(binding, { state: 'ACQUIRED', transitions: [] }, { ...lock, state: 'reserved' }, 'actor', undefined, now);
});

test('private attestation is binding-specific and rejects unsafe files', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fw-attestation-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'proof');
  writeFileSync(file, JSON.stringify({ bindingDigest: recoveryBindingDigest(binding), ...proof }), { mode: 0o600 });
  assert.deepEqual(await readQuiescenceAttestation(file, binding), proof);
  await assert.rejects(readQuiescenceAttestation(file, { ...binding, actorId: 'other' }));
  const link = join(dir, 'link'); symlinkSync(file, link);
  await assert.rejects(readQuiescenceAttestation(link, binding));
  const unsafe = join(dir, 'unsafe');
  writeFileSync(unsafe, '{}', { mode: 0o644 });
  await assert.rejects(readQuiescenceAttestation(unsafe, binding));
});

test('pre-intent digest binds owner and differs from recovery digest', () => {
  assert.notEqual(preIntentBindingDigest({ ...binding, ownerPid: 12 }), preIntentBindingDigest({ ...binding, ownerPid: 13 }));
  assert.notEqual(preIntentBindingDigest({ ...binding, ownerPid: 12 }), recoveryBindingDigest(binding));
});

test('CLI refuses malformed arguments before network or native work', async () => {
  await assert.rejects(runCoordinatedRecovery([]));
  await assert.rejects(runCoordinatedRecovery(['--confirm-native-reconciliation']));
});
