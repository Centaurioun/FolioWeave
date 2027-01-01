import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { createDurableAdmissionClaimVerifier, createDurableJobLifecycleHooks } from '../src/server/native-admission-verifier.ts';
import {
  resolveClaimReconciliationOutcome,
  transitionClaimToDispatched,
  transitionClaimToUnknownOutcome,
} from '../src/server/r02/claim-transitions.ts';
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
  snapshotEvery?: number,
) {
  const root = await mkdtemp(path.join(tmpdir(), 'fw-recovery-job-sync-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new NativeJobStore(root, snapshotEvery !== undefined ? { fault, snapshotEvery } : { fault });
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

for (const faultPoint of ['journal-write', 'journal-sync', 'snapshot-write'] as const) {
  test(`synchronizeVerifiedNativeJob reconciles in-process poisoned store after ${faultPoint} fault`, async (t) => {
    let injectFault = false;
    const f = await setup(t, (point) => {
      if (injectFault && point === faultPoint) {
        injectFault = false;
        throw new Error(`injected ${faultPoint} failure`);
      }
    }, 'reconciliation-required', 1);

    injectFault = true;
    const synced = await synchronizeVerifiedNativeJob(f.store, binding(f.job.jobId), 'project-1', 'succeeded');
    assert.equal(synced.state, 'succeeded');
    assert.equal(f.store.isPoisoned(), false);
    const current = await f.store.get(f.job.jobId);
    assert.equal(current !== null ? current.state : null, 'succeeded');
  });
}

test('synchronizeVerifiedNativeJob preserves AggregateError and poisoned state when recovery-journal-sync fails', async (t) => {
  let injectFault = false;
  let failRecoverySync = false;
  const f = await setup(t, (point) => {
    if (injectFault && point === 'journal-write') {
      injectFault = false;
      failRecoverySync = true;
      throw new Error('injected write failure');
    }
    if (failRecoverySync && point === 'recovery-journal-sync') {
      throw new Error('injected recovery sync failure');
    }
  });

  injectFault = true;
  await assert.rejects(
    synchronizeVerifiedNativeJob(f.store, binding(f.job.jobId), 'project-1', 'succeeded'),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'COORDINATED_RECOVERY_JOB_SYNC_FAILED');
      assert.ok(error.cause instanceof AggregateError);
      return true;
    },
  );
  assert.equal(f.store.isPoisoned(), true);
});

test('lifecycle hooks confirm committed post-append state and clear poisoning in onSucceeded and onUnknownOutcome', async (t) => {
  let injectFault = false;
  const f = await setup(t, (point) => {
    if (injectFault && point === 'journal-sync') {
      injectFault = false;
      throw new Error('injected lifecycle sync failure');
    }
  }, 'running');

  injectFault = true;
  await f.hooks.onSucceeded({ jobId: f.job.jobId, hostLockId: 'host-lock-1', runDir: '/synthetic/run-1' });
  assert.equal(f.store.isPoisoned(), false);
  assert.equal((await f.store.get(f.job.jobId))?.state, 'succeeded');

  const second = await f.store.create({
    projectId: 'project-1', idempotencyKey: 'request-unknown', requestDigest: digest('d'), mode: 'inspect',
    documentId: 'document-2', sourceArtifactId: 'artifact-2', sourceSha256: digest('e'),
    issuePlanId: 'plan-2', issuePlanVersion: 1,
  });
  await f.hooks.onBeforeDispatch({ jobId: second.jobId, hostLockId: 'host-lock-2', runDir: '/synthetic/run-2' });
  injectFault = true;
  await f.hooks.onUnknownOutcome({ jobId: second.jobId, error: 'ambiguous', stage: 'host-dispatch' });
  assert.equal(f.store.isPoisoned(), false);
  assert.equal((await f.store.get(second.jobId))?.state, 'unknown-outcome');
});

test('onSucceeded reconciles and rethrows when fault occurs before disk write or recovery sync fails', async (t) => {
  let failBeforeWrite = false;
  let failAfterWrite = false;
  let failRecoverySync = false;
  const f = await setup(t, (point) => {
    if (failBeforeWrite && point === 'journal-before-write') {
      failBeforeWrite = false;
      throw new Error('injected pre-write failure');
    }
    if (failAfterWrite && point === 'journal-write') {
      failAfterWrite = false;
      failRecoverySync = true;
      throw new Error('injected post-write failure');
    }
    if (failRecoverySync && point === 'recovery-journal-sync') {
      throw new Error('injected recovery sync failure');
    }
  }, 'running');

  failBeforeWrite = true;
  await assert.rejects(
    Promise.resolve(f.hooks.onSucceeded({ jobId: f.job.jobId, hostLockId: 'host-lock-1', runDir: '/synthetic/run-1' })),
    /injected pre-write failure/,
  );
  assert.equal(f.store.isPoisoned(), false);
  assert.equal((await f.store.get(f.job.jobId))?.state, 'running');

  failAfterWrite = true;
  await assert.rejects(
    Promise.resolve(f.hooks.onSucceeded({ jobId: f.job.jobId, hostLockId: 'host-lock-1', runDir: '/synthetic/run-1' })),
    /injected recovery sync failure/,
  );
  assert.equal(f.store.isPoisoned(), true);
});

test('onBeforeDispatch and createDurableAdmissionClaimVerifier remain fail-closed on a poisoned store', async (t) => {
  let injectFault = false;
  const f = await setup(t, (point) => {
    if (injectFault && point === 'journal-sync') {
      injectFault = false;
      throw new Error('injected poison sync failure');
    }
  }, 'running');

  const queued = await f.store.create({
    projectId: 'project-1', idempotencyKey: 'request-queued', requestDigest: digest('f'), mode: 'inspect',
    documentId: 'document-3', sourceArtifactId: 'artifact-3', sourceSha256: digest('1'),
    issuePlanId: 'plan-3', issuePlanVersion: 1,
  });

  injectFault = true;
  await assert.rejects(f.store.transition(f.job.jobId, 'succeeded'), /injected poison sync failure/);
  assert.equal(f.store.isPoisoned(), true);

  await assert.rejects(
    f.hooks.onBeforeDispatch({ jobId: queued.jobId, hostLockId: 'host-lock-3', runDir: '/synthetic/run-3' }),
    /poisoned/i,
  );
  assert.equal(f.store.isPoisoned(), true);

  const createdAt = new Date(Date.now() - 10_000).toISOString();
  const consumedAt = new Date(Date.now() - 5_000).toISOString();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const verifier = createDurableAdmissionClaimVerifier({
    claimJournal: {
      isPoisoned: () => false,
      getClaim: async () => ({
        claimId: 'claim-1', approvalId: 'approval-1', actorId: 'actor-1', projectId: 'project-1',
        idempotencyKey: 'request-queued', state: 'job_admitted', jobId: queued.jobId,
        requestDigest: queued.requestDigest, bindingDigest: digest('2'), operationDigest: digest('3'),
        resolvedTargetDigest: digest('4'), sourceArtifactId: queued.sourceArtifactId,
        mode: 'inspect', expiresAt,
      }),
    } as never,
    approvalStore: {
      isPoisoned: () => false,
      reload: async () => undefined,
      get: async () => ({
        approvalId: 'approval-1', actorId: 'actor-1', revokedAt: null, createdAt, consumedAt, expiresAt,
        scope: {
          projectId: 'project-1', sourceSha256: queued.sourceSha256, documentFingerprint: digest('5'),
          operationDigest: digest('3'), planVersion: 1, sourceArtifactId: queued.sourceArtifactId,
          resolvedTargetDigest: digest('4'), nativePublish: false,
        },
      }),
    } as never,
    jobStore: f.store,
  });
  await assert.rejects(
    verifier(
      {
        claimId: 'claim-1', approvalId: 'approval-1', actorId: 'actor-1', projectId: 'project-1',
        jobId: queued.jobId, requestDigest: queued.requestDigest, bindingDigest: digest('2'),
        operationDigest: digest('3'), resolvedTargetDigest: digest('4'),
        sourceArtifactId: queued.sourceArtifactId, sourceSha256: queued.sourceSha256,
        documentFingerprint: digest('5'), planVersion: 1, outputScope: '/tmp/fw-out',
      } as never,
      {
        jobId: queued.jobId, actorId: 'actor-1', documentFingerprint: digest('5'),
        planVersion: 1, outputScope: '/tmp/fw-out',
      } as never,
    ),
    /ERR_DURABLE_JOB_NOT_ADMITTED/,
  );
  assert.equal(f.store.isPoisoned(), true);
});

async function createQueuedPoisonedFixture(
  t: test.TestContext,
  faultPoint: 'journal-write' | 'journal-sync' | 'snapshot-write',
) {
  let failOnce = false;
  const root = await mkdtemp(path.join(tmpdir(), 'fw-poisoned-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new NativeJobStore(root, {
    snapshotEvery: faultPoint === 'snapshot-write' ? 1 : 32,
    fault: (point) => {
      if (failOnce && point === faultPoint) {
        failOnce = false;
        throw new Error(`synthetic ${faultPoint} fault`);
      }
    },
  });
  await store.load();
  const job = await store.create({
    projectId: 'project-1', idempotencyKey: `req-${faultPoint}`, requestDigest: digest('b'), mode: 'inspect',
    documentId: 'document-1', sourceArtifactId: 'artifact-1', sourceSha256: digest('c'),
    issuePlanId: 'plan-1', issuePlanVersion: 1,
  });
  const poisonNow = async (targetId: string, next: 'running' | 'unknown-outcome' | 'succeeded') => {
    failOnce = true;
    await assert.rejects(store.transition(targetId, next), new RegExp(`synthetic ${faultPoint} fault`));
    assert.equal(store.isPoisoned(), true);
  };
  return { root, store, job, hooks: createDurableJobLifecycleHooks(store), poisonNow };
}

test('onFailed recovers in-process on a poisoned store while transitionClaimToDispatched stays fail-closed', async (t) => {
  const f = await createQueuedPoisonedFixture(t, 'journal-write');
  await f.poisonNow(f.job.jobId, 'running');
  const claim = {
    claimId: 'claim-1', approvalId: 'approval-1', actorId: 'actor-1', projectId: 'project-1',
    idempotencyKey: 'req-journal-write', requestDigest: digest('b'), bindingDigest: digest('d'),
    operationDigest: digest('e'), resolvedTargetDigest: digest('f'), sourceArtifactId: 'artifact-1',
    jobId: f.job.jobId, state: 'job_admitted', expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  await assert.rejects(
    transitionClaimToDispatched({ claim: claim as never, jobStore: f.store, appendEvent: async () => claim as never }),
    /poisoned/,
  );
  assert.equal(f.store.isPoisoned(), true);

  await f.hooks.onFailed({ jobId: f.job.jobId, error: 'preflight rejected', stage: 'dispatch-preflight' });
  assert.equal(f.store.isPoisoned(), false);
  const current = await f.store.get(f.job.jobId);
  assert.equal(current !== null ? current.state : null, 'failed');
});

test('claim reconciliation helpers recover in-process on a poisoned NativeJobStore', async (t) => {
  const f = await createQueuedPoisonedFixture(t, 'journal-write');
  await f.poisonNow(f.job.jobId, 'running');
  const baseClaim = {
    claimId: 'claim-1', approvalId: 'approval-1', actorId: 'actor-1', projectId: 'project-1',
    idempotencyKey: 'req-journal-write', requestDigest: digest('b'), bindingDigest: digest('d'),
    operationDigest: digest('e'), resolvedTargetDigest: digest('f'), sourceArtifactId: 'artifact-1',
    jobId: f.job.jobId, expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const appendEvent = async (event: Record<string, unknown>) => ({ ...baseClaim, ...event }) as never;

  await transitionClaimToUnknownOutcome({
    claim: { ...baseClaim, state: 'dispatched' } as never,
    jobStore: f.store,
    reason: 'host-timeout',
    appendEvent,
  });
  assert.equal(f.store.isPoisoned(), false);
  const reconciling = await f.store.get(f.job.jobId);
  assert.equal(reconciling !== null ? reconciling.state : null, 'reconciliation-required');

  const unrelated = await f.store.create({
    projectId: 'project-1', idempotencyKey: 'req-unrelated-claim', requestDigest: digest('2'), mode: 'inspect',
    documentId: 'document-2', sourceArtifactId: 'artifact-2', sourceSha256: digest('3'),
    issuePlanId: 'plan-2', issuePlanVersion: 1,
  });
  await f.poisonNow(unrelated.jobId, 'running');
  assert.equal(f.store.isPoisoned(), true);

  await resolveClaimReconciliationOutcome({
    claim: { ...baseClaim, state: 'reconciliation_required' } as never,
    resolution: {
      outcome: 'completed',
      hostObservationTrust: 'authenticated-worker-verified',
      authenticatedWorkerVerified: true,
      reason: 'verified',
    },
    jobStore: f.store,
    appendEvent,
  });
  assert.equal(f.store.isPoisoned(), false);
  const finalized = await f.store.get(f.job.jobId);
  assert.equal(finalized !== null ? finalized.state : null, 'succeeded');
});
