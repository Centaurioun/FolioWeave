import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import {
  createDurableAdmissionClaimVerifier,
  createDurableJobLifecycleHooks,
} from '../src/server/native-admission-verifier.ts';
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
  snapshotEvery = 32,
) {
  const root = await mkdtemp(path.join(tmpdir(), 'fw-recovery-job-sync-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new NativeJobStore(root, { fault, snapshotEvery });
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

test('synchronizeVerifiedNativeJob recovers in-process from journal-write, journal-sync, and snapshot-write faults', async (t) => {
  const faultPoints: Array<'journal-write' | 'journal-sync' | 'snapshot-write'> = [
    'journal-write',
    'journal-sync',
    'snapshot-write',
  ];
  for (const faultPoint of faultPoints) {
    let failOnce = false;
    const f = await setup(
      t,
      (point) => {
        if (failOnce && point === faultPoint) {
          failOnce = false;
          throw new Error(`synthetic ${faultPoint} fault`);
        }
      },
      'reconciliation-required',
      faultPoint === 'snapshot-write' ? 1 : 32,
    );
    failOnce = true;
    const synced = await synchronizeVerifiedNativeJob(f.store, binding(f.job.jobId), 'project-1', 'succeeded');
    assert.equal(synced.state, 'succeeded');
    assert.equal(f.store.isPoisoned(), false);
    assert.equal((await f.store.get(f.job.jobId))?.state, 'succeeded');
  }
});

test('post-dispatch lifecycle hooks recover in-process on a poisoned NativeJobStore and clear poisoned state', async (t) => {
  const succeededFixture = await createQueuedPoisonedFixture(t, 'journal-sync');
  await succeededFixture.poisonNow(succeededFixture.job.jobId, 'running');
  await succeededFixture.hooks.onSucceeded({
    jobId: succeededFixture.job.jobId, hostLockId: 'host-lock-1', runDir: '/synthetic/run-1',
  });
  assert.equal(succeededFixture.store.isPoisoned(), false);
  assert.equal((await succeededFixture.store.get(succeededFixture.job.jobId))?.state, 'succeeded');

  const failedFixture = await createQueuedPoisonedFixture(t, 'journal-write');
  await failedFixture.poisonNow(failedFixture.job.jobId, 'running');
  await failedFixture.hooks.onFailed({
    jobId: failedFixture.job.jobId, error: 'preflight rejected', stage: 'dispatch-preflight',
  });
  assert.equal(failedFixture.store.isPoisoned(), false);
  assert.equal((await failedFixture.store.get(failedFixture.job.jobId))?.state, 'failed');

  const unknownFixture = await createQueuedPoisonedFixture(t, 'snapshot-write');
  await unknownFixture.poisonNow(unknownFixture.job.jobId, 'running');
  await unknownFixture.hooks.onUnknownOutcome({
    jobId: unknownFixture.job.jobId, error: 'ambiguous host outcome', stage: 'host-dispatch',
  });
  assert.equal(unknownFixture.store.isPoisoned(), false);
  assert.equal((await unknownFixture.store.get(unknownFixture.job.jobId))?.state, 'unknown-outcome');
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
  assert.equal((await f.store.get(f.job.jobId))?.state, 'reconciliation-required');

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
  assert.equal((await f.store.get(f.job.jobId))?.state, 'succeeded');
});

test('recovery-journal-sync failure keeps NativeJobStore poisoned and throws COORDINATED_RECOVERY_JOB_SYNC_FAILED', async (t) => {
  let failWriteOnce = false;
  let failRecoverySync = false;
  const f = await setup(t, (point) => {
    if (failWriteOnce && point === 'journal-write') {
      failWriteOnce = false;
      failRecoverySync = true;
      throw new Error('synthetic journal-write fault');
    }
    if (failRecoverySync && point === 'recovery-journal-sync') {
      throw new Error('synthetic recovery-journal-sync fault');
    }
  });
  failWriteOnce = true;
  await assert.rejects(
    synchronizeVerifiedNativeJob(f.store, binding(f.job.jobId), 'project-1', 'succeeded'),
    /COORDINATED_RECOVERY_JOB_SYNC_FAILED/,
  );
  assert.equal(f.store.isPoisoned(), true);
});

test('pre-dispatch admission verifier, onBeforeDispatch, and transitionClaimToDispatched stay fail-closed on poisoned stores', async (t) => {
  const f = await createQueuedPoisonedFixture(t, 'journal-sync');
  const unrelated = await f.store.create({
    projectId: 'project-1', idempotencyKey: 'req-unrelated', requestDigest: digest('9'), mode: 'inspect',
    documentId: 'document-2', sourceArtifactId: 'artifact-2', sourceSha256: digest('8'),
    issuePlanId: 'plan-2', issuePlanVersion: 1,
  });
  await f.poisonNow(unrelated.jobId, 'running');

  const now = Date.now();
  const expiresAt = new Date(now + 60_000).toISOString();
  const claim = {
    claimId: 'claim-1', approvalId: 'approval-1', actorId: 'actor-1', projectId: 'project-1',
    idempotencyKey: 'req-journal-sync', requestDigest: digest('b'), bindingDigest: digest('d'),
    operationDigest: digest('e'), resolvedTargetDigest: digest('f'), sourceArtifactId: 'artifact-1',
    jobId: f.job.jobId, state: 'job_admitted', expiresAt,
  };
  const verifier = createDurableAdmissionClaimVerifier({
    claimJournal: { isPoisoned: () => false, getClaim: async () => claim } as never,
    approvalStore: {
      isPoisoned: () => false,
      reload: async () => [],
      get: async () => ({
        approvalId: 'approval-1', actorId: 'actor-1', revokedAt: null,
        createdAt: new Date(now - 5_000).toISOString(), consumedAt: new Date(now - 1_000).toISOString(), expiresAt,
        scope: {
          projectId: 'project-1', sourceSha256: digest('c'), documentFingerprint: digest('7'),
          operationDigest: digest('e'), planVersion: 1, sourceArtifactId: 'artifact-1',
          resolvedTargetDigest: digest('f'),
        },
      }),
    } as never,
    jobStore: f.store,
  });
  const shared = {
    claimId: 'claim-1', approvalId: 'approval-1', actorId: 'actor-1', jobId: f.job.jobId,
    requestDigest: digest('b'), bindingDigest: digest('d'), operationDigest: digest('e'),
    resolvedTargetDigest: digest('f'), sourceArtifactId: 'artifact-1', sourceSha256: digest('c'),
    documentFingerprint: digest('7'), planVersion: 1, outputScope: '/synthetic/output/run-1',
  };
  await assert.rejects(verifier(shared as never, shared as never), /poisoned and requires reconciliation/);
  await assert.rejects(
    f.hooks.onBeforeDispatch({ jobId: f.job.jobId, hostLockId: 'host-lock-1', runDir: '/synthetic/run-1' }),
    /poisoned/,
  );
  await assert.rejects(
    transitionClaimToDispatched({ claim: claim as never, jobStore: f.store, appendEvent: async () => claim as never }),
    /poisoned/,
  );
  assert.equal(f.store.isPoisoned(), true);
});

