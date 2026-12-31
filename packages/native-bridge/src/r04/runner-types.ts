import type { spawn as nodeSpawn } from 'node:child_process';
import type { DurableHostLockHandle } from '../durable-host-lock.ts';
import { resolveDefaultInDesignAppName } from '../indesign-discovery.ts';

export { resolveDefaultInDesignAppName };
export const DEFAULT_INDESIGN_APP_NAME = resolveDefaultInDesignAppName();
export const DEFAULT_OSASCRIPT_PATH = '/usr/bin/osascript';
export const DEFAULT_ALLOWED_RUNNER_BINARIES = Object.freeze([DEFAULT_OSASCRIPT_PATH] as const);
export const MAX_APPLEEVENT_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_STDOUT_BYTES = 256 * 1024;
export const DEFAULT_MAX_STDERR_BYTES = 64 * 1024;
export const MAX_IPC_RESULT_BYTES = 512 * 1024;
export const MAX_PARAMS_BYTES = 512 * 1024;

export type RunnerSandboxErrorCode =
  | 'RUNNER_INVALID_INPUT'
  | 'RUNNER_INVALID_PATH'
  | 'RUNNER_INVALID_BINARY'
  | 'RUNNER_INVALID_TIMEOUT'
  | 'RUNNER_ABORTED_PRE_DISPATCH'
  | 'RUNNER_TIMEOUT_UNKNOWN_OUTCOME'
  | 'RUNNER_CANCELLED_UNKNOWN_OUTCOME'
  | 'RUNNER_OUTPUT_LIMIT_EXCEEDED'
  | 'RUNNER_PROCESS_FAILED';

export class RunnerSandboxError extends Error {
  readonly code: RunnerSandboxErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: RunnerSandboxErrorCode, message: string, details?: Record<string, unknown>) {
    super(`${code}: ${message}`);
    this.name = 'RunnerSandboxError';
    this.code = code;
    this.details = details;
  }
}

export interface FileDigestAndStat {
  readonly canonicalPath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly device: number;
  readonly inode: number;
  readonly links: number;
}

export interface AppleEventDispatchInput {
  readonly runDir: string;
  readonly stepName: string;
  readonly params: Record<string, unknown>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface AppleEventDispatchOutput {
  readonly stdout: string;
  readonly resultJson: string;
  readonly parsedResult: Record<string, any>;
  readonly durationMs: number;
  readonly paramsPath: string;
  readonly resultPath: string;
  readonly bootstrapPath: string;
  readonly heartbeatPath: string;
}

export type AppleEventScriptRunner = (input: AppleEventDispatchInput) => Promise<AppleEventDispatchOutput>;

export interface RunnerLifecycleEvent {
  readonly state:
    | 'preflight-validated'
    | 'locked'
    | 'dispatched'
    | 'cancellation-requested'
    | 'termination-acknowledged'
    | 'response-received'
    | 'unknown-outcome'
    | 'refused';
  readonly stepName: string;
  readonly occurredAt: string;
  readonly pid?: number;
  readonly exitCode?: number | null;
  readonly exitSignal?: NodeJS.Signals | null;
  readonly reason?: string;
}

export interface CreateOsascriptRunnerOptions {
  /** Synchronous trusted gate immediately before spawning the host command. */
  readonly beforeSpawn?: (input: AppleEventDispatchInput) => void;
  readonly appName?: string;
  readonly hostRuntimeJsxPath?: string;
  readonly queue?: SingleFlightQueue;
  readonly executablePath?: string;
  readonly allowedBinaries?: readonly string[];
  readonly allowedScriptRoot?: string;
  readonly spawn?: typeof nodeSpawn;
  readonly durableLock: DurableHostLockHandle;
  /** Expected lock file path for durableLock; defaults to COORDINATED_HOST_LOCK_PATH. Custom paths are permitted only under NODE_TEST_CONTEXT. */
  readonly expectedLockFilePath?: string;
  /** Maximum permitted heartbeat age for durableLock before refusing dispatch (default: 60_000 ms). */
  readonly staleTimeoutMs?: number;
  readonly onLifecycle?: (event: RunnerLifecycleEvent) => void | Promise<void>;
  readonly signal?: AbortSignal;
  readonly maxStdoutBytes?: number;
  readonly maxStderrBytes?: number;
}

export interface CreateRecoveryOsascriptRunnerOptions
  extends Omit<CreateOsascriptRunnerOptions, 'durableLock' | 'expectedLockFilePath' | 'staleTimeoutMs'> {
  readonly recoveryBinding: {
    readonly jobId: string;
    readonly hostLockId: string;
    readonly lockPath: string;
  };
}

export interface SingleFlightQueue {
  enqueue<T>(task: () => Promise<T>): Promise<T>;
  readonly pendingCount: number;
}

export type RunnerLifecycleEmitter = (
  state: RunnerLifecycleEvent['state'],
  fields?: Partial<Omit<RunnerLifecycleEvent, 'state' | 'stepName' | 'occurredAt'>>,
) => Promise<void>;

export interface SubprocessRawOutcome {
  readonly pid: number | undefined;
  readonly exitCode: number | null;
  readonly exitSignal: NodeJS.Signals | null;
  readonly stdoutBytes: Buffer;
  readonly stderrBytes: Buffer;
  readonly outputLimitError: RunnerSandboxError | undefined;
  readonly durationMs: number;
}

export interface DecodedRunnerResponse {
  readonly stdout: string;
  readonly resultJson: string;
  readonly parsedResult: Record<string, any>;
}

export function createSingleFlightQueue(): SingleFlightQueue {
  let chain: Promise<unknown> = Promise.resolve();
  let pending = 0;
  return {
    enqueue<T>(task: () => Promise<T>): Promise<T> {
      pending += 1;
      const next = chain.then(task, task).finally(() => {
        pending -= 1;
      });
      chain = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    get pendingCount(): number {
      return pending;
    },
  };
}
