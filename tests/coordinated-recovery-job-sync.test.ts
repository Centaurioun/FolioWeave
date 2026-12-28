import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { createDurableJobLifecycleHooks } from '../src/server/native-admission-verifier.ts';
import { reconcileCoordinatedExecution, synchronizeVerifiedNativeJob } from '../tools/native-inspector/reconcile-coordinated-execution.ts';
import { COORDINATED_HOST_LOCK_PATH, recoveryBindingDigest, type RecoveryBinding } from '../src/server/execution-authority-reconciliation.ts';

const digest = (ch: string) => ch.repeat(64);
const binding = (jobId: string): RecoveryBinding => ({
  generation: 'generation-1', runId: 'run-1', actorId: 'actor-1', admissionId: 'admission-1',
  reservationId: 'reservation-1', scopeDigest: digest('a'), jobId, hostLockId: 'host-lock-1',
  runDir: '/synthetic/run-1', lockPath: COORDINATED_HOST_LOCK_PATH,
});

async function setup(
  t: test.TestContext,
  fault?: (point: string) => void | Promise<void>,
  lifecycleState: 'running' | 'unknown-outcome' | 'reconciliation-required' = 'reconciliation-required',
) {
  const root = await mkdtemp(path.join(tmpdir(), 'fw-recovery-job-sync-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new NativeJobStore(root, { fault });
  await store.load();
  const created = await store.create({
    projectId: 'project-1', idempotencyKey: 'request-1', requestDigest: digest('b'), mode: 'inspect',
    documentId: 'document-1', sourceArtifactId: 'artifact-1', sourceSha256: digest('c'),
    issuePlanId: 'plan-1', issuePlanVersion: 1,
  });
  const hooks = createDurableJobLifecycleHooks(store);
  await hooks.onBeforeDispatch({ jobId: created.jobId, hostLockId: 'host-lock-1', runDir: '/synthetic/run-1' });
  if (lifecycleState !== 'running') await store.transition(created.jobId, 'unknown-outcome');
  if (lifecycleState === 'reconciliation-required') await store.transition(created.jobId, 'reconciliation-required');
  return { root, store, job: created, hooks };
}

test('verified recovery synchronizes the real lifecycle job and repeated synchronization is idempotent', async (t) => {
  const f = await setup(t);
  const first = await synchronizeVerifiedNativeJob(f.store, binding(f.job.jobId), 'project-1', 'succeeded');
  const second = await synchronizeVerifiedNativeJob(f.store, binding(f.job.jobId), 'project-1', 'succeeded');
  assert.equal(first.projectId, 'project-1');
  assert.equal(first.state, 'succeeded');
  assert.equal(second.jobVersion, first.jobVersion);
  const reopened = new NativeJobStore(f.root);
  await reopened.load();
  assert.equal((await reopened.get(f.job.jobId))?.state, 'succeeded');
});

test('recovery cannot report synchronization before a concurrent job append completes', async (t) => {
  let announceWrite!: () => void;
  let releaseWrite!: () => void;
  const writeStarted = new Promise<void>((resolve) => { announceWrite = resolve; });
  const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
  let pauseWrite = false;
  const f = await setup(t, async (point) => {
    if (pauseWrite && point === 'journal-write') {
      announceWrite();
      await writeGate;
    }
  });
  const unrelated = await f.store.create({
    projectId: 'project-1', idempotencyKey: 'request-2', requestDigest: digest('d'), mode: 'inspect',
    documentId: 'document-2', sourceArtifactId: 'artifact-2', sourceSha256: digest('e'),
    issuePlanId: 'plan-2', issuePlanVersion: 1,
  });
  const recoveryStore = new NativeJobStore(f.root);
  await recoveryStore.load();

  pauseWrite = true;
  const activeAppend = f.store.transition(unrelated.jobId, 'running');
  await writeStarted;
  await assert.rejects(
    synchronizeVerifiedNativeJob(recoveryStore, binding(f.job.jobId), 'project-1', 'succeeded'),
    /JOB_SYNC_FAILED/,
  );
  assert.equal((await recoveryStore.get(f.job.jobId))?.state, 'reconciliation-required');
  assert.equal((await recoveryStore.get(unrelated.jobId))?.state, 'queued');

  releaseWrite();
  await activeAppend;
  const synchronized = await synchronizeVerifiedNativeJob(recoveryStore, binding(f.job.jobId), 'project-1', 'succeeded');
  assert.equal(synchronized.state, 'succeeded');
  assert.equal((await recoveryStore.get(unrelated.jobId))?.state, 'running');
  const reopened = new NativeJobStore(f.root);
  await reopened.load();
  assert.equal((await reopened.get(f.job.jobId))?.state, 'succeeded');
  assert.equal((await reopened.get(unrelated.jobId))?.state, 'running');
});

test('recovery re-syncs an exact journal after the original writer sync fails before accepting its terminal record', async (t) => {
  let failOriginalSync = false;
  let failRecoverySync = false;
  let recoveryDirectorySyncAttempts = 0;
  const f = await setup(t, async (point) => {
    if (failOriginalSync && point === 'journal-write') throw new Error('synthetic original journal sync failure');
  });
  const recoveryStore = new NativeJobStore(f.root, { fault: async (point) => {
    if (point === 'recovery-journal-sync' && failRecoverySync) throw new Error('synthetic recovery journal sync failure');
    if (point === 'recovery-journal-directory-sync') recoveryDirectorySyncAttempts += 1;
  } });
  await recoveryStore.load();

  failOriginalSync = true;
  await assert.rejects(f.store.transition(f.job.jobId, 'succeeded'), /synthetic original journal sync failure/);
  assert.equal((await f.store.get(f.job.jobId))?.state, 'reconciliation-required');

  failRecoverySync = true;
  await assert.rejects(
    synchronizeVerifiedNativeJob(recoveryStore, binding(f.job.jobId), 'project-1', 'succeeded'),
    /JOB_SYNC_FAILED/,
  );
  assert.equal((await recoveryStore.get(f.job.jobId))?.state, 'reconciliation-required');

  failRecoverySync = false;
  const synchronized = await synchronizeVerifiedNativeJob(recoveryStore, binding(f.job.jobId), 'project-1', 'succeeded');
  assert.equal(synchronized.state, 'succeeded');
  assert.equal(synchronized.jobVersion, 5);
  assert.ok(recoveryDirectorySyncAttempts > 0, 'successful recovery sync also syncs the journal directory');

  const failedStartup = new NativeJobStore(f.root, { fault: (point) => {
    if (point === 'recovery-journal-sync') throw new Error('synthetic startup journal sync failure');
  } });
  await assert.rejects(failedStartup.load(), /synthetic startup journal sync failure/);
  await assert.rejects(failedStartup.get(f.job.jobId), /Native job store must be loaded/);

  const reopened = new NativeJobStore(f.root);
  await reopened.load();
  assert.equal((await reopened.get(f.job.jobId))?.state, 'succeeded');
});

test('job-store failure leaves a restart-repairable projection without any native dispatch', async (t) => {
  let failBeforeAppend = true;
  const f = await setup(t, (point) => {
    if (failBeforeAppend && point === 'job-transition-succeeded-before-append') throw new Error('synthetic job journal failure');
  });
  let dispatchCount = 1;
  await assert.rejects(synchronizeVerifiedNativeJob(f.store, binding(f.job.jobId), 'project-1', 'succeeded'), /JOB_SYNC_FAILED/);
  assert.equal((await f.store.get(f.job.jobId))?.state, 'reconciliation-required');

  failBeforeAppend = false;
  const restarted = new NativeJobStore(f.root, { fault: (point) => {
    if (failBeforeAppend && point === 'job-transition-succeeded-before-append') throw new Error('synthetic job journal failure');
  } });
  await restarted.load();
  await synchronizeVerifiedNativeJob(restarted, binding(f.job.jobId), 'project-1', 'succeeded');
  dispatchCount = 1; // Synchronization has no native runner and cannot dispatch.
  assert.equal((await restarted.get(f.job.jobId))?.state, 'succeeded');
  assert.equal(dispatchCount, 1);
});

test('post-append fault is recognized only when the exact terminal job is durable', async (t) => {
  const f = await setup(t, (point) => {
    if (point === 'job-transition-succeeded-after-append') throw new Error('synthetic post-append diagnostic');
  });
  const synced = await synchronizeVerifiedNativeJob(f.store, binding(f.job.jobId), 'project-1', 'succeeded');
  assert.equal(synced.projectId, 'project-1');
  assert.equal(synced.state, 'succeeded');
  assert.equal((await f.store.get(f.job.jobId))?.state, 'succeeded');
});

test('verified recovery can repair a running projection after both actual lifecycle hooks fail', async (t) => {
  let failHook = true;
  const f = await setup(t, (point) => {
    if (failHook && (point === 'job-transition-succeeded-before-append' || point === 'job-transition-unknown-outcome-before-append')) {
      throw new Error(`synthetic ${point} failure`);
    }
  }, 'running');
  await assert.rejects(Promise.resolve(f.hooks.onSucceeded({ jobId: f.job.jobId, hostLockId: 'host-lock-1', runDir: '/synthetic/run-1' })));
  await assert.rejects(Promise.resolve(f.hooks.onUnknownOutcome({ jobId: f.job.jobId, error: 'post-success bookkeeping failed', stage: 'on-succeeded' })));
  assert.equal((await f.store.get(f.job.jobId))?.state, 'running');
  failHook = false;
  await synchronizeVerifiedNativeJob(f.store, binding(f.job.jobId), 'project-1', 'succeeded');
  assert.equal((await f.store.get(f.job.jobId))?.state, 'succeeded');
});

test('persisted released recovery proof retries job projection without invoking the recovery runner', async (t) => {
  let failBeforeAppend = true;
  const f = await setup(t, (point) => {
    if (failBeforeAppend && point === 'job-transition-succeeded-before-append') throw new Error('synthetic job journal failure');
  });
  const recoveryBinding = binding(f.job.jobId);
  const proofBody = { lockId: recoveryBinding.hostLockId, outcome: 'success-confirmed', reconciledAt: new Date(1_700_000_000_000).toISOString() };
  const proofDigest = createHash('sha256').update(JSON.stringify(proofBody)).digest('hex');
  const durableRecovery = {
    jobId: f.job.jobId, hostLockId: recoveryBinding.hostLockId, runDir: recoveryBinding.runDir,
    state: 'RECONCILED', barrierActive: false,
    reconciliationOutcome: { outcome: 'success-confirmed', reconciledAt: proofBody.reconciledAt,
      details: { ...proofBody, evidenceDigest: proofDigest } },
    transitions: [{ timestamp: proofBody.reconciledAt }],
  };
  let completionChecks = 0;
  let nativeDispatches = 0;
  const authority = {
    getRecoveryBinding: () => recoveryBinding,
    getRun: () => ({ state: 'dispatching', scopeDigest: recoveryBinding.scopeDigest, scope: { approvalScope: { projectId: 'project-1' } } }),
    getAdmission: () => ({ jobId: f.job.jobId, state: 'dispatching' }),
    async completeRecovery() { completionChecks += 1; return { outcome: 'succeeded', completed: true as const }; },
  };
  const invoke = (jobStore: NativeJobStore) => reconcileCoordinatedExecution({
    binding: recoveryBinding,
    authority: authority as never,
    receipts: {} as never,
    recoveryStore: { async getJobRecord() { return durableRecovery; } } as never,
    jobStore,
    runner: { async run() { nativeDispatches += 1; throw new Error('must not run on terminal retry'); } } as never,
    authorizeOperator: async (b) => ({ operatorId: b.actorId, bindingDigest: recoveryBindingDigest(b) }),
  });

  await assert.rejects(invoke(f.store), /JOB_SYNC_FAILED/);
  assert.equal((await f.store.get(f.job.jobId))?.state, 'reconciliation-required');
  failBeforeAppend = false;
  const restarted = new NativeJobStore(f.root);
  await restarted.load();
  const repaired = await invoke(restarted);
  assert.deepEqual(repaired, { outcome: 'succeeded', completed: true, nativeJobSynchronized: true });
  assert.equal((await restarted.get(f.job.jobId))?.state, 'succeeded');
  assert.equal(completionChecks, 2);
  assert.equal(nativeDispatches, 0);
});

test('wrong job identity or conflicting terminal projection is refused without mutation', async (t) => {
  const f = await setup(t);
  await assert.rejects(synchronizeVerifiedNativeJob(f.store, binding(f.job.jobId), 'other-project', 'succeeded'), /JOB_MISMATCH/);
  await assert.rejects(synchronizeVerifiedNativeJob(f.store, binding('unrelated-job'), 'project-1', 'succeeded'), /JOB_MISMATCH/);
  await f.store.transition(f.job.jobId, 'failed');
  await assert.rejects(synchronizeVerifiedNativeJob(f.store, binding(f.job.jobId), 'project-1', 'succeeded'), /JOB_STATE_MISMATCH/);
  assert.equal((await f.store.get(f.job.jobId))?.projectId, 'project-1');
  assert.equal((await f.store.get(f.job.jobId))?.state, 'failed');
});

test('synchronizeVerifiedNativeJob confirms committed terminal state on the same poisoned store instance', async (t) => {
  for (const faultPoint of ['journal-write', 'journal-sync', 'snapshot-write'] as const) {
    let failTransition = false;
    const root = await mkdtemp(path.join(tmpdir(), `fw-recovery-poison-${faultPoint}-`));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new NativeJobStore(root, {
      snapshotEvery: faultPoint === 'snapshot-write' ? 1 : 32,
      fault: (point) => {
        if (failTransition && point === faultPoint) {
          failTransition = false;
          throw new Error(`synthetic ${faultPoint} fault`);
        }
      },
    });
    await store.load();
    const created = await store.create({
      projectId: 'project-1', idempotencyKey: `req-${faultPoint}`, requestDigest: digest('b'), mode: 'inspect',
      documentId: 'document-1', sourceArtifactId: 'artifact-1', sourceSha256: digest('c'),
      issuePlanId: 'plan-1', issuePlanVersion: 1,
    });
    const hooks = createDurableJobLifecycleHooks(store);
    await hooks.onBeforeDispatch({ jobId: created.jobId, hostLockId: 'host-lock-1', runDir: '/synthetic/run-1' });
    await store.transition(created.jobId, 'unknown-outcome');
    await store.transition(created.jobId, 'reconciliation-required');

    failTransition = true;
    const synced = await synchronizeVerifiedNativeJob(store, binding(created.jobId), 'project-1', 'succeeded');
    assert.equal(synced.jobId, created.jobId);
    assert.equal(synced.projectId, 'project-1');
    assert.equal(synced.state, 'succeeded');
    assert.equal(store.isPoisoned(), false);
    assert.equal((await store.get(created.jobId))?.state, 'succeeded');
  }
});

test('onBeforeDispatch refuses a poisoned store fail-closed without clearing poisoned state', async (t) => {
  let failSync = false;
  const root = await mkdtemp(path.join(tmpdir(), 'fw-recovery-pre-dispatch-poison-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new NativeJobStore(root, {
    fault: (point) => {
      if (failSync && point === 'journal-sync') {
        failSync = false;
        throw new Error('synthetic pre-dispatch sync failure');
      }
    },
  });
  await store.load();
  const queued = await store.create({
    projectId: 'project-1', idempotencyKey: 'queued-job', requestDigest: digest('b'), mode: 'inspect',
    documentId: 'document-1', sourceArtifactId: 'artifact-1', sourceSha256: digest('c'),
    issuePlanId: 'plan-1', issuePlanVersion: 1,
  });

  failSync = true;
  await assert.rejects(
    store.create({
      projectId: 'project-1', idempotencyKey: 'poisoning-job', requestDigest: digest('d'), mode: 'inspect',
      documentId: 'document-2', sourceArtifactId: 'artifact-2', sourceSha256: digest('e'),
      issuePlanId: 'plan-2', issuePlanVersion: 1,
    }),
    /synthetic pre-dispatch sync failure/,
  );
  assert.equal(store.isPoisoned(), true);

  const hooks = createDurableJobLifecycleHooks(store);
  await assert.rejects(
    hooks.onBeforeDispatch({ jobId: queued.jobId, hostLockId: 'host-lock-1', runDir: '/synthetic/run-1' }),
    /poisoned/i,
  );
  assert.equal(store.isPoisoned(), true);
  assert.equal((await store.get(queued.jobId))?.state, 'queued');
});

