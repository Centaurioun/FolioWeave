import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  acquireDurableHostLock,
  HostLockConflictError,
  HostLockStateError,
  isProcessRunning,
  withDurableHostLock,
  resolveDefaultLockFilePath,
  resolveMachineWideLockFilePath,
  type HostLockPayload,
} from '../packages/native-bridge/src/durable-host-lock.ts';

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

test('Durable Host Lock: workspace roots still resolve to one machine-wide path', () => {
  assert.equal(resolveDefaultLockFilePath('/tmp/worktree-one'), resolveMachineWideLockFilePath());
  assert.equal(resolveDefaultLockFilePath('/tmp/worktree-two'), resolveMachineWideLockFilePath());
});

test('Durable Host Lock: configured environment path is canonical across workspaces and acquisition', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-lock-configured-'));
  const configuredPath = path.join(tempDir, 'canonical-machine.lock');
  const previous = process.env.FOLIOWEAVE_HOST_LOCK_PATH;
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = configuredPath;
  try {
    assert.equal(resolveMachineWideLockFilePath(), configuredPath);
    assert.equal(resolveDefaultLockFilePath('/tmp/worktree-one'), configuredPath);
    assert.equal(resolveDefaultLockFilePath('/tmp/worktree-two'), configuredPath);
    const handle = await acquireDurableHostLock('configured-path-job', {
      workspaceRoot: '/tmp/worktree-one', heartbeatIntervalMs: 0,
    });
    assert.equal(handle.lockFilePath, configuredPath);
    await handle.release();
  } finally {
    if (previous === undefined) delete process.env.FOLIOWEAVE_HOST_LOCK_PATH;
    else process.env.FOLIOWEAVE_HOST_LOCK_PATH = previous;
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
      hostIdentity: 'Adobe InDesign 2026',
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
        sessionId: `session-${state}`, hostIdentity: 'Adobe InDesign 2026',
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
      hostIdentity: 'Adobe InDesign 2026',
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

