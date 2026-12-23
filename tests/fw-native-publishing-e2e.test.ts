import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { realpathSync } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  acquireDurableHostLock,
  HostLockConflictError,
  HostLockStateError,
  probeProcessState,
  validateHostIdentity,
  type HostLockPayload,
} from '../packages/native-bridge/src/durable-host-lock.ts';
import {
  runSyntheticNativePublishingPilot,
  SyntheticPilotError,
  type SyntheticPilotApprovalRecord,
} from '../packages/native-bridge/src/native-publishing-engine.ts';
import {
  assertNoAutoRetryAllowed,
  DurableRecoveryStore,
  reconcileJob,
} from '../packages/native-bridge/src/recovery-engine.ts';

function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeFakeHangingChild(pid = 65123) {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    pid: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    kill: (signal?: NodeJS.Signals | number) => boolean;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => {
    setImmediate(() => {
      child.signalCode = 'SIGKILL';
      child.emit('close', null, 'SIGKILL');
    });
    return true;
  };
  return child;
}

async function createPilotFixture(prefix = 'fw-e2e-pilot-') {
  const base = realpathSync(await mkdtemp(path.join(tmpdir(), prefix)));
  const lockDir = path.join(base, 'locks');
  await mkdir(lockDir, { recursive: true, mode: 0o700 });

  const materializationPath = path.join(base, 'issue-01.idml');
  const materializationBytes = Buffer.from('synthetic-idml-archive-bytes-v1');
  await writeFile(materializationPath, materializationBytes, { mode: 0o600 });

  const sourceDocxPath = path.join(base, 'manuscript.docx');
  const sourceDocxBytes = Buffer.from('synthetic-docx-editorial-prose-exact');
  await writeFile(sourceDocxPath, sourceDocxBytes, { mode: 0o600 });

  const hostLockPath = path.join(lockDir, 'host.lock');
  const workerLockPath = path.join(lockDir, 'worker.lock');
  const recoveryStore = new DurableRecoveryStore(base);

  const nowMs = Date.now();
  const approval: SyntheticPilotApprovalRecord = {
    approvalId: 'appr-pilot-001',
    status: 'approved',
    actorId: 'editor-owner-1',
    expiresAt: new Date(nowMs + 10 * 60_000).toISOString(),
    projectId: 'proj-pilot',
    documentId: 'doc-pilot',
    targetStoryId: 'u-active-story-1',
    expectedVersion: 1,
    documentFingerprint: sha256Hex('doc-fp-pilot-v1'),
  };

  return {
    base,
    lockDir,
    materializationPath,
    materializationSha256: sha256Hex(materializationBytes),
    sourceDocxPath,
    sourceDocxSha256: sha256Hex(sourceDocxBytes),
    hostLockPath,
    workerLockPath,
    recoveryStore,
    approval,
    cleanup: () => rm(base, { recursive: true, force: true }),
  };
}

// =============================================================================
// FW-1.4.2: Durable host lock & recovery hardening tests
// =============================================================================

test('FW-1.4.2: host identity allowlist, symlink, multi-link, corrupt, and dead-PID locks fail closed', async () => {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), 'fw-lock-hard-')));
  try {
    // Host identity validation
    assert.equal(validateHostIdentity('Adobe InDesign 2026', ['Adobe InDesign 2026']), 'Adobe InDesign 2026');
    assert.throws(() => validateHostIdentity('', ['Adobe InDesign 2026']), HostLockStateError);
    assert.throws(() => validateHostIdentity('bad\0host'), HostLockStateError);
    assert.throws(
      () => validateHostIdentity('Adobe InDesign 2024', ['Adobe InDesign 2026']),
      /HOST_IDENTITY_NOT_ALLOWLISTED/,
    );

    // probeProcessState distinguishes live current PID vs guaranteed-dead PID
    assert.equal(probeProcessState(process.pid), 'alive');
    assert.equal(probeProcessState(999_999), 'dead');

    // Symlink lock file rejected
    const targetFile = path.join(dir, 'target.lock');
    const symlinkLock = path.join(dir, 'sym.lock');
    await writeFile(targetFile, '{}', { mode: 0o600 });
    await symlink(targetFile, symlinkLock);
    await assert.rejects(
      () => acquireDurableHostLock('job-sym', { lockFilePath: symlinkLock, heartbeatIntervalMs: 0 }),
      /UNSAFE_HOST_LOCK_FILE/,
    );

    // Multi-link (hardlink) lock file rejected
    const hardSrc = path.join(dir, 'hard-src.lock');
    const hardAlias = path.join(dir, 'hard-alias.lock');
    await writeFile(hardSrc, '{}', { mode: 0o600 });
    await link(hardSrc, hardAlias);
    await assert.rejects(
      () => acquireDurableHostLock('job-hard', { lockFilePath: hardAlias, heartbeatIntervalMs: 0 }),
      /UNSAFE_HOST_LOCK_FILE/,
    );

    // Corrupt JSON lock file rejected without auto-stealing
    const corruptLock = path.join(dir, 'corrupt.lock');
    await writeFile(corruptLock, '{not-valid-json', { mode: 0o600 });
    await assert.rejects(
      () => acquireDurableHostLock('job-corrupt', { lockFilePath: corruptLock, heartbeatIntervalMs: 0 }),
      /CORRUPT_HOST_LOCK_FILE/,
    );
    assert.equal(await readFile(corruptLock, 'utf8'), '{not-valid-json');

    // Live PID collision rejected with reason='active-owner'
    const liveLock = path.join(dir, 'live.lock');
    const handle = await acquireDurableHostLock('job-live-1', {
      lockFilePath: liveLock,
      hostIdentity: 'Adobe InDesign 2026',
      allowedHostIdentities: ['Adobe InDesign 2026'],
      heartbeatIntervalMs: 0,
    });
    try {
      await assert.rejects(
        () => acquireDurableHostLock('job-live-2', {
          lockFilePath: liveLock,
          hostIdentity: 'Adobe InDesign 2026',
          heartbeatIntervalMs: 0,
        }),
        (err: unknown) => err instanceof HostLockConflictError && err.reason === 'active-owner',
      );
    } finally {
      await handle.release('test-done');
    }

    // Stale dead-PID (ESRCH) lock is never auto-stolen
    const staleLock = path.join(dir, 'stale.lock');
    const stalePayload: HostLockPayload = {
      lockId: randomUUID(),
      pid: 999_999,
      worktreePath: dir,
      sessionId: randomUUID(),
      hostIdentity: 'Adobe InDesign 2026',
      jobId: 'job-dead-1',
      acquiredAt: new Date(Date.now() - 120_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 120_000).toISOString(),
      state: 'reserved',
      barrier: false,
    };
    await writeFile(staleLock, `${JSON.stringify(stalePayload, null, 2)}\n`, { mode: 0o600 });
    await assert.rejects(
      () => acquireDurableHostLock('job-dead-2', {
        lockFilePath: staleLock,
        hostIdentity: 'Adobe InDesign 2026',
        heartbeatIntervalMs: 0,
      }),
      (err: unknown) => err instanceof HostLockConflictError && err.reason === 'stale-dead-pid-barrier',
    );
    // Still exists on disk (never auto-stolen)
    assert.ok(await lstat(staleLock));

    // Dispatched stale lock cannot be cleared even if reconcileStaleLock returns true
    const dispatchedLock = path.join(dir, 'dispatched.lock');
    await writeFile(dispatchedLock, `${JSON.stringify({ ...stalePayload, state: 'dispatched' }, null, 2)}\n`, { mode: 0o600 });
    await assert.rejects(
      () => acquireDurableHostLock('job-dispatched-2', {
        lockFilePath: dispatchedLock,
        hostIdentity: 'Adobe InDesign 2026',
        heartbeatIntervalMs: 0,
        reconcileStaleLock: async () => true,
      }),
      (err: unknown) => err instanceof HostLockConflictError && err.reason === 'dispatched-recovery-barrier',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('FW-1.4.2: recovery-engine refuses auto-retry out of UNKNOWN_RECOVERY_BARRIER and fails closed on corrupt records', async () => {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), 'fw-rec-hard-')));
  try {
    const store = new DurableRecoveryStore(dir);
    await store.recordTransition('job-barrier-1', 'PENDING', { docxSha256: 'a'.repeat(64) });
    await store.recordTransition('job-barrier-1', 'EXECUTING');
    const barrierRec = await store.recordTransition('job-barrier-1', 'UNKNOWN_RECOVERY_BARRIER', {
      details: { error: 'simulated crash after dispatch' },
    });
    assert.equal(barrierRec.barrierActive, true);
    assert.throws(() => assertNoAutoRetryAllowed(barrierRec), /AUTO_RETRY_FORBIDDEN_RECOVERY_BARRIER/);

    for (const retryState of ['PENDING', 'ACQUIRED', 'EXECUTING'] as const) {
      await assert.rejects(
        () => store.recordTransition('job-barrier-1', retryState),
        /AUTO_RETRY_FORBIDDEN_RECOVERY_BARRIER|NATIVE_JOB_REPLAY_REFUSED/,
      );
    }

    // Reconcile without lock/runner blocks cleanly
    const blocked = await reconcileJob('job-barrier-1', {
      recoveryStore: store,
      lockFilePath: path.join(dir, 'missing.lock'),
    });
    assert.equal(blocked.status, 'reconciliation-blocked');
    assert.equal(blocked.canReclaimLock, false);

    // Corrupt record file fails closed instead of returning null
    const corruptPath = path.join(store.storeDirectory, 'job-corrupt-1.json');
    await writeFile(corruptPath, '{broken-json', { mode: 0o600 });
    await assert.rejects(() => store.getJobRecord('corrupt-1'), /CORRUPT_RECOVERY_RECORD/);
    await assert.rejects(() => store.getActiveBarrier(), /CORRUPT_RECOVERY_RECORD/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// =============================================================================
// FW-1.5.1: Synthetic end-to-end native publishing pilot tests
// =============================================================================

test('FW-1.5.1: happy-path synthetic E2E pilot produces honest synthetic-pilot-only evidence and preserves hashes', async () => {
  const fx = await createPilotFixture('fw-e2e-ok-');
  const hookEvents: string[] = [];
  try {
    const evidence = await runSyntheticNativePublishingPilot({
      jobId: 'job-e2e-ok-1',
      workspaceRoot: fx.base,
      materializationPath: fx.materializationPath,
      materializationId: 'mat-e2e-1',
      sourceDocxPath: fx.sourceDocxPath,
      projectId: fx.approval.projectId,
      documentId: fx.approval.documentId,
      targetStoryId: fx.approval.targetStoryId,
      issuePlanId: 'plan-e2e-1',
      issuePlanVersion: fx.approval.expectedVersion,
      documentFingerprint: fx.approval.documentFingerprint,
      actorId: fx.approval.actorId,
      hostIdentity: 'Adobe InDesign 2026',
      allowedHostIdentities: ['Adobe InDesign 2026'],
      approval: fx.approval,
      hostLockPath: fx.hostLockPath,
      workerLockPath: fx.workerLockPath,
      recoveryStore: fx.recoveryStore,
      claimHooks: {
        claimId: 'claim-e2e-1',
        onAdmitted: () => { hookEvents.push('admitted'); },
        onDispatched: () => { hookEvents.push('dispatched'); },
        onUnknownOutcome: () => { hookEvents.push('unknown'); },
        onCompleted: () => { hookEvents.push('completed'); },
      },
    });

    assert.equal(evidence.ok, true);
    assert.equal(evidence.evidenceMode, 'synthetic-pilot-only');
    assert.equal(evidence.proofClassification, 'synthetic-mock-receipt');
    assert.equal(evidence.nativeMutationEnabled, false);
    assert.equal(evidence.nativeCommandDispatches, 0);
    assert.equal(evidence.nativeLayoutVerified, false);
    assert.equal(evidence.hostContacted, false);
    assert.equal(evidence.materialization.sha256Before, fx.materializationSha256);
    assert.equal(evidence.materialization.sha256After, fx.materializationSha256);
    assert.equal(evidence.materialization.integrityVerified, true);
    assert.equal(evidence.sourceDocx?.sha256Before, fx.sourceDocxSha256);
    assert.equal(evidence.sourceDocx?.sha256After, fx.sourceDocxSha256);
    assert.match(evidence.evidenceDigest, /^[a-f0-9]{64}$/);
    assert.deepEqual(hookEvents, ['admitted', 'dispatched', 'completed']);
    assert.ok(evidence.lifecycleEvents.some((e) => e.state === 'exited' && e.hostContacted === false));
    // Lock released cleanly after verified completion
    await assert.rejects(() => lstat(fx.hostLockPath));
  } finally {
    await fx.cleanup();
  }
});

test('FW-1.5.1: fails closed on unapproved, revoked, expired approval, actor mismatch, and unauthenticated host claim promotion', async () => {
  const fx = await createPilotFixture('fw-e2e-auth-');
  try {
    const baseInput = {
      workspaceRoot: fx.base,
      materializationPath: fx.materializationPath,
      materializationId: 'mat-auth-1',
      projectId: fx.approval.projectId,
      documentId: fx.approval.documentId,
      targetStoryId: fx.approval.targetStoryId,
      issuePlanId: 'plan-auth-1',
      issuePlanVersion: fx.approval.expectedVersion,
      documentFingerprint: fx.approval.documentFingerprint,
      actorId: fx.approval.actorId,
      hostIdentity: 'Adobe InDesign 2026',
      allowedHostIdentities: ['Adobe InDesign 2026'],
      hostLockPath: fx.hostLockPath,
      workerLockPath: fx.workerLockPath,
      recoveryStore: fx.recoveryStore,
    };

    // Pending (unapproved)
    await assert.rejects(
      () => runSyntheticNativePublishingPilot({
        ...baseInput,
        jobId: 'job-pending',
        approval: { ...fx.approval, status: 'pending' },
      }),
      (err: unknown) => err instanceof SyntheticPilotError && err.code === 'ERR_APPROVAL_NOT_ACTIVE',
    );

    // Revoked
    await assert.rejects(
      () => runSyntheticNativePublishingPilot({
        ...baseInput,
        jobId: 'job-revoked',
        approval: { ...fx.approval, status: 'revoked' },
      }),
      (err: unknown) => err instanceof SyntheticPilotError && err.code === 'ERR_APPROVAL_NOT_ACTIVE',
    );

    // Expired
    await assert.rejects(
      () => runSyntheticNativePublishingPilot({
        ...baseInput,
        jobId: 'job-expired',
        approval: { ...fx.approval, expiresAt: new Date(Date.now() - 60_000).toISOString() },
      }),
      (err: unknown) => err instanceof SyntheticPilotError && err.code === 'ERR_APPROVAL_NOT_ACTIVE',
    );

    // Actor mismatch
    await assert.rejects(
      () => runSyntheticNativePublishingPilot({
        ...baseInput,
        jobId: 'job-actor',
        actorId: 'other-actor-99',
        approval: fx.approval,
      }),
      (err: unknown) => err instanceof SyntheticPilotError && err.code === 'ERR_ACTOR_MISMATCH',
    );

    // Unallowlisted host identity
    await assert.rejects(
      () => runSyntheticNativePublishingPilot({
        ...baseInput,
        jobId: 'job-host',
        hostIdentity: 'Adobe InDesign CS6',
        approval: fx.approval,
      }),
      (err: unknown) => err instanceof SyntheticPilotError && err.code === 'ERR_HOST_IDENTITY_NOT_ALLOWLISTED',
    );

    // Unauthenticated host-observed claim attempting promotion to native-app-verified
    await assert.rejects(
      () => runSyntheticNativePublishingPilot({
        ...baseInput,
        jobId: 'job-promote',
        approval: fx.approval,
        hostClaim: {
          trust: 'host-observed',
          requestedProofClassification: 'native-app-verified',
          authenticatedWorkerVerified: false,
        },
      }),
      (err: unknown) =>
        err instanceof SyntheticPilotError && err.code === 'ERR_UNAUTHENTICATED_HOST_CLAIM_PROMOTION',
    );
  } finally {
    await fx.cleanup();
  }
});

test('FW-1.5.1: fails closed on host-lock contention', async () => {
  const fx = await createPilotFixture('fw-e2e-lock-');
  const existing = await acquireDurableHostLock('job-other-holder', {
    lockFilePath: fx.hostLockPath,
    hostIdentity: 'Adobe InDesign 2026',
    heartbeatIntervalMs: 0,
  });
  try {
    await assert.rejects(
      () => runSyntheticNativePublishingPilot({
        jobId: 'job-contended',
        workspaceRoot: fx.base,
        materializationPath: fx.materializationPath,
        materializationId: 'mat-contended',
        projectId: fx.approval.projectId,
        documentId: fx.approval.documentId,
        targetStoryId: fx.approval.targetStoryId,
        issuePlanId: 'plan-contended',
        issuePlanVersion: fx.approval.expectedVersion,
        documentFingerprint: fx.approval.documentFingerprint,
        actorId: fx.approval.actorId,
        hostIdentity: 'Adobe InDesign 2026',
        allowedHostIdentities: ['Adobe InDesign 2026'],
        approval: fx.approval,
        hostLockPath: fx.hostLockPath,
        workerLockPath: fx.workerLockPath,
        recoveryStore: fx.recoveryStore,
      }),
      (err: unknown) => err instanceof SyntheticPilotError && err.code === 'ERR_HOST_LOCK_UNAVAILABLE',
    );
  } finally {
    await existing.release('cleanup');
    await fx.cleanup();
  }
});

test('FW-1.5.1: runner timeout records unknown-outcome barrier, preserves lock, and blocks blind retry', async () => {
  const fx = await createPilotFixture('fw-e2e-timeout-');
  let unknownHookCalled = false;
  try {
    const hangingSpawn = (() => {
      const child = makeFakeHangingChild(65999);
      setImmediate(() => child.emit('spawn'));
      return child;
    }) as unknown as typeof import('node:child_process').spawn;

    await assert.rejects(
      () => runSyntheticNativePublishingPilot({
        jobId: 'job-timeout-1',
        workspaceRoot: fx.base,
        materializationPath: fx.materializationPath,
        materializationId: 'mat-timeout',
        projectId: fx.approval.projectId,
        documentId: fx.approval.documentId,
        targetStoryId: fx.approval.targetStoryId,
        issuePlanId: 'plan-timeout',
        issuePlanVersion: fx.approval.expectedVersion,
        documentFingerprint: fx.approval.documentFingerprint,
        actorId: fx.approval.actorId,
        hostIdentity: 'Adobe InDesign 2026',
        allowedHostIdentities: ['Adobe InDesign 2026'],
        approval: fx.approval,
        hostLockPath: fx.hostLockPath,
        workerLockPath: fx.workerLockPath,
        recoveryStore: fx.recoveryStore,
        deadlineMs: 500,
        workerOptions: { spawn: hangingSpawn, timeoutMs: 80 },
        claimHooks: {
          claimId: 'claim-timeout-1',
          onUnknownOutcome: () => { unknownHookCalled = true; },
        },
      }),
      (err: unknown) =>
        err instanceof SyntheticPilotError && err.code === 'ERR_SYNTHETIC_WORKER_UNKNOWN_OUTCOME',
    );

    assert.equal(unknownHookCalled, true);
    const persistedLock = JSON.parse(await readFile(fx.hostLockPath, 'utf8')) as HostLockPayload;
    assert.equal(persistedLock.state, 'reconciliation-required');

    const record = await fx.recoveryStore.getJobRecord('job-timeout-1');
    assert.equal(record?.state, 'UNKNOWN_RECOVERY_BARRIER');
    assert.equal(record?.barrierActive, true);

    // Blind retry with same jobId MUST be refused
    await assert.rejects(
      () => runSyntheticNativePublishingPilot({
        jobId: 'job-timeout-1',
        workspaceRoot: fx.base,
        materializationPath: fx.materializationPath,
        materializationId: 'mat-timeout',
        projectId: fx.approval.projectId,
        documentId: fx.approval.documentId,
        targetStoryId: fx.approval.targetStoryId,
        issuePlanId: 'plan-timeout',
        issuePlanVersion: fx.approval.expectedVersion,
        documentFingerprint: fx.approval.documentFingerprint,
        actorId: fx.approval.actorId,
        hostIdentity: 'Adobe InDesign 2026',
        allowedHostIdentities: ['Adobe InDesign 2026'],
        approval: fx.approval,
        hostLockPath: fx.hostLockPath,
        workerLockPath: fx.workerLockPath,
        recoveryStore: fx.recoveryStore,
      }),
      (err: unknown) => err instanceof SyntheticPilotError && err.code === 'ERR_AUTO_RETRY_FORBIDDEN',
    );
  } finally {
    await fx.cleanup();
  }
});

test('FW-1.5.1: detects post-worker source byte tampering and fails closed with recovery barrier', async () => {
  const fx = await createPilotFixture('fw-e2e-tamper-');
  try {
    await assert.rejects(
      () => runSyntheticNativePublishingPilot({
        jobId: 'job-tamper-1',
        workspaceRoot: fx.base,
        materializationPath: fx.materializationPath,
        materializationId: 'mat-tamper',
        sourceDocxPath: fx.sourceDocxPath,
        projectId: fx.approval.projectId,
        documentId: fx.approval.documentId,
        targetStoryId: fx.approval.targetStoryId,
        issuePlanId: 'plan-tamper',
        issuePlanVersion: fx.approval.expectedVersion,
        documentFingerprint: fx.approval.documentFingerprint,
        actorId: fx.approval.actorId,
        hostIdentity: 'Adobe InDesign 2026',
        allowedHostIdentities: ['Adobe InDesign 2026'],
        approval: fx.approval,
        hostLockPath: fx.hostLockPath,
        workerLockPath: fx.workerLockPath,
        recoveryStore: fx.recoveryStore,
        afterWorkerHook: async () => {
          await writeFile(fx.sourceDocxPath, Buffer.from('TAMPERED-EDITORIAL-PROSE'), { mode: 0o600 });
        },
      }),
      (err: unknown) => err instanceof SyntheticPilotError && err.code === 'ERR_SOURCE_TAMPERED',
    );

    const record = await fx.recoveryStore.getJobRecord('job-tamper-1');
    assert.equal(record?.state, 'UNKNOWN_RECOVERY_BARRIER');
    assert.equal(record?.barrierActive, true);
    const persistedLock = JSON.parse(await readFile(fx.hostLockPath, 'utf8')) as HostLockPayload;
    assert.equal(persistedLock.state, 'reconciliation-required');
  } finally {
    await fx.cleanup();
  }
});
