import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { realpathSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  acquireDurableHostLock,
  HostLockConflictError,
  HostLockStateError,
  type HostLockPayload,
} from '../packages/native-bridge/src/durable-host-lock.ts';
import {
  createOsascriptAppleEventRunner,
  DEFAULT_HOST_RUNTIME_JSX_PATH,
  DEFAULT_INDESIGN_APP_NAME,
  DEFAULT_OSASCRIPT_PATH,
  MAX_APPLEEVENT_TIMEOUT_MS,
  MAX_IPC_RESULT_BYTES,
  MAX_PARAMS_BYTES,
  RunnerSandboxError,
  verifyAndHashRegularFile,
  type RunnerLifecycleEvent,
} from '../packages/native-bridge/src/appleevent-runner.ts';
import {
  runSyntheticReadinessWorker,
  type SyntheticWorkerInput,
} from '../packages/native-bridge/src/synthetic-readiness-worker.ts';

interface StubSpawnRecord {
  command: string;
  args: readonly string[];
  options: import('node:child_process').SpawnOptions;
}

function createFakeChild(pid = 44556) {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    pid: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    killedWith: Array<NodeJS.Signals | number | undefined>;
    kill: (signal?: NodeJS.Signals | number) => boolean;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.killedWith = [];
  child.kill = (signal?: NodeJS.Signals | number) => {
    child.killedWith.push(signal);
    return true;
  };
  return child;
}

async function createSandboxFixtures(prefix = 'fw-sandbox-') {
  const base = realpathSync(await mkdtemp(path.join(tmpdir(), prefix)));
  const runDir = path.join(base, 'run');
  const scriptDir = path.join(base, 'scripts');
  const binDir = path.join(base, 'bin');
  await mkdir(runDir, { mode: 0o700 });
  await mkdir(scriptDir, { mode: 0o700 });
  await mkdir(binDir, { mode: 0o700 });

  const scriptPath = path.join(scriptDir, 'stub-runtime.jsx');
  await writeFile(scriptPath, '// synthetic host runtime jsx\n', { mode: 0o600 });

  const stubBin = path.join(binDir, 'stub-osascript');
  await writeFile(stubBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await chmod(stubBin, 0o755);

  return {
    base,
    runDir,
    scriptDir,
    binDir,
    scriptPath,
    stubBin,
    cleanup: () => rm(base, { recursive: true, force: true }),
  };
}

function makeWorkerInput(
  workspaceRoot: string,
  filePath: string,
  fileName: string,
  st: { dev: number; ino: number; size: number },
  sha256: string,
  jobId = 'job-sandbox-1',
): SyntheticWorkerInput {
  return {
    jobId,
    scope: {
      projectId: 'proj-sandbox',
      documentId: 'doc-sandbox',
      sourceArtifactId: 'src-sandbox',
      sourceSha256: 'a'.repeat(64),
      derivativeArtifactId: 'deriv-sandbox',
      issuePlanId: 'plan-sandbox',
      issuePlanVersion: 1,
      catalogRequestDigest: 'b'.repeat(64),
    },
    materialization: {
      materializationId: 'mat-sandbox',
      fileName,
      sha256,
      sizeBytes: st.size,
      device: st.dev,
      inode: st.ino,
      linkCount: 1,
      workspaceRoot,
      absolutePath: filePath,
    },
    deadlineMs: 5000,
  };
}

test('FW-1.2.2: valid bounded appleevent execution writes private IPC artifacts, strips env secrets, and advances durable lock', async () => {
  const fx = await createSandboxFixtures('fw-sb-ok-');
  const previousSecret = process.env.FOLIOWEAVE_LOCAL_PAIRING_SECRET;
  process.env.FOLIOWEAVE_LOCAL_PAIRING_SECRET = 'super-secret-value-that-must-not-leak';
  try {
    const lockPath = path.join(fx.base, 'host.lock');
    const lock = await acquireDurableHostLock('job-valid-1', { lockFilePath: lockPath, heartbeatIntervalMs: 0 });
    const events: RunnerLifecycleEvent[] = [];
    const recorded: StubSpawnRecord[] = [];

    const stubSpawn = ((command: string, args: readonly string[], options: import('node:child_process').SpawnOptions) => {
      recorded.push({ command, args, options });
      const child = createFakeChild(51201);
      setImmediate(async () => {
        child.emit('spawn');
        const resultPath = path.join(fx.runDir, '01-preflight-result.json');
        await writeFile(resultPath, JSON.stringify({ ok: true, host: { name: 'SyntheticStub', version: '0.0.0', documentCount: 0 } }), { mode: 0o600 });
        child.stdout.end('  synthetic-stdout-ok  \n');
        child.stderr.end();
        child.exitCode = 0;
        child.emit('close', 0, null);
      });
      return child;
    }) as unknown as typeof import('node:child_process').spawn;

    const runner = createOsascriptAppleEventRunner({
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath,
      allowedScriptRoot: fx.scriptDir,
      durableLock: lock,
      spawn: stubSpawn,
      onLifecycle: (ev) => {
        events.push(ev);
      },
    });

    const out = await runner({
      runDir: fx.runDir,
      stepName: '01-preflight',
      params: { operation: 'preflight-host', note: 'line1\nline2' },
      timeoutMs: 2500,
    });

    assert.equal(out.stdout, 'synthetic-stdout-ok');
    assert.equal(out.parsedResult.ok, true);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0]!.command, fx.stubBin);
    assert.equal(recorded[0]!.options.shell, false);
    assert.equal(recorded[0]!.options.windowsHide, true);
    assert.deepEqual(recorded[0]!.options.env, { PATH: '/usr/bin:/bin' });
    assert.equal((recorded[0]!.options.env as Record<string, string>).FOLIOWEAVE_LOCAL_PAIRING_SECRET, undefined);
    assert.ok(recorded[0]!.args.includes(JSON.stringify(DEFAULT_INDESIGN_APP_NAME).slice(1, -1)) === false || recorded[0]!.args.some((a) => a.includes(DEFAULT_INDESIGN_APP_NAME)));

    const paramsStat = await lstat(out.paramsPath);
    const bootstrapStat = await lstat(out.bootstrapPath);
    assert.equal(paramsStat.mode & 0o077, 0);
    assert.equal(bootstrapStat.mode & 0o077, 0);

    assert.equal(lock.state, 'response-received');
    assert.deepEqual(
      events.map((e) => e.state),
      ['preflight-validated', 'locked', 'dispatched', 'response-received'],
    );
    await lock.release('done');
  } finally {
    if (previousSecret === undefined) delete process.env.FOLIOWEAVE_LOCAL_PAIRING_SECRET;
    else process.env.FOLIOWEAVE_LOCAL_PAIRING_SECRET = previousSecret;
    await fx.cleanup();
  }
});

test('FW-1.2.2: timeout transitions to cancellation-requested + unknown-outcome and preserves durable host lock', async () => {
  const fx = await createSandboxFixtures('fw-sb-timeout-');
  try {
    const lockPath = path.join(fx.base, 'host.lock');
    const lock = await acquireDurableHostLock('job-timeout-1', { lockFilePath: lockPath, heartbeatIntervalMs: 0 });
    const events: RunnerLifecycleEvent[] = [];
    let fakeChild: ReturnType<typeof createFakeChild> | undefined;

    const hangingSpawn = (() => {
      fakeChild = createFakeChild(61201);
      fakeChild.kill = (sig) => {
        fakeChild!.killedWith.push(sig);
        fakeChild!.signalCode = 'SIGKILL';
        setImmediate(() => fakeChild!.emit('close', null, 'SIGKILL'));
        return true;
      };
      setImmediate(() => fakeChild!.emit('spawn'));
      return fakeChild;
    }) as unknown as typeof import('node:child_process').spawn;

    const runner = createOsascriptAppleEventRunner({
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath,
      durableLock: lock,
      spawn: hangingSpawn,
      onLifecycle: (ev) => {
        events.push(ev);
      },
    });

    await assert.rejects(
      () => runner({ runDir: fx.runDir, stepName: '02-timeout', params: { operation: 'preflight-host' }, timeoutMs: 25 }),
      (err: unknown) => {
        assert(err instanceof RunnerSandboxError);
        assert.equal(err.code, 'RUNNER_TIMEOUT_UNKNOWN_OUTCOME');
        return true;
      },
    );

    assert.deepEqual(fakeChild?.killedWith, ['SIGKILL']);
    assert.deepEqual(
      events.map((e) => e.state),
      ['preflight-validated', 'locked', 'dispatched', 'cancellation-requested', 'termination-acknowledged', 'unknown-outcome'],
    );
    assert.equal(lock.state, 'unknown-outcome');
    assert.equal(lock.isReleased, false);

    // Durable lock cannot be released directly and blocks new acquisitions.
    await assert.rejects(() => lock.release(), HostLockStateError);
    const onDisk = JSON.parse(await readFile(lockPath, 'utf8')) as HostLockPayload;
    assert.equal(onDisk.state, 'unknown-outcome');
    assert.equal(onDisk.jobId, 'job-timeout-1');
    await assert.rejects(
      () => acquireDurableHostLock('job-retry-blocked', { lockFilePath: lockPath, heartbeatIntervalMs: 0 }),
      HostLockConflictError,
    );
  } finally {
    await fx.cleanup();
  }
});

test('FW-1.2.2: pre-dispatch and mid-flight AbortSignal fail closed and preserve lock on dispatched abort', async () => {
  const fx = await createSandboxFixtures('fw-sb-abort-');
  try {
    const lockPath = path.join(fx.base, 'host.lock');
    const lock = await acquireDurableHostLock('job-abort-1', { lockFilePath: lockPath, heartbeatIntervalMs: 0 });
    const events: RunnerLifecycleEvent[] = [];

    const preAborted = new AbortController();
    preAborted.abort();
    const runnerPre = createOsascriptAppleEventRunner({
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath,
      durableLock: lock,
      spawn: (() => { throw new Error('must not spawn on pre-aborted signal'); }) as unknown as typeof import('node:child_process').spawn,
    });
    await assert.rejects(
      () => runnerPre({ runDir: fx.runDir, stepName: '01-pre-abort', params: {}, signal: preAborted.signal }),
      (err: unknown) => err instanceof RunnerSandboxError && err.code === 'RUNNER_ABORTED_PRE_DISPATCH',
    );
    assert.equal(lock.state, 'reserved');

    const controller = new AbortController();
    let childRef: ReturnType<typeof createFakeChild> | undefined;
    const abortableSpawn = (() => {
      childRef = createFakeChild(62202);
      childRef.kill = (sig) => {
        childRef!.killedWith.push(sig);
        return false; // Simulate unacknowledged kill -> no termination-acknowledged event
      };
      setImmediate(() => {
        childRef!.emit('spawn');
        setTimeout(() => controller.abort(), 15);
      });
      return childRef;
    }) as unknown as typeof import('node:child_process').spawn;

    const runnerMid = createOsascriptAppleEventRunner({
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath,
      durableLock: lock,
      spawn: abortableSpawn,
      onLifecycle: (ev) => {
        events.push(ev);
      },
    });
    await assert.rejects(
      () => runnerMid({ runDir: fx.runDir, stepName: '02-mid-abort', params: {}, timeoutMs: 5000, signal: controller.signal }),
      (err: unknown) => err instanceof RunnerSandboxError && err.code === 'RUNNER_CANCELLED_UNKNOWN_OUTCOME',
    );

    assert.equal(lock.state, 'unknown-outcome');
    assert.ok(events.some((e) => e.state === 'cancellation-requested'));
    assert.ok(!events.some((e) => e.state === 'termination-acknowledged'));
    assert.ok(events.some((e) => e.state === 'unknown-outcome'));
    assert.ok(await readFile(lockPath, 'utf8'));
  } finally {
    await fx.cleanup();
  }
});

test('FW-1.2.2: rejects relative, traversal, missing, non-jsx, symlink, and root-escaped script/runDir paths', async () => {
  const fx = await createSandboxFixtures('fw-sb-paths-');
  try {
    const symlinkScript = path.join(fx.scriptDir, 'alias.jsx');
    await symlink(fx.scriptPath, symlinkScript);

    const symlinkDir = path.join(fx.base, 'link-dir');
    await symlink(fx.scriptDir, symlinkDir);

    const outsideScript = path.join(fx.base, 'outside.jsx');
    await writeFile(outsideScript, '// outside\n', { mode: 0o600 });

    const nonJsxScript = path.join(fx.scriptDir, 'not-a-script.txt');
    await writeFile(nonJsxScript, '// txt\n', { mode: 0o600 });

    const symlinkRunDir = path.join(fx.base, 'run-link');
    await symlink(fx.runDir, symlinkRunDir);

    const worldWritableRunDir = path.join(fx.base, 'run-open');
    await mkdir(worldWritableRunDir, { mode: 0o777 });
    await chmod(worldWritableRunDir, 0o777);

    const neverSpawn = (() => {
      throw new Error('spawn must never run for invalid paths');
    }) as unknown as typeof import('node:child_process').spawn;

    const badScriptCases: Array<{ label: string; scriptPath: string; allowedRoot?: string }> = [
      { label: 'relative script path', scriptPath: 'tools/native-inspector/extendscript/folioweave-host-runtime.jsx' },
      { label: 'traversal script path', scriptPath: `${fx.scriptDir}/../scripts/stub-runtime.jsx` },
      { label: 'missing script path', scriptPath: path.join(fx.scriptDir, 'missing.jsx') },
      { label: 'symlink leaf script path', scriptPath: symlinkScript },
      { label: 'symlink ancestor script path', scriptPath: path.join(symlinkDir, 'stub-runtime.jsx') },
      { label: 'non-jsx script path', scriptPath: nonJsxScript },
      { label: 'script outside allowedScriptRoot', scriptPath: outsideScript, allowedRoot: fx.scriptDir },
    ];

    for (const c of badScriptCases) {
      const runner = createOsascriptAppleEventRunner({
        executablePath: fx.stubBin,
        allowedBinaries: [fx.stubBin],
        hostRuntimeJsxPath: c.scriptPath,
        ...(c.allowedRoot ? { allowedScriptRoot: c.allowedRoot } : {}),
        spawn: neverSpawn,
      });
      await assert.rejects(
        () => runner({ runDir: fx.runDir, stepName: '01-bad-script', params: {} }),
        (err: unknown) => err instanceof RunnerSandboxError && err.code === 'RUNNER_INVALID_PATH',
        c.label,
      );
    }

    const runnerGoodScript = createOsascriptAppleEventRunner({
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath,
      spawn: neverSpawn,
    });
    for (const badRunDir of [
      'relative/run',
      `${fx.runDir}/../run`,
      path.join(fx.base, 'missing-run'),
      symlinkRunDir,
      worldWritableRunDir,
    ]) {
      await assert.rejects(
        () => runnerGoodScript({ runDir: badRunDir, stepName: '01-bad-rundir', params: {} }),
        (err: unknown) => err instanceof RunnerSandboxError && err.code === 'RUNNER_INVALID_PATH',
        `bad runDir: ${badRunDir}`,
      );
    }
  } finally {
    await fx.cleanup();
  }
});

test('FW-1.2.2: rejects disallowed, missing, non-executable, relative, and symlinked runner binaries', async () => {
  const fx = await createSandboxFixtures('fw-sb-bin-');
  try {
    const missingBin = path.join(fx.binDir, 'does-not-exist');
    const nonExecBin = path.join(fx.binDir, 'non-exec');
    await writeFile(nonExecBin, '#!/bin/sh\n', { mode: 0o644 });
    await chmod(nonExecBin, 0o644);
    const symlinkBin = path.join(fx.binDir, 'link-bin');
    await symlink(fx.stubBin, symlinkBin);

    const neverSpawn = (() => {
      throw new Error('spawn must never run for invalid binaries');
    }) as unknown as typeof import('node:child_process').spawn;

    const cases: Array<{ label: string; executablePath: string; allowedBinaries?: readonly string[] }> = [
      { label: 'disallowed default allowlist binary', executablePath: fx.stubBin }, // default allowlist is [DEFAULT_OSASCRIPT_PATH]
      { label: 'relative binary', executablePath: 'osascript', allowedBinaries: ['osascript'] },
      { label: 'traversal binary', executablePath: `${fx.binDir}/../bin/stub-osascript`, allowedBinaries: [fx.stubBin] },
      { label: 'missing binary', executablePath: missingBin, allowedBinaries: [missingBin] },
      { label: 'non-executable binary', executablePath: nonExecBin, allowedBinaries: [nonExecBin] },
      { label: 'symlink binary', executablePath: symlinkBin, allowedBinaries: [symlinkBin] },
      { label: 'empty allowlist', executablePath: fx.stubBin, allowedBinaries: [] },
    ];

    for (const c of cases) {
      const runner = createOsascriptAppleEventRunner({
        executablePath: c.executablePath,
        ...(c.allowedBinaries !== undefined ? { allowedBinaries: c.allowedBinaries } : {}),
        hostRuntimeJsxPath: fx.scriptPath,
        spawn: neverSpawn,
      });
      await assert.rejects(
        () => runner({ runDir: fx.runDir, stepName: '01-bad-bin', params: {} }),
        (err: unknown) => err instanceof RunnerSandboxError && err.code === 'RUNNER_INVALID_BINARY',
        c.label,
      );
    }
    assert.equal(DEFAULT_OSASCRIPT_PATH, '/usr/bin/osascript');
    assert.equal(DEFAULT_HOST_RUNTIME_JSX_PATH.endsWith('folioweave-host-runtime.jsx'), true);
  } finally {
    await fx.cleanup();
  }
});

test('FW-1.2.2: rejects NUL bytes, control characters, prototype keys, and invalid timeouts', async () => {
  const fx = await createSandboxFixtures('fw-sb-inj-');
  try {
    const neverSpawn = (() => {
      throw new Error('spawn must never run on rejected inputs');
    }) as unknown as typeof import('node:child_process').spawn;

    const runner = createOsascriptAppleEventRunner({
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath,
      spawn: neverSpawn,
    });

    // Control chars & NUL in stepName / runDir / params
    for (const badStep of ['', 'bad\0step', 'bad\nstep', 'bad/step', '../evil', 'a'.repeat(129)]) {
      await assert.rejects(
        () => runner({ runDir: fx.runDir, stepName: badStep, params: {} }),
        (err: unknown) => err instanceof RunnerSandboxError && err.code === 'RUNNER_INVALID_INPUT',
      );
    }
    await assert.rejects(
      () => runner({ runDir: `${fx.runDir}\0evil`, stepName: '01-ok', params: {} }),
      (err: unknown) => err instanceof RunnerSandboxError && err.code === 'RUNNER_INVALID_PATH',
    );
    await assert.rejects(
      () => runner({ runDir: fx.runDir, stepName: '01-ok', params: { bad: 'val\0nul' } }),
      (err: unknown) => err instanceof RunnerSandboxError && err.code === 'RUNNER_INVALID_INPUT',
    );
    const protoParams = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
    await assert.rejects(
      () => runner({ runDir: fx.runDir, stepName: '01-ok', params: protoParams }),
      (err: unknown) => err instanceof RunnerSandboxError && err.code === 'RUNNER_INVALID_INPUT',
    );
    await assert.rejects(
      () => runner({ runDir: fx.runDir, stepName: '01-ok', params: { num: Number.NaN } }),
      (err: unknown) => err instanceof RunnerSandboxError && err.code === 'RUNNER_INVALID_INPUT',
    );

    // Control char in appName / hostRuntimeJsxPath / executablePath
    for (const badApp of ['', 'Adobe InDesign\n2026', 'Adobe\0InDesign', 'A'.repeat(129)]) {
      const badAppRunner = createOsascriptAppleEventRunner({
        appName: badApp,
        executablePath: fx.stubBin,
        allowedBinaries: [fx.stubBin],
        hostRuntimeJsxPath: fx.scriptPath,
        spawn: neverSpawn,
      });
      await assert.rejects(
        () => badAppRunner({ runDir: fx.runDir, stepName: '01-ok', params: {} }),
        (err: unknown) => err instanceof RunnerSandboxError && err.code === 'RUNNER_INVALID_INPUT',
      );
    }
    const nulScriptRunner = createOsascriptAppleEventRunner({
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: `${fx.scriptPath}\0.jsx`,
      spawn: neverSpawn,
    });
    await assert.rejects(
      () => nulScriptRunner({ runDir: fx.runDir, stepName: '01-ok', params: {} }),
      (err: unknown) => err instanceof RunnerSandboxError && err.code === 'RUNNER_INVALID_PATH',
    );

    // Invalid / non-positive / excessive timeouts
    for (const badTimeout of [0, -100, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_APPLEEVENT_TIMEOUT_MS + 1]) {
      await assert.rejects(
        () => runner({ runDir: fx.runDir, stepName: '01-bad-to', params: {}, timeoutMs: badTimeout }),
        (err: unknown) => err instanceof RunnerSandboxError && err.code === 'RUNNER_INVALID_TIMEOUT',
        `timeout=${String(badTimeout)}`,
      );
    }
  } finally {
    await fx.cleanup();
  }
});

test('FW-1.2.2: bounds stdout, stderr, and IPC result size while preserving lock and sanitizing stderr errors', async () => {
  const fx = await createSandboxFixtures('fw-sb-io-');
  try {
    // 1. Oversized stdout -> RUNNER_OUTPUT_LIMIT_EXCEEDED + lock preserved
    const lock1 = await acquireDurableHostLock('job-stdout-overflow', {
      lockFilePath: path.join(fx.base, 'lock1.lock'),
      heartbeatIntervalMs: 0,
    });
    const stdoutOverflowSpawn = (() => {
      const child = createFakeChild(71001);
      child.kill = (sig) => {
        child.killedWith.push(sig);
        child.signalCode = 'SIGKILL';
        setImmediate(() => child.emit('close', null, 'SIGKILL'));
        return true;
      };
      setImmediate(() => {
        child.emit('spawn');
        child.stdout.write(Buffer.alloc(2048, 0x41));
      });
      return child;
    }) as unknown as typeof import('node:child_process').spawn;

    const runnerStdout = createOsascriptAppleEventRunner({
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath,
      durableLock: lock1,
      maxStdoutBytes: 1024,
      spawn: stdoutOverflowSpawn,
    });
    await assert.rejects(
      () => runnerStdout({ runDir: fx.runDir, stepName: '01-stdout-limit', params: {} }),
      (err: unknown) => err instanceof RunnerSandboxError && err.code === 'RUNNER_OUTPUT_LIMIT_EXCEEDED',
    );
    assert.equal(lock1.state, 'unknown-outcome');

    // 2. Oversized stderr -> RUNNER_OUTPUT_LIMIT_EXCEEDED
    const stderrOverflowSpawn = (() => {
      const child = createFakeChild(71002);
      child.kill = (sig) => {
        child.killedWith.push(sig);
        child.signalCode = 'SIGKILL';
        setImmediate(() => child.emit('close', null, 'SIGKILL'));
        return true;
      };
      setImmediate(() => {
        child.emit('spawn');
        child.stderr.write(Buffer.alloc(2048, 0x45));
      });
      return child;
    }) as unknown as typeof import('node:child_process').spawn;

    const runnerStderr = createOsascriptAppleEventRunner({
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath,
      maxStderrBytes: 1024,
      spawn: stderrOverflowSpawn,
    });
    await assert.rejects(
      () => runnerStderr({ runDir: fx.runDir, stepName: '02-stderr-limit', params: {} }),
      (err: unknown) => err instanceof RunnerSandboxError && err.code === 'RUNNER_OUTPUT_LIMIT_EXCEEDED',
    );

    // 3. Non-zero exit produces structured RUNNER_PROCESS_FAILED with sanitized stderrSnippet
    const failExitSpawn = (() => {
      const child = createFakeChild(71003);
      setImmediate(() => {
        child.emit('spawn');
        child.stderr.end('osascript error\u0000\u001b[31mboom');
        child.exitCode = 1;
        child.emit('close', 1, null);
      });
      return child;
    }) as unknown as typeof import('node:child_process').spawn;

    const lock3 = await acquireDurableHostLock('job-nonzero', {
      lockFilePath: path.join(fx.base, 'lock3.lock'),
      heartbeatIntervalMs: 0,
    });
    const runnerFailExit = createOsascriptAppleEventRunner({
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath,
      durableLock: lock3,
      spawn: failExitSpawn,
    });
    await assert.rejects(
      () => runnerFailExit({ runDir: fx.runDir, stepName: '03-nonzero', params: {} }),
      (err: unknown) => {
        assert(err instanceof RunnerSandboxError);
        assert.equal(err.code, 'RUNNER_PROCESS_FAILED');
        assert.equal(err.details?.exitCode, 1);
        const snippet = String(err.details?.stderrSnippet ?? '');
        assert.equal(/[\u0000-\u001f\u007f]/.test(snippet), false);
        assert.match(snippet, /osascript error/);
        return true;
      },
    );
    assert.equal(lock3.state, 'unknown-outcome');

    // 4. Oversized IPC result.json -> RUNNER_OUTPUT_LIMIT_EXCEEDED
    const oversizedResultSpawn = (() => {
      const child = createFakeChild(71004);
      setImmediate(async () => {
        child.emit('spawn');
        const resultPath = path.join(fx.runDir, '04-big-result-result.json');
        await writeFile(resultPath, JSON.stringify({ ok: true, pad: 'x'.repeat(MAX_IPC_RESULT_BYTES + 128) }), { mode: 0o600 });
        child.stdout.end();
        child.exitCode = 0;
        child.emit('close', 0, null);
      });
      return child;
    }) as unknown as typeof import('node:child_process').spawn;

    const runnerBigResult = createOsascriptAppleEventRunner({
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath,
      spawn: oversizedResultSpawn,
    });
    await assert.rejects(
      () => runnerBigResult({ runDir: fx.runDir, stepName: '04-big-result', params: {} }),
      (err: unknown) => err instanceof RunnerSandboxError && err.code === 'RUNNER_OUTPUT_LIMIT_EXCEEDED',
    );
  } finally {
    await fx.cleanup();
  }
});

test('FW-1.2.2: synthetic-readiness-worker rejects control chars, symlink escape, invalid lockPath, and invalid timeoutMs', async () => {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), 'fw-sb-worker-')));
  try {
    const filePath = path.join(dir, 'sample.idml');
    const bytes = Buffer.from('synthetic-idml-sandbox-test');
    await writeFile(filePath, bytes, { mode: 0o600 });
    const st = await stat(filePath);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const lockPath = path.join(dir, 'worker.lock');

    const baseInput = makeWorkerInput(dir, filePath, 'sample.idml', st, sha256);

    // Invalid lockPath (relative, traversal, NUL)
    for (const badLock of ['relative.lock', `${dir}/../worker.lock`, `${dir}/bad\0.lock`]) {
      await assert.rejects(
        () => runSyntheticReadinessWorker(baseInput, { lockPath: badLock }),
        /Invalid synthetic worker lockPath/,
      );
    }

    // Invalid options.timeoutMs (0, -1, NaN, Infinity, > 30000)
    for (const badTo of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 30_001]) {
      await assert.rejects(
        () => runSyntheticReadinessWorker(baseInput, { lockPath, timeoutMs: badTo }),
        /Invalid synthetic worker timeoutMs/,
      );
    }

    // Control char in fileName / workspaceRoot
    await assert.rejects(
      () => runSyntheticReadinessWorker({
        ...baseInput,
        materialization: { ...baseInput.materialization, fileName: 'bad\0.idml' },
      }, { lockPath }),
      /Invalid synthetic worker request/,
    );

    // Symlink at absolutePath escaping workspaceRoot
    const outsideFile = path.join(dir, 'outside-target.idml');
    await writeFile(outsideFile, bytes, { mode: 0o600 });
    const symlinkFile = path.join(dir, 'symlink-alias.idml');
    await symlink(outsideFile, symlinkFile);
    const linkStat = await stat(symlinkFile);
    await assert.rejects(
      () => runSyntheticReadinessWorker(
        makeWorkerInput(dir, symlinkFile, 'symlink-alias.idml', linkStat, sha256, 'job-symlink-worker'),
        { lockPath },
      ),
      /symlink|escapes/i,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('C:FW-0.4.2>FW-1.2.2 contract compatibility: descriptor fingerprint, verifyAndHashRegularFile, and worker lock preservation', async () => {
  const edgePath = path.join(process.cwd(), 'docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-0.4.2/edges/C-FW-0.4.2-FW-1.2.2.json');
  const edge = JSON.parse(await readFile(edgePath, 'utf8')) as Record<string, any>;
  assert.equal(edge.contractId, 'C:FW-0.4.2>FW-1.2.2');
  assert.equal(edge.status, 'QUALIFIED_CONTRACT_FROZEN');
  assert.equal(edge.schemaFingerprint, '00abcca3a705b1660e2bd2f53641c07d40876b9059bb846218430d77f076ab15');

  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), 'fw-sb-compat-')));
  try {
    const filePath = path.join(dir, 'compat.idml');
    const bytes = Buffer.from('compat-idml-payload');
    await writeFile(filePath, bytes, { mode: 0o600 });

    const digest = await verifyAndHashRegularFile(filePath);
    assert.equal(digest.canonicalPath, filePath);
    assert.equal(digest.links, 1);

    const symPath = path.join(dir, 'sym.idml');
    await symlink(filePath, symPath);
    await assert.rejects(() => verifyAndHashRegularFile(symPath), /symlink|alias/i);
    await assert.rejects(() => verifyAndHashRegularFile(`${filePath}\0bad`), RunnerSandboxError);

    const lockPath = path.join(dir, 'compat.lock');
    const receipt = await runSyntheticReadinessWorker(
      makeWorkerInput(dir, filePath, 'compat.idml', { dev: digest.device, ino: digest.inode, size: digest.sizeBytes }, digest.sha256, 'job-compat-1'),
      { lockPath },
    );
    assert.equal(receipt.kind, 'mock');
    assert.equal(receipt.hostContacted, false);
    assert.equal(receipt.sha256, digest.sha256);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('repeated preflight gates retain separate exclusive IPC files', async () => {
  const fx = await createSandboxFixtures('fw-sb-preflight-gates-');
  let count = 0;
  const stubSpawn = (() => {
    const child = createFakeChild(51202 + count);
    const step = count++ === 0 ? 'preflight-idle-check' : 'preflight-dispatch-check';
    setImmediate(async () => {
      child.emit('spawn');
      await writeFile(path.join(fx.runDir, step + '-result.json'), JSON.stringify({
        ok: true, operation: 'preflight-host', capturedAt: new Date().toISOString(),
        host: { name: 'Adobe InDesign', version: '22.0.1.10', documentCount: 0,
          modalState: false, modalObservation: { state: 'clear', source: 'indesign-dom-modal-state' } },
      }), { mode: 0o600 });
      child.stdout.end('ok');
      child.stderr.end();
      child.exitCode = 0;
      child.emit('close', 0, null);
    });
    return child;
  }) as unknown as typeof import('node:child_process').spawn;
  try {
    const { assertHostIdleAndClean } = await import('../packages/native-bridge/src/preflight.ts');
    const runner = createOsascriptAppleEventRunner({ executablePath: fx.stubBin, allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath, allowedScriptRoot: fx.scriptDir, spawn: stubSpawn });
    await assertHostIdleAndClean(runner, { runDir: fx.runDir });
    await assertHostIdleAndClean(runner, { runDir: fx.runDir, stepName: 'preflight-dispatch-check' });
    assert.equal(count, 2);
    for (const step of ['preflight-idle-check', 'preflight-dispatch-check']) {
      assert.ok((await lstat(path.join(fx.runDir, step + '-params.json'))).isFile());
    }
  } finally {
    await fx.cleanup();
  }
});

test('runner refuses pre-existing results before dispatch and rejects host IPC errors', async () => {
  const fx = await createSandboxFixtures('fw-sb-stale-result-');
  let spawned = 0;
  const stubSpawn = (() => {
    spawned++;
    const child = createFakeChild(51220);
    setImmediate(async () => {
      child.emit('spawn');
      await writeFile(path.join(fx.runDir, 'error-result.json'), JSON.stringify({ ok: true }), { mode: 0o600 });
      child.stdout.end('ERR:ipc-output-file-open-failed');
      child.stderr.end();
      child.exitCode = 0;
      child.emit('close', 0, null);
    });
    return child;
  }) as unknown as typeof import('node:child_process').spawn;
  try {
    const runner = createOsascriptAppleEventRunner({ executablePath: fx.stubBin, allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath, allowedScriptRoot: fx.scriptDir, spawn: stubSpawn });
    await writeFile(path.join(fx.runDir, 'stale-result.json'), '{"ok":true}', { mode: 0o600 });
    await assert.rejects(runner({ runDir: fx.runDir, stepName: 'stale', params: { operation: 'preflight-host' } }), /EEXIST/);
    assert.equal(spawned, 0);
    await assert.rejects(runner({ runDir: fx.runDir, stepName: 'error', params: { operation: 'preflight-host' } }), /Host runtime reported an IPC error/);
    assert.equal(spawned, 1);
  } finally {
    await fx.cleanup();
  }
});

test('escapes U+2028 and U+2029 in params JSON and bootstrap JSX while preserving Turkish prose fidelity', async () => {
  const fx = await createSandboxFixtures('fw-sb-es3-escape-');
  const unicodeRunDir = path.join(fx.base, 'run-\u2028line-\u2029para');
  const unicodeScriptDir = path.join(fx.base, 'scripts-\u2028dir');
  const unicodeScriptPath = path.join(unicodeScriptDir, 'host-\u2029runtime.jsx');
  await mkdir(unicodeRunDir, { mode: 0o700 });
  await mkdir(unicodeScriptDir, { mode: 0o700 });
  await writeFile(unicodeScriptPath, '// synthetic host runtime jsx\n', { mode: 0o600 });

  const proseWithSeparators = 'İstanbul\u2028Çağı\u2029Öğrenci şık ılık ğüşıöçĞÜŞİÖÇ';
  const payload = {
    operation: 'place-docx-target-story',
    blocks: [
      { id: 'block-1', text: proseWithSeparators },
      { id: 'block-2', ['key\u2028name']: 'satır1\u2028satır2\u2029paragraf2' },
    ],
  };

  const stubSpawn = (() => {
    const child = createFakeChild(51231);
    setImmediate(async () => {
      child.emit('spawn');
      await writeFile(path.join(unicodeRunDir, '01-unicode-result.json'), JSON.stringify({ ok: true }), { mode: 0o600 });
      child.stdout.end('ok\n');
      child.stderr.end();
      child.exitCode = 0;
      child.emit('close', 0, null);
    });
    return child;
  }) as unknown as typeof import('node:child_process').spawn;

  try {
    const runner = createOsascriptAppleEventRunner({
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: unicodeScriptPath,
      allowedScriptRoot: unicodeScriptDir,
      spawn: stubSpawn,
    });

    const out = await runner({
      runDir: unicodeRunDir,
      stepName: '01-unicode',
      params: payload,
      timeoutMs: 2500,
    });

    const paramsText = await readFile(out.paramsPath, 'utf8');
    const bootstrapText = await readFile(out.bootstrapPath, 'utf8');

    // ES3 forbids raw U+2028 / U+2029 inside string literals.
    assert.equal(paramsText.includes('\u2028'), false);
    assert.equal(paramsText.includes('\u2029'), false);
    assert.equal(paramsText.includes('\\u2028'), true);
    assert.equal(paramsText.includes('\\u2029'), true);
    assert.equal(paramsText.includes('İstanbul'), true);
    assert.equal(paramsText.includes('ğüşıöçĞÜŞİÖÇ'), true);

    assert.equal(bootstrapText.includes('\u2028'), false);
    assert.equal(bootstrapText.includes('\u2029'), false);
    assert.equal(bootstrapText.includes('\\u2028'), true);
    assert.equal(bootstrapText.includes('\\u2029'), true);

    // Verify ES3 eval decoding with JSON undefined restores exact payload.
    const decodedParams = runInNewContext(`eval("(" + ${JSON.stringify(paramsText)} + ")")`, { JSON: undefined });
    assert.deepEqual(structuredClone(decodedParams), payload);

    // Verify bootstrap.jsx executes cleanly under ES3-style eval and restores exact paths.
    const evaluatedFiles: string[] = [];
    const bootstrapSandbox: Record<string, unknown> = {
      JSON: undefined,
      File: function MockFile(this: { fsName: string }, p: string) {
        this.fsName = p;
      },
      $: {
        evalFile(f: { fsName: string }) {
          evaluatedFiles.push(f.fsName);
        },
      },
    };
    runInNewContext(bootstrapText, bootstrapSandbox);
    assert.equal(bootstrapSandbox.__FW_PARAMS_PATH, out.paramsPath);
    assert.equal(bootstrapSandbox.__FW_RESULT_PATH, out.resultPath);
    assert.equal(bootstrapSandbox.__FW_HEARTBEAT_PATH, out.heartbeatPath);
    assert.deepEqual(evaluatedFiles, [unicodeScriptPath]);
  } finally {
    await fx.cleanup();
  }
});

test('enforces MAX_PARAMS_BYTES after escaping U+2028 and U+2029', async () => {
  const fx = await createSandboxFixtures('fw-sb-es3-limit-');
  let spawned = 0;
  const stubSpawn = (() => {
    spawned += 1;
    const child = createFakeChild(51232);
    setImmediate(async () => {
      child.emit('spawn');
      await writeFile(path.join(fx.runDir, '02-exact-limit-result.json'), JSON.stringify({ ok: true }), { mode: 0o600 });
      child.stdout.end('ok\n');
      child.stderr.end();
      child.exitCode = 0;
      child.emit('close', 0, null);
    });
    return child;
  }) as unknown as typeof import('node:child_process').spawn;

  try {
    const runner = createOsascriptAppleEventRunner({
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath,
      allowedScriptRoot: fx.scriptDir,
      spawn: stubSpawn,
    });

    // Compute exact wrapper overhead for `{ "text": "..." }\n`.
    const emptySerializedBytes = Buffer.byteLength(`${JSON.stringify({ text: '' }, null, 2)}\n`, 'utf8');
    // Each raw U+2028 is 3 UTF-8 bytes; escaped `\u2028` is 6 UTF-8 bytes (+3 bytes each).
    // With 2 separators (6 raw bytes -> 12 escaped bytes), pick ASCII padding so:
    //   raw bytes = MAX_PARAMS_BYTES - 2 (would fit unescaped)
    //   escaped bytes = MAX_PARAMS_BYTES + 4 (must be rejected)
    const overflowPadding = MAX_PARAMS_BYTES - emptySerializedBytes - 8;
    const overflowText = `${'a'.repeat(overflowPadding)}\u2028\u2029`;
    const rawOverflowBytes = Buffer.byteLength(`${JSON.stringify({ text: overflowText }, null, 2)}\n`, 'utf8');
    assert.equal(rawOverflowBytes, MAX_PARAMS_BYTES - 2);

    await assert.rejects(
      () => runner({ runDir: fx.runDir, stepName: '01-over-limit', params: { text: overflowText }, timeoutMs: 2500 }),
      (err: unknown) => {
        assert(err instanceof RunnerSandboxError);
        assert.equal(err.code, 'RUNNER_INVALID_INPUT');
        assert.match(err.message, new RegExp(`exceed ${MAX_PARAMS_BYTES} bytes`));
        return true;
      },
    );
    assert.equal(spawned, 0);

    // Now construct a payload whose escaped UTF-8 byte length is exactly MAX_PARAMS_BYTES.
    const exactPadding = MAX_PARAMS_BYTES - emptySerializedBytes - 12;
    const exactText = `${'a'.repeat(exactPadding)}\u2028\u2029`;
    const out = await runner({
      runDir: fx.runDir,
      stepName: '02-exact-limit',
      params: { text: exactText },
      timeoutMs: 2500,
    });
    assert.equal(spawned, 1);
    const writtenParams = await readFile(out.paramsPath, 'utf8');
    assert.equal(Buffer.byteLength(writtenParams, 'utf8'), MAX_PARAMS_BYTES);
    assert.equal(writtenParams.includes('\u2028'), false);
    assert.equal(writtenParams.includes('\u2029'), false);
  } finally {
    await fx.cleanup();
  }
});

