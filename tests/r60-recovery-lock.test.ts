import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsPromises, { mkdtemp, readFile, rm, writeFile, unlink } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createCoordinatedRecoveryReceipts } from '../src/server/coordinated-recovery-verifier.ts';
import { COORDINATED_HOST_LOCK_PATH, recoveryBindingDigest, validateRecoveryProof, validateLockRelease, type RecoveryBinding } from '../src/server/execution-authority-reconciliation.ts';
import { openExecutionAuthority, executionAdmissionRequestDigest } from '../src/server/execution-authority-store.ts';
import { acquireDurableHostLock } from '../packages/native-bridge/src/durable-host-lock.ts';

test('supported lock acquisitions serialize across processes on an isolated path', { timeout: 15000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'fw-r60-writers-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lock = join(dir, 'host.lock');
  const moduleUrl = new URL('../packages/native-bridge/src/durable-host-lock.ts', import.meta.url).href;
  const script = `
    import { acquireDurableHostLock } from ${JSON.stringify(moduleUrl)};
    const [lock, job] = process.argv.slice(1);
    try {
      const handle = await acquireDurableHostLock(job, { lockFilePath: lock, heartbeatIntervalMs: 0 });
      process.stdout.write('acquired\\n');
      await new Promise(resolve => process.stdin.once('data', resolve));
      await handle.release();
    } catch (error) {
      if (error.name !== 'HostLockConflictError') throw error;
      process.stdout.write('conflict\\n');
    }
  `;
  const children = ['first', 'second'].map(job => spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script, lock, job], { stdio: ['pipe', 'pipe', 'pipe'] }));
  t.after(() => { for (const child of children) child.kill(); });
  const results = await Promise.all(children.map(child => new Promise<string>((resolve, reject) => {
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.stdout.once('data', chunk => resolve(String(chunk).trim()));
    child.once('error', reject);
    child.once('exit', code => reject(new Error(stderr || 'early exit ' + code)));
  })));
  assert.deepEqual([...results].sort(), ['acquired', 'conflict']);
  assert.ok(JSON.parse(await readFile(lock, 'utf8')).jobId);
  children[results.indexOf('acquired')]!.stdin.end('release');
  await Promise.all(children.map(child => new Promise<void>((resolve, reject) => {
    if (child.exitCode !== null) return child.exitCode === 0 ? resolve() : reject(new Error('child failed'));
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('child failed')));
  })));
  await assert.rejects(readFile(lock), { code: 'ENOENT' });
});

test('corrupt lock and orphan guard never permit acquisition or reclamation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'fw-r60-corrupt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lock = join(dir, 'host.lock');
  await writeFile(lock, '{torn', { mode: 0o600 });
  await assert.rejects(acquireDurableHostLock('job', { lockFilePath: lock, heartbeatIntervalMs: 0, reconcileStaleLock: async () => true }), /CORRUPT_HOST_LOCK_FILE/);
  assert.equal(await readFile(lock, 'utf8'), '{torn');
  await writeFile(lock + '.mutation-guard', '99999999\n', { mode: 0o600 });
  await assert.rejects(acquireDurableHostLock('job', { lockFilePath: lock, heartbeatIntervalMs: 0 }), /GUARD_BUSY_OR_ORPHANED/);
  assert.equal(await readFile(lock, 'utf8'), '{torn');
  assert.equal(await readFile(lock + '.mutation-guard', 'utf8'), '99999999\n');
});

test('the coordinated domain rejects legacy reconciliation callbacks before touching its lock', async () => {
  let called = false;
  await assert.rejects(acquireDurableHostLock('synthetic', { lockFilePath: COORDINATED_HOST_LOCK_PATH,
    reconcileStaleLock: async () => { called = true; return true; } }), /COORDINATED_LOCK_REQUIRES_AUTHENTICATED_RECOVERY/);
  assert.equal(called, false);
});

test('signed recovery receipts reject substituted generations and stale or mismatched evidence', async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'fw-r60-signed-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const binding: RecoveryBinding = { generation: 'one', runId: 'run', actorId: 'actor', admissionId: 'admission',
    reservationId: 'reservation', scopeDigest: 'a'.repeat(64), jobId: 'job', hostLockId: 'lock',
    runDir: '/synthetic/run', lockPath: COORDINATED_HOST_LOCK_PATH };
  const receipts = createCoordinatedRecoveryReceipts({ directory, key: randomBytes(32), now: () => 1000 });
  await receipts.operatorWriter.claim(binding);
  await receipts.operatorWriter.prepared(binding, { outcome: 'failed', reconciledAt: 1000, sealedProofDigest: 'b'.repeat(64) });
  const proof = await receipts.verifier.verifyRecovery(binding);
  validateRecoveryProof(binding, proof, 1000);
  assert.throws(() => validateRecoveryProof(binding, proof, 301001));
  assert.throws(() => validateRecoveryProof(binding, { ...proof, reconciledAt: 1001 }, 1000));
  const other = { ...binding, generation: 'two' };
  copyFileSync(join(directory, recoveryBindingDigest(binding) + '.prepared'), join(directory, recoveryBindingDigest(other) + '.prepared'));
  await assert.rejects(receipts.verifier.verifyRecovery(other));
  assert.throws(() => validateLockRelease(binding, proof, { bindingDigest: recoveryBindingDigest(other),
    sealedProofDigest: proof.sealedProofDigest, releasedAt: 1000, releaseReceiptDigest: 'c'.repeat(64) }, 1000));
  assert.throws(() => validateLockRelease(binding, proof, { bindingDigest: proof.bindingDigest,
    sealedProofDigest: 'd'.repeat(64), releasedAt: 1000, releaseReceiptDigest: 'c'.repeat(64) }, 1000));
  // A release receipt may be durable even if cleanup of the claim was interrupted.
  await receipts.operatorWriter.released(binding, proof.sealedProofDigest);
  const releasedFile = join(directory, recoveryBindingDigest(binding) + '.released');
  assert.ok(readFileSync(releasedFile, 'utf8').includes('released'));
  const envelope = JSON.parse(readFileSync(releasedFile, 'utf8'));
  envelope.payload = envelope.payload.replace('b'.repeat(64), 'd'.repeat(64));
  writeFileSync(releasedFile, JSON.stringify(envelope));
  // Authentication fails before any fixed host-lock path is inspected.
  await assert.rejects(receipts.verifier.verifyReleased(binding, proof), /RECEIPT_INVALID/);
});

test('post-intent reservation retains the host slot through signed preparation and interruption', async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'fw-r60-slot-')));
  const receipts = createCoordinatedRecoveryReceipts({ directory, key: randomBytes(32), now: () => 1000 });
  const store = openExecutionAuthority({ dataRoot: directory, initialize: true, now: () => 1000, recoveryVerifier: receipts.verifier });
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const actorId = 'actor';
  function newAdmission() {
    const run = store.createRun({ actorId, scope: { productionRunId: randomUUID() } });
    const { approvalId } = store.issueApproval({ runId: run.runId, actorId, expiresAt: 10000 });
    const admission = store.admit({ runId: run.runId, actorId, approvalId, idempotencyKey: 'key',
      requestDigest: executionAdmissionRequestDigest(run.runId, run.scopeDigest, approvalId, 'key') });
    return { runId: run.runId, admissionId: admission.admissionId, jobId: admission.jobId };
  }
  const first = newAdmission();
  const second = newAdmission();
  const { reservationId } = store.reserve({ runId: first.runId, actorId, admissionId: first.admissionId });
  const input = { runId: first.runId, actorId, reservationId };
  const hostBinding = { jobId: first.jobId, hostLockId: 'lock', runDir: '/synthetic/run' };
  store.prepareHostLock({ runId: first.runId, reservationId, hostBinding });
  store.beginDispatch({ runId: first.runId, reservationId, hostBinding });
  const binding = store.getRecoveryBinding(input);
  await receipts.operatorWriter.claim(binding);
  await receipts.operatorWriter.prepared(binding, { outcome: 'failed', reconciledAt: 1000, sealedProofDigest: 'b'.repeat(64) });
  await store.prepareRecovery(input);
  await assert.rejects(store.completeRecovery(input)); // no signed release
  assert.throws(() => store.reserve({ runId: second.runId, actorId, admissionId: second.admissionId }), /HOST_BUSY/);
  assert.equal(store.getRun(first.runId, actorId).state, 'dispatching');
  assert.equal((await store.prepareRecovery(input)).prepared, true);

  // Simulate interruption after the signed release has reached disk but before
  // claim cleanup. The completion path must use the existing signed receipt.
  await unlink(join(directory, recoveryBindingDigest(binding) + '.in-progress'));
  await assert.rejects(receipts.operatorWriter.released(binding, 'b'.repeat(64)), { code: 'ENOENT' });
  const syntheticLock = join(directory, 'simulated-host.lock');
  const originalOpen = fsPromises.open;
  let probes = 0;
  const mock = t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof originalOpen>) => {
    if (args[0] === COORDINATED_HOST_LOCK_PATH) {
      probes++;
      return originalOpen(syntheticLock, args[1], args[2]);
    }
    return originalOpen(...args);
  });
  syncBuiltinESMExports();
  try {
    await writeFile(syntheticLock, 'replacement', { mode: 0o600 });
    await assert.rejects(store.completeRecovery(input), /RECEIPT_INVALID/);
    assert.throws(() => store.reserve({ runId: second.runId, actorId, admissionId: second.admissionId }), /HOST_BUSY/);
    await unlink(syntheticLock);
    assert.deepEqual(await store.completeRecovery(input), { outcome: 'failed', completed: true });
    assert.deepEqual(await store.completeRecovery(input), { outcome: 'failed', completed: true });
    assert.equal(probes, 2);
    assert.ok(store.reserve({ runId: second.runId, actorId, admissionId: second.admissionId }).reservationId);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});
