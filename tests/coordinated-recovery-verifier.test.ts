import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createCoordinatedRecoveryReceipts } from '../src/server/coordinated-recovery-verifier.ts';
import { COORDINATED_HOST_LOCK_PATH, recoveryBindingDigest, type RecoveryBinding } from '../src/server/execution-authority-reconciliation.ts';

function setup(t: test.TestContext) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'fw-receipts-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const binding: RecoveryBinding = { generation: 'g', runId: 'run', actorId: 'actor',
    admissionId: 'admission', reservationId: 'reservation', scopeDigest: 'a'.repeat(64),
    jobId: 'job', hostLockId: 'lock', runDir: '/synthetic/run', lockPath: COORDINATED_HOST_LOCK_PATH };
  const key = randomBytes(32);
  return { directory, binding, key, ...createCoordinatedRecoveryReceipts({ directory, key, now: () => 1000 }) };
}

test('only authenticated binding-specific prepared receipts are accepted', async t => {
  const f = setup(t);
  await assert.rejects(f.verifier.verifyRecovery(f.binding));
  await f.operatorWriter.prepared(f.binding, { outcome: 'failed', reconciledAt: 1000, sealedProofDigest: 'b'.repeat(64) });
  const proof = await f.verifier.verifyRecovery(f.binding);
  assert.equal(proof.bindingDigest, recoveryBindingDigest(f.binding));
  await assert.rejects(f.verifier.verifyRecovery({ ...f.binding, actorId: 'other' }));
  const wrongKey = createCoordinatedRecoveryReceipts({ directory: f.directory, key: randomBytes(32) });
  await assert.rejects(wrongKey.verifier.verifyRecovery(f.binding));
  const path = join(f.directory, recoveryBindingDigest(f.binding) + '.prepared');
  const envelope = JSON.parse(readFileSync(path, 'utf8'));
  envelope.payload = envelope.payload.replace('failed', 'succeeded');
  writeFileSync(path, JSON.stringify(envelope));
  await assert.rejects(f.verifier.verifyRecovery(f.binding));
});

test('operator claim is exclusive and a missing release receipt fails closed', async t => {
  const f = setup(t);
  await f.operatorWriter.claim(f.binding);
  await assert.rejects(f.operatorWriter.claim(f.binding));
  await assert.rejects(f.verifier.verifyReleased(f.binding, {
    bindingDigest: recoveryBindingDigest(f.binding), outcome: 'failed', reconciledAt: 1000, sealedProofDigest: 'b'.repeat(64),
  }));
});

test('pre-intent release receipts bind owner and reject tampering', async t => {
  const f = setup(t);
  const binding = { ...f.binding, ownerPid: 12345 };
  await assert.rejects(f.preIntentVerifier.verifyPreIntentReleased(binding));
  await f.operatorWriter.preIntentReleased(binding);
  await assert.rejects(f.preIntentVerifier.verifyPreIntentReleased({ ...binding, ownerPid: 12346 }));
  await assert.rejects(f.operatorWriter.preIntentReleased(binding));
  const { preIntentBindingDigest } = await import('../src/server/execution-authority-reconciliation.ts');
  const file = join(f.directory, preIntentBindingDigest(binding) + '.pre-intent-released');
  const envelope = JSON.parse(readFileSync(file, 'utf8'));
  envelope.payload = envelope.payload.replace('pre-intent-released', 'forged');
  writeFileSync(file, JSON.stringify(envelope));
  await assert.rejects(f.preIntentVerifier.verifyPreIntentReleased(binding));
});
