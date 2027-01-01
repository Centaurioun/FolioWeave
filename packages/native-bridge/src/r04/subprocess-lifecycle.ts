import type { ChildProcess, spawn as nodeSpawn } from 'node:child_process';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { buildScrubbedChildEnv } from '../child-env.ts';
import type { DurableHostLockHandle } from '../durable-host-lock.ts';
import {
  RunnerSandboxError,
  type AppleEventDispatchInput,
  type AppleEventDispatchOutput,
  type DecodedRunnerResponse,
  type RunnerLifecycleEmitter,
  type SubprocessRawOutcome,
} from './runner-types.ts';
import {
  writePrivateFileExclusive,
  type ValidatedRunnerPreflight,
} from './param-validation.ts';

export interface StagedIpcArtifacts {
  readonly paramsPath: string;
  readonly resultPath: string;
  readonly heartbeatPath: string;
  readonly bootstrapPath: string;
  readonly osascriptArgs: string[];
}

export interface SubprocessDispatchState {
  dispatched: boolean;
  unknownOutcomeEmitted: boolean;
}

export interface RunBoundedSubprocessOptions {
  readonly preflight: ValidatedRunnerPreflight;
  readonly staged: StagedIpcArtifacts;
  readonly input: AppleEventDispatchInput;
  readonly maxStdoutBytes: number;
  readonly maxStderrBytes: number;
  readonly spawnFn: typeof nodeSpawn;
  readonly beforeSpawn: ((input: AppleEventDispatchInput) => void) | undefined;
  readonly durableLock: DurableHostLockHandle | undefined;
  readonly combinedSignal: AbortSignal | undefined;
  readonly emit: RunnerLifecycleEmitter;
  readonly dispatchState: SubprocessDispatchState;
  readonly decodeResponse: (
    outcome: SubprocessRawOutcome,
    resultPath: string,
    heartbeatPath: string,
  ) => Promise<DecodedRunnerResponse>;
}

interface CloseResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

interface OutputCaptureState {
  stdoutBytes: Buffer;
  stderrBytes: Buffer;
  outputLimitError: RunnerSandboxError | undefined;
}

function escapeExtendScriptString(value: string): string {
  return JSON.stringify(value);
}

export function buildOsascriptArgs(appName: string, bootstrapPath: string, timeoutMs: number): string[] {
  const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  const appleScriptLines = [
    `with timeout of ${timeoutSeconds} seconds`,
    `  tell application ${JSON.stringify(appName)}`,
    `    do script POSIX file ${JSON.stringify(bootstrapPath)} language javascript`,
    `  end tell`,
    `end timeout`,
  ];
  return appleScriptLines.flatMap((line) => ['-e', line]);
}

export async function stageRunnerIpcArtifacts(
  preflight: ValidatedRunnerPreflight,
): Promise<StagedIpcArtifacts> {
  const stepSlug = preflight.stepName.replace(/[^a-zA-Z0-9_-]/g, '_');
  const paramsPath = path.join(preflight.safeRunDir, `${stepSlug}-params.json`);
  const resultPath = path.join(preflight.safeRunDir, `${stepSlug}-result.json`);
  const heartbeatPath = path.join(preflight.safeRunDir, `${stepSlug}-heartbeat.json`);
  const bootstrapPath = path.join(preflight.safeRunDir, `${stepSlug}-bootstrap.jsx`);

  // Reserve the result path before dispatch. A pre-existing result must
  // never be accepted as evidence from this invocation.
  await writePrivateFileExclusive(resultPath, '');
  await writePrivateFileExclusive(paramsPath, preflight.serializedParams);
  const bootstrapCode = [
    `var __FW_PARAMS_PATH = ${escapeExtendScriptString(paramsPath)};`,
    `var __FW_RESULT_PATH = ${escapeExtendScriptString(resultPath)};`,
    `var __FW_HEARTBEAT_PATH = ${escapeExtendScriptString(heartbeatPath)};`,
    `var __FW_IMAGES_PATH = ${preflight.verifiedImageJsx ? escapeExtendScriptString(preflight.verifiedImageJsx.canonicalPath) : 'null'};`,
    `var __FW_TOC_PATH = ${preflight.verifiedTocJsx ? escapeExtendScriptString(preflight.verifiedTocJsx.canonicalPath) : 'null'};`,
    ...(preflight.verifiedR14Jsx
      ? [`var __FW_R14_PATH = ${escapeExtendScriptString(preflight.verifiedR14Jsx.canonicalPath)};`]
      : []),
    `$.evalFile(new File(${escapeExtendScriptString(preflight.verifiedJsx.canonicalPath)}));`,
    '',
  ].join('\n');
  await writePrivateFileExclusive(bootstrapPath, bootstrapCode);

  const osascriptArgs = buildOsascriptArgs(preflight.appName, bootstrapPath, preflight.timeoutMs);

  return {
    paramsPath,
    resultPath,
    heartbeatPath,
    bootstrapPath,
    osascriptArgs,
  };
}

function createStreamLimitHandler(
  child: ChildProcess,
  kind: 'stdout' | 'stderr',
  limit: number,
  capture: OutputCaptureState,
) {
  return (chunk: Buffer | string) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const current = kind === 'stdout' ? capture.stdoutBytes : capture.stderrBytes;
    if (current.byteLength + buffer.byteLength > limit) {
      capture.outputLimitError = new RunnerSandboxError(
        'RUNNER_OUTPUT_LIMIT_EXCEEDED',
        `Runner ${kind} exceeded ${limit} bytes.`,
      );
      try { child.kill('SIGKILL'); } catch { /* process close remains authority */ }
      return;
    }
    if (kind === 'stdout') capture.stdoutBytes = Buffer.concat([current, buffer]);
    else capture.stderrBytes = Buffer.concat([current, buffer]);
  };
}

function attachBoundedStreamCapture(
  child: ChildProcess,
  maxStdoutBytes: number,
  maxStderrBytes: number,
  capture: OutputCaptureState,
): void {
  child.stdout?.on('data', createStreamLimitHandler(child, 'stdout', maxStdoutBytes, capture));
  child.stderr?.on('data', createStreamLimitHandler(child, 'stderr', maxStderrBytes, capture));
}

async function raceWithDeadlineAndAbort<T>(
  operation: Promise<T>,
  deadlineAt: number,
  combinedSignal: AbortSignal | undefined,
  abortMessage: string,
  timeoutMessage: string,
  details?: Record<string, unknown>,
): Promise<T> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const remaining = Math.max(1, Math.ceil(deadlineAt - performance.now()));

  const abortRace = new Promise<never>((_, reject) => {
    if (!combinedSignal) return;
    if (combinedSignal.aborted) {
      reject(new RunnerSandboxError('RUNNER_CANCELLED_UNKNOWN_OUTCOME', abortMessage, details));
      return;
    }
    onAbort = (): void => reject(new RunnerSandboxError('RUNNER_CANCELLED_UNKNOWN_OUTCOME', abortMessage, details));
    combinedSignal.addEventListener('abort', onAbort, { once: true });
  });

  const timeoutRace = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(
      () => reject(new RunnerSandboxError('RUNNER_TIMEOUT_UNKNOWN_OUTCOME', timeoutMessage, details)),
      remaining,
    );
  });

  try {
    return await Promise.race([operation, abortRace, timeoutRace]);
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (combinedSignal && onAbort) {
      combinedSignal.removeEventListener('abort', onAbort);
    }
  }
}

function isTimeoutOrCancelSandboxError(error: unknown): boolean {
  return (
    error instanceof RunnerSandboxError &&
    (error.code === 'RUNNER_TIMEOUT_UNKNOWN_OUTCOME' || error.code === 'RUNNER_CANCELLED_UNKNOWN_OUTCOME')
  );
}

async function waitForForcedChildExit(
  child: ChildProcess | undefined,
  closePromise: Promise<CloseResult>,
): Promise<CloseResult | undefined> {
  if (child && child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGKILL'); } catch { /* close event remains authority */ }
  }
  return Promise.race([
    closePromise,
    new Promise<undefined>((resolveClose) => setTimeout(() => resolveClose(undefined), 1000)),
  ]).catch(() => undefined);
}

async function safeEmitLifecycle(
  emit: RunnerLifecycleEmitter,
  state: Parameters<RunnerLifecycleEmitter>[0],
  fields: Parameters<RunnerLifecycleEmitter>[1],
): Promise<void> {
  try { await emit(state, fields); } catch { /* telemetry failure must not block lock preservation */ }
}

async function handleDispatchedSubprocessFailure(params: {
  readonly error: unknown;
  readonly child: ChildProcess | undefined;
  readonly closePromise: Promise<CloseResult>;
  readonly durableLock: DurableHostLockHandle | undefined;
  readonly stepName: string;
  readonly emit: RunnerLifecycleEmitter;
  readonly dispatchState: SubprocessDispatchState;
}): Promise<void> {
  const { error, child, closePromise, durableLock, stepName, emit, dispatchState } = params;
  if (!dispatchState.dispatched && durableLock?.state !== 'dispatched') return;

  const isTimeoutOrAbort = isTimeoutOrCancelSandboxError(error);
  const reason = error instanceof Error ? error.message : String(error);

  if (isTimeoutOrAbort) {
    await safeEmitLifecycle(emit, 'cancellation-requested', { pid: child?.pid, reason });
  }
  const observedExit = await waitForForcedChildExit(child, closePromise);
  if (isTimeoutOrAbort && observedExit !== undefined) {
    await safeEmitLifecycle(emit, 'termination-acknowledged', {
      pid: child?.pid,
      exitCode: observedExit.code,
      exitSignal: observedExit.signal,
    });
  }
  if (durableLock && durableLock.state === 'dispatched') {
    // Never auto-release an ambiguous/dispatched durable host lock.
    await durableLock.transitionState('unknown-outcome', {
      stepName,
      reason,
      terminationAcknowledged: observedExit !== undefined,
    }).catch(() => undefined);
  }
  dispatchState.unknownOutcomeEmitted = true;
  await safeEmitLifecycle(emit, 'unknown-outcome', {
    pid: child?.pid,
    exitCode: observedExit?.code,
    exitSignal: observedExit?.signal,
    reason,
  });
}

function initializeBoundedChildProcess(
  opts: RunBoundedSubprocessOptions,
  capture: OutputCaptureState,
): { child: ChildProcess | undefined; closePromise: Promise<CloseResult> } {
  let child: ChildProcess | undefined;
  const closePromise = new Promise<CloseResult>((resolveClose, rejectClose) => {
    try {
      child = opts.spawnFn(opts.preflight.verifiedExecutable, opts.staged.osascriptArgs, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: buildScrubbedChildEnv(),
      });
    } catch (error) {
      rejectClose(error);
      return;
    }
    attachBoundedStreamCapture(child, opts.maxStdoutBytes, opts.maxStderrBytes, capture);
    child.on('error', rejectClose);
    child.on('close', (code, signal) => resolveClose({ code, signal }));
  });
  return { child, closePromise };
}

export async function runBoundedOsascriptSubprocess(
  opts: RunBoundedSubprocessOptions,
): Promise<AppleEventDispatchOutput> {
  const capture: OutputCaptureState = { stdoutBytes: Buffer.alloc(0), stderrBytes: Buffer.alloc(0), outputLimitError: undefined };
  const startMs = performance.now();
  const deadlineAt = startMs + opts.preflight.timeoutMs;
  opts.beforeSpawn?.(opts.input);
  const { child, closePromise } = initializeBoundedChildProcess(opts, capture);

  try {
    if (!child) throw new RunnerSandboxError('RUNNER_PROCESS_FAILED', 'Runner child process failed to initialize.');
    const spawned = new Promise<void>((resolveSpawn, rejectSpawn) => {
      child.once('spawn', resolveSpawn);
      child.once('error', rejectSpawn);
    });
    const ipcDetails = {
      stepName: opts.preflight.stepName,
      paramsPath: opts.staged.paramsPath,
      resultPath: opts.staged.resultPath,
      heartbeatPath: opts.staged.heartbeatPath,
    };
    await raceWithDeadlineAndAbort(spawned, deadlineAt, opts.combinedSignal,
      'Runner cancelled during startup; outcome unknown.', 'Runner startup deadline elapsed; outcome unknown.', ipcDetails);
    opts.dispatchState.dispatched = true;
    await opts.emit('dispatched', { pid: child.pid });

    const close = await raceWithDeadlineAndAbort(closePromise, deadlineAt, opts.combinedSignal,
      'Runner cancelled after dispatch; outcome unknown.', `Runner timed out after ${opts.preflight.timeoutMs}ms; outcome unknown.`, ipcDetails);
    const durationMs = Math.max(0, Math.round((performance.now() - startMs) * 1000) / 1000);
    const decoded = await opts.decodeResponse(
      { pid: child.pid, exitCode: close.code, exitSignal: close.signal, stdoutBytes: capture.stdoutBytes,
        stderrBytes: capture.stderrBytes, outputLimitError: capture.outputLimitError, durationMs },
      opts.staged.resultPath,
      opts.staged.heartbeatPath,
    );
    await opts.emit('response-received', { pid: child.pid, exitCode: close.code });
    if (opts.durableLock && opts.durableLock.state === 'dispatched') {
      await opts.durableLock.transitionState('response-received', { stepName: opts.preflight.stepName, durationMs });
    }
    return { ...decoded, durationMs, paramsPath: opts.staged.paramsPath, resultPath: opts.staged.resultPath,
      bootstrapPath: opts.staged.bootstrapPath, heartbeatPath: opts.staged.heartbeatPath };
  } catch (error) {
    await handleDispatchedSubprocessFailure({
      error, child, closePromise, durableLock: opts.durableLock,
      stepName: opts.preflight.stepName, emit: opts.emit, dispatchState: opts.dispatchState,
    });
    throw error;
  }
}
