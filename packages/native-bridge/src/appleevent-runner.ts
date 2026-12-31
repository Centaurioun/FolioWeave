import { spawn as nodeSpawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertActiveDurableLock,
  DEFAULT_RUNNER_LOCK_STALE_TIMEOUT_MS,
  fenceRunnerLockForDispatch,
  resolveExpectedRunnerLockPath,
  verifyRunnerPreDispatchGate,
} from './appleevent-lock-gate.ts';
import {
  COORDINATED_HOST_LOCK_PATH,
  HostLockStateError,
  type DurableHostLockHandle,
} from './durable-host-lock.ts';
import {
  DEFAULT_ALLOWED_RUNNER_BINARIES,
  DEFAULT_INDESIGN_APP_NAME,
  DEFAULT_MAX_STDERR_BYTES,
  DEFAULT_MAX_STDOUT_BYTES,
  DEFAULT_OSASCRIPT_PATH,
  MAX_APPLEEVENT_TIMEOUT_MS,
  MAX_IPC_RESULT_BYTES,
  MAX_PARAMS_BYTES,
  RunnerSandboxError,
  createSingleFlightQueue,
  type AppleEventDispatchInput,
  type AppleEventDispatchOutput,
  type AppleEventScriptRunner,
  type CreateOsascriptRunnerOptions,
  type CreateRecoveryOsascriptRunnerOptions,
  type FileDigestAndStat,
  type RunnerLifecycleEmitter,
  type RunnerLifecycleEvent,
  type RunnerSandboxErrorCode,
  type SingleFlightQueue,
} from './r04/runner-types.ts';
import {
  validateRunnerPreflight,
  verifyAndHashRegularFile,
  writePrivateFileExclusive,
} from './r04/param-validation.ts';
import {
  runBoundedOsascriptSubprocess,
  stageRunnerIpcArtifacts,
  type SubprocessDispatchState,
} from './r04/subprocess-lifecycle.ts';
import { decodeRunnerIpcResponse } from './r04/response-decoding.ts';
import {
  runGoalATask02NativeExperiment,
  type GoalATask02ExperimentOptions,
  type GoalATask02ExperimentResult,
} from './r04/goal-a-task-02-experiment.ts';

export {
  DEFAULT_ALLOWED_RUNNER_BINARIES,
  DEFAULT_INDESIGN_APP_NAME,
  DEFAULT_MAX_STDERR_BYTES,
  DEFAULT_MAX_STDOUT_BYTES,
  DEFAULT_OSASCRIPT_PATH,
  MAX_APPLEEVENT_TIMEOUT_MS,
  MAX_IPC_RESULT_BYTES,
  MAX_PARAMS_BYTES,
  RunnerSandboxError,
  createSingleFlightQueue,
  verifyAndHashRegularFile,
  writePrivateFileExclusive,
  type AppleEventDispatchInput,
  type AppleEventDispatchOutput,
  type AppleEventScriptRunner,
  type CreateOsascriptRunnerOptions,
  type CreateRecoveryOsascriptRunnerOptions,
  type FileDigestAndStat,
  type GoalATask02ExperimentOptions,
  type GoalATask02ExperimentResult,
  type RunnerLifecycleEvent,
  type RunnerSandboxErrorCode,
  type SingleFlightQueue,
};

const PACKAGE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_WORKSPACE_ROOT = path.basename(PACKAGE_DIR) === 'dist-server'
  ? path.resolve(PACKAGE_DIR, '..')
  : path.resolve(PACKAGE_DIR, '../../..');
export const DEFAULT_HOST_RUNTIME_JSX_PATH = path.join(
  DEFAULT_WORKSPACE_ROOT,
  'tools',
  'native-inspector',
  'extendscript',
  'folioweave-host-runtime.jsx',
);

const defaultHostQueue = createSingleFlightQueue();

interface InternalOsascriptRunnerOptions extends Omit<CreateOsascriptRunnerOptions, 'durableLock'> {
  readonly durableLock?: DurableHostLockHandle;
  readonly recoveryBinding?: CreateRecoveryOsascriptRunnerOptions['recoveryBinding'];
}

export function createOsascriptAppleEventRunner(options: CreateOsascriptRunnerOptions): AppleEventScriptRunner {
  const expectedLockFilePath = resolveExpectedRunnerLockPath(options?.expectedLockFilePath);
  const staleTimeoutMs = options?.staleTimeoutMs ?? DEFAULT_RUNNER_LOCK_STALE_TIMEOUT_MS;
  assertActiveDurableLock(options?.durableLock, expectedLockFilePath, staleTimeoutMs);
  return createOsascriptAppleEventRunnerInternal({
    ...options,
    expectedLockFilePath,
    staleTimeoutMs,
  });
}

/**
 * Operator recovery runner bound to an existing stopped-owner host lock at
 * COORDINATED_HOST_LOCK_PATH. Refuses dispatch if the lock is missing, live,
 * or mismatched, and permits only recovery inspection/close operations.
 */
export function createRecoveryOsascriptAppleEventRunner(
  options: CreateRecoveryOsascriptRunnerOptions,
): AppleEventScriptRunner {
  if (
    !options?.recoveryBinding ||
    options.recoveryBinding.lockPath !== COORDINATED_HOST_LOCK_PATH ||
    !options.recoveryBinding.jobId ||
    !options.recoveryBinding.hostLockId
  ) {
    throw new HostLockStateError('INVALID_RECOVERY_BINDING: recovery runner requires a valid COORDINATED_HOST_LOCK_PATH binding.');
  }
  return createOsascriptAppleEventRunnerInternal({
    appName: options.appName,
    hostRuntimeJsxPath: options.hostRuntimeJsxPath,
    queue: options.queue,
    executablePath: options.executablePath,
    allowedBinaries: options.allowedBinaries,
    allowedScriptRoot: options.allowedScriptRoot,
    spawn: options.spawn,
    onLifecycle: options.onLifecycle,
    signal: options.signal,
    maxStdoutBytes: options.maxStdoutBytes,
    maxStderrBytes: options.maxStderrBytes,
    recoveryBinding: options.recoveryBinding,
  });
}

const REFUSABLE_RUNNER_ERROR_CODES = new Set<RunnerSandboxErrorCode>([
  'RUNNER_INVALID_INPUT',
  'RUNNER_INVALID_PATH',
  'RUNNER_INVALID_BINARY',
  'RUNNER_INVALID_TIMEOUT',
]);

function shouldEmitRefusedLifecycle(dispatchState: SubprocessDispatchState, outerError: unknown): boolean {
  if (dispatchState.dispatched || dispatchState.unknownOutcomeEmitted) return false;
  return !(outerError instanceof RunnerSandboxError) || REFUSABLE_RUNNER_ERROR_CODES.has(outerError.code);
}

async function emitRefusedIfPreDispatch(
  dispatchState: SubprocessDispatchState,
  outerError: unknown,
  emit: RunnerLifecycleEmitter,
): Promise<void> {
  if (!shouldEmitRefusedLifecycle(dispatchState, outerError)) return;
  const reason = outerError instanceof Error ? outerError.message : String(outerError);
  await emit('refused', { reason }).catch(() => undefined);
}

function reassertActiveDurableLockIfPresent(
  durableLock: DurableHostLockHandle | undefined,
  expectedLockFilePath: string,
  staleTimeoutMs: number,
): void {
  if (durableLock) {
    assertActiveDurableLock(durableLock, expectedLockFilePath, staleTimeoutMs);
  }
}

interface ResolvedInternalRunnerConfig {
  readonly rawAppName: string;
  readonly rawHostRuntimeJsxPath: string;
  readonly rawExecutablePath: string;
  readonly rawAllowedBinaries: readonly string[];
  readonly rawAllowedScriptRoot?: string;
  readonly maxStdoutBytes: number;
  readonly maxStderrBytes: number;
  readonly spawnFn: NonNullable<CreateOsascriptRunnerOptions['spawn']>;
  readonly queue: SingleFlightQueue;
  readonly expectedLockFilePath: string;
  readonly staleTimeoutMs: number;
  readonly skipDefaultBinaryDiskCheck: boolean;
  readonly options: InternalOsascriptRunnerOptions;
}

function resolveRunnerPreflightDefaults(options: InternalOsascriptRunnerOptions) {
  return {
    rawAppName: options.appName ?? DEFAULT_INDESIGN_APP_NAME,
    rawHostRuntimeJsxPath: options.hostRuntimeJsxPath ?? DEFAULT_HOST_RUNTIME_JSX_PATH,
    rawExecutablePath: options.executablePath ?? DEFAULT_OSASCRIPT_PATH,
    rawAllowedBinaries: options.allowedBinaries ?? DEFAULT_ALLOWED_RUNNER_BINARIES,
    rawAllowedScriptRoot: options.allowedScriptRoot,
    maxStdoutBytes: options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES,
    maxStderrBytes: options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES,
  };
}

function resolveInternalRunnerConfig(options: InternalOsascriptRunnerOptions): ResolvedInternalRunnerConfig {
  const skipDefaultBinaryDiskCheck =
    options.executablePath === undefined && options.spawn !== undefined && process.platform !== 'darwin';
  return {
    ...resolveRunnerPreflightDefaults(options),
    spawnFn: options.spawn ?? nodeSpawn,
    queue: options.queue ?? defaultHostQueue,
    expectedLockFilePath: options.expectedLockFilePath ?? COORDINATED_HOST_LOCK_PATH,
    staleTimeoutMs: options.staleTimeoutMs ?? DEFAULT_RUNNER_LOCK_STALE_TIMEOUT_MS,
    skipDefaultBinaryDiskCheck,
    options,
  };
}

function combineAbortSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
}

function createLifecycleEmitter(
  options: InternalOsascriptRunnerOptions,
  input: AppleEventDispatchInput,
): RunnerLifecycleEmitter {
  return async (state, fields = {}) => {
    await options.onLifecycle?.({
      state,
      stepName: typeof input?.stepName === 'string' ? input.stepName : 'unknown',
      occurredAt: new Date().toISOString(),
      ...fields,
    });
  };
}

async function runLockedDispatchSteps(
  config: ResolvedInternalRunnerConfig,
  input: AppleEventDispatchInput,
  combinedSignal: AbortSignal | undefined,
  emit: RunnerLifecycleEmitter,
  dispatchState: SubprocessDispatchState,
): Promise<AppleEventDispatchOutput> {
  const { options, expectedLockFilePath, staleTimeoutMs } = config;
  const { durableLock, recoveryBinding } = options;

  await verifyRunnerPreDispatchGate({
    durableLock,
    recoveryBinding,
    expectedLockFilePath,
    staleTimeoutMs,
    operation: input?.params?.operation,
  });

  const preflight = await validateRunnerPreflight(
    {
      rawAppName: config.rawAppName,
      rawHostRuntimeJsxPath: config.rawHostRuntimeJsxPath,
      rawExecutablePath: config.rawExecutablePath,
      rawAllowedBinaries: config.rawAllowedBinaries,
      rawAllowedScriptRoot: config.rawAllowedScriptRoot,
      maxStdoutBytes: config.maxStdoutBytes,
      maxStderrBytes: config.maxStderrBytes,
      skipDefaultBinaryDiskCheck: config.skipDefaultBinaryDiskCheck,
      durableLock,
    },
    input,
    combinedSignal,
  );

  reassertActiveDurableLockIfPresent(durableLock, expectedLockFilePath, staleTimeoutMs);
  await emit('preflight-validated');

  const staged = await stageRunnerIpcArtifacts(preflight);
  const transitionedToDispatched = await fenceRunnerLockForDispatch({
    durableLock,
    recoveryBinding,
    expectedLockFilePath,
    staleTimeoutMs,
    stepName: preflight.stepName,
    appName: preflight.appName,
    emitLocked: () => emit('locked'),
  });

  return runBoundedOsascriptSubprocess({
    preflight,
    staged,
    input,
    maxStdoutBytes: config.maxStdoutBytes,
    maxStderrBytes: config.maxStderrBytes,
    spawnFn: config.spawnFn,
    beforeSpawn: options.beforeSpawn,
    durableLock,
    transitionedToDispatched,
    combinedSignal,
    emit,
    dispatchState,
    decodeResponse: decodeRunnerIpcResponse,
  });
}

async function executeQueuedOsascriptDispatch(
  config: ResolvedInternalRunnerConfig,
  input: AppleEventDispatchInput,
): Promise<AppleEventDispatchOutput> {
  const emit = createLifecycleEmitter(config.options, input);
  const combinedSignal = combineAbortSignals(config.options.signal, input?.signal);
  if (combinedSignal?.aborted) {
    await emit('refused', { reason: 'aborted-pre-dispatch' });
    throw new RunnerSandboxError('RUNNER_ABORTED_PRE_DISPATCH', 'Runner request aborted before dispatch.');
  }

  const dispatchState: SubprocessDispatchState = {
    dispatched: false,
    unknownOutcomeEmitted: false,
  };

  try {
    return await runLockedDispatchSteps(config, input, combinedSignal, emit, dispatchState);
  } catch (outerError) {
    await emitRefusedIfPreDispatch(dispatchState, outerError, emit);
    throw outerError;
  }
}

function createOsascriptAppleEventRunnerInternal(options: InternalOsascriptRunnerOptions): AppleEventScriptRunner {
  const config = resolveInternalRunnerConfig(options);
  return async (input: AppleEventDispatchInput): Promise<AppleEventDispatchOutput> =>
    config.queue.enqueue(() => executeQueuedOsascriptDispatch(config, input));
}

export async function executeGoalATask02NativeExperiment(
  options?: GoalATask02ExperimentOptions,
): Promise<GoalATask02ExperimentResult> {
  return runGoalATask02NativeExperiment(options, {
    defaultWorkspaceRoot: DEFAULT_WORKSPACE_ROOT,
    defaultHostRuntimeJsxPath: DEFAULT_HOST_RUNTIME_JSX_PATH,
    createDefaultRunner: createOsascriptAppleEventRunner,
  });
}
