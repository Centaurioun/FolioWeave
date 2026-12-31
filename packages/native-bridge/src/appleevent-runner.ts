import { spawn as nodeSpawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_RECOVERY_OPERATIONS,
  assertActiveDurableLock,
  DEFAULT_RUNNER_LOCK_STALE_TIMEOUT_MS,
  resolveExpectedRunnerLockPath,
  verifyStoppedRecoveryLockOnDisk,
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

function createOsascriptAppleEventRunnerInternal(options: InternalOsascriptRunnerOptions): AppleEventScriptRunner {
  const rawAppName = options.appName ?? DEFAULT_INDESIGN_APP_NAME;
  const rawHostRuntimeJsxPath = options.hostRuntimeJsxPath ?? DEFAULT_HOST_RUNTIME_JSX_PATH;
  const rawExecutablePath = options.executablePath ?? DEFAULT_OSASCRIPT_PATH;
  const rawAllowedBinaries = options.allowedBinaries ?? DEFAULT_ALLOWED_RUNNER_BINARIES;
  const rawAllowedScriptRoot = options.allowedScriptRoot;
  const maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES;
  const maxStderrBytes = options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;
  const spawnFn = options.spawn ?? nodeSpawn;
  const queue = options.queue ?? defaultHostQueue;
  const expectedLockFilePath = options.expectedLockFilePath ?? COORDINATED_HOST_LOCK_PATH;
  const staleTimeoutMs = options.staleTimeoutMs ?? DEFAULT_RUNNER_LOCK_STALE_TIMEOUT_MS;

  return async (input: AppleEventDispatchInput): Promise<AppleEventDispatchOutput> => {
    return queue.enqueue(async () => {
      const emit: RunnerLifecycleEmitter = async (state, fields = {}) => {
        await options.onLifecycle?.({
          state,
          stepName: typeof input?.stepName === 'string' ? input.stepName : 'unknown',
          occurredAt: new Date().toISOString(),
          ...fields,
        });
      };

      const signals = [options.signal, input?.signal].filter((s): s is AbortSignal => s !== undefined);
      const combinedSignal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
      if (combinedSignal?.aborted) {
        await emit('refused', { reason: 'aborted-pre-dispatch' });
        throw new RunnerSandboxError('RUNNER_ABORTED_PRE_DISPATCH', 'Runner request aborted before dispatch.');
      }

      const dispatchState: SubprocessDispatchState = {
        dispatched: false,
        unknownOutcomeEmitted: false,
      };

      try {
        const durableLock = options.durableLock;
        const recoveryBinding = options.recoveryBinding;
        if (recoveryBinding) {
          const operation = typeof input?.params?.operation === 'string' ? input.params.operation : '';
          if (!ALLOWED_RECOVERY_OPERATIONS.has(operation)) {
            throw new HostLockStateError(
              `RECOVERY_OPERATION_FORBIDDEN: operation "${operation || 'unknown'}" is not permitted on a recovery runner.`,
            );
          }
          await verifyStoppedRecoveryLockOnDisk(recoveryBinding);
        } else {
          assertActiveDurableLock(durableLock, expectedLockFilePath, staleTimeoutMs);
          await durableLock.verifyOnDiskOwnership();
        }

        const skipDefaultBinaryDiskCheck =
          options.executablePath === undefined && options.spawn !== undefined && process.platform !== 'darwin';

        const preflight = await validateRunnerPreflight(
          {
            rawAppName,
            rawHostRuntimeJsxPath,
            rawExecutablePath,
            rawAllowedBinaries,
            rawAllowedScriptRoot,
            maxStdoutBytes,
            maxStderrBytes,
            skipDefaultBinaryDiskCheck,
            durableLock,
          },
          input,
          combinedSignal,
        );

        if (durableLock) {
          assertActiveDurableLock(durableLock, expectedLockFilePath, staleTimeoutMs);
        }

        await emit('preflight-validated');

        const staged = await stageRunnerIpcArtifacts(preflight);

        let transitionedToDispatched = false;
        if (durableLock) {
          assertActiveDurableLock(durableLock, expectedLockFilePath, staleTimeoutMs);
          if (durableLock.state === 'reserved' || durableLock.state === 'response-received') {
            await durableLock.transitionState('dispatched', { stepName: preflight.stepName, appName: preflight.appName });
            transitionedToDispatched = true;
          } else {
            await durableLock.verifyOnDiskOwnership();
          }
          await emit('locked');
        } else if (recoveryBinding) {
          await verifyStoppedRecoveryLockOnDisk(recoveryBinding);
        }

        return await runBoundedOsascriptSubprocess({
          preflight,
          staged,
          input,
          maxStdoutBytes,
          maxStderrBytes,
          spawnFn,
          beforeSpawn: options.beforeSpawn,
          durableLock,
          transitionedToDispatched,
          combinedSignal,
          emit,
          dispatchState,
          decodeResponse: decodeRunnerIpcResponse,
        });
      } catch (outerError) {
        if (
          !dispatchState.dispatched &&
          !dispatchState.unknownOutcomeEmitted &&
          (!(outerError instanceof RunnerSandboxError) || outerError.code === 'RUNNER_INVALID_INPUT' ||
            outerError.code === 'RUNNER_INVALID_PATH' || outerError.code === 'RUNNER_INVALID_BINARY' ||
            outerError.code === 'RUNNER_INVALID_TIMEOUT')
        ) {
          await emit('refused', {
            reason: outerError instanceof Error ? outerError.message : String(outerError),
          }).catch(() => undefined);
        }
        throw outerError;
      }
    });
  };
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
