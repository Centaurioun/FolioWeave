import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createOsascriptAppleEventRunner,
  createRecoveryOsascriptAppleEventRunner,
  executeGoalATask02NativeExperiment,
  type AppleEventDispatchInput,
  type AppleEventDispatchOutput,
} from '../packages/native-bridge/src/appleevent-runner.ts';
import * as durableHostLockModule from '../packages/native-bridge/src/durable-host-lock.ts';
import {
  acquireDurableHostLock,
  COORDINATED_HOST_LOCK_PATH,
  DurableHostLockHandle,
  HostLockConflictError,
  HostLockStateError,
  type HostLockPayload,
} from '../packages/native-bridge/src/durable-host-lock.ts';
import * as hostLockModule from '../packages/native-bridge/src/host-lock.ts';
import { NativeHostLock } from '../packages/native-bridge/src/host-lock.ts';
import {
  DurableRecoveryStore,
  reconcileJob,
  releaseReconciledHostLock,
} from '../packages/native-bridge/src/recovery-engine.ts';
import { createMockExtendScriptHost } from './helpers/extendscript-vm-harness.ts';

// Compile-time verification (Behavioral verification 1):
// TypeScript (`tsc --noEmit`) must reject omitting explicit `lockFilePath` or `durableLock`.
export function _compileTimeExplicitLockContractAssertions(): void {
  // @ts-expect-error NativeHostLock requires explicit options with lockFilePath
  void new NativeHostLock();
  // @ts-expect-error NativeHostLock requires explicit lockFilePath
  void new NativeHostLock({});
  // @ts-expect-error acquireDurableHostLock requires explicit options with lockFilePath
  void acquireDurableHostLock('job-compile-check');
  // @ts-expect-error acquireDurableHostLock requires explicit lockFilePath
  void acquireDurableHostLock('job-compile-check', {});
  // @ts-expect-error reconcileJob requires explicit options with lockFilePath
  void reconcileJob('job-compile-check');
  // @ts-expect-error reconcileJob requires explicit lockFilePath
  void reconcileJob('job-compile-check', {});
  // @ts-expect-error releaseReconciledHostLock requires explicit options with lockFilePath
  void releaseReconciledHostLock('job-compile-check', 'lock-compile-check');
  // @ts-expect-error releaseReconciledHostLock requires explicit lockFilePath
  void releaseReconciledHostLock('job-compile-check', 'lock-compile-check', {});
  // @ts-expect-error createOsascriptAppleEventRunner requires explicit options with durableLock
  void createOsascriptAppleEventRunner();
  // @ts-expect-error createOsascriptAppleEventRunner requires durableLock
  void createOsascriptAppleEventRunner({});
}

async function createRunnerFixtures(prefix: string) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  const runDir = path.join(base, 'run');
  const scriptPath = path.join(base, 'runtime.jsx');
  const stubBin = path.join(base, 'stub-osascript');
  await mkdir(runDir, { mode: 0o700 });
  await writeFile(scriptPath, '// synthetic runtime\n', { mode: 0o600 });
  await writeFile(stubBin, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  return {
    base,
    runDir,
    scriptPath,
    stubBin,
    cleanup: () => rm(base, { recursive: true, force: true }).catch(() => undefined),
  };
}

test('Requirement 1 & 2: fallback lock resolvers are removed and explicit lockFilePath is enforced at runtime', async () => {
  assert.equal('resolveMachineWideLockFilePath' in durableHostLockModule, false);
  assert.equal('resolveDefaultLockFilePath' in durableHostLockModule, false);
  assert.equal('resolveMachineWideLockFilePath' in hostLockModule, false);
  assert.equal('resolveDefaultLockFilePath' in hostLockModule, false);
  assert.equal(hostLockModule.COORDINATED_HOST_LOCK_PATH, COORDINATED_HOST_LOCK_PATH);

  assert.throws(() => new NativeHostLock(undefined as any), HostLockStateError);
  assert.throws(() => new NativeHostLock({} as any), HostLockStateError);
  assert.throws(() => new NativeHostLock({ lockFilePath: 'relative/host.lock' }), HostLockStateError);

  await assert.rejects(() => reconcileJob('job-missing-path', {} as any), HostLockStateError);
  await assert.rejects(() => reconcileJob('job-relative-path', { lockFilePath: 'relative.lock' }), HostLockStateError);

  await assert.rejects(
    () => releaseReconciledHostLock('job-missing-path', 'lock-1', {} as any),
    HostLockStateError,
  );
  await assert.rejects(
    () => releaseReconciledHostLock('job-relative-path', 'lock-1', { lockFilePath: 'relative.lock' }),
    HostLockStateError,
  );
});

test('Behavioral verification 2 & Req 3/5: createOsascriptAppleEventRunner rejects missing, released, expired, wrong-path, unlinked, and reconciliation-required lock handles before spawning osascript', async () => {
  const fx = await createRunnerFixtures('fw-gated-runner-');
  let spawnCount = 0;
  const neverSpawn = (() => {
    spawnCount += 1;
    throw new Error('osascript must never be spawned when lock handle is invalid');
  }) as unknown as typeof import('node:child_process').spawn;

  try {
    // 1. Missing or non-handle durableLock
    assert.throws(
      () => createOsascriptAppleEventRunner({
        durableLock: undefined as any,
        executablePath: fx.stubBin,
        allowedBinaries: [fx.stubBin],
        hostRuntimeJsxPath: fx.scriptPath,
        spawn: neverSpawn,
      }),
      HostLockStateError,
    );

    // 2. Lock handle bound to a non-coordinated path when expectedLockFilePath is omitted
    const nonCoordLockPath = path.join(fx.base, 'non-coordinated.lock');
    const nonCoordLock = await acquireDurableHostLock('job-wrong-path', {
      lockFilePath: nonCoordLockPath,
      heartbeatIntervalMs: 0,
    });
    assert.throws(
      () => createOsascriptAppleEventRunner({
        durableLock: nonCoordLock,
        executablePath: fx.stubBin,
        allowedBinaries: [fx.stubBin],
        hostRuntimeJsxPath: fx.scriptPath,
        spawn: neverSpawn,
      }),
      HostLockStateError,
    );

    // 3. Already-released lock handle rejected at creation
    await nonCoordLock.release();
    assert.throws(
      () => createOsascriptAppleEventRunner({
        durableLock: nonCoordLock,
        expectedLockFilePath: nonCoordLockPath,
        executablePath: fx.stubBin,
        allowedBinaries: [fx.stubBin],
        hostRuntimeJsxPath: fx.scriptPath,
        spawn: neverSpawn,
      }),
      HostLockStateError,
    );

    // 4. Lock handle released AFTER runner creation rejected before dispatch
    const releasedAfterPath = path.join(fx.base, 'released-after.lock');
    const releasedAfterLock = await acquireDurableHostLock('job-released-after', {
      lockFilePath: releasedAfterPath,
      heartbeatIntervalMs: 0,
    });
    const runnerAfterRelease = createOsascriptAppleEventRunner({
      durableLock: releasedAfterLock,
      expectedLockFilePath: releasedAfterPath,
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath,
      spawn: neverSpawn,
    });
    await releasedAfterLock.release();
    await assert.rejects(
      () => runnerAfterRelease({ runDir: fx.runDir, stepName: '01-released', params: { operation: 'preflight-host' } }),
      HostLockStateError,
    );

    // 5. Lock handle in reconciliation-required state rejected both at creation and dispatch
    const reconPath = path.join(fx.base, 'recon-required.lock');
    const reconLock = await acquireDurableHostLock('job-recon-state', {
      lockFilePath: reconPath,
      heartbeatIntervalMs: 0,
    });
    const runnerBeforeRecon = createOsascriptAppleEventRunner({
      durableLock: reconLock,
      expectedLockFilePath: reconPath,
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath,
      spawn: neverSpawn,
    });
    await reconLock.transitionState('dispatched');
    await reconLock.transitionState('unknown-outcome');
    await reconLock.transitionState('reconciliation-required');

    assert.throws(
      () => createOsascriptAppleEventRunner({
        durableLock: reconLock,
        expectedLockFilePath: reconPath,
        executablePath: fx.stubBin,
        allowedBinaries: [fx.stubBin],
        hostRuntimeJsxPath: fx.scriptPath,
        spawn: neverSpawn,
      }),
      HostLockStateError,
    );
    await assert.rejects(
      () => runnerBeforeRecon({ runDir: fx.runDir, stepName: '02-recon', params: { operation: 'preflight-host' } }),
      HostLockStateError,
    );

    // 6. Expired lock heartbeat rejected
    const expiredPath = path.join(fx.base, 'expired.lock');
    const expiredPayload: HostLockPayload = {
      lockId: '11111111-1111-4111-8111-111111111111',
      pid: process.pid,
      worktreePath: process.cwd(),
      sessionId: 'sess-expired',
      hostIdentity: 'Adobe InDesign 2026',
      jobId: 'job-expired',
      acquiredAt: new Date(Date.now() - 120_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 120_000).toISOString(),
      state: 'reserved',
    };
    const expiredHandle = new DurableHostLockHandle(expiredPayload, expiredPath, 0);
    assert.throws(
      () => createOsascriptAppleEventRunner({
        durableLock: expiredHandle,
        expectedLockFilePath: expiredPath,
        staleTimeoutMs: 60_000,
        executablePath: fx.stubBin,
        allowedBinaries: [fx.stubBin],
        hostRuntimeJsxPath: fx.scriptPath,
        spawn: neverSpawn,
      }),
      HostLockStateError,
    );

    // 7. On-disk lock unlinked externally rejected before spawn
    const unlinkedPath = path.join(fx.base, 'unlinked.lock');
    const unlinkedLock = await acquireDurableHostLock('job-unlinked', {
      lockFilePath: unlinkedPath,
      heartbeatIntervalMs: 0,
    });
    const runnerUnlinked = createOsascriptAppleEventRunner({
      durableLock: unlinkedLock,
      expectedLockFilePath: unlinkedPath,
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath,
      spawn: neverSpawn,
    });
    await unlink(unlinkedPath);
    await assert.rejects(
      () => runnerUnlinked({ runDir: fx.runDir, stepName: '03-unlinked', params: { operation: 'preflight-host' } }),
      HostLockStateError,
    );

    // 8. Recovery runner refuses non-recovery operations and missing/live locks
    const recoveryRunner = createRecoveryOsascriptAppleEventRunner({
      recoveryBinding: {
        jobId: 'job-rec',
        hostLockId: 'lock-rec',
        lockPath: COORDINATED_HOST_LOCK_PATH,
      },
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath,
      spawn: neverSpawn,
    });
    await assert.rejects(
      () => recoveryRunner({ runDir: fx.runDir, stepName: '04-bad-op', params: { operation: 'create-synthetic-fixture' } }),
      HostLockStateError,
    );

    assert.equal(spawnCount, 0);
  } finally {
    await fx.cleanup();
  }
});

test('Behavioral verification 3: executeGoalATask02NativeExperiment acquires COORDINATED_HOST_LOCK_PATH before preflight-host and fails closed on active publishing lock', async () => {
  await unlink(COORDINATED_HOST_LOCK_PATH).catch(() => undefined);
  const host = createMockExtendScriptHost();
  const runId = `test-coord-fence-${Date.now().toString(16)}`;
  const outputDir = path.join(process.cwd(), '.local', 'artifacts', 'goal-a', 'task-02', runId);
  const blockedRunId = `test-coord-blocked-${Date.now().toString(16)}`;
  const blockedOutputDir = path.join(process.cwd(), '.local', 'artifacts', 'goal-a', 'task-02', blockedRunId);

  try {
    // 1. Verify COORDINATED_HOST_LOCK_PATH is held during preflight-host and released cleanly after non-disruptive refusal
    let observedLockDuringPreflight: HostLockPayload | null = null;
    const observingRunner = async (input: AppleEventDispatchInput): Promise<AppleEventDispatchOutput> => {
      if (input.params.operation === 'preflight-host') {
        observedLockDuringPreflight = JSON.parse(
          await readFile(COORDINATED_HOST_LOCK_PATH, 'utf8'),
        ) as HostLockPayload;
        return {
          stdout: 'ok',
          resultJson: '{}',
          parsedResult: {
            ok: true,
            operation: 'preflight-host',
            capturedAt: new Date().toISOString(),
            host: {
              name: 'Adobe InDesign',
              version: '22.0.0.0',
              modalState: false,
              documentCount: 1,
              modalObservation: { state: 'clear', source: 'indesign-dom-modal-state' },
            },
          },
          durationMs: 1,
          paramsPath: '',
          resultPath: '',
          bootstrapPath: '',
          heartbeatPath: '',
        };
      }
      return host.runDispatch(input);
    };

    await assert.rejects(
      () => executeGoalATask02NativeExperiment({
        runId,
        outputDir,
        runner: observingRunner,
      }),
      /zero open documents required/,
    );
    assert.ok(observedLockDuringPreflight, 'COORDINATED_HOST_LOCK_PATH must be acquired before preflight-host');
    assert.equal((observedLockDuringPreflight as HostLockPayload).state, 'dispatched');
    assert.equal((observedLockDuringPreflight as HostLockPayload).jobId, `goal-a-task-02-${runId}`);
    assert.equal(await readFile(COORDINATED_HOST_LOCK_PATH, 'utf8').catch(() => null), null);

    // 2. Active coordinated publishing lock causes fail-closed HostLockConflictError with zero runner dispatches
    const activePublishingLock = await acquireDurableHostLock('coord-publishing-job-active', {
      lockFilePath: COORDINATED_HOST_LOCK_PATH,
      heartbeatIntervalMs: 0,
    });
    let dispatchesWhileLocked = 0;
    try {
      await assert.rejects(
        () => executeGoalATask02NativeExperiment({
          runId: blockedRunId,
          outputDir: blockedOutputDir,
          runner: async (input) => {
            dispatchesWhileLocked += 1;
            return host.runDispatch(input);
          },
        }),
        HostLockConflictError,
      );
      assert.equal(dispatchesWhileLocked, 0);
    } finally {
      await activePublishingLock.release();
    }
  } finally {
    host.cleanup();
    await unlink(COORDINATED_HOST_LOCK_PATH).catch(() => undefined);
    await rm(outputDir, { recursive: true, force: true }).catch(() => undefined);
    await rm(blockedOutputDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Behavioral verification 4: NativeHostLock and recovery-engine operate on COORDINATED_HOST_LOCK_PATH regardless of TMPDIR or FOLIOWEAVE_HOST_LOCK_PATH', async () => {
  await unlink(COORDINATED_HOST_LOCK_PATH).catch(() => undefined);
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-env-isolation-')));
  const prevTmpDir = process.env.TMPDIR;
  const prevLockEnv = process.env.FOLIOWEAVE_HOST_LOCK_PATH;
  process.env.TMPDIR = path.join(tempDir, 'alt-tmpdir');
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(tempDir, 'split-env.lock');

  try {
    const store = new DurableRecoveryStore(tempDir);
    const nativeLock = new NativeHostLock({
      lockFilePath: COORDINATED_HOST_LOCK_PATH,
      heartbeatIntervalMs: 0,
    });
    const acquired = await nativeLock.acquire('job-env-iso-1');
    const inspected = await nativeLock.inspect();
    assert.equal(inspected.locked, true);
    assert.equal(inspected.payload?.lockId, acquired.payload.lockId);

    // Simulate dead pre-dispatch owner on COORDINATED_HOST_LOCK_PATH
    await store.recordTransition('job-env-iso-1', 'PENDING', {
      runId: 'run-env-iso-1',
      runDir: tempDir,
      targetStoryId: '401',
      docxSha256: 'a'.repeat(64),
      expectedVersion: 1,
    });
    await store.recordTransition('job-env-iso-1', 'ACQUIRED', {
      hostLockId: acquired.payload.lockId,
    });
    const persisted = JSON.parse(await readFile(COORDINATED_HOST_LOCK_PATH, 'utf8')) as HostLockPayload;
    await writeFile(
      COORDINATED_HOST_LOCK_PATH,
      `${JSON.stringify({ ...persisted, pid: 99999999 }, null, 2)}\n`,
    );

    const reconciled = await reconcileJob('job-env-iso-1', {
      recoveryStore: store,
      lockFilePath: COORDINATED_HOST_LOCK_PATH,
    });
    assert.equal(reconciled.status, 'reconciled-failure-cleaned');
    assert.equal(reconciled.canReclaimLock, true);

    const released = await releaseReconciledHostLock('job-env-iso-1', acquired.payload.lockId, {
      recoveryStore: store,
      lockFilePath: COORDINATED_HOST_LOCK_PATH,
    });
    assert.equal(released.released, true);
    assert.equal((await nativeLock.inspect()).locked, false);
  } finally {
    if (prevTmpDir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmpDir;
    if (prevLockEnv === undefined) delete process.env.FOLIOWEAVE_HOST_LOCK_PATH;
    else process.env.FOLIOWEAVE_HOST_LOCK_PATH = prevLockEnv;
    await unlink(COORDINATED_HOST_LOCK_PATH).catch(() => undefined);
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Behavioral verification 5: interrupted create-synthetic-fixture transitions lock to reconciliation-required and blocks further dispatches until reconciled', async () => {
  const fx = await createRunnerFixtures('fw-interrupted-fixture-');
  const host = createMockExtendScriptHost();
  const lockFilePath = path.join(fx.base, 'experiment-host.lock');
  const runId1 = `test-interrupted-${Date.now().toString(16)}`;
  const outputDir1 = path.join(process.cwd(), '.local', 'artifacts', 'goal-a', 'task-02', runId1);
  const runId2 = `test-blocked-after-interrupt-${Date.now().toString(16)}`;
  const outputDir2 = path.join(process.cwd(), '.local', 'artifacts', 'goal-a', 'task-02', runId2);

  try {
    await assert.rejects(
      () => executeGoalATask02NativeExperiment({
        runId: runId1,
        outputDir: outputDir1,
        lockFilePath,
        runner: async (input) => {
          if (input.params.operation === 'create-synthetic-fixture') {
            throw new Error('SIMULATED_INTERRUPTION_DURING_CREATE_SYNTHETIC_FIXTURE');
          }
          return host.runDispatch(input);
        },
      }),
      /SIMULATED_INTERRUPTION_DURING_CREATE_SYNTHETIC_FIXTURE/,
    );

    // 1. Lock file remains on disk in reconciliation-required state
    const onDisk = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
    assert.equal(onDisk.state, 'reconciliation-required');
    assert.equal(onDisk.jobId, `goal-a-task-02-${runId1}`);

    // 2. Further createOsascriptAppleEventRunner dispatch against a reconciliation-required handle is rejected
    const blockedHandle = new DurableHostLockHandle(onDisk, lockFilePath, 0);
    assert.throws(
      () => createOsascriptAppleEventRunner({
        durableLock: blockedHandle,
        expectedLockFilePath: lockFilePath,
        executablePath: fx.stubBin,
        allowedBinaries: [fx.stubBin],
        hostRuntimeJsxPath: fx.scriptPath,
        spawn: (() => { throw new Error('must not spawn'); }) as unknown as typeof import('node:child_process').spawn,
      }),
      HostLockStateError,
    );

    // 3. Subsequent executeGoalATask02NativeExperiment is blocked with HostLockConflictError
    let secondDispatches = 0;
    await assert.rejects(
      () => executeGoalATask02NativeExperiment({
        runId: runId2,
        outputDir: outputDir2,
        lockFilePath,
        runner: async (input) => {
          secondDispatches += 1;
          return host.runDispatch(input);
        },
      }),
      HostLockConflictError,
    );
    assert.equal(secondDispatches, 0);
  } finally {
    host.cleanup();
    await fx.cleanup();
    await rm(outputDir1, { recursive: true, force: true }).catch(() => undefined);
    await rm(outputDir2, { recursive: true, force: true }).catch(() => undefined);
  }
});
