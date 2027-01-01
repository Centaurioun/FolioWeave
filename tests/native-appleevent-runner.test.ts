import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  createOsascriptAppleEventRunner,
  createSingleFlightQueue,
  DEFAULT_HOST_RUNTIME_JSX_PATH,
  executeGoalATask02NativeExperiment,
  RunnerSandboxError,
  type AppleEventDispatchInput,
  type AppleEventDispatchOutput,
  type RunnerLifecycleEvent,
} from '../packages/native-bridge/src/appleevent-runner.ts';
import {
  acquireDurableHostLock,
  HostLockConflictError,
  HostLockStateError,
  type HostLockPayload,
} from '../packages/native-bridge/src/durable-host-lock.ts';

const jsxSource = readFileSync(DEFAULT_HOST_RUNTIME_JSX_PATH, 'utf8');

function createMockExtendScriptHost(initialDocs: any[] = [], modalState = false) {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'fw-jsx-vm-'));
  const files = new Map<string, string>();
  const documents = [...initialDocs];

  class MockFile {
    readonly fsName: string;
    encoding = 'UTF-8';
    lineFeed = 'Unix';
    private mode: 'r' | 'w' | null = null;
    constructor(inputPath: string | MockFile) {
      this.fsName = typeof inputPath === 'string' ? inputPath : inputPath.fsName;
    }
    get exists(): boolean {
      return files.has(this.fsName);
    }
    open(mode: 'r' | 'w'): boolean {
      this.mode = mode;
      return true;
    }
    read(): string {
      return files.get(this.fsName) ?? '';
    }
    write(content: string): void {
      files.set(this.fsName, content);
      try {
        writeFileSync(this.fsName, content, 'utf8');
      } catch {
        // Ignore if directory does not exist on real disk in pure VM tests
      }
    }
    close(): void {
      this.mode = null;
    }
  }

  function makeCollection<T>(items: T[], nextId?: number) {
    return {
      get length() {
        return items.length;
      },
      item(index: number) {
        return items[index];
      },
      ...(nextId !== undefined
        ? {
            add(props: { name: string }) {
              const st = { id: nextId, name: props.name } as unknown as T;
              items.push(st);
              return st;
            },
          }
        : {}),
    };
  }

  const app = {
    name: 'Adobe InDesign',
    version: '21.6.0.57',
    modalState,
    scriptPreferences: {
      userInteractionLevel: 'INTERACT_WITH_ALL',
    },
    documents: {
      get length() {
        return documents.length;
      },
      item(index: number) {
        return documents[index];
      },
      add(_showingWindow?: boolean) {
        const paragraphStyles: any[] = [
          { id: 101, name: '[No Paragraph Style]' },
          { id: 102, name: '[Basic Paragraph]' },
        ];
        const characterStyles: any[] = [{ id: 201, name: '[None]' }];
        const objectStyles: any[] = [
          { id: 301, name: '[None]' },
          { id: 302, name: '[Normal Text Frame]' },
        ];
        const textFrames: any[] = [];
        const stories: any[] = [];
        const links: any[] = [];

        const page = {
          id: 210,
          index: 0,
          name: '1',
          bounds: [0, 0, 792, 612],
          appliedMaster: { id: 190, name: 'A-Master' },
          textFrames: {
            add(_layer: unknown, _at: unknown, _ref: unknown, props: Record<string, any>) {
              const paragraph = { appliedParagraphStyle: paragraphStyles[1] };
              const styleRange = { appliedCharacterStyle: characterStyles[0] };
              const story = {
                id: 401,
                index: 0,
                overflows: false,
                paragraphs: makeCollection([paragraph]),
                textStyleRanges: makeCollection([styleRange]),
              };
              stories.push(story);
              const frame = {
                id: 501,
                name: props.name ?? null,
                geometricBounds: props.geometricBounds ?? [36, 36, 180, 324],
                visible: true,
                previousTextFrame: null,
                nextTextFrame: null,
                overflows: false,
                overridden: false,
                appliedObjectStyle: objectStyles[1],
                parentStory: story,
                contents: '',
              };
              textFrames.push(frame);
              return frame;
            },
          },
        };

        const spread = {
          id: 110,
          index: 0,
          pages: makeCollection([page]),
        };

        const doc: any = {
          id: 42,
          name: 'Untitled-1',
          fullName: null,
          filePath: null,
          saved: false,
          modified: true,
          viewPreferences: {
            horizontalMeasurementUnits: 'POINTS',
            verticalMeasurementUnits: 'POINTS',
          },
          textPreferences: {
            typographersQuotes: true,
          },
          spreads: makeCollection([spread]),
          pages: makeCollection([page]),
          textFrames: makeCollection(textFrames),
          stories: makeCollection(stories),
          paragraphStyles: makeCollection(paragraphStyles, 103),
          characterStyles: makeCollection(characterStyles, 202),
          objectStyles: makeCollection(objectStyles, 303),
          links: makeCollection(links),
          save(targetFile: MockFile) {
            this.name = path.basename(targetFile.fsName);
            this.fullName = new MockFile(targetFile.fsName);
            this.filePath = new MockFile(path.dirname(targetFile.fsName));
            this.saved = true;
            this.modified = false;
            files.set(targetFile.fsName, 'SYNTHETIC-INDD-BINARY-BYTES-FOR-TEST');
            writeFileSync(targetFile.fsName, 'SYNTHETIC-INDD-BINARY-BYTES-FOR-TEST', 'utf8');
          },
          close(_saveOptions?: string) {
            const idx = documents.indexOf(this);
            if (idx >= 0) documents.splice(idx, 1);
          },
        };

        documents.push(doc);
        return doc;
      },
    },
  };

  async function runDispatch(input: AppleEventDispatchInput): Promise<AppleEventDispatchOutput> {
    const stepSlug = input.stepName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const paramsPath = path.join(input.runDir, `${stepSlug}-params.json`);
    const resultPath = path.join(input.runDir, `${stepSlug}-result.json`);
    const heartbeatPath = path.join(input.runDir, `${stepSlug}-heartbeat.json`);
    const bootstrapPath = path.join(input.runDir, `${stepSlug}-bootstrap.jsx`);

    const paramsText = JSON.stringify(input.params, null, 2);
    files.set(paramsPath, paramsText);
    await writeFile(paramsPath, paramsText, { mode: 0o600 });
    await writeFile(bootstrapPath, '// mock bootstrap\n', { mode: 0o600 });

    const sandbox = {
      __FW_PARAMS_PATH: paramsPath,
      __FW_RESULT_PATH: resultPath,
      __FW_HEARTBEAT_PATH: heartbeatPath,
      app,
      File: MockFile,
      UserInteractionLevels: { NEVER_INTERACT: 'NEVER_INTERACT' },
      MeasurementUnits: { POINTS: 'POINTS' },
      SaveOptions: { NO: 'NO' },
      NothingEnum: { NOTHING: Symbol('NOTHING') },
      Date,
      Math,
      String,
      Number,
      Boolean,
      Array,
      Object,
      RegExp,
      Error,
      isNaN,
      isFinite,
    };

    const stdout = String(runInNewContext(jsxSource, sandbox, { timeout: 2000 }));
    const resultJson = files.get(resultPath) ?? '';
    const parsedResult = JSON.parse(resultJson) as Record<string, any>;
    return {
      stdout,
      resultJson,
      parsedResult,
      durationMs: 12,
      paramsPath,
      resultPath,
      bootstrapPath,
      heartbeatPath,
    };
  }

  return {
    app,
    documents,
    runDispatch,
    cleanup() {
      rmSync(tempRoot, { recursive: true, force: true });
    },
  };
}

test('single-flight queue serializes concurrent native dispatches strictly in FIFO order', async () => {
  const queue = createSingleFlightQueue();
  const order: string[] = [];

  const first = queue.enqueue(async () => {
    order.push('first-start');
    await new Promise((resolve) => setTimeout(resolve, 25));
    order.push('first-end');
    return 1;
  });
  const second = queue.enqueue(async () => {
    order.push('second-start');
    order.push('second-end');
    return 2;
  });

  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1, 1);
  assert.equal(r2, 2);
  assert.deepEqual(order, ['first-start', 'first-end', 'second-start', 'second-end']);
});

test('executeGoalATask02NativeExperiment completes end-to-end against the ExtendScript runtime and validates all FolioWeave contracts', async () => {
  const host = createMockExtendScriptHost();
  const runId = `test-vm-${Date.now().toString(16)}`;
  const outputDir = path.join(process.cwd(), '.local', 'artifacts', 'goal-a', 'task-02', runId);
  const lockDir = mkdtempSync(path.join(tmpdir(), 'fw-a02-lock-'));
  const lockFilePath = path.join(lockDir, 'experiment.lock');
  try {
    const result = await executeGoalATask02NativeExperiment({
      runId,
      outputDir,
      runner: host.runDispatch,
      lockFilePath,
    });

    assert.equal(result.ok, true);
    assert.equal(result.host.preflightDocumentCount, 0);
    assert.equal(result.host.postCloseDocumentCount, 0);
    assert.equal(result.validation.targetResolverPassed, true);
    assert.equal(result.validation.normalizerPassed, true);
    assert.equal(result.validation.a4ResponseValidatorPassed, true);
    assert.equal(result.validation.strictExtensionSchemaPassed, true);
    assert.equal(result.validation.preAndPostInspectionHashMatched, true);
    assert.equal(result.artifacts.derivativeSha256Before, result.artifacts.derivativeSha256After);
    assert.equal(result.normalizedEnvelope.baseInspection.target.nativeDocumentId, '42');
    assert.equal(
      JSON.stringify(result.rawPanelReport).includes('FolioWeave synthetic inspection fixture.'),
      false,
      'raw panel report must never leak story prose',
    );
    assert.equal(
      JSON.stringify(result.normalizedEnvelope).includes('FolioWeave synthetic inspection fixture.'),
      false,
      'normalized envelope must never leak story prose',
    );
    const lockAfter = await readFile(lockFilePath, 'utf8').catch(() => null);
    assert.equal(lockAfter, null, 'host lock must be released after confirmed completion');
  } finally {
    host.cleanup();
    await rm(outputDir, { recursive: true, force: true });
    rmSync(lockDir, { recursive: true, force: true });
  }
});

test('executeGoalATask02NativeExperiment refuses fail-closed when preflight detects an open user document or modal state', async () => {
  const lockDir = mkdtempSync(path.join(tmpdir(), 'fw-a02-lock-preflight-'));
  const lockFilePath = path.join(lockDir, 'experiment.lock');
  const hostWithDoc = createMockExtendScriptHost([{ id: 9, saved: true, modified: false }]);
  const runId1 = `test-open-doc-${Date.now().toString(16)}`;
  const outputDir1 = path.join(process.cwd(), '.local', 'artifacts', 'goal-a', 'task-02', runId1);
  try {
    await assert.rejects(
      () => executeGoalATask02NativeExperiment({ runId: runId1, outputDir: outputDir1, runner: hostWithDoc.runDispatch, lockFilePath }),
      /zero open documents required/,
    );
    assert.equal(await readFile(lockFilePath, 'utf8').catch(() => null), null, 'reserved lock must be released when preflight refuses');
  } finally {
    hostWithDoc.cleanup();
    await rm(outputDir1, { recursive: true, force: true });
  }

  const hostModal = createMockExtendScriptHost([], true);
  const runId2 = `test-modal-${Date.now().toString(16)}`;
  const outputDir2 = path.join(process.cwd(), '.local', 'artifacts', 'goal-a', 'task-02', runId2);
  try {
    await assert.rejects(
      () => executeGoalATask02NativeExperiment({ runId: runId2, outputDir: outputDir2, runner: hostModal.runDispatch, lockFilePath }),
      /modal state/,
    );
    assert.equal(await readFile(lockFilePath, 'utf8').catch(() => null), null, 'reserved lock must be released when modal preflight refuses');
  } finally {
    hostModal.cleanup();
    await rm(outputDir2, { recursive: true, force: true });
    rmSync(lockDir, { recursive: true, force: true });
  }
});

test('executeGoalATask02NativeExperiment refuses output directories outside .local/artifacts/goal-a/task-02/', async () => {
  const host = createMockExtendScriptHost();
  const outsideDir = path.join(tmpdir(), `fw-outside-${Date.now()}`);
  const lockDir = mkdtempSync(path.join(tmpdir(), 'fw-a02-lock-outside-'));
  try {
    await assert.rejects(
      () => executeGoalATask02NativeExperiment({
        outputDir: outsideDir,
        runner: host.runDispatch,
        lockFilePath: path.join(lockDir, 'experiment.lock'),
      }),
      /must be inside/,
    );
  } finally {
    host.cleanup();
    await rm(outsideDir, { recursive: true, force: true });
    rmSync(lockDir, { recursive: true, force: true });
  }
});

test('executeGoalATask02NativeExperiment rejects with HostLockConflictError before invoking runner when host lock is held', async () => {
  const lockDir = mkdtempSync(path.join(tmpdir(), 'fw-a02-lock-conflict-'));
  const lockFilePath = path.join(lockDir, 'experiment.lock');
  const runId = `test-lock-conflict-${Date.now().toString(16)}`;
  const outputDir = path.join(process.cwd(), '.local', 'artifacts', 'goal-a', 'task-02', runId);
  const invokedOperations: string[] = [];

  const activeLock = await acquireDurableHostLock('active-publishing-job', {
    lockFilePath,
    heartbeatIntervalMs: 0,
  });
  try {
    await assert.rejects(
      () => executeGoalATask02NativeExperiment({
        runId,
        outputDir,
        lockFilePath,
        runner: async (input) => {
          invokedOperations.push(String(input.params.operation));
          throw new Error('runner must not execute when host lock is held');
        },
      }),
      HostLockConflictError,
    );
    assert.deepEqual(invokedOperations, [], 'zero AppleEvents may be dispatched while host lock is held');
  } finally {
    await activeLock.release();
    await rm(outputDir, { recursive: true, force: true });
    rmSync(lockDir, { recursive: true, force: true });
  }
});

test('executeGoalATask02NativeExperiment leaves host lock in reconciliation-required if create-synthetic-fixture throws', async () => {
  const host = createMockExtendScriptHost();
  const lockDir = mkdtempSync(path.join(tmpdir(), 'fw-a02-lock-barrier-'));
  const lockFilePath = path.join(lockDir, 'experiment.lock');
  const runId = `test-create-throws-${Date.now().toString(16)}`;
  const outputDir = path.join(process.cwd(), '.local', 'artifacts', 'goal-a', 'task-02', runId);
  const observedLockStates: Record<string, string> = {};

  try {
    await assert.rejects(
      () => executeGoalATask02NativeExperiment({
        runId,
        outputDir,
        lockFilePath,
        runner: async (input) => {
          const op = String(input.params.operation);
          const currentLock = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
          observedLockStates[op] = currentLock.state;
          if (op === 'create-synthetic-fixture') {
            throw new Error('synthetic AppleEvent timeout during create-synthetic-fixture');
          }
          return host.runDispatch(input);
        },
      }),
      /synthetic AppleEvent timeout during create-synthetic-fixture/,
    );

    assert.equal(observedLockStates['preflight-host'], 'reserved');
    assert.equal(observedLockStates['create-synthetic-fixture'], 'dispatched');

    const retainedLock = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
    assert.equal(retainedLock.state, 'reconciliation-required');
    assert.equal(retainedLock.jobId, `goal-a-task-02-${runId}`);

    // Subsequent experiment run must fail closed against the retained recovery barrier
    const runId2 = `test-after-barrier-${Date.now().toString(16)}`;
    const outputDir2 = path.join(process.cwd(), '.local', 'artifacts', 'goal-a', 'task-02', runId2);
    let secondRunnerCalls = 0;
    try {
      await assert.rejects(
        () => executeGoalATask02NativeExperiment({
          runId: runId2,
          outputDir: outputDir2,
          lockFilePath,
          runner: async () => {
            secondRunnerCalls += 1;
            throw new Error('runner must not run while recovery barrier is active');
          },
        }),
        HostLockConflictError,
      );
      assert.equal(secondRunnerCalls, 0);
    } finally {
      await rm(outputDir2, { recursive: true, force: true });
    }
  } finally {
    host.cleanup();
    await rm(outputDir, { recursive: true, force: true });
    rmSync(lockDir, { recursive: true, force: true });
  }
});

test('createOsascriptAppleEventRunner serializes U+2028/U+2029 params that parse cleanly in ES3 host runtime without JSON global', async () => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'fw-es3-host-')));
  const runDir = path.join(base, 'run');
  const binDir = path.join(base, 'bin');
  const stubBin = path.join(binDir, 'stub-osascript');
  await mkdir(runDir, { mode: 0o700 });
  await mkdir(binDir, { mode: 0o700 });
  await writeFile(stubBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await chmod(stubBin, 0o755);

  const host = createMockExtendScriptHost();

  const stubSpawn = (() => {
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      pid: number;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      kill: () => boolean;
    };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.pid = 54321;
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => true;

    setImmediate(async () => {
      child.emit('spawn');
      try {
        const bootstrapPath = path.join(runDir, '01-es3-preflight-bootstrap.jsx');
        const bootstrapText = await readFile(bootstrapPath, 'utf8');
        let runtimeStdout = '';

        class DiskFile {
          readonly fsName: string;
          encoding = 'UTF-8';
          lineFeed = 'Unix';
          constructor(inputPath: string | DiskFile) {
            this.fsName = typeof inputPath === 'string' ? inputPath : inputPath.fsName;
          }
          get exists(): boolean {
            try {
              readFileSync(this.fsName);
              return true;
            } catch {
              return false;
            }
          }
          open(): boolean {
            return true;
          }
          read(): string {
            return readFileSync(this.fsName, 'utf8');
          }
          write(content: string): void {
            writeFileSync(this.fsName, content, 'utf8');
          }
          close(): void {
            // no-op
          }
        }

        const sandbox: Record<string, unknown> = {
          JSON: undefined,
          app: host.app,
          File: DiskFile,
          $: {
            evalFile(fileObj: DiskFile) {
              const code = readFileSync(fileObj.fsName, 'utf8');
              runtimeStdout = String(runInNewContext(code, sandbox, { timeout: 2000 }));
            },
          },
          UserInteractionLevels: { NEVER_INTERACT: 'NEVER_INTERACT' },
          MeasurementUnits: { POINTS: 'POINTS' },
          SaveOptions: { NO: 'NO' },
          NothingEnum: { NOTHING: Symbol('NOTHING') },
          Date,
          Math,
          String,
          Number,
          Boolean,
          Array,
          Object,
          RegExp,
          Error,
          isNaN,
          isFinite,
        };

        runInNewContext(bootstrapText, sandbox, { timeout: 2000 });
        child.stdout.end(`${runtimeStdout}\n`);
        child.stderr.end();
        child.exitCode = 0;
        child.emit('close', 0, null);
      } catch (err) {
        child.stderr.end(String(err));
        child.exitCode = 1;
        child.emit('close', 1, null);
      }
    });
    return child;
  }) as unknown as typeof import('node:child_process').spawn;

  try {
    const runner = createOsascriptAppleEventRunner({
      executablePath: stubBin,
      allowedBinaries: [stubBin],
      hostRuntimeJsxPath: DEFAULT_HOST_RUNTIME_JSX_PATH,
      spawn: stubSpawn,
    });

    const out = await runner({
      runDir,
      stepName: '01-es3-preflight',
      params: {
        operation: 'preflight-host',
        editorialNote: 'Örnek\u2028satır\u2029sonu İstanbul',
      },
      timeoutMs: 2500,
    });

    assert.equal(out.parsedResult.ok, true);
    assert.equal(out.parsedResult.operation, 'preflight-host');

    const paramsOnDisk = await readFile(out.paramsPath, 'utf8');
    assert.equal(paramsOnDisk.includes('\u2028'), false);
    assert.equal(paramsOnDisk.includes('\u2029'), false);
    assert.equal(paramsOnDisk.includes('\\u2028'), true);
    assert.equal(paramsOnDisk.includes('\\u2029'), true);
  } finally {
    host.cleanup();
    await rm(base, { recursive: true, force: true });
  }
});

async function createPostDispatchRunnerFixture(prefix: string) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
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

  const makeChild = (pid: number) => {
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      pid: number;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      kill: () => boolean;
    };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.pid = pid;
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => true;
    return child;
  };

  return {
    base,
    runDir,
    scriptDir,
    scriptPath,
    stubBin,
    makeChild,
    cleanup: () => rm(base, { recursive: true, force: true }),
  };
}

test('createOsascriptAppleEventRunner wraps malformed post-dispatch result JSON into RUNNER_PROCESS_FAILED without emitting refused', async () => {
  const fx = await createPostDispatchRunnerFixture('fw-runner-malformed-');
  try {
    const lockPath = path.join(fx.base, 'host.lock');
    const lock = await acquireDurableHostLock('job-malformed-result', {
      lockFilePath: lockPath,
      heartbeatIntervalMs: 0,
    });
    const events: RunnerLifecycleEvent[] = [];

    const stubSpawn = (() => {
      const child = fx.makeChild(71001);
      setImmediate(async () => {
        child.emit('spawn');
        const resultPath = path.join(fx.runDir, '01-malformed-result.json');
        await writeFile(resultPath, '{not-valid-json', { mode: 0o600 });
        child.stdout.end('OK\n');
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

    await assert.rejects(
      () => runner({ runDir: fx.runDir, stepName: '01-malformed', params: { operation: 'preflight-host' }, timeoutMs: 2500 }),
      (err: unknown) => {
        assert(err instanceof RunnerSandboxError);
        assert.equal(err.code, 'RUNNER_PROCESS_FAILED');
        assert.match(err.message, /Malformed JSON in IPC result file/);
        return true;
      },
    );

    const states = events.map((e) => e.state);
    assert.deepEqual(states, ['preflight-validated', 'locked', 'dispatched', 'unknown-outcome']);
    assert.equal(states.includes('refused'), false);
    assert.equal(lock.state, 'unknown-outcome');
    assert.equal(lock.isReleased, false);
    await assert.rejects(() => lock.release(), HostLockStateError);
    const onDisk = JSON.parse(await readFile(lockPath, 'utf8')) as HostLockPayload;
    assert.equal(onDisk.state, 'unknown-outcome');
  } finally {
    await fx.cleanup();
  }
});

test('createOsascriptAppleEventRunner wraps missing IPC result file after exit 0 as RUNNER_PROCESS_FAILED and never emits refused', async () => {
  const fx = await createPostDispatchRunnerFixture('fw-runner-missing-result-');
  try {
    const lockPath = path.join(fx.base, 'host.lock');
    const lock = await acquireDurableHostLock('job-missing-result', {
      lockFilePath: lockPath,
      heartbeatIntervalMs: 0,
    });
    const events: RunnerLifecycleEvent[] = [];

    const stubSpawn = (() => {
      const child = fx.makeChild(71003);
      setImmediate(async () => {
        child.emit('spawn');
        const resultPath = path.join(fx.runDir, '02-missing-result.json');
        await unlink(resultPath);
        child.stdout.end('OK\n');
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

    await assert.rejects(
      () => runner({ runDir: fx.runDir, stepName: '02-missing', params: { operation: 'preflight-host' }, timeoutMs: 2500 }),
      (err: unknown) => {
        assert(err instanceof RunnerSandboxError);
        assert.equal(err.code, 'RUNNER_PROCESS_FAILED');
        assert.match(err.message, /Failed to verify IPC result file/);
        return true;
      },
    );

    const states = events.map((e) => e.state);
    assert.deepEqual(states, ['preflight-validated', 'locked', 'dispatched', 'unknown-outcome']);
    assert.equal(states.includes('refused'), false, 'post-dispatch missing result must never emit refused');
    assert.equal(lock.state, 'unknown-outcome');
    assert.equal(lock.isReleased, false);
  } finally {
    await fx.cleanup();
  }
});

test('createOsascriptAppleEventRunner wraps symlinked post-dispatch result file into RUNNER_PROCESS_FAILED without emitting refused', async () => {
  const fx = await createPostDispatchRunnerFixture('fw-runner-symlink-');
  try {
    const lockPath = path.join(fx.base, 'host.lock');
    const lock = await acquireDurableHostLock('job-symlink-result', {
      lockFilePath: lockPath,
      heartbeatIntervalMs: 0,
    });
    const events: RunnerLifecycleEvent[] = [];
    const decoyPath = path.join(fx.base, 'decoy.json');
    await writeFile(decoyPath, JSON.stringify({ ok: true }), { mode: 0o600 });

    const stubSpawn = (() => {
      const child = fx.makeChild(71002);
      setImmediate(async () => {
        child.emit('spawn');
        const resultPath = path.join(fx.runDir, '02-symlink-result.json');
        await unlink(resultPath);
        await symlink(decoyPath, resultPath);
        child.stdout.end('OK\n');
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

    await assert.rejects(
      () => runner({ runDir: fx.runDir, stepName: '02-symlink', params: { operation: 'preflight-host' }, timeoutMs: 2500 }),
      (err: unknown) => {
        assert(err instanceof RunnerSandboxError);
        assert.equal(err.code, 'RUNNER_PROCESS_FAILED');
        assert.match(err.message, /Failed to verify IPC result file/);
        return true;
      },
    );

    const states = events.map((e) => e.state);
    assert.deepEqual(states, ['preflight-validated', 'locked', 'dispatched', 'unknown-outcome']);
    assert.equal(states.includes('refused'), false);
    assert.equal(lock.state, 'unknown-outcome');
    assert.equal(lock.isReleased, false);
  } finally {
    await fx.cleanup();
  }
});

test('createOsascriptAppleEventRunner preserves pre-dispatch refused event for invalid input and timeout', async () => {
  const fx = await createPostDispatchRunnerFixture('fw-runner-refused-');
  try {
    const events: RunnerLifecycleEvent[] = [];
    const runner = createOsascriptAppleEventRunner({
      executablePath: fx.stubBin,
      allowedBinaries: [fx.stubBin],
      hostRuntimeJsxPath: fx.scriptPath,
      allowedScriptRoot: fx.scriptDir,
      spawn: (() => {
        throw new Error('spawn must not be called for pre-dispatch rejections');
      }) as unknown as typeof import('node:child_process').spawn,
      onLifecycle: (ev) => {
        events.push(ev);
      },
    });

    await assert.rejects(
      () => runner({ runDir: fx.runDir, stepName: '../bad-step', params: { operation: 'preflight-host' }, timeoutMs: 1000 }),
      (err: unknown) => {
        assert(err instanceof RunnerSandboxError);
        assert.equal(err.code, 'RUNNER_INVALID_INPUT');
        return true;
      },
    );
    await assert.rejects(
      () => runner({ runDir: fx.runDir, stepName: 'valid-step', params: { operation: 'preflight-host' }, timeoutMs: 0 }),
      (err: unknown) => {
        assert(err instanceof RunnerSandboxError);
        assert.equal(err.code, 'RUNNER_INVALID_TIMEOUT');
        return true;
      },
    );

    assert.deepEqual(
      events.map((e) => e.state),
      ['refused', 'refused'],
    );
  } finally {
    await fx.cleanup();
  }
});
