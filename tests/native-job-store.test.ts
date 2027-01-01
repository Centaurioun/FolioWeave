import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { NativeJobStore, reloadNativeJobStore } from '../src/server/native-job-store.ts';

const digest = (ch: string) => ch.repeat(64);
const input = (overrides: Record<string, unknown> = {}) => ({
  projectId: 'project-1', idempotencyKey: 'request-1', requestDigest: digest('a'), mode: 'inspect' as const,
  documentId: 'document-1', sourceArtifactId: 'source-1', sourceSha256: digest('b'),
  issuePlanId: 'plan-1', issuePlanVersion: 1, ...overrides,
});

async function fixture(t: test.TestContext, options: ConstructorParameters<typeof NativeJobStore>[1] = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-journal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new NativeJobStore(root, options);
  await store.load();
  return { root, store };
}

test('journal persists jobs, replays hash-chained transitions and checkpoint snapshots', async (t) => {
  const { root, store } = await fixture(t, { snapshotEvery: 2, now: () => Date.parse('2026-10-24T00:00:00.000Z') });
  const created = await store.create(input());
  assert.equal(created.state, 'queued');
  assert.equal((await store.transition(created.jobId, 'running')).jobVersion, 2);
  await store.transition(created.jobId, 'unknown-outcome');
  const recoveredStore = new NativeJobStore(root);
  await recoveredStore.load();
  const replayed = await recoveredStore.get(created.jobId);
  assert.equal(replayed?.state, 'unknown-outcome');
  assert.equal(replayed?.jobVersion, 3);
  assert.equal((await recoveredStore.list()).length, 1);
});

test('idempotency converges for matching requests and rejects a conflicting digest', async (t) => {
  const { store } = await fixture(t);
  const [a, b] = await Promise.all([store.create(input()), store.create(input())]);
  assert.equal(a.jobId, b.jobId);
  assert.equal((await store.findIdempotent('project-1', 'request-1'))?.jobId, a.jobId);
  await assert.rejects(store.create(input({ requestDigest: digest('c') })), /idempotency/i);
});

test('illegal transitions fail without changing the projection', async (t) => {
  const { store } = await fixture(t);
  const created = await store.create(input());
  await assert.rejects(store.transition(created.jobId, 'succeeded'), /transition/i);
  assert.equal((await store.get(created.jobId))?.jobVersion, 1);
});

test('worker lifecycle is journaled without changing job state and is replayed', async (t) => {
  const { root, store } = await fixture(t);
  const job = await store.create(input());
  await store.transition(job.jobId, 'running');
  const session = {
    workerKind: 'synthetic-readiness' as const, sessionId: 'a'.repeat(32), childPid: 42,
    requestDigest: digest('c'), nonceDigest: digest('d'), phase: 'starting' as const,
    deadlineAt: '2026-10-24T00:00:30.000Z', updatedAt: '2026-10-24T00:00:01.000Z', hostContacted: false as const,
  };
  await store.recordWorkerLifecycle(job.jobId, session);
  await store.recordWorkerLifecycle(job.jobId, { ...session, phase: 'ready', updatedAt: '2026-10-24T00:00:01.500Z' });
  await store.recordWorkerLifecycle(job.jobId, { ...session, phase: 'dispatched', updatedAt: '2026-10-24T00:00:01.750Z' });
  assert.equal((await store.get(job.jobId))?.state, 'running');
  assert.equal((await store.get(job.jobId))?.jobVersion, 5);
  const reopened = new NativeJobStore(root);
  await reopened.load();
  assert.equal((await reopened.get(job.jobId))?.workerSession?.phase, 'dispatched');
  assert.equal((await reopened.recover())[0]?.workerSession?.phase, 'reconciliation-required');
});

test('host channel lifecycle persists only digests and requires reconciliation after restart', async (t) => {
  const { root, store } = await fixture(t);
  const job = await store.create(input());
  await store.transition(job.jobId, 'running');
  await store.transition(job.jobId, 'succeeded');
  const channel = {
    sessionId: 'f'.repeat(32), requestId: 'request-1', credentialDigest: digest('1'), nonceDigest: digest('2'),
    targetScopeDigest: digest('3'), activationScopeDigest: digest('5'), expectedHostVersion: '21.0.0', expectedUxpVersion: '8.0.0',
    pluginSha256: digest('4'), phase: 'pairing-active' as const,
    issuedAt: '2026-10-24T00:00:00.000Z', expiresAt: '2026-10-24T00:01:00.000Z', updatedAt: '2026-10-24T00:00:00.000Z',
  };
  await store.recordHostChannelLifecycle(job.jobId, channel);
  assert.equal((await store.get(job.jobId))?.state, 'succeeded');
  const reopened = new NativeJobStore(root);
  await reopened.load();
  assert.equal((await reopened.get(job.jobId))?.hostChannelSession?.phase, 'pairing-active');
  assert.equal((await reopened.recover())[0]?.hostChannelSession?.phase, 'reconciliation-required');
  assert.equal((await reopened.get(job.jobId))?.state, 'succeeded');
  await assert.rejects(reopened.recordHostChannelLifecycle(job.jobId, { ...channel, phase: 'response-received', updatedAt: '2026-10-24T00:00:02.000Z', responseDigest: digest('5') }), /phase|transition/i);
});

test('worker lifecycle cannot replay a session, regress phases or record a native host claim', async (t) => {
  const { store } = await fixture(t);
  const job = await store.create(input());
  await store.transition(job.jobId, 'running');
  const impossibleFirst = await store.create(input({ idempotencyKey: 'request-2' }));
  await store.transition(impossibleFirst.jobId, 'running');
  const base = {
    workerKind: 'synthetic-readiness' as const, sessionId: 'b'.repeat(32), requestDigest: digest('c'),
    nonceDigest: digest('d'), phase: 'starting' as const, deadlineAt: '2026-10-24T00:00:30.000Z',
    updatedAt: '2026-10-24T00:00:01.000Z', hostContacted: false as const,
  };
  await assert.rejects(store.recordWorkerLifecycle(impossibleFirst.jobId, { ...base, phase: 'response-received' }), /phase/i);
  await store.recordWorkerLifecycle(job.jobId, base);
  await store.recordWorkerLifecycle(job.jobId, { ...base, phase: 'ready', updatedAt: '2026-10-24T00:00:01.500Z' });
  const dispatched = { ...base, phase: 'dispatched' as const, updatedAt: '2026-10-24T00:00:01.750Z' };
  await store.recordWorkerLifecycle(job.jobId, dispatched);
  await assert.rejects(store.recordWorkerLifecycle(job.jobId, dispatched), /session|phase/i);
  await assert.rejects(store.recordWorkerLifecycle(job.jobId, { ...base, sessionId: 'c'.repeat(32), phase: 'starting' }), /phase|session/i);
  await assert.rejects(store.recordWorkerLifecycle(job.jobId, { ...base, hostContacted: true } as never));
});

test('termination acknowledgement requires a monotonic child session and cannot be fabricated', async (t) => {
  const { store } = await fixture(t);
  const job = await store.create(input());
  await store.transition(job.jobId, 'running');
  const base = { workerKind: 'synthetic-readiness' as const, sessionId: 'e'.repeat(32), childPid: 123,
    requestDigest: digest('c'), nonceDigest: digest('d'), deadlineAt: '2026-10-24T00:00:30.000Z',
    updatedAt: '2026-10-24T00:00:01.000Z', hostContacted: false as const };
  await store.recordWorkerLifecycle(job.jobId, { ...base, phase: 'starting' });
  await store.recordWorkerLifecycle(job.jobId, { ...base, phase: 'ready', updatedAt: '2026-10-24T00:00:01.500Z' });
  await store.recordWorkerLifecycle(job.jobId, { ...base, phase: 'dispatched', updatedAt: '2026-10-24T00:00:01.750Z' });
  await store.recordWorkerLifecycle(job.jobId, { ...base, phase: 'cancellation-requested', updatedAt: '2026-10-24T00:00:02.000Z' });
  await assert.rejects(store.recordWorkerLifecycle(job.jobId, { ...base, phase: 'termination-acknowledged', terminationAcknowledged: true, updatedAt: '2026-10-24T00:00:02.500Z' }), /evidence/i);
  await assert.rejects(store.recordWorkerLifecycle(job.jobId, { ...base, phase: 'termination-acknowledged', terminationAcknowledged: true, exitCode: null, updatedAt: '2026-10-24T00:00:02.750Z' } as never), /schema|invalid|evidence/i);
  await store.recordWorkerLifecycle(job.jobId, { ...base, phase: 'termination-acknowledged', terminationAcknowledged: true, exitSignal: 'SIGKILL', updatedAt: '2026-10-24T00:00:03.000Z' });
  await store.recordWorkerLifecycle(job.jobId, { ...base, phase: 'unknown-outcome', terminationAcknowledged: true, exitSignal: 'SIGKILL', updatedAt: '2026-10-24T00:00:03.500Z' });
  await store.transition(job.jobId, 'unknown-outcome');
  await store.recordWorkerLifecycle(job.jobId, { ...base, phase: 'reconciliation-required', terminationAcknowledged: true, exitSignal: 'SIGKILL', updatedAt: '2026-10-24T00:00:04.000Z' });
  await store.transition(job.jobId, 'reconciliation-required');
  await assert.rejects(store.recordWorkerLifecycle(job.jobId, { ...base, childPid: 456, phase: 'unknown-outcome', terminationAcknowledged: true, exitCode: 0, updatedAt: '2026-10-24T00:00:04.000Z' }), /identity|evidence|phase/i);
});

test('complete journal corruption blocks reads that could authorize writes', async (t) => {
  const { root, store } = await fixture(t);
  await store.create(input());
  const { appendFile, readFile } = await import('node:fs/promises');
  const journal = path.join(root, 'jobs.journal');
  const content = await readFile(journal, 'utf8');
  await appendFile(journal, content.split('\n')[0] + '\n');
  const reopened = new NativeJobStore(root);
  await assert.rejects(reopened.load(), /corrupt|sequence|digest/i);
  assert.ok(reopened.getRecoveryDiagnostics().some((message) => /corrupt|sequence|digest/i.test(message)));
});

test('final unterminated journal tail is ignored and diagnosed; recovery never retries running work', async (t) => {
  const { root, store } = await fixture(t);
  const job = await store.create(input());
  await store.transition(job.jobId, 'running');
  const { appendFile } = await import('node:fs/promises');
  const journalPath = path.join(root, 'jobs.journal');
  const validPrefix = await (await import('node:fs/promises')).readFile(journalPath);
  const tail = Buffer.from('{"partial":');
  await appendFile(journalPath, tail);
  const reopened = new NativeJobStore(root);
  await reopened.load();
  assert.ok(reopened.getRecoveryDiagnostics().some((message) => /unterminated|discarded/i.test(message)));
  assert.deepEqual(await (await import('node:fs/promises')).readFile(journalPath), validPrefix);
  const recoveryFiles = (await (await import('node:fs/promises')).readdir(root)).filter((name) => name.startsWith('jobs.recovery-tail.'));
  assert.equal(recoveryFiles.length, 1);
  assert.deepEqual(await (await import('node:fs/promises')).readFile(path.join(root, recoveryFiles[0]!)), tail);
  const recovered = await reopened.recover();
  assert.equal(recovered[0]?.state, 'reconciliation-required');
  assert.equal((await reopened.get(job.jobId))?.state, 'reconciliation-required');
});

test('failed fsync poisons the writer and does not report a durable create', async (t) => {
  let fail = true;
  const { root } = await fixture(t);
  const store = new NativeJobStore(root, { fault: (point) => { if (point === 'journal-sync' && fail) { fail = false; throw new Error('injected sync failure'); } } });
  await store.load();
  await assert.rejects(store.create(input()), /sync failure/i);
  await assert.rejects(store.create(input({ idempotencyKey: 'request-2' })), /poison/i);
});

test('a surviving non-genesis snapshot without its journal fails closed', async (t) => {
  const { root, store } = await fixture(t, { snapshotEvery: 1 });
  const created = await store.create(input());
  await rm(path.join(root, 'jobs.journal'));
  const reopened = new NativeJobStore(root);
  await assert.rejects(reopened.load(), /snapshot exists without its journal/i);
  assert.ok(created.jobId);
});

test('a stale process projection cannot append a duplicate sequence after another writer commits', async (t) => {
  const { root, store } = await fixture(t);
  const stale = new NativeJobStore(root);
  await stale.load();
  await store.create(input());
  await assert.rejects(stale.create(input({ idempotencyKey: 'request-2' })), /stale writer/i);
  const reopened = new NativeJobStore(root);
  await reopened.load();
  assert.equal((await reopened.list()).length, 1);
});

test('reload fails closed during an active writer and succeeds after the completed append', async (t) => {
  let announceWrite!: () => void;
  let releaseWrite!: () => void;
  const writeStarted = new Promise<void>((resolve) => { announceWrite = resolve; });
  const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
  let pauseWrite = false;
  const { root, store } = await fixture(t, { fault: async (point) => {
    if (pauseWrite && point === 'journal-write') {
      announceWrite();
      await writeGate;
    }
  } });
  const target = await store.create(input());
  const unrelated = await store.create(input({ idempotencyKey: 'request-2' }));
  await store.transition(target.jobId, 'running');
  await store.transition(target.jobId, 'unknown-outcome');
  await store.transition(target.jobId, 'reconciliation-required');

  const recovery = new NativeJobStore(root);
  await recovery.load();
  pauseWrite = true;
  const activeAppend = store.transition(unrelated.jobId, 'running');
  await writeStarted;
  await assert.rejects(recovery.reload(), /writer lock is held by a live process/i);
  assert.equal((await recovery.get(target.jobId))?.state, 'reconciliation-required');
  assert.equal((await recovery.get(unrelated.jobId))?.state, 'queued');

  releaseWrite();
  await activeAppend;
  await recovery.reload();
  assert.equal((await recovery.get(unrelated.jobId))?.state, 'running');
  assert.equal((await recovery.get(target.jobId))?.state, 'reconciliation-required');
  await assert.rejects(import('node:fs/promises').then(({ access }) => access(path.join(root, 'jobs.writer-lock'))));
});

test('reload leaves its prior projection intact when staged replay fails', async (t) => {
  const { root, store } = await fixture(t);
  const job = await store.create(input());
  const { appendFile } = await import('node:fs/promises');
  await appendFile(path.join(root, 'jobs.journal'), '{invalid-complete-record}\n');

  await assert.rejects(store.reload(), /corrupt|invalid/i);
  assert.equal((await store.get(job.jobId))?.state, 'queued');
  assert.equal(await store.isPoisoned(), false);
});

test('reload preserves fail-closed active and stale writer lock handling', async (t) => {
  const { root, store } = await fixture(t);
  const job = await store.create(input());
  const lockPath = path.join(root, 'jobs.writer-lock');
  await writeFile(lockPath, `${process.pid}\n`, { mode: 0o600 });
  await assert.rejects(store.reload(), /writer lock is held by a live process/i);
  assert.equal((await store.get(job.jobId))?.state, 'queued');
  await rm(lockPath);

  await writeFile(lockPath, '2147483647\n', { mode: 0o600 });
  await store.reload();
  assert.equal((await store.get(job.jobId))?.state, 'queued');
  await assert.rejects(import('node:fs/promises').then(({ access }) => access(lockPath)));
});

test('store rejects non-private roots and symlinked snapshot, journal and writer lock leaves', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-journal-security-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const openRoot = path.join(root, 'open-root');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(openRoot));
  await chmod(openRoot, 0o755);
  await assert.rejects(new NativeJobStore(openRoot).load(), /private/i);
  const aliasRoot = path.join(root, 'alias-root');
  const actualRoot = path.join(root, 'actual-root');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(actualRoot, { mode: 0o700 }));
  await symlink(actualRoot, aliasRoot);
  await assert.rejects(new NativeJobStore(aliasRoot).load(), /non-symlink/i);

  const snapshotRoot = path.join(root, 'snapshot');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(snapshotRoot, { mode: 0o700 }));
  const snapshotTarget = path.join(root, 'snapshot-target');
  await writeFile(snapshotTarget, '{}', { mode: 0o600 });
  await symlink(snapshotTarget, path.join(snapshotRoot, 'jobs.snapshot'));
  await assert.rejects(new NativeJobStore(snapshotRoot).load(), /not private and regular/i);

  const journalRoot = path.join(root, 'journal');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(journalRoot, { mode: 0o700 }));
  const journalTarget = path.join(root, 'journal-target');
  await writeFile(journalTarget, '', { mode: 0o600 });
  await symlink(journalTarget, path.join(journalRoot, 'jobs.journal'));
  await assert.rejects(new NativeJobStore(journalRoot).load(), /not private and regular/i);

  const lockRoot = path.join(root, 'lock');
  const lockStore = new NativeJobStore(lockRoot);
  await lockStore.load();
  const lockTarget = path.join(root, 'lock-target');
  await writeFile(lockTarget, '123\n', { mode: 0o600 });
  await symlink(lockTarget, path.join(lockRoot, 'jobs.writer-lock'));
  await assert.rejects(lockStore.create(input()), /writer lock/i);
  await assert.rejects(lockStore.reload(), /writer lock/i);
  assert.equal(await (await import('node:fs/promises')).readFile(lockTarget, 'utf8'), '123\n');
});

for (const faultPoint of ['journal-write', 'journal-sync', 'snapshot-write'] as const) {
  test(`reloadNativeJobStore enforces fail-closed vs reconcile policies after ${faultPoint} poisoning`, async (t) => {
    let injectFault = true;
    const { store } = await fixture(t, {
      snapshotEvery: 1,
      fault: (point) => {
        if (injectFault && point === faultPoint) {
          injectFault = false;
          throw new Error(`injected ${faultPoint} failure`);
        }
      },
    });
    const cleanReload = await reloadNativeJobStore(store, 'fail-closed');
    assert.equal(cleanReload.clearedPoisoned, false);

    await assert.rejects(store.create(input()), new RegExp(faultPoint));
    assert.equal(store.isPoisoned(), true);
    await assert.rejects(store.reload(), /poisoned/i);
    await assert.rejects(reloadNativeJobStore(store, 'fail-closed'), /poisoned/i);

    const reconciled = await reloadNativeJobStore(store, 'reconcile');
    assert.equal(reconciled.clearedPoisoned, true);
    assert.ok(Array.isArray(reconciled.diagnostics));
    assert.equal(store.isPoisoned(), false);
    assert.equal((await store.list()).length, 1);

    const secondReconcile = await reloadNativeJobStore(store, 'reconcile');
    assert.equal(secondReconcile.clearedPoisoned, false);
  });
}

test('reloadNativeJobStore keeps store poisoned when recovery-journal-sync fails', async (t) => {
  let failWrite = true;
  let failRecoverySync = true;
  const { store } = await fixture(t, {
    fault: (point) => {
      if (failWrite && point === 'journal-write') {
        failWrite = false;
        throw new Error('injected write failure');
      }
      if (failRecoverySync && point === 'recovery-journal-sync') {
        throw new Error('injected recovery sync failure');
      }
    },
  });
  await assert.rejects(store.create(input()), /injected write failure/);
  assert.equal(store.isPoisoned(), true);

  await assert.rejects(reloadNativeJobStore(store, 'reconcile'), /injected recovery sync failure/);
  assert.equal(store.isPoisoned(), true);

  failRecoverySync = false;
  const reconciled = await reloadNativeJobStore(store, 'reconcile');
  assert.equal(reconciled.clearedPoisoned, true);
  assert.equal(store.isPoisoned(), false);
});

test('reloadAndReconcile clears stale-head poisoning while routine reload stays fail-closed', async (t) => {
  const { root, store: stale } = await fixture(t);
  const other = new NativeJobStore(root);
  await other.load();
  const committedByOther = await other.create(input());
  await assert.rejects(stale.create(input({ idempotencyKey: 'request-2' })), /stale writer/i);
  assert.equal(stale.isPoisoned(), true);
  await assert.rejects(stale.reload(), /poison/i);
  assert.equal(stale.isPoisoned(), true);

  await stale.reloadAndReconcile();
  assert.equal(stale.isPoisoned(), false);
  assert.equal((await stale.get(committedByOther.jobId))?.state, 'queued');
  const next = await stale.create(input({ idempotencyKey: 'request-2' }));
  assert.equal(next.state, 'queued');
});

test('reloadAndReconcile keeps store poisoned and preserves prior projection and diagnostics on corruption or recovery sync failure', async (t) => {
  let failWrite = false;
  let failRecoverySync = false;
  const { root, store } = await fixture(t, {
    fault: (point) => {
      if (failWrite && point === 'journal-write') {
        failWrite = false;
        throw new Error('injected journal-write failure');
      }
      if (failRecoverySync && point === 'recovery-journal-sync') {
        throw new Error('injected recovery-journal-sync failure');
      }
    },
  });
  const job = await store.create(input());
  failWrite = true;
  await assert.rejects(store.transition(job.jobId, 'running'), /injected journal-write failure/);
  assert.equal(store.isPoisoned(), true);
  assert.equal((await store.get(job.jobId))?.state, 'queued');

  failRecoverySync = true;
  await assert.rejects(store.reloadAndReconcile(), /injected recovery-journal-sync failure/);
  assert.equal(store.isPoisoned(), true);
  assert.equal((await store.get(job.jobId))?.state, 'queued');

  failRecoverySync = false;
  const { appendFile } = await import('node:fs/promises');
  await appendFile(path.join(root, 'jobs.journal'), '{corrupt-complete-record}\n');
  await assert.rejects(store.reloadAndReconcile(), /corrupt|invalid/i);
  assert.equal(store.isPoisoned(), true);
  assert.equal((await store.get(job.jobId))?.state, 'queued');
  assert.ok(store.getRecoveryDiagnostics().some((message) => /corrupt|invalid/i.test(message)));
});

test('reloadAndReconcile enforces writer fence token during torn-tail truncation', async (t) => {
  const { acquireProjectWriterLease, getLeaseWriterFenceToken } = await import('../src/server/writer-authority.ts');
  const { appendFile, readFile } = await import('node:fs/promises');
  const appDataRoot = await mkdtemp(path.join(tmpdir(), 'folioweave-fenced-reconcile-'));
  t.after(() => rm(appDataRoot, { recursive: true, force: true }));
  const lease = await acquireProjectWriterLease(appDataRoot, { createRoot: true });
  t.after(() => lease.release().catch(() => undefined));
  const fenceToken = getLeaseWriterFenceToken(lease);

  let failSync = false;
  const storeRoot = path.join(appDataRoot, 'native-jobs-v1');
  const store = new NativeJobStore(storeRoot, {
    fenceToken,
    fault: (point) => {
      if (failSync && point === 'journal-sync') {
        failSync = false;
        throw new Error('injected sync fault');
      }
    },
  });
  await store.load();
  const job = await store.create(input());
  failSync = true;
  await assert.rejects(store.transition(job.jobId, 'running'), /injected sync fault/);
  assert.equal(store.isPoisoned(), true);

  const journalPath = path.join(storeRoot, 'jobs.journal');
  const tornTail = Buffer.from('{"unterminated":');
  await appendFile(journalPath, tornTail);
  const bytesWithTornTail = await readFile(journalPath);

  await lease.release();
  await assert.rejects(store.reloadAndReconcile(), /PROJECT_WRITER_AUTHORITY_RELEASED/);
  assert.equal(store.isPoisoned(), true);
  assert.deepEqual(await readFile(journalPath), bytesWithTornTail);
});
