import { validateModalObservation } from './modal-observation.ts';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, chmod, lstat, mkdir, open, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { types as nodeTypes } from 'node:util';
import { SCHEMA_VERSION, type VersionedIssuePlan } from '../../contracts/src/index.ts';
import {
  A4NativeInspectionRequestSchema,
  safeParseA4NativeInspectionResponse,
  safeParseNativeInspectionExtension,
  type NativeInspectionExtension,
} from '../../renderer-contracts/src/native-inspection.ts';
import { normalizeNativeInspectorReport } from '../../renderer-contracts/src/native-inspector-report-normalizer.ts';
import {
  COORDINATED_HOST_LOCK_PATH,
  DurableHostLockHandle,
  HostLockStateError,
  normalizeLockPathForComparison,
  probeProcessState,
  withDurableHostLock,
  type HostLockPayload,
} from './durable-host-lock.ts';
import { buildScrubbedChildEnv } from './child-env.ts';
import { resolveNativeTarget, type TrustedTargetEvidence } from './target-resolver.ts';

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
export const DEFAULT_INDESIGN_APP_NAME = 'Adobe InDesign 2026';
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
  /** Required live durable host lock handle bound to the canonical lock domain. */
  readonly durableLock: DurableHostLockHandle;
  /** Expected canonical lock file path (defaults to COORDINATED_HOST_LOCK_PATH; custom path permitted only under NODE_TEST_CONTEXT). */
  readonly expectedLockFilePath?: string;
  /** Maximum heartbeat age in milliseconds before the lock handle is treated as expired (defaults to 60_000). */
  readonly staleTimeoutMs?: number;
  /** Synchronous trusted gate immediately before spawning the host command. */
  readonly beforeSpawn?: (input: AppleEventDispatchInput) => void;
  readonly appName?: string;
  readonly hostRuntimeJsxPath?: string;
  readonly queue?: SingleFlightQueue;
  readonly executablePath?: string;
  readonly allowedBinaries?: readonly string[];
  readonly allowedScriptRoot?: string;
  readonly spawn?: typeof nodeSpawn;
  readonly onLifecycle?: (event: RunnerLifecycleEvent) => void | Promise<void>;
  readonly signal?: AbortSignal;
  readonly maxStdoutBytes?: number;
  readonly maxStderrBytes?: number;
}

export interface CreateRecoveryOsascriptRunnerOptions {
  readonly recoveryBinding: {
    readonly jobId: string;
    readonly hostLockId: string;
    readonly lockPath: typeof COORDINATED_HOST_LOCK_PATH;
  };
  readonly appName?: string;
  readonly hostRuntimeJsxPath?: string;
  readonly queue?: SingleFlightQueue;
  readonly executablePath?: string;
  readonly allowedBinaries?: readonly string[];
  readonly allowedScriptRoot?: string;
  readonly spawn?: typeof nodeSpawn;
  readonly onLifecycle?: (event: RunnerLifecycleEvent) => void | Promise<void>;
  readonly signal?: AbortSignal;
  readonly maxStdoutBytes?: number;
  readonly maxStderrBytes?: number;
}

export interface SingleFlightQueue {
  enqueue<T>(task: () => Promise<T>): Promise<T>;
  readonly pendingCount: number;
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

const defaultHostQueue = createSingleFlightQueue();

function hasControlOrNul(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function hasTraversalSegment(rawPath: string): boolean {
  return rawPath.split(/[\\/]/).includes('..');
}

function assertSafeIdentifierString(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength || hasControlOrNul(value)) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', `${label} must be a non-empty printable string (max ${maxLength} chars).`);
  }
  return value;
}

function assertSafeAbsolutePathString(rawPath: unknown, label: string, code: 'RUNNER_INVALID_PATH' | 'RUNNER_INVALID_BINARY' = 'RUNNER_INVALID_PATH'): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 2048 || hasControlOrNul(rawPath)) {
    throw new RunnerSandboxError(code, `${label} must be a non-empty printable path (max 2048 chars).`);
  }
  if (!path.isAbsolute(rawPath)) {
    throw new RunnerSandboxError(code, `${label} must be an absolute path: ${rawPath}`);
  }
  if (hasTraversalSegment(rawPath)) {
    throw new RunnerSandboxError(code, `${label} must not contain traversal segments ('..'): ${rawPath}`);
  }
  return path.resolve(rawPath);
}

function sanitizeDiagnosticSnippet(text: string, maxChars = 512): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim().slice(0, maxChars);
}

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function validateParamsValue(value: unknown, depth: number, seen: Set<object>): void {
  if (depth > 32) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'Dispatch params exceed maximum nesting depth.');
  }
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'Dispatch params must not contain non-finite numbers.');
    }
    return;
  }
  if (typeof value === 'string') {
    if (value.includes('\u0000')) {
      throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'Dispatch params must not contain NUL bytes.');
    }
    return;
  }
  if (typeof value !== 'object') {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', `Dispatch params contain unsupported value type: ${typeof value}`);
  }
  if (nodeTypes.isProxy(value) || seen.has(value)) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'Dispatch params must be acyclic non-proxy JSON values.');
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      validateParamsValue(item, depth + 1, seen);
    }
    seen.delete(value);
    return;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'Dispatch params must use plain objects.');
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key) || key.includes('\u0000')) {
      throw new RunnerSandboxError('RUNNER_INVALID_INPUT', `Dispatch params contain disallowed key: ${key}`);
    }
    validateParamsValue((value as Record<string, unknown>)[key], depth + 1, seen);
  }
  seen.delete(value);
}

function validateAndSerializeParams(params: unknown): string {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'Dispatch params must be a plain object.');
  }
  validateParamsValue(params, 0, new Set());
  const serialized = `${JSON.stringify(params, null, 2)}\n`;
  if (Buffer.byteLength(serialized, 'utf8') > MAX_PARAMS_BYTES) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', `Dispatch params exceed ${MAX_PARAMS_BYTES} bytes.`);
  }
  return serialized;
}

async function assertNoSymlinkAncestors(
  absolutePath: string,
  leafMustBeDirectory: boolean,
  code: 'RUNNER_INVALID_PATH' | 'RUNNER_INVALID_BINARY',
): Promise<string> {
  const root = path.parse(absolutePath).root;
  const parts = absolutePath.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  for (let i = 0; i < parts.length; i += 1) {
    current = path.resolve(current, parts[i]!);
    let st;
    try {
      st = await lstat(current);
    } catch (error) {
      throw new RunnerSandboxError(code, `Path component unavailable at ${current}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const isLast = i === parts.length - 1;
    if (st.isSymbolicLink() || ((!isLast || leafMustBeDirectory) && !st.isDirectory())) {
      throw new RunnerSandboxError(code, `Unsafe path component (symlink or non-directory) at ${current}`);
    }
  }
  const canonicalPath = await realpath(absolutePath);
  if (canonicalPath !== absolutePath) {
    throw new RunnerSandboxError(code, `Path alias mismatch: ${absolutePath} !== ${canonicalPath}`);
  }
  return canonicalPath;
}

async function verifyExecutableBinary(
  rawBinaryPath: string,
  rawAllowedBinaries: readonly string[],
  skipDiskCheck: boolean,
): Promise<string> {
  if (!Array.isArray(rawAllowedBinaries) || rawAllowedBinaries.length === 0) {
    throw new RunnerSandboxError('RUNNER_INVALID_BINARY', 'Runner binary allowlist must be non-empty.');
  }
  const normalizedAllowlist = rawAllowedBinaries.map((entry, idx) =>
    assertSafeAbsolutePathString(entry, `allowedBinaries[${idx}]`, 'RUNNER_INVALID_BINARY'),
  );
  const resolvedBinary = assertSafeAbsolutePathString(rawBinaryPath, 'executablePath', 'RUNNER_INVALID_BINARY');
  if (!normalizedAllowlist.includes(resolvedBinary)) {
    throw new RunnerSandboxError('RUNNER_INVALID_BINARY', `Disallowed runner binary: ${resolvedBinary}`);
  }
  if (skipDiskCheck) {
    return resolvedBinary;
  }
  const canonical = await assertNoSymlinkAncestors(resolvedBinary, false, 'RUNNER_INVALID_BINARY');
  const st = await lstat(canonical);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new RunnerSandboxError('RUNNER_INVALID_BINARY', `Runner binary is not a regular file: ${canonical}`);
  }
  try {
    await access(canonical, fsConstants.X_OK);
  } catch {
    throw new RunnerSandboxError('RUNNER_INVALID_BINARY', `Runner binary is not executable: ${canonical}`);
  }
  return canonical;
}

async function verifySafeRunDirectory(rawRunDir: string): Promise<string> {
  const resolved = assertSafeAbsolutePathString(rawRunDir, 'runDir', 'RUNNER_INVALID_PATH');
  const canonical = await assertNoSymlinkAncestors(resolved, true, 'RUNNER_INVALID_PATH');
  const st = await lstat(canonical);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new RunnerSandboxError('RUNNER_INVALID_PATH', `runDir must be a non-symlink directory: ${canonical}`);
  }
  const currentUid = process.getuid?.();
  if (currentUid !== undefined && st.uid !== currentUid) {
    throw new RunnerSandboxError('RUNNER_INVALID_PATH', `runDir must be owned by current user: ${canonical}`);
  }
  if ((st.mode & 0o022) !== 0) {
    throw new RunnerSandboxError('RUNNER_INVALID_PATH', `runDir must not be group- or world-writable: ${canonical}`);
  }
  return canonical;
}

export async function verifyAndHashRegularFile(filePath: string): Promise<FileDigestAndStat> {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.length > 2048 || hasControlOrNul(filePath)) {
    throw new RunnerSandboxError('RUNNER_INVALID_PATH', 'Target file path must be a non-empty printable string.');
  }
  const absolute = path.resolve(filePath);
  const root = path.parse(absolute).root;
  const parts = absolute.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  for (let i = 0; i < parts.length; i += 1) {
    current = path.resolve(current, parts[i]!);
    const st = await lstat(current);
    if (st.isSymbolicLink() || (i < parts.length - 1 && !st.isDirectory())) {
      throw new Error(`Unsafe path component (symlink or non-directory) at ${current}`);
    }
  }
  const canonicalPath = await realpath(absolute);
  if (canonicalPath !== absolute) {
    throw new Error(`Path alias mismatch: ${absolute} !== ${canonicalPath}`);
  }
  const initial = await lstat(absolute);
  if (!initial.isFile() || initial.isSymbolicLink() || initial.nlink !== 1) {
    throw new Error(`Target is not a single-linked regular file: ${absolute}`);
  }
  const handle = await open(absolute, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== initial.dev || opened.ino !== initial.ino || opened.nlink !== 1) {
      throw new Error(`Opened file identity changed for ${absolute}`);
    }
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.nlink !== 1 || after.size !== bytes.byteLength) {
      throw new Error(`File changed during read: ${absolute}`);
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return {
      canonicalPath,
      sha256,
      sizeBytes: bytes.byteLength,
      device: opened.dev,
      inode: opened.ino,
      links: opened.nlink,
    };
  } finally {
    await handle.close();
  }
}

export async function writePrivateFileExclusive(filePath: string, content: string): Promise<void> {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.length > 2048 || hasControlOrNul(filePath)) {
    throw new RunnerSandboxError('RUNNER_INVALID_PATH', 'Private output file path must be a non-empty printable string.');
  }
  const handle = await open(
    filePath,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    await handle.writeFile(content, { encoding: 'utf8' });
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function escapeExtendScriptString(value: string): string {
  return JSON.stringify(value);
}

const DEFAULT_RUNNER_LOCK_STALE_TIMEOUT_MS = 60_000;
const ALLOWED_RECOVERY_OPERATIONS = new Set<string>([
  'preflight-host',
  'inspect-target-document',
  'close-target-document',
  'close-synthetic-fixture',
]);

function resolveExpectedRunnerLockPath(expectedLockFilePath?: string): string {
  if (expectedLockFilePath === undefined) {
    return COORDINATED_HOST_LOCK_PATH;
  }
  if (
    typeof expectedLockFilePath !== 'string' ||
    expectedLockFilePath.length === 0 ||
    hasControlOrNul(expectedLockFilePath) ||
    !path.isAbsolute(expectedLockFilePath)
  ) {
    throw new HostLockStateError('INVALID_HOST_LOCK_PATH: expectedLockFilePath must be an absolute printable path.');
  }
  const normalizedExpected = normalizeLockPathForComparison(expectedLockFilePath);
  const normalizedCoordinated = normalizeLockPathForComparison(COORDINATED_HOST_LOCK_PATH);
  if (normalizedExpected !== normalizedCoordinated && !process.env.NODE_TEST_CONTEXT) {
    throw new HostLockStateError(
      `HOST_LOCK_PATH_MISMATCH: live AppleEvent dispatch requires lock bound to ${COORDINATED_HOST_LOCK_PATH} (got ${expectedLockFilePath}).`,
    );
  }
  return expectedLockFilePath;
}

function assertActiveDurableLock(
  durableLock: unknown,
  expectedLockFilePath: string,
  staleTimeoutMs: number,
): asserts durableLock is DurableHostLockHandle {
  if (!(durableLock instanceof DurableHostLockHandle)) {
    throw new HostLockStateError(
      'HOST_LOCK_REQUIRED: createOsascriptAppleEventRunner requires a live DurableHostLockHandle.',
    );
  }
  if (durableLock.isReleased) {
    throw new HostLockStateError(
      `HOST_LOCK_RELEASED: cannot dispatch AppleEvent with a released lock handle (job=${durableLock.payload.jobId}).`,
    );
  }
  if (
    durableLock.state !== 'reserved' &&
    durableLock.state !== 'response-received' &&
    durableLock.state !== 'dispatched'
  ) {
    throw new HostLockStateError(
      `HOST_LOCK_NOT_DISPATCHABLE: lock handle is in non-dispatchable state "${durableLock.state}" (job=${durableLock.payload.jobId}).`,
    );
  }
  const actualLockPath = normalizeLockPathForComparison(durableLock.lockFilePath);
  const expectedNormalized = normalizeLockPathForComparison(expectedLockFilePath);
  if (actualLockPath !== expectedNormalized) {
    throw new HostLockStateError(
      `HOST_LOCK_PATH_MISMATCH: lock handle is bound to ${durableLock.lockFilePath}, expected ${expectedLockFilePath}.`,
    );
  }
  if (!Number.isSafeInteger(staleTimeoutMs) || staleTimeoutMs < 1) {
    throw new HostLockStateError('INVALID_STALE_TIMEOUT: staleTimeoutMs must be a positive integer.');
  }
  const heartbeatMs = Date.parse(durableLock.payload.heartbeatAt);
  if (!Number.isFinite(heartbeatMs) || Date.now() - heartbeatMs > staleTimeoutMs) {
    throw new HostLockStateError(
      `HOST_LOCK_EXPIRED: lock handle heartbeat is stale or invalid (heartbeatAt=${durableLock.payload.heartbeatAt}).`,
    );
  }
}

async function verifyStoppedRecoveryLockOnDisk(binding: {
  readonly jobId: string;
  readonly hostLockId: string;
  readonly lockPath: string;
}): Promise<void> {
  if (
    !binding ||
    binding.lockPath !== COORDINATED_HOST_LOCK_PATH ||
    typeof binding.jobId !== 'string' ||
    binding.jobId.length === 0 ||
    typeof binding.hostLockId !== 'string' ||
    binding.hostLockId.length === 0
  ) {
    throw new HostLockStateError('INVALID_RECOVERY_BINDING: recovery runner requires a valid COORDINATED_HOST_LOCK_PATH binding.');
  }
  const before = await lstat(binding.lockPath).catch(() => null);
  if (!before || !before.isFile() || before.isSymbolicLink() || before.nlink !== 1) {
    throw new HostLockStateError('RECOVERY_LOCK_UNSAFE_OR_MISSING: expected regular single-link host lock at COORDINATED_HOST_LOCK_PATH.');
  }
  const handle = await open(binding.lockPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  let payload: HostLockPayload;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino) {
      throw new HostLockStateError('RECOVERY_LOCK_CHANGED: host lock identity changed during inspection.');
    }
    payload = JSON.parse(await handle.readFile('utf8')) as HostLockPayload;
  } finally {
    await handle.close();
  }
  if (
    payload.jobId !== binding.jobId ||
    payload.lockId !== binding.hostLockId ||
    probeProcessState(payload.pid) !== 'dead'
  ) {
    throw new HostLockStateError('RECOVERY_LOCK_MISMATCH_OR_LIVE_OWNER: recovery dispatch requires a matching stopped-owner host lock.');
  }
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

interface InternalOsascriptRunnerOptions extends Omit<CreateOsascriptRunnerOptions, 'durableLock'> {
  readonly durableLock?: DurableHostLockHandle;
  readonly recoveryBinding?: CreateRecoveryOsascriptRunnerOptions['recoveryBinding'];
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
      const emit = async (
        state: RunnerLifecycleEvent['state'],
        fields: Partial<Omit<RunnerLifecycleEvent, 'state' | 'stepName' | 'occurredAt'>> = {},
      ): Promise<void> => {
        await options?.onLifecycle?.({
          state,
          stepName: typeof input?.stepName === 'string' ? input.stepName : 'unknown',
          occurredAt: new Date().toISOString(),
          ...fields,
        });
      };

      const signals = [options?.signal, input?.signal].filter((s): s is AbortSignal => s !== undefined);
      const combinedSignal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
      if (combinedSignal?.aborted) {
        await emit('refused', { reason: 'aborted-pre-dispatch' });
        throw new RunnerSandboxError('RUNNER_ABORTED_PRE_DISPATCH', 'Runner request aborted before dispatch.');
      }

      let dispatched = false;
      let unknownOutcomeEmitted = false;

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

        const appName = assertSafeIdentifierString(rawAppName, 'appName', 128);
        if (!Number.isSafeInteger(maxStdoutBytes) || maxStdoutBytes < 1024 || maxStdoutBytes > 4 * 1024 * 1024) {
          throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'maxStdoutBytes must be an integer between 1024 and 4194304.');
        }
        if (!Number.isSafeInteger(maxStderrBytes) || maxStderrBytes < 1024 || maxStderrBytes > 1024 * 1024) {
          throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'maxStderrBytes must be an integer between 1024 and 1048576.');
        }
        const timeoutMs = input?.timeoutMs ?? 15_000;
        if (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_APPLEEVENT_TIMEOUT_MS) {
          throw new RunnerSandboxError(
            'RUNNER_INVALID_TIMEOUT',
            `timeoutMs must be an integer between 1 and ${MAX_APPLEEVENT_TIMEOUT_MS} ms (got ${String(timeoutMs)}).`,
          );
        }
        const stepName = assertSafeIdentifierString(input?.stepName, 'stepName', 128);
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(stepName) || stepName.includes('..')) {
          throw new RunnerSandboxError('RUNNER_INVALID_INPUT', `Invalid stepName: ${stepName}`);
        }
        const serializedParams = validateAndSerializeParams(input?.params);

        const skipDefaultBinaryDiskCheck =
          options?.executablePath === undefined && options?.spawn !== undefined && process.platform !== 'darwin';
        const verifiedExecutable = await verifyExecutableBinary(
          rawExecutablePath,
          rawAllowedBinaries,
          skipDefaultBinaryDiskCheck,
        );

        const resolvedJsxPath = assertSafeAbsolutePathString(rawHostRuntimeJsxPath, 'hostRuntimeJsxPath', 'RUNNER_INVALID_PATH');
        if (path.extname(resolvedJsxPath) !== '.jsx') {
          throw new RunnerSandboxError('RUNNER_INVALID_PATH', `hostRuntimeJsxPath must be a .jsx file: ${resolvedJsxPath}`);
        }
        let verifiedJsx: FileDigestAndStat;
        try {
          verifiedJsx = await verifyAndHashRegularFile(resolvedJsxPath);
        } catch (error) {
          if (error instanceof RunnerSandboxError) throw error;
          throw new RunnerSandboxError(
            'RUNNER_INVALID_PATH',
            `Unsafe or missing hostRuntimeJsxPath (${resolvedJsxPath}): ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (rawAllowedScriptRoot !== undefined) {
          const resolvedRoot = assertSafeAbsolutePathString(rawAllowedScriptRoot, 'allowedScriptRoot', 'RUNNER_INVALID_PATH');
          const canonicalRoot = await assertNoSymlinkAncestors(resolvedRoot, true, 'RUNNER_INVALID_PATH');
          const rel = path.relative(canonicalRoot, verifiedJsx.canonicalPath);
          if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
            throw new RunnerSandboxError(
              'RUNNER_INVALID_PATH',
              `hostRuntimeJsxPath (${verifiedJsx.canonicalPath}) escapes allowedScriptRoot (${canonicalRoot}).`,
            );
          }
        }

        const safeRunDir = await verifySafeRunDirectory(input?.runDir);
        if (durableLock) {
          assertActiveDurableLock(durableLock, expectedLockFilePath, staleTimeoutMs);
        }

        if (combinedSignal?.aborted) {
          throw new RunnerSandboxError('RUNNER_ABORTED_PRE_DISPATCH', 'Runner request aborted before writing IPC artifacts.');
        }

        await emit('preflight-validated');

        const stepSlug = stepName.replace(/[^a-zA-Z0-9_-]/g, '_');
        const paramsPath = path.join(safeRunDir, `${stepSlug}-params.json`);
        const resultPath = path.join(safeRunDir, `${stepSlug}-result.json`);
        const heartbeatPath = path.join(safeRunDir, `${stepSlug}-heartbeat.json`);
        const bootstrapPath = path.join(safeRunDir, `${stepSlug}-bootstrap.jsx`);
        const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));

        // Reserve the result path before dispatch. A pre-existing result must
        // never be accepted as evidence from this invocation.
        await writePrivateFileExclusive(resultPath, '');
        await writePrivateFileExclusive(paramsPath, serializedParams);
        const bootstrapCode = [
          `var __FW_PARAMS_PATH = ${escapeExtendScriptString(paramsPath)};`,
          `var __FW_RESULT_PATH = ${escapeExtendScriptString(resultPath)};`,
          `var __FW_HEARTBEAT_PATH = ${escapeExtendScriptString(heartbeatPath)};`,
          `$.evalFile(new File(${escapeExtendScriptString(verifiedJsx.canonicalPath)}));`,
          '',
        ].join('\n');
        await writePrivateFileExclusive(bootstrapPath, bootstrapCode);

        const appleScriptLines = [
          `with timeout of ${timeoutSeconds} seconds`,
          `  tell application ${JSON.stringify(appName)}`,
          `    do script POSIX file ${JSON.stringify(bootstrapPath)} language javascript`,
          `  end tell`,
          `end timeout`,
        ];
        const osascriptArgs = appleScriptLines.flatMap((line) => ['-e', line]);

        let transitionedToDispatched = false;
        if (durableLock) {
          assertActiveDurableLock(durableLock, expectedLockFilePath, staleTimeoutMs);
          if (durableLock.state === 'reserved' || durableLock.state === 'response-received') {
            await durableLock.transitionState('dispatched', { stepName, appName });
            transitionedToDispatched = true;
          } else {
            await durableLock.verifyOnDiskOwnership();
          }
          await emit('locked');
        } else if (recoveryBinding) {
          await verifyStoppedRecoveryLockOnDisk(recoveryBinding);
        }

        let child: ChildProcess | undefined;
        let stdoutBytes = Buffer.alloc(0);
        let stderrBytes = Buffer.alloc(0);
        let outputLimitError: RunnerSandboxError | undefined;
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        const abortCleanups: Array<() => void> = [];

        const createAbortRace = (
          code: 'RUNNER_CANCELLED_UNKNOWN_OUTCOME',
          message: string,
        ): Promise<never> => {
          return new Promise<never>((_, reject) => {
            if (!combinedSignal) return;
            if (combinedSignal.aborted) {
              reject(new RunnerSandboxError(code, message));
              return;
            }
            const onAbort = (): void => reject(new RunnerSandboxError(code, message));
            combinedSignal.addEventListener('abort', onAbort, { once: true });
            abortCleanups.push(() => combinedSignal.removeEventListener('abort', onAbort));
          });
        };

        const cleanupAbortListeners = (): void => {
          while (abortCleanups.length > 0) {
            abortCleanups.pop()?.();
          }
        };

        const startMs = performance.now();
        const deadlineAt = startMs + timeoutMs;

        options?.beforeSpawn?.(input);
        const closePromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveClose, rejectClose) => {
          try {
            child = spawnFn(verifiedExecutable, osascriptArgs, {
              shell: false,
              stdio: ['ignore', 'pipe', 'pipe'],
              windowsHide: true,
              env: buildScrubbedChildEnv(),
            });
          } catch (error) {
            rejectClose(error);
            return;
          }

          child.stdout?.on('data', (chunk: Buffer | string) => {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (stdoutBytes.byteLength + buffer.byteLength > maxStdoutBytes) {
              outputLimitError = new RunnerSandboxError(
                'RUNNER_OUTPUT_LIMIT_EXCEEDED',
                `Runner stdout exceeded ${maxStdoutBytes} bytes.`,
              );
              try { child?.kill('SIGKILL'); } catch { /* process close remains authority */ }
              return;
            }
            stdoutBytes = Buffer.concat([stdoutBytes, buffer]);
          });
          child.stderr?.on('data', (chunk: Buffer | string) => {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (stderrBytes.byteLength + buffer.byteLength > maxStderrBytes) {
              outputLimitError = new RunnerSandboxError(
                'RUNNER_OUTPUT_LIMIT_EXCEEDED',
                `Runner stderr exceeded ${maxStderrBytes} bytes.`,
              );
              try { child?.kill('SIGKILL'); } catch { /* process close remains authority */ }
              return;
            }
            stderrBytes = Buffer.concat([stderrBytes, buffer]);
          });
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

          const startupRemaining = Math.max(1, Math.ceil(deadlineAt - performance.now()));
          const startupAbort = createAbortRace('RUNNER_CANCELLED_UNKNOWN_OUTCOME', 'Runner cancelled during startup; outcome unknown.');
          await Promise.race([
            spawned,
            startupAbort,
            new Promise<never>((_, reject) => {
              timeoutHandle = setTimeout(
                () => reject(new RunnerSandboxError('RUNNER_TIMEOUT_UNKNOWN_OUTCOME', 'Runner startup deadline elapsed; outcome unknown.')),
                startupRemaining,
              );
            }),
          ]);
          if (timeoutHandle) clearTimeout(timeoutHandle);
          timeoutHandle = undefined;
          cleanupAbortListeners();

          dispatched = true;
          await emit('dispatched', { pid: child.pid });

          const remaining = Math.max(1, Math.ceil(deadlineAt - performance.now()));
          const cancellation = createAbortRace('RUNNER_CANCELLED_UNKNOWN_OUTCOME', 'Runner cancelled after dispatch; outcome unknown.');

          const close = await Promise.race([
            closePromise,
            cancellation,
            new Promise<never>((_, reject) => {
              timeoutHandle = setTimeout(
                () => reject(new RunnerSandboxError('RUNNER_TIMEOUT_UNKNOWN_OUTCOME', `Runner timed out after ${timeoutMs}ms; outcome unknown.`)),
                remaining,
              );
            }),
          ]);
          if (timeoutHandle) clearTimeout(timeoutHandle);
          timeoutHandle = undefined;
          cleanupAbortListeners();

          const durationMs = Math.max(0, Math.round((performance.now() - startMs) * 1000) / 1000);

          if (outputLimitError) {
            throw outputLimitError;
          }
          if (close.code !== 0 || close.signal !== null) {
            throw new RunnerSandboxError(
              'RUNNER_PROCESS_FAILED',
              `Runner exited abnormally (code=${String(close.code)}, signal=${String(close.signal)}).`,
              {
                exitCode: close.code,
                exitSignal: close.signal,
                stderrSnippet: sanitizeDiagnosticSnippet(stderrBytes.toString('utf8')),
              },
            );
          }

          if (stdoutBytes.toString('utf8').trim().startsWith('ERR:')) {
            throw new RunnerSandboxError('RUNNER_PROCESS_FAILED', 'Host runtime reported an IPC error.');
          }

          await chmod(resultPath, 0o600).catch(() => undefined);
          await chmod(heartbeatPath, 0o600).catch(() => undefined);
          let resultStat: FileDigestAndStat;
          try {
            resultStat = await verifyAndHashRegularFile(resultPath);
          } catch (error) {
            throw new RunnerSandboxError(
              'RUNNER_PROCESS_FAILED',
              `Failed to verify IPC result file at ${resultPath}: ${error instanceof Error ? error.message : String(error)}`,
              {
                resultPath,
                ...(error instanceof RunnerSandboxError ? { causeCode: error.code } : {}),
              },
            );
          }
          if (resultStat.sizeBytes === 0 || resultStat.sizeBytes > MAX_IPC_RESULT_BYTES) {
            throw new RunnerSandboxError(
              'RUNNER_OUTPUT_LIMIT_EXCEEDED',
              `Invalid IPC result file size (${resultStat.sizeBytes} bytes) at ${resultPath}`,
            );
          }
          let resultJson: string;
          try {
            resultJson = await readFile(resultPath, 'utf8');
          } catch (error) {
            throw new RunnerSandboxError(
              'RUNNER_PROCESS_FAILED',
              `Failed to read IPC result file at ${resultPath}: ${error instanceof Error ? error.message : String(error)}`,
              { resultPath },
            );
          }
          let parsedResult: Record<string, any>;
          try {
            parsedResult = JSON.parse(resultJson) as Record<string, any>;
          } catch (error) {
            throw new RunnerSandboxError(
              'RUNNER_PROCESS_FAILED',
              `Malformed JSON in IPC result file at ${resultPath}: ${error instanceof Error ? error.message : String(error)}`,
              { resultPath },
            );
          }
          if (!parsedResult || typeof parsedResult !== 'object' || Array.isArray(parsedResult)) {
            throw new RunnerSandboxError('RUNNER_PROCESS_FAILED', 'IPC result file did not contain a JSON object.');
          }

          await emit('response-received', { pid: child.pid, exitCode: close.code });
          if (durableLock && transitionedToDispatched && durableLock.state === 'dispatched') {
            await durableLock.transitionState('response-received', { stepName, durationMs });
          }

          return {
            stdout: stdoutBytes.toString('utf8').trim(),
            resultJson,
            parsedResult,
            durationMs,
            paramsPath,
            resultPath,
            bootstrapPath,
            heartbeatPath,
          };
        } catch (error) {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          cleanupAbortListeners();

          const isTimeoutOrAbort =
            error instanceof RunnerSandboxError &&
            (error.code === 'RUNNER_TIMEOUT_UNKNOWN_OUTCOME' || error.code === 'RUNNER_CANCELLED_UNKNOWN_OUTCOME');

          if (dispatched || durableLock?.state === 'dispatched') {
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
            unknownOutcomeEmitted = true;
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
          throw error;
        }
      } catch (outerError) {
        if (
          !dispatched &&
          !unknownOutcomeEmitted &&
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

export interface GoalATask02ExperimentOptions {
  readonly workspaceRoot?: string;
  readonly outputDir?: string;
  readonly hostRuntimeJsxPath?: string;
  readonly runner?: AppleEventScriptRunner;
  readonly runId?: string;
  /** Explicit host lock file path (defaults to COORDINATED_HOST_LOCK_PATH). */
  readonly lockFilePath?: string;
}

export interface GoalATask02ExperimentResult {
  readonly ok: true;
  readonly runId: string;
  readonly outputDir: string;
  readonly evidenceReportPath: string;
  readonly savedInddPath: string;
  readonly rawPanelReportPath: string;
  readonly normalizedEnvelopePath: string;
  readonly inspectionRequestPath: string;
  readonly host: {
    readonly name: string;
    readonly version: string;
    readonly preflightDocumentCount: number;
    readonly postCloseDocumentCount: number;
  };
  readonly artifacts: {
    readonly sourceGeneratorPath: string;
    readonly sourceGeneratorSha256: string;
    readonly sourceGeneratorSizeBytes: number;
    readonly derivativeInddPath: string;
    readonly derivativeSha256Before: string;
    readonly derivativeSha256After: string;
    readonly derivativeSizeBytes: number;
    readonly derivativeInode: number;
    readonly derivativeDevice: number;
  };
  readonly nativeIds: {
    readonly documentId: string;
    readonly spreadId: string;
    readonly pageId: string;
    readonly storyId: string;
    readonly textFrameId: string;
    readonly paragraphStyleId: string;
    readonly characterStyleId: string | null;
    readonly objectStyleId: string | null;
  };
  readonly timingsMs: {
    readonly preflightMs: number;
    readonly createFixtureMs: number;
    readonly inspectMs: number;
    readonly closeFixtureMs: number;
  };
  readonly validation: {
    readonly targetResolverPassed: boolean;
    readonly normalizerPassed: boolean;
    readonly a4ResponseValidatorPassed: boolean;
    readonly strictExtensionSchemaPassed: boolean;
    readonly preAndPostInspectionHashMatched: boolean;
    readonly recordCount: number;
  };
  readonly rawPanelReport: Record<string, any>;
  readonly nativeDiagnostics: Record<string, any>;
  readonly normalizedEnvelope: NativeInspectionExtension;
}

async function ensureSafeExperimentDirectory(workspaceRoot: string, outputDir: string): Promise<string> {
  const resolvedRoot = await realpath(path.resolve(workspaceRoot));
  const task02Root = path.join(resolvedRoot, '.local', 'artifacts', 'goal-a', 'task-02');
  const ancestors = [
    path.join(resolvedRoot, '.local'),
    path.join(resolvedRoot, '.local', 'artifacts'),
    path.join(resolvedRoot, '.local', 'artifacts', 'goal-a'),
    task02Root,
  ];
  for (const dir of ancestors) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const st = await lstat(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new Error(`Experiment directory ancestry contains a symlink or non-directory: ${dir}`);
    }
  }
  const resolvedOut = path.resolve(outputDir);
  const rel = path.relative(task02Root, resolvedOut);
  if (!rel || rel === '.' || rel.startsWith(`..${path.sep}`) || rel === '..' || path.isAbsolute(rel)) {
    throw new Error(`Experiment outputDir must be inside ${task02Root} (got ${resolvedOut})`);
  }
  await mkdir(resolvedOut, { mode: 0o700 });
  const outStat = await lstat(resolvedOut);
  if (!outStat.isDirectory() || outStat.isSymbolicLink() || (outStat.mode & 0o077) !== 0) {
    throw new Error(`Experiment outputDir must be a fresh private directory with mode 0700: ${resolvedOut}`);
  }
  return await realpath(resolvedOut);
}

export async function executeGoalATask02NativeExperiment(
  options?: GoalATask02ExperimentOptions,
): Promise<GoalATask02ExperimentResult> {
  const workspaceRoot = await realpath(path.resolve(options?.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT));
  const runId = options?.runId ?? `a02-native-${Date.now().toString(16)}-${randomUUID().slice(0, 8)}`;
  const defaultOutDir = path.join(workspaceRoot, '.local', 'artifacts', 'goal-a', 'task-02', runId);
  const outputDir = await ensureSafeExperimentDirectory(workspaceRoot, options?.outputDir ?? defaultOutDir);

  const hostRuntimeJsxPath = path.resolve(options?.hostRuntimeJsxPath ?? DEFAULT_HOST_RUNTIME_JSX_PATH);
  const sourceGeneratorBefore = await verifyAndHashRegularFile(hostRuntimeJsxPath);
  const lockFilePath = options?.lockFilePath ?? COORDINATED_HOST_LOCK_PATH;
  const expectedLockFilePath = resolveExpectedRunnerLockPath(lockFilePath);

  return await withDurableHostLock(
    `goal-a-task-02-${runId}`,
    async (lock) => {
      const baseRunner = options?.runner;
      const runner: AppleEventScriptRunner = baseRunner
        ? async (input) => {
            assertActiveDurableLock(lock, expectedLockFilePath, DEFAULT_RUNNER_LOCK_STALE_TIMEOUT_MS);
            await lock.verifyOnDiskOwnership();
            let transitioned = false;
            if (lock.state === 'reserved' || lock.state === 'response-received') {
              await lock.transitionState('dispatched', {
                stepName: input.stepName,
                operation: typeof input.params?.operation === 'string' ? input.params.operation : 'unknown',
              });
              transitioned = true;
            }
            const response = await baseRunner(input);
            if (transitioned && lock.state === 'dispatched') {
              await lock.transitionState('response-received', { stepName: input.stepName });
            }
            return response;
          }
        : createOsascriptAppleEventRunner({
            durableLock: lock,
            expectedLockFilePath,
            hostRuntimeJsxPath: sourceGeneratorBefore.canonicalPath,
          });

      // 1. Non-destructive host preflight
      const preflightDispatch = await runner({
        runDir: outputDir,
        stepName: '01-preflight',
        params: { operation: 'preflight-host' },
        timeoutMs: 10_000,
      });
  const releasePreflightRefusalLock = async (): Promise<void> => {
    if (lock.state === 'response-received' || lock.state === 'reserved') {
      try {
        await lock.release('pre-dispatch-refused');
      } catch {
        // Preserve primary pre-dispatch refusal error; fail closed if lock release fails.
      }
    }
  };
  if (!preflightDispatch.parsedResult.ok) {
    await releasePreflightRefusalLock();
    throw new Error(`Host preflight failed: ${String(preflightDispatch.parsedResult.error ?? 'unknown')}`);
  }
  const hostInfo = preflightDispatch.parsedResult.host as {
    name: string;
    version: string;
    modalState: boolean;
    documentCount: number;
  };
  if (validateModalObservation(preflightDispatch.parsedResult).state !== 'clear') {
    await releasePreflightRefusalLock();
    throw new Error('Refusing experiment: a fresh explicit clear InDesign modal state observation is required.');
  }
  if (hostInfo.documentCount !== 0) {
    await releasePreflightRefusalLock();
    throw new Error(
      `Refusing experiment: Adobe InDesign has ${hostInfo.documentCount} open document(s); zero open documents required to protect user work.`,
    );
  }

  // 2. Create and save disposable synthetic INDD fixture
  const savedInddPath = path.join(outputDir, `folio-weave-goal-a-task-02-${runId}.indd`);
  const createDispatch = await runner({
    runDir: outputDir,
    stepName: '02-create-fixture',
    params: {
      operation: 'create-synthetic-fixture',
      expectedOutputDir: outputDir,
      expectedOutputPath: savedInddPath,
    },
    timeoutMs: 15_000,
  });
  if (!createDispatch.parsedResult.ok) {
    throw new Error(
      `Synthetic fixture creation failed: ${String(createDispatch.parsedResult.error ?? 'unknown')} (${JSON.stringify(createDispatch.parsedResult.receipt ?? null)})`,
    );
  }
  const receipt = createDispatch.parsedResult.receipt as {
    fullName: string;
    documentId: string;
    spreadId: string;
    pageId: string;
    pageCount: number;
    spreadCount: number;
    storyId: string;
    textFrameId: string;
    paragraphStyleId: string;
    characterStyleId: string | null;
    objectStyleId: string | null;
  };
  if (receipt.fullName !== savedInddPath) {
    throw new Error(`Saved path mismatch: expected ${savedInddPath}, got ${receipt.fullName}`);
  }
  await chmod(savedInddPath, 0o600);

  // 3. Independent external pre-inspection hash & file verification
  const derivativeBefore = await verifyAndHashRegularFile(savedInddPath);

  // 4. Construct FolioWeave A4 Native Inspection Request & Target Binding
  const projectId = `proj-goal-a-task-02-${runId}`;
  const sourceArtifactId = `art-source-generator-${runId}`;
  const derivativeArtifactId = `art-derivative-indd-${runId}`;
  const issuePlanId = `plan-goal-a-task-02-${runId}`;
  const issuePlanVersion = 1;
  const requestId = `req-inspect-${runId}`;
  const opaqueTargetId = `target-opaque-${runId}`;

  const inspectionRequest = A4NativeInspectionRequestSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    projectId,
    sourceArtifactId,
    sourceSha256: sourceGeneratorBefore.sha256,
    derivativeArtifactId,
    derivativeSha256: derivativeBefore.sha256,
    expectedIssuePlanId: issuePlanId,
    expectedIssuePlanVersion: issuePlanVersion,
    requestId,
    opaqueTargetId,
    nativeDocumentId: receipt.documentId,
    mode: 'inspect',
    capabilities: ['inspect-geometry', 'inspect-stories', 'inspect-styles'],
    limits: {
      maxRecords: 250,
      maxPayloadBytes: 262144,
      deadlineMs: 5000,
    },
  });

  const panelTarget = {
    projectId,
    sourceArtifactId,
    sourceSha256: sourceGeneratorBefore.sha256,
    derivativeArtifactId,
    derivativeSha256: derivativeBefore.sha256,
    issuePlanId,
    issuePlanVersion,
    requestId,
    expectedPath: derivativeBefore.canonicalPath,
    expectedNativeDocumentId: receipt.documentId,
  };

  let inspectDispatch: AppleEventDispatchOutput;
  try {
    inspectDispatch = await runner({
      runDir: outputDir,
      stepName: '03-inspect-target',
      params: {
        operation: 'inspect-target-document',
        target: panelTarget,
      },
      timeoutMs: 10_000,
    });
  } finally {
    // Always attempt safe cleanup close of the synthetic fixture if it is still open
  }

  if (!inspectDispatch.parsedResult.ok) {
    // Attempt cleanup before throwing
    await runner({
      runDir: outputDir,
      stepName: '04-close-fixture-on-error',
      params: {
        operation: 'close-synthetic-fixture',
        expectedOutputDir: outputDir,
        expectedPath: derivativeBefore.canonicalPath,
        expectedNativeDocumentId: receipt.documentId,
      },
      timeoutMs: 10_000,
    }).catch(() => undefined);
    throw new Error(`Native target inspection failed: ${String(inspectDispatch.parsedResult.error ?? 'unknown')}`);
  }

  // 5. Independent external post-inspection hash & immutability verification
  const derivativeAfter = await verifyAndHashRegularFile(savedInddPath);
  const sourceGeneratorAfter = await verifyAndHashRegularFile(hostRuntimeJsxPath);
  const preAndPostInspectionHashMatched =
    derivativeBefore.sha256 === derivativeAfter.sha256 &&
    derivativeBefore.sizeBytes === derivativeAfter.sizeBytes &&
    derivativeBefore.inode === derivativeAfter.inode &&
    derivativeBefore.device === derivativeAfter.device &&
    sourceGeneratorBefore.sha256 === sourceGeneratorAfter.sha256;
  if (!preAndPostInspectionHashMatched) {
    throw new Error('Post-inspection artifact hash or inode changed during read-only inspection.');
  }

  // 6. Validate with Trusted Target Resolver (packages/native-bridge/src/target-resolver.ts)
  const nowIso = new Date().toISOString();
  const syntheticPlan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION,
    planId: issuePlanId,
    projectId,
    publicationId: `pub-goal-a-${runId}`,
    issueTitle: 'FolioWeave Synthetic Native Inspection Issue',
    issueNumber: '1',
    version: issuePlanVersion,
    updatedAt: nowIso,
    status: 'proposed',
    targetPageBudget: 4,
    articles: [],
    createdBy: 'sample-seed',
    nativeLayoutVerified: false,
    isSampleData: true,
  };
  const trustedEvidence: TrustedTargetEvidence = {
    projectId,
    source: {
      schemaVersion: 1,
      artifactId: sourceArtifactId,
      kind: 'source',
      sha256: sourceGeneratorBefore.sha256,
      sizeBytes: sourceGeneratorBefore.sizeBytes,
      createdAt: nowIso,
      projectId,
      validationStatus: 'unverified',
      cleanupEligible: false,
    },
    sourceCanonicalPath: sourceGeneratorBefore.canonicalPath,
    derivative: {
      schemaVersion: 1,
      artifactId: derivativeArtifactId,
      kind: 'derivative',
      sha256: derivativeBefore.sha256,
      sizeBytes: derivativeBefore.sizeBytes,
      createdAt: nowIso,
      projectId,
      sourceArtifactId,
      validationStatus: 'native-app-verified',
      cleanupEligible: true,
      canonicalPath: derivativeBefore.canonicalPath,
      nativeEligible: true,
      fileIdentity: {
        device: derivativeBefore.device,
        inode: derivativeBefore.inode,
        links: derivativeBefore.links,
      },
    },
    issuePlan: syntheticPlan,
    documents: [
      {
        documentId: receipt.documentId,
        canonicalPath: derivativeBefore.canonicalPath,
        state: 'open-saved',
        opaqueTargetId,
      },
    ],
  };

  const baseInspectionRequest = {
    schemaVersion: SCHEMA_VERSION,
    projectId,
    sourceArtifactId,
    sourceSha256: sourceGeneratorBefore.sha256,
    derivativeArtifactId,
    derivativeSha256: derivativeBefore.sha256,
    expectedIssuePlanId: issuePlanId,
    expectedIssuePlanVersion: issuePlanVersion,
    requestId,
    opaqueTargetId,
    nativeDocumentId: receipt.documentId,
    mode: 'inspect' as const,
    capabilities: ['inspect-geometry', 'inspect-stories', 'inspect-styles'] as const,
  };
  const resolvedTarget = await resolveNativeTarget(baseInspectionRequest, trustedEvidence);
  if ('code' in resolvedTarget) {
    throw new Error(`Trusted target resolver rejected synthetic target: ${resolvedTarget.code} - ${resolvedTarget.message}`);
  }

  // 7. Close the synthetic fixture so InDesign returns to zero open documents
  const closeDispatch = await runner({
    runDir: outputDir,
    stepName: '04-close-fixture',
    params: {
      operation: 'close-synthetic-fixture',
      expectedOutputDir: outputDir,
      expectedPath: derivativeBefore.canonicalPath,
      expectedNativeDocumentId: receipt.documentId,
    },
    timeoutMs: 10_000,
  });
  if (!closeDispatch.parsedResult.ok || closeDispatch.parsedResult.remainingDocumentCount !== 0) {
    throw new Error(`Synthetic fixture close did not restore zero-document state: ${JSON.stringify(closeDispatch.parsedResult)}`);
  }

  // 8. Validate raw report through FolioWeave Normalizer & A4 Contracts
  const rawPanelReport = inspectDispatch.parsedResult.panelReport as Record<string, any>;
  const serializedPanelReport = JSON.stringify(rawPanelReport, null, 2);
  const serializedInspectionRequest = JSON.stringify(inspectionRequest, null, 2);

  const normalized = normalizeNativeInspectorReport(
    serializedPanelReport,
    serializedInspectionRequest,
    derivativeBefore.canonicalPath,
    inspectDispatch.durationMs,
  );
  if (!normalized.ok) {
    throw new Error(`normalizeNativeInspectorReport rejected native report: ${normalized.reason}`);
  }

  const a4Validation = safeParseA4NativeInspectionResponse(
    normalized.envelope,
    inspectionRequest,
    inspectDispatch.durationMs,
  );
  if (!a4Validation.ok) {
    throw new Error(`safeParseA4NativeInspectionResponse rejected normalized envelope: ${a4Validation.reason}`);
  }

  const strictParse = safeParseNativeInspectionExtension(normalized.envelope);
  if (!strictParse.success) {
    throw new Error(`safeParseNativeInspectionExtension failed: ${strictParse.error.message}`);
  }

  // 9. Persist evidence artifacts in the isolated run directory
  const rawPanelReportPath = path.join(outputDir, 'raw-panel-report.json');
  const normalizedEnvelopePath = path.join(outputDir, 'normalized-envelope.json');
  const inspectionRequestPath = path.join(outputDir, 'inspection-request.json');
  const evidenceReportPath = path.join(outputDir, 'evidence-report.json');

  await writePrivateFileExclusive(rawPanelReportPath, `${serializedPanelReport}\n`);
  await writePrivateFileExclusive(normalizedEnvelopePath, `${JSON.stringify(normalized.envelope, null, 2)}\n`);
  await writePrivateFileExclusive(inspectionRequestPath, `${serializedInspectionRequest}\n`);

  const resultSummary: GoalATask02ExperimentResult = {
    ok: true,
    runId,
    outputDir,
    evidenceReportPath,
    savedInddPath: derivativeBefore.canonicalPath,
    rawPanelReportPath,
    normalizedEnvelopePath,
    inspectionRequestPath,
    host: {
      name: hostInfo.name,
      version: hostInfo.version,
      preflightDocumentCount: hostInfo.documentCount,
      postCloseDocumentCount: Number(closeDispatch.parsedResult.remainingDocumentCount),
    },
    artifacts: {
      sourceGeneratorPath: sourceGeneratorBefore.canonicalPath,
      sourceGeneratorSha256: sourceGeneratorBefore.sha256,
      sourceGeneratorSizeBytes: sourceGeneratorBefore.sizeBytes,
      derivativeInddPath: derivativeBefore.canonicalPath,
      derivativeSha256Before: derivativeBefore.sha256,
      derivativeSha256After: derivativeAfter.sha256,
      derivativeSizeBytes: derivativeBefore.sizeBytes,
      derivativeInode: derivativeBefore.inode,
      derivativeDevice: derivativeBefore.device,
    },
    nativeIds: {
      documentId: receipt.documentId,
      spreadId: receipt.spreadId,
      pageId: receipt.pageId,
      storyId: receipt.storyId,
      textFrameId: receipt.textFrameId,
      paragraphStyleId: receipt.paragraphStyleId,
      characterStyleId: receipt.characterStyleId ?? null,
      objectStyleId: receipt.objectStyleId ?? null,
    },
    timingsMs: {
      preflightMs: preflightDispatch.durationMs,
      createFixtureMs: createDispatch.durationMs,
      inspectMs: inspectDispatch.durationMs,
      closeFixtureMs: closeDispatch.durationMs,
    },
    validation: {
      targetResolverPassed: true,
      normalizerPassed: true,
      a4ResponseValidatorPassed: true,
      strictExtensionSchemaPassed: true,
      preAndPostInspectionHashMatched: true,
      recordCount: normalized.recordCount,
    },
    rawPanelReport,
    nativeDiagnostics: (inspectDispatch.parsedResult.nativeDiagnostics ?? {}) as Record<string, any>,
    normalizedEnvelope: normalized.envelope,
  };

      await writePrivateFileExclusive(evidenceReportPath, `${JSON.stringify(resultSummary, null, 2)}\n`);
      return resultSummary;
    },
    {
      workspaceRoot,
      lockFilePath: expectedLockFilePath,
      heartbeatIntervalMs: 0,
    },
  );
}
