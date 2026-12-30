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

export function escapeExtendScriptString(value: string): string {
  return JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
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

function attachBoundedStreamCapture(
  child: ChildProcess,
  maxStdoutBytes: number,
  maxStderrBytes: number,
  capture: OutputCaptureState,
): void {
  child.stdout?.on('data', (chunk: Buffer | string) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (capture.stdoutBytes.byteLength + buffer.byteLength > maxStdoutBytes) {
      capture.outputLimitError = new RunnerSandboxError(
        'RUNNER_OUTPUT_LIMIT_EXCEEDED',
        `Runner stdout exceeded ${maxStdoutBytes} bytes.`,
      );
      try { child.kill('SIGKILL'); } catch { /* process close remains authority */ }
      return;
    }
    capture.stdoutBytes = Buffer.concat([capture.stdoutBytes, buffer]);
  });
  child.stderr?.on('data', (chunk: Buffer | string) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (capture.stderrBytes.byteLength + buffer.byteLength > maxStderrBytes) {
      capture.outputLimitError = new RunnerSandboxError(
        'RUNNER_OUTPUT_LIMIT_EXCEEDED',
        `Runner stderr exceeded ${maxStderrBytes} bytes.`,
      );
      try { child.kill('SIGKILL'); } catch { /* process close remains authority */ }
      return;
    }
    capture.stderrBytes = Buffer.concat([capture.stderrBytes, buffer]);
  });
}

async function raceWithDeadlineAndAbort<T>(
  operation: Promise<T>,
  deadlineAt: number,
  combinedSignal: AbortSignal | undefined,
  abortMessage: string,
  timeoutMessage: string,
): Promise<T> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const remaining = Math.max(1, Math.ceil(deadlineAt - performance.now()));

  const abortRace = new Promise<never>((_, reject) => {
    if (!combinedSignal) return;
    if (combinedSignal.aborted) {
      reject(new RunnerSandboxError('RUNNER_CANCELLED_UNKNOWN_OUTCOME', abortMessage));
      return;
    }
    onAbort = (): void => reject(new RunnerSandboxError('RUNNER_CANCELLED_UNKNOWN_OUTCOME', abortMessage));
    combinedSignal.addEventListener('abort', onAbort, { once: true });
  });

  const timeoutRace = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(
      () => reject(new RunnerSandboxError('RUNNER_TIMEOUT_UNKNOWN_OUTCOME', timeoutMessage)),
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
  if (!dispatchState.dispatched && durableLock?.state !== 'dispatched') {
    return;
  }

  const isTimeoutOrAbort =
    error instanceof RunnerSandboxError &&
    (error.code === 'RUNNER_TIMEOUT_UNKNOWN_OUTCOME' || error.code === 'RUNNER_CANCELLED_UNKNOWN_OUTCOME');
  const reason = error instanceof Error ? error.message : String(error);

  if (isTimeoutOrAbort) {
    try {
      await emit('cancellation-requested', { pid: child?.pid, reason });
    } catch {
      /* telemetry failure must not skip kill/lock preservation */
    }
  }
  if (child && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* close event remains authority */
    }
  }
  const observedExit = await Promise.race([
    closePromise,
    new Promise<undefined>((resolveClose) => setTimeout(() => resolveClose(undefined), 1000)),
  ]).catch(() => undefined);

  if (isTimeoutOrAbort && observedExit !== undefined) {
    try {
      await emit('termination-acknowledged', {
        pid: child?.pid,
        exitCode: observedExit.code,
        exitSignal: observedExit.signal,
      });
    } catch {
      /* preserve lock */
    }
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
  try {
    await emit('unknown-outcome', {
      pid: child?.pid,
      exitCode: observedExit?.code,
      exitSignal: observedExit?.signal,
      reason,
    });
  } catch {
    /* preserve lock and rethrow */
  }
}

export async function runBoundedOsascriptSubprocess(
  opts: RunBoundedSubprocessOptions,
): Promise<AppleEventDispatchOutput> {
  const {
    preflight,
    staged,
    input,
    maxStdoutBytes,
    maxStderrBytes,
    spawnFn,
    beforeSpawn,
    durableLock,
    combinedSignal,
    emit,
    dispatchState,
    decodeResponse,
  } = opts;

  let child: ChildProcess | undefined;
  const capture: OutputCaptureState = {
    stdoutBytes: Buffer.alloc(0),
    stderrBytes: Buffer.alloc(0),
    outputLimitError: undefined,
  };

  const startMs = performance.now();
  const deadlineAt = startMs + preflight.timeoutMs;

  beforeSpawn?.(input);
  const closePromise = new Promise<CloseResult>((resolveClose, rejectClose) => {
    try {
      child = spawnFn(preflight.verifiedExecutable, staged.osascriptArgs, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: buildScrubbedChildEnv(),
      });
    } catch (error) {
      rejectClose(error);
      return;
    }

    attachBoundedStreamCapture(child, maxStdoutBytes, maxStderrBytes, capture);
    child.on('error', rejectClose);
    child.on('close', (code, signal) => resolveClose({ code, signal }));
  });

  try {
    if (!child) {
      throw new RunnerSandboxError('RUNNER_PROCESS_FAILED', 'Runner child process failed to initialize.');
    }
    const spawned = new Promise<void>((resolveSpawn, rejectSpawn) => {
      child!.once('spawn', resolveSpawn);
      child!.once('error', rejectSpawn);
    });

    await raceWithDeadlineAndAbort(
      spawned,
      deadlineAt,
      combinedSignal,
      'Runner cancelled during startup; outcome unknown.',
      'Runner startup deadline elapsed; outcome unknown.',
    );

    dispatchState.dispatched = true;
    await emit('dispatched', { pid: child.pid });

    const close = await raceWithDeadlineAndAbort(
      closePromise,
      deadlineAt,
      combinedSignal,
      'Runner cancelled after dispatch; outcome unknown.',
      `Runner timed out after ${preflight.timeoutMs}ms; outcome unknown.`,
    );

    const durationMs = Math.max(0, Math.round((performance.now() - startMs) * 1000) / 1000);

    const decoded = await decodeResponse(
      {
        pid: child.pid,
        exitCode: close.code,
        exitSignal: close.signal,
        stdoutBytes: capture.stdoutBytes,
        stderrBytes: capture.stderrBytes,
        outputLimitError: capture.outputLimitError,
        durationMs,
      },
      staged.resultPath,
      staged.heartbeatPath,
    );

    await emit('response-received', { pid: child.pid, exitCode: close.code });
    if (durableLock && durableLock.state === 'dispatched') {
      await durableLock.transitionState('response-received', { stepName: preflight.stepName, durationMs });
    }

    return {
      stdout: decoded.stdout,
      resultJson: decoded.resultJson,
      parsedResult: decoded.parsedResult,
      durationMs,
      paramsPath: staged.paramsPath,
      resultPath: staged.resultPath,
      bootstrapPath: staged.bootstrapPath,
      heartbeatPath: staged.heartbeatPath,
    };
  } catch (error) {
    await handleDispatchedSubprocessFailure({
      error,
      child,
      closePromise,
      durableLock,
      stepName: preflight.stepName,
      emit,
      dispatchState,
    });
    throw error;
  }
}
