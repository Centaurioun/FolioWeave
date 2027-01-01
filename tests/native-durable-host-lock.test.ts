import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  acquireDurableHostLock,
  HostLockConflictError,
  HostLockStateError,
  HostRecoveryBarrierError,
  isProcessRunning,
  withDurableHostLock,
  resolveDefaultLockFilePath,
  resolveMachineWideLockFilePath,
  releaseStoppedPreIntentHostLock,
  COORDINATED_HOST_LOCK_PATH,
  type HostLockEscalationDiagnostics,
  type HostLockPayload,
} from '../packages/native-bridge/src/durable-host-lock.ts';
import { executeGoalATask02NativeExperiment } from '../packages/native-bridge/src/appleevent-runner.ts';
import { NativeHostLock } from '../packages/native-bridge/src/host-lock.ts';
import { DEFAULT_INDESIGN_APP_NAME } from '../packages/native-bridge/src/r04/runner-types.ts';
import {
  DurableRecoveryStore,
  reconcileJob,
  releaseReconciledHostLock,
} from '../packages/native-bridge/src/recovery-engine.ts';

test('reserved host identity is exact and a live owner cannot be recovered', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fw-prebound-lock-test-'));
  const lockId = '12345678-1234-4234-8234-123456789abc';
  try {
    const handle = await acquireDurableHostLock('synthetic-job', { lockFilePath: path.join(dir, 'host.lock'), heartbeatIntervalMs: 0 }, lockId);
    assert.equal(handle.payload.lockId, lockId);
    await handle.release();
    await assert.rejects(acquireDurableHostLock('synthetic-job', { lockFilePath: path.join(dir, 'host.lock') }, 'invalid'), /INVALID_RESERVED_LOCK_ID/);
    await assert.rejects(releaseStoppedPreIntentHostLock({ jobId: 'synthetic-job', hostLockId: lockId,
      ownerPid: process.pid, lockPath: COORDINATED_HOST_LOCK_PATH }), /OWNER_NOT_CONFIRMED_STOPPED/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Durable Host Lock: basic acquire, heartbeat, and release', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-test-'));
  const lockFilePath = path.join(tempDir, 'test-host.lock');

  try {
    const handle = await acquireDurableHostLock('job-test-1', {
      lockFilePath,
      heartbeatIntervalMs: 0,
    });

    assert.equal(handle.state, 'reserved');
    assert.equal(handle.payload.jobId, 'job-test-1');
    assert.equal(handle.payload.pid, process.pid);

    const onDiskRaw = await readFile(lockFilePath, 'utf8');
    const onDisk = JSON.parse(onDiskRaw) as HostLockPayload;
    assert.equal(onDisk.state, 'reserved');
    assert.equal(onDisk.jobId, 'job-test-1');

    await handle.heartbeat({ progress: 'step-1' });
    const updatedRaw = await readFile(lockFilePath, 'utf8');
    const updated = JSON.parse(updatedRaw) as HostLockPayload;
    assert.equal((updated.details as any)?.progress, 'step-1');

    await handle.release();
    assert.equal(handle.isReleased, true);

    const existsAfterRelease = await readFile(lockFilePath, 'utf8').catch(() => null);
    assert.equal(existsAfterRelease, null);
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: workspace roots still resolve to COORDINATED_HOST_LOCK_PATH', () => {
  assert.equal(resolveMachineWideLockFilePath(), COORDINATED_HOST_LOCK_PATH);
  assert.equal(resolveDefaultLockFilePath('/tmp/worktree-one'), COORDINATED_HOST_LOCK_PATH);
  assert.equal(resolveDefaultLockFilePath('/tmp/worktree-two'), COORDINATED_HOST_LOCK_PATH);
});

test('Durable Host Lock: ignores TMPDIR and FOLIOWEAVE_HOST_LOCK_PATH for default lock resolution', () => {
  const previousTmpDir = process.env.TMPDIR;
  const previousHostLockPath = process.env.FOLIOWEAVE_HOST_LOCK_PATH;
  process.env.TMPDIR = '/var/folders/xx/T/';
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = '/tmp/override-should-be-ignored/custom.lock';
  try {
    assert.equal(resolveMachineWideLockFilePath(), COORDINATED_HOST_LOCK_PATH);
    assert.equal(resolveDefaultLockFilePath('/tmp/worktree-one'), COORDINATED_HOST_LOCK_PATH);
    assert.equal(resolveDefaultLockFilePath('/tmp/worktree-two'), COORDINATED_HOST_LOCK_PATH);
  } finally {
    if (previousTmpDir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpDir;
    if (previousHostLockPath === undefined) delete process.env.FOLIOWEAVE_HOST_LOCK_PATH;
    else process.env.FOLIOWEAVE_HOST_LOCK_PATH = previousHostLockPath;
  }
});

test('Durable Host Lock: default NativeHostLock.inspect, recovery helpers, and experiment CLI observe COORDINATED_HOST_LOCK_PATH', async () => {
  const previousTmpDir = process.env.TMPDIR;
  const previousHostLockPath = process.env.FOLIOWEAVE_HOST_LOCK_PATH;
  const tempRoot = await mkdtemp(path.join(await realpath(tmpdir()), 'fw-default-lock-verify-'));
  const expRunId = `default-lock-conflict-${Date.now().toString(16)}`;
  const expOutputDir = path.join(process.cwd(), '.local', 'artifacts', 'goal-a', 'task-02', expRunId);

  process.env.TMPDIR = '/var/folders/xx/T/';
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(tempRoot, 'ignored-override.lock');

  try {
    // 1. Active coordinated lock is observed by default NativeHostLock.inspect()
    const activeHandle = await acquireDurableHostLock('coord-active-job', {
      lockFilePath: COORDINATED_HOST_LOCK_PATH,
      heartbeatIntervalMs: 0,
    });
    try {
      const status = await new NativeHostLock().inspect();
      assert.equal(status.locked, true);
      assert.equal(status.payload?.jobId, 'coord-active-job');
      assert.equal(status.payload?.lockId, activeHandle.payload.lockId);

      // Default executeGoalATask02NativeExperiment without lockFilePath must fail closed before invoking runner
      let runnerCalls = 0;
      await assert.rejects(
        () => executeGoalATask02NativeExperiment({
          runId: expRunId,
          outputDir: expOutputDir,
          runner: async () => {
            runnerCalls += 1;
            throw new Error('runner must not be called while coordinated lock is held');
          },
        }),
        HostLockConflictError,
      );
      assert.equal(runnerCalls, 0);
    } finally {
      await activeHandle.release();
    }

    // 2. Default reconcileJob and releaseReconciledHostLock (without options.lockFilePath)
    //    read and release a stopped lock at COORDINATED_HOST_LOCK_PATH.
    const recoveryStore = new DurableRecoveryStore(path.join(tempRoot, 'recovery-store'));
    const stoppedJobId = `coord-stopped-job-${Date.now().toString(16)}`;
    const stoppedHandle = await acquireDurableHostLock(stoppedJobId, {
      lockFilePath: COORDINATED_HOST_LOCK_PATH,
      heartbeatIntervalMs: 0,
    });
    const stoppedLockId = stoppedHandle.payload.lockId;
    await recoveryStore.recordTransition(stoppedJobId, 'PENDING', {
      hostLockId: stoppedLockId,
      runDir: path.join(tempRoot, 'run-dir'),
    });
    await recoveryStore.recordTransition(stoppedJobId, 'ACQUIRED', {
      hostLockId: stoppedLockId,
    });
    // Simulate a stopped owner PID on disk while preserving the reserved lock
    const stoppedPayload: HostLockPayload = {
      ...stoppedHandle.payload,
      pid: 99999999,
    };
    await writeFile(COORDINATED_HOST_LOCK_PATH, `${JSON.stringify(stoppedPayload, null, 2)}\n`, 'utf8');

    const reconciled = await reconcileJob(stoppedJobId, { recoveryStore });
    assert.equal(reconciled.status, 'reconciled-failure-cleaned', JSON.stringify(reconciled.details));
    assert.equal(reconciled.canReclaimLock, true);

    const releaseOutcome = await releaseReconciledHostLock(stoppedJobId, stoppedLockId, { recoveryStore });
    assert.equal(releaseOutcome.released, true);

    const postReleaseStatus = await new NativeHostLock().inspect();
    assert.equal(postReleaseStatus.locked, false);
  } finally {
    await unlink(COORDINATED_HOST_LOCK_PATH).catch(() => undefined);
    await rm(expOutputDir, { recursive: true, force: true }).catch(() => undefined);
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    if (previousTmpDir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpDir;
    if (previousHostLockPath === undefined) delete process.env.FOLIOWEAVE_HOST_LOCK_PATH;
    else process.env.FOLIOWEAVE_HOST_LOCK_PATH = previousHostLockPath;
  }
});

test('Durable Host Lock: explicit options.lockFilePath stays isolated without touching COORDINATED_HOST_LOCK_PATH', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-isolated-'));
  const isolatedLockPath = path.join(tempDir, 'isolated.lock');
  await unlink(COORDINATED_HOST_LOCK_PATH).catch(() => undefined);
  try {
    const handle = await acquireDurableHostLock('isolated-job', {
      lockFilePath: isolatedLockPath,
      heartbeatIntervalMs: 0,
    });
    try {
      assert.equal(handle.lockFilePath, isolatedLockPath);
      const isolatedStatus = await new NativeHostLock({ lockFilePath: isolatedLockPath }).inspect();
      assert.equal(isolatedStatus.locked, true);
      assert.equal(isolatedStatus.payload?.jobId, 'isolated-job');

      const coordinatedStatus = await new NativeHostLock().inspect();
      assert.equal(coordinatedStatus.locked, false);
    } finally {
      await handle.release();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: uncertain dispatched outcome cannot be released', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-uncertain-'));
  const lockFilePath = path.join(tempDir, 'host.lock');
  try {
    const handle = await acquireDurableHostLock('ambiguous-job', { lockFilePath, heartbeatIntervalMs: 0 });
    await handle.transitionState('dispatched');
    await assert.rejects(handle.release(), HostLockStateError);
    assert.ok(await readFile(lockFilePath, 'utf8'));
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: concurrent acquisition throws HostLockConflictError', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-test-'));
  const lockFilePath = path.join(tempDir, 'test-host.lock');

  try {
    const handle1 = await acquireDurableHostLock('job-owner-1', {
      lockFilePath,
      heartbeatIntervalMs: 0,
    });

    await assert.rejects(
      async () => {
        await acquireDurableHostLock('job-competitor-2', {
          lockFilePath,
          heartbeatIntervalMs: 0,
        });
      },
      (err: unknown) => {
        assert(err instanceof HostLockConflictError);
        assert.equal(err.existingLock.jobId, 'job-owner-1');
        return true;
      },
    );

    await handle1.release();
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: state machine transition validation', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-test-'));
  const lockFilePath = path.join(tempDir, 'test-host.lock');

  try {
    const handle = await acquireDurableHostLock('job-state-test', {
      lockFilePath,
      heartbeatIntervalMs: 0,
    });

    // Valid: reserved -> dispatched
    await handle.transitionState('dispatched');
    assert.equal(handle.state, 'dispatched');

    // Invalid: dispatched -> released is not allowed directly
    await assert.rejects(
      async () => {
        await handle.transitionState('released');
      },
      (err: unknown) => {
        assert(err instanceof HostLockStateError);
        return true;
      },
    );

    // Valid: dispatched -> response-received
    await handle.transitionState('response-received');
    assert.equal(handle.state, 'response-received');

    // Valid: response-received -> released
    await handle.release();
    assert.equal(handle.isReleased, true);

    // Invalid: cannot transition after release
    await assert.rejects(
      async () => {
        await handle.transitionState('dispatched');
      },
      (err: unknown) => {
        assert(err instanceof HostLockStateError);
        return true;
      },
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: unknown-outcome and reconciliation cycle', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-test-'));
  const lockFilePath = path.join(tempDir, 'test-host.lock');

  try {
    const handle = await acquireDurableHostLock('job-fail-test', {
      lockFilePath,
      heartbeatIntervalMs: 0,
    });

    await handle.transitionState('dispatched');
    await handle.transitionState('unknown-outcome', { reason: 'appleevent-timeout' });
    assert.equal(handle.state, 'unknown-outcome');

    await handle.transitionState('reconciliation-required');
    assert.equal(handle.state, 'reconciliation-required');

    await handle.transitionState('reconciled', { hostDocumentCount: 0 });
    assert.equal(handle.state, 'reconciled');

    await handle.release('reconciliation-clean');
    assert.equal(handle.isReleased, true);
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: stale lock reconciliation handler permits reclamation', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-test-'));
  const lockFilePath = path.join(tempDir, 'test-host.lock');

  try {
    // Write a fake stale lock from a non-existent PID
    const deadPid = 99999999;
    const stalePayload: HostLockPayload = {
      lockId: 'stale-lock-uuid',
      pid: deadPid,
      worktreePath: tempDir,
      sessionId: 'session-old-123',
      hostIdentity: DEFAULT_INDESIGN_APP_NAME,
      jobId: 'old-dead-job',
      acquiredAt: new Date(Date.now() - 3600_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 3600_000).toISOString(),
      state: 'reserved',
    };
    await writeFile(lockFilePath, JSON.stringify(stalePayload));

    let reconcilerCalled = false;
    const newHandle = await acquireDurableHostLock('new-job-reclaimed', {
      lockFilePath,
      heartbeatIntervalMs: 0,
      reconcileStaleLock: async (existing) => {
        reconcilerCalled = true;
        assert.equal(existing.jobId, 'old-dead-job');
        return true; // Host verified clean
      },
    });

    assert.equal(reconcilerCalled, true);
    assert.equal(newHandle.payload.jobId, 'new-job-reclaimed');
    assert.equal(newHandle.payload.pid, process.pid);

    await newHandle.release();
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: stale callback cannot erase uncertain durable barriers', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-callback-barrier-'));
  try {
    for (const state of ['dispatched', 'unknown-outcome', 'reconciliation-required'] as const) {
      const lockFilePath = path.join(tempDir, `${state}.lock`);
      const payload: HostLockPayload = {
        lockId: `stale-${state}`, pid: 99999999, worktreePath: tempDir,
        sessionId: `session-${state}`, hostIdentity: DEFAULT_INDESIGN_APP_NAME,
        jobId: `job-${state}`, acquiredAt: new Date(Date.now() - 3_600_000).toISOString(),
        heartbeatAt: new Date(Date.now() - 3_600_000).toISOString(), state,
      };
      await writeFile(lockFilePath, JSON.stringify(payload));
      let callbackCalled = false;
      await assert.rejects(acquireDurableHostLock('new-job', {
        lockFilePath, heartbeatIntervalMs: 0,
        reconcileStaleLock: async () => { callbackCalled = true; return true; },
      }), (err: unknown) => {
        assert(err instanceof HostLockConflictError);
        assert.equal(err.existingLock.state, state);
        return true;
      });
      assert.equal(callbackCalled, false, `callback must not run for ${state}`);
      assert.equal(JSON.parse(await readFile(lockFilePath, 'utf8')).jobId, payload.jobId);
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: withDurableHostLock helper cleans up on success', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-test-'));
  const lockFilePath = path.join(tempDir, 'test-host.lock');

  try {
    const result = await withDurableHostLock(
      'job-wrapped',
      async (lock) => {
        assert.equal(lock.state, 'reserved');
        await lock.transitionState('dispatched');
        await lock.transitionState('response-received');
        return 'success-value';
      },
      { lockFilePath, heartbeatIntervalMs: 0 },
    );

    assert.equal(result, 'success-value');
    const lockExists = await readFile(lockFilePath, 'utf8').catch(() => null);
    assert.equal(lockExists, null);
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: isProcessRunning checks valid and dead PIDs', () => {
  assert.equal(isProcessRunning(process.pid), true);
  assert.equal(isProcessRunning(-1), false);
  assert.equal(isProcessRunning(0), false);
  assert.equal(isProcessRunning(99999999), false);
});

test('Durable Host Lock: dead PID and expired heartbeat retain barrier and block reclamation without reconciler', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-barrier-test-'));
  const lockFilePath = path.join(tempDir, 'test-host.lock');

  try {
    const deadPid = 99999999;
    const stalePayload: HostLockPayload = {
      lockId: 'stale-barrier-uuid',
      pid: deadPid,
      worktreePath: tempDir,
      sessionId: 'session-barrier-123',
      hostIdentity: DEFAULT_INDESIGN_APP_NAME,
      jobId: 'crashed-job-with-barrier',
      acquiredAt: new Date(Date.now() - 3600_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 3600_000).toISOString(),
      state: 'dispatched',
    };
    await writeFile(lockFilePath, JSON.stringify(stalePayload));

    // Without reconcileStaleLock, acquisition must FAIL CLOSED
    await assert.rejects(
      async () => {
        await acquireDurableHostLock('new-job-attempt', {
          lockFilePath,
          heartbeatIntervalMs: 0,
          staleTimeoutMs: 10_000,
        });
      },
      (err: unknown) => {
        assert(err instanceof HostLockConflictError);
        assert(err.message.includes('durable recovery barrier'));
        assert(err.message.includes('explicit reconciliation is required'));
        assert.equal(err.existingLock.jobId, 'crashed-job-with-barrier');
        return true;
      },
    );

    // The lock file must still exist and must NOT be unlinked
    const raw = await readFile(lockFilePath, 'utf8');
    const onDisk = JSON.parse(raw);
    assert.equal(onDisk.jobId, 'crashed-job-with-barrier');
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: rejects permissive (0o755/0o777) lockDir', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-perm-'));
  try {
    for (const mode of [0o755, 0o777]) {
      const lockDir = path.join(tempDir, `dir-${mode.toString(8)}`);
      await mkdir(lockDir, { mode: 0o700 });
      await chmod(lockDir, mode);
      const lockFilePath = path.join(lockDir, 'host.lock');

      await assert.rejects(
        () => acquireDurableHostLock('perm-job', { lockFilePath, heartbeatIntervalMs: 0 }),
        (err: unknown) => {
          assert(err instanceof HostLockStateError);
          assert.match(err.message, /UNSAFE_HOST_LOCK_DIRECTORY/);
          return true;
        },
      );
      assert.equal(await readFile(lockFilePath, 'utf8').catch(() => null), null);
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: rejects symlinked lockDir and symlinked ancestor', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-symlink-'));
  try {
    const realDir = path.join(tempDir, 'real-dir');
    await mkdir(realDir, { mode: 0o700 });

    const leafSymlink = path.join(tempDir, 'leaf-link');
    await symlink(realDir, leafSymlink);
    await assert.rejects(
      () => acquireDurableHostLock('leaf-sym-job', {
        lockFilePath: path.join(leafSymlink, 'host.lock'),
        heartbeatIntervalMs: 0,
      }),
      (err: unknown) => {
        assert(err instanceof HostLockStateError);
        assert.match(err.message, /UNSAFE_HOST_LOCK_DIRECTORY/);
        return true;
      },
    );

    const ancestorSymlink = path.join(tempDir, 'ancestor-link');
    await symlink(realDir, ancestorSymlink);
    await assert.rejects(
      () => acquireDurableHostLock('ancestor-sym-job', {
        lockFilePath: path.join(ancestorSymlink, 'nested', 'host.lock'),
        heartbeatIntervalMs: 0,
      }),
      (err: unknown) => {
        assert(err instanceof HostLockStateError);
        assert.match(err.message, /UNSAFE_HOST_LOCK_DIRECTORY/);
        return true;
      },
    );
    assert.equal(await readFile(path.join(realDir, 'nested', 'host.lock'), 'utf8').catch(() => null), null);
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: release() refuses to unlink when inode is swapped', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-swap-ino-'));
  const lockFilePath = path.join(tempDir, 'host.lock');
  try {
    const handle = await acquireDurableHostLock('original-job', { lockFilePath, heartbeatIntervalMs: 0 });
    const foreignPayload: HostLockPayload = {
      ...handle.payload,
      lockId: 'foreign-lock-id',
      jobId: 'foreign-job',
    };

    // Unlink and recreate to guarantee a new inode with a foreign lockId.
    await unlink(lockFilePath);
    await writeFile(lockFilePath, JSON.stringify(foreignPayload, null, 2));

    await assert.rejects(
      () => handle.release('done'),
      (err: unknown) => {
        assert(err instanceof HostLockStateError);
        assert.match(err.message, /Refusing to unlink/);
        return true;
      },
    );

    const preserved = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
    assert.equal(preserved.lockId, 'foreign-lock-id');
    assert.equal(preserved.jobId, 'foreign-job');
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: release() refuses to unlink when lockId is replaced in place', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-swap-id-'));
  const lockFilePath = path.join(tempDir, 'host.lock');
  try {
    const handle = await acquireDurableHostLock('original-job', { lockFilePath, heartbeatIntervalMs: 0 });
    const foreignPayload: HostLockPayload = {
      ...handle.payload,
      lockId: 'replaced-lock-id',
      jobId: 'replaced-job',
    };

    // Overwrite in place (same inode, different lockId).
    await writeFile(lockFilePath, JSON.stringify(foreignPayload, null, 2));

    await assert.rejects(
      () => handle.release('done'),
      (err: unknown) => {
        assert(err instanceof HostLockStateError);
        assert.match(err.message, /Refusing to unlink/);
        return true;
      },
    );

    const preserved = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
    assert.equal(preserved.lockId, 'replaced-lock-id');
    assert.equal(preserved.jobId, 'replaced-job');
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: raced reconcileStaleLock does not unlink replacement lock', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-race-reconcile-'));
  const lockFilePath = path.join(tempDir, 'host.lock');
  try {
    const stalePayload: HostLockPayload = {
      lockId: 'stale-lock-1',
      pid: 99999999,
      worktreePath: tempDir,
      sessionId: 'session-old',
      hostIdentity: DEFAULT_INDESIGN_APP_NAME,
      jobId: 'old-dead-job',
      acquiredAt: new Date(Date.now() - 3_600_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 3_600_000).toISOString(),
      state: 'reserved',
    };
    await writeFile(lockFilePath, JSON.stringify(stalePayload));

    let racerLockId = '';
    await assert.rejects(
      () => acquireDurableHostLock('late-reclaimer', {
        lockFilePath,
        heartbeatIntervalMs: 0,
        reconcileStaleLock: async (existing) => {
          assert.equal(existing.lockId, 'stale-lock-1');
          // Simulate another process reclaiming the stale lock while we reconcile.
          await unlink(lockFilePath);
          const racer = await acquireDurableHostLock('racer-winner', {
            lockFilePath,
            heartbeatIntervalMs: 0,
          });
          racerLockId = racer.payload.lockId;
          return true;
        },
      }),
      (err: unknown) => {
        assert(err instanceof HostLockConflictError);
        assert.match(err.message, /changed during reconciliation/);
        return true;
      },
    );

    const onDisk = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
    assert.equal(onDisk.jobId, 'racer-winner');
    assert.equal(onDisk.lockId, racerLockId);
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: withDurableHostLock preserves primary error when dispatched transition throws', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-err-preserve-'));
  const lockFilePath = path.join(tempDir, 'host.lock');
  try {
    const primaryError = new Error('PRIMARY_DISPATCH_FAILURE');
    await assert.rejects(
      () => withDurableHostLock(
        'err-preserve-job',
        async (lock) => {
          await lock.transitionState('dispatched');
          // Force transitionState('unknown-outcome') to throw inside catch.
          const originalTransition = lock.transitionState.bind(lock);
          lock.transitionState = async (nextState, details) => {
            if (nextState === 'unknown-outcome') {
              throw new Error('SECONDARY_TRANSITION_FAILURE');
            }
            return originalTransition(nextState, details);
          };
          throw primaryError;
        },
        { lockFilePath, heartbeatIntervalMs: 0 },
      ),
      (err: unknown) => {
        assert.equal(err, primaryError);
        return true;
      },
    );

    // Lock must remain on disk in dispatched state (fail-closed, not released).
    const onDisk = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
    assert.equal(onDisk.jobId, 'err-preserve-job');
    assert.equal(onDisk.state, 'dispatched');
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: HostRecoveryBarrierError from response-received escalates to reconciliation-required and retains lock', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-barrier-resp-'));
  const lockFilePath = path.join(tempDir, 'host.lock');
  try {
    const barrierErr = new HostRecoveryBarrierError(
      'TEMPLATE MUTATION DETECTED: Source template /tmp/t.indd was modified!',
      {
        stage: 'source-immutability-check',
        reason: 'Source template mutated during run.',
        details: { templateInddPath: '/tmp/t.indd' },
      },
    );
    assert.ok(barrierErr instanceof Error);
    assert.ok(barrierErr instanceof HostRecoveryBarrierError);
    assert.equal(barrierErr.name, 'HostRecoveryBarrierError');
    assert.equal(barrierErr.stage, 'source-immutability-check');
    assert.equal(barrierErr.reason, 'Source template mutated during run.');
    assert.deepEqual(barrierErr.details, { templateInddPath: '/tmp/t.indd' });

    await assert.rejects(
      () => withDurableHostLock(
        'barrier-from-response-received',
        async (lock) => {
          await lock.transitionState('dispatched');
          await lock.transitionState('response-received');
          throw barrierErr;
        },
        { lockFilePath, heartbeatIntervalMs: 0 },
      ),
      (err: unknown) => {
        assert.equal(err, barrierErr);
        return true;
      },
    );

    const onDisk = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
    assert.equal(onDisk.jobId, 'barrier-from-response-received');
    assert.equal(onDisk.state, 'reconciliation-required');
    assert.equal((onDisk.details as any)?.stage, 'source-immutability-check');
    assert.equal((onDisk.details as any)?.reason, 'Source template mutated during run.');
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: response-received transitions cleanly to unknown-outcome and reconciliation-required', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-postclose-'));
  const lockFilePath = path.join(tempDir, 'host.lock');
  try {
    const handle = await acquireDurableHostLock('postclose-integrity-job', {
      lockFilePath,
      heartbeatIntervalMs: 0,
    });

    await handle.transitionState('dispatched');
    await handle.transitionState('response-received');
    assert.equal(handle.state, 'response-received');

    await handle.transitionState('unknown-outcome', { step: 'source-immutability-check' });
    assert.equal(handle.state, 'unknown-outcome');

    await handle.transitionState('reconciliation-required', { step: 'source-immutability-check' });
    assert.equal(handle.state, 'reconciliation-required');

    await assert.rejects(() => handle.release(), HostLockStateError);
    const onDisk = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
    assert.equal(onDisk.state, 'reconciliation-required');
    assert.equal(onDisk.jobId, 'postclose-integrity-job');
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: HostRecoveryBarrierError from dispatched escalates to reconciliation-required and retains lock', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-barrier-disp-'));
  const lockFilePath = path.join(tempDir, 'host.lock');
  try {
    const barrierErr = new HostRecoveryBarrierError(
      'Host cleanup failed: 1 document(s) remained open after close.',
      {
        stage: 'target-cleanup-incomplete',
        reason: '1 document(s) remained open after close.',
        details: { postCloseCount: 1 },
      },
    );

    await assert.rejects(
      () => withDurableHostLock(
        'barrier-from-dispatched',
        async (lock) => {
          await lock.transitionState('dispatched');
          throw barrierErr;
        },
        { lockFilePath, heartbeatIntervalMs: 0 },
      ),
      (err: unknown) => {
        assert.equal(err, barrierErr);
        return true;
      },
    );

    const onDisk = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
    assert.equal(onDisk.jobId, 'barrier-from-dispatched');
    assert.equal(onDisk.state, 'reconciliation-required');
    assert.equal((onDisk.details as any)?.stage, 'target-cleanup-incomplete');
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: HostRecoveryBarrierError from response-received retains lock even if transitionState throws', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-barrier-failtrans-'));
  const lockFilePath = path.join(tempDir, 'host.lock');
  try {
    const barrierErr = new HostRecoveryBarrierError(
      'SOURCE MUTATION DETECTED: Source DOCX was modified!',
      {
        stage: 'source-immutability-check',
        reason: 'Source DOCX mutated during composed IDML run.',
      },
    );

    await assert.rejects(
      () => withDurableHostLock(
        'barrier-trans-fail-job',
        async (lock) => {
          await lock.transitionState('dispatched');
          await lock.transitionState('response-received');
          const originalTransition = lock.transitionState.bind(lock);
          lock.transitionState = async (nextState, details) => {
            if (nextState === 'unknown-outcome') {
              throw new Error('SECONDARY_DISK_ERROR');
            }
            return originalTransition(nextState, details);
          };
          throw barrierErr;
        },
        { lockFilePath, heartbeatIntervalMs: 0 },
      ),
      (err: unknown) => {
        assert.equal(err, barrierErr);
        return true;
      },
    );

    // Lock must NOT be released even though state remained response-received after transition failure.
    const onDisk = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
    assert.equal(onDisk.jobId, 'barrier-trans-fail-job');
    assert.equal(onDisk.state, 'response-received');
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: withDurableHostLock retains lock in reconciliation-required on post-close barrier after response-received', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-with-postclose-'));
  const lockFilePath = path.join(tempDir, 'host.lock');
  try {
    let releaseCalls = 0;
    await assert.rejects(
      () => withDurableHostLock(
        'postclose-barrier-job',
        async (lock) => {
          const originalRelease = lock.release.bind(lock);
          lock.release = async (reason?: string) => {
            releaseCalls += 1;
            return originalRelease(reason);
          };
          await lock.transitionState('dispatched');
          await lock.transitionState('response-received');
          await lock.transitionState('unknown-outcome', { step: 'source-immutability-check' });
          throw new Error('POST_CLOSE_INTEGRITY_FAILURE');
        },
        { lockFilePath, heartbeatIntervalMs: 0 },
      ),
      /POST_CLOSE_INTEGRITY_FAILURE/,
    );

    assert.equal(releaseCalls, 0);
    const onDisk = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
    assert.equal(onDisk.jobId, 'postclose-barrier-job');
    assert.equal(onDisk.state, 'reconciliation-required');
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: error after response-received before verification completes escalates lock, skips release, and blocks restart', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-resp-err-'));
  const lockFilePath = path.join(tempDir, 'host.lock');
  try {
    let releaseCalls = 0;
    const primaryError = new Error('POST_RESPONSE_VERIFICATION_INCOMPLETE');
    await assert.rejects(
      () => withDurableHostLock(
        'post-response-err-job',
        async (lock) => {
          const originalRelease = lock.release.bind(lock);
          lock.release = async (reason?: string) => {
            releaseCalls += 1;
            return originalRelease(reason);
          };
          await lock.transitionState('dispatched');
          await lock.transitionState('response-received');
          throw primaryError;
        },
        { lockFilePath, heartbeatIntervalMs: 0 },
      ),
      (err: unknown) => {
        assert.equal(err, primaryError);
        return true;
      },
    );

    assert.equal(releaseCalls, 0);
    const onDisk = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
    assert.equal(onDisk.jobId, 'post-response-err-job');
    assert.equal(onDisk.state, 'reconciliation-required');

    // Simulate process restart (dead PID + stale heartbeat) and attempt re-acquisition even with reconciler callback.
    await writeFile(lockFilePath, JSON.stringify({
      ...onDisk,
      pid: 99999999,
      heartbeatAt: new Date(Date.now() - 3_600_000).toISOString(),
    }));
    let callbackInvoked = false;
    await assert.rejects(
      () => acquireDurableHostLock('restarted-job', {
        lockFilePath,
        heartbeatIntervalMs: 0,
        reconcileStaleLock: async () => {
          callbackInvoked = true;
          return true;
        },
      }),
      (err: unknown) => {
        assert(err instanceof HostLockConflictError);
        assert.equal(err.reason, 'dispatched-recovery-barrier');
        assert.equal(err.existingLock.state, 'reconciliation-required');
        return true;
      },
    );
    assert.equal(callbackInvoked, false);
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Durable Host Lock: escalation failure after response-received preserves primary error, retains last valid lock on disk, records secondary diagnostics, and blocks restart', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-esc-fail-'));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  const lockFilePath = path.join(lockDir, 'host.lock');
  try {
    let releaseCalls = 0;
    const primaryError = new Error('PRIMARY_VERIFICATION_ERROR_AFTER_RESPONSE');
    await assert.rejects(
      () => withDurableHostLock(
        'escalation-failure-job',
        async (lock) => {
          const originalRelease = lock.release.bind(lock);
          lock.release = async (reason?: string) => {
            releaseCalls += 1;
            return originalRelease(reason);
          };
          await lock.transitionState('dispatched');
          await lock.transitionState('response-received');
          // Make the lock directory read-only so real disk escalation fails cleanly.
          await chmod(lockDir, 0o500);
          throw primaryError;
        },
        { lockFilePath, heartbeatIntervalMs: 0 },
      ),
      (err: unknown) => {
        assert.equal(err, primaryError);
        const diag = (err as { hostLockEscalationDiagnostics?: HostLockEscalationDiagnostics }).hostLockEscalationDiagnostics;
        assert(diag, 'expected hostLockEscalationDiagnostics on primary error');
        assert.equal(diag.attempted, true);
        assert.equal(diag.escalated, false);
        assert.equal(diag.previousState, 'response-received');
        assert.equal(diag.finalState, 'response-received');
        assert.match(diag.error ?? '', /EACCES|permission/i);
        return true;
      },
    );

    assert.equal(releaseCalls, 0);
    await chmod(lockDir, 0o700);
    const onDisk = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
    assert.equal(onDisk.jobId, 'escalation-failure-job');
    assert.equal(onDisk.state, 'response-received');

    // Simulate process restart (dead PID + stale heartbeat): a response-received lock left on disk
    // after escalation failure must still block re-acquisition even when reconcileStaleLock returns true.
    await writeFile(lockFilePath, JSON.stringify({
      ...onDisk,
      pid: 99999999,
      heartbeatAt: new Date(Date.now() - 3_600_000).toISOString(),
    }));
    let callbackInvoked = false;
    await assert.rejects(
      () => acquireDurableHostLock('restarted-after-esc-fail', {
        lockFilePath,
        heartbeatIntervalMs: 0,
        reconcileStaleLock: async () => {
          callbackInvoked = true;
          return true;
        },
      }),
      (err: unknown) => {
        assert(err instanceof HostLockConflictError);
        assert.equal(err.reason, 'dispatched-recovery-barrier');
        assert.equal(err.existingLock.state, 'response-received');
        return true;
      },
    );
    assert.equal(callbackInvoked, false);
  } finally {
    await chmod(lockDir, 0o700).catch(() => undefined);
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

