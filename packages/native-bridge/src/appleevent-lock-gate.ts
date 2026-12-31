import { constants as fsConstants, type Stats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import {
  COORDINATED_HOST_LOCK_PATH,
  DurableHostLockHandle,
  HostLockStateError,
  normalizeLockPathForComparison,
  probeProcessState,
  type HostLockPayload,
} from './durable-host-lock.ts';

export const DEFAULT_RUNNER_LOCK_STALE_TIMEOUT_MS = 60_000;

export const ALLOWED_RECOVERY_OPERATIONS: ReadonlySet<string> = new Set<string>([
  'preflight-host',
  'inspect-target-document',
  'close-target-document',
  'close-synthetic-fixture',
]);

const DISPATCHABLE_LOCK_STATES: ReadonlySet<string> = new Set<string>([
  'reserved',
  'response-received',
  'dispatched',
]);

function hasControlOrNul(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function assertValidExpectedLockPath(expectedLockFilePath: unknown): asserts expectedLockFilePath is string {
  const invalidPathError = 'INVALID_HOST_LOCK_PATH: expectedLockFilePath must be an absolute printable path.';
  if (!isNonEmptyString(expectedLockFilePath)) {
    throw new HostLockStateError(invalidPathError);
  }
  if (hasControlOrNul(expectedLockFilePath) || !path.isAbsolute(expectedLockFilePath)) {
    throw new HostLockStateError(invalidPathError);
  }
}

export function resolveExpectedRunnerLockPath(expectedLockFilePath?: string): string {
  if (expectedLockFilePath === undefined) {
    return COORDINATED_HOST_LOCK_PATH;
  }
  assertValidExpectedLockPath(expectedLockFilePath);
  const normalizedExpected = normalizeLockPathForComparison(expectedLockFilePath);
  const normalizedCoordinated = normalizeLockPathForComparison(COORDINATED_HOST_LOCK_PATH);
  if (normalizedExpected !== normalizedCoordinated && !process.env.NODE_TEST_CONTEXT) {
    throw new HostLockStateError(
      `HOST_LOCK_PATH_MISMATCH: live AppleEvent dispatch requires lock bound to ${COORDINATED_HOST_LOCK_PATH} (got ${expectedLockFilePath}).`,
    );
  }
  return expectedLockFilePath;
}

function assertDurableLockHandleState(durableLock: DurableHostLockHandle): void {
  if (durableLock.isReleased) {
    throw new HostLockStateError(
      `HOST_LOCK_RELEASED: cannot dispatch AppleEvent with a released lock handle (job=${durableLock.payload.jobId}).`,
    );
  }
  if (!DISPATCHABLE_LOCK_STATES.has(durableLock.state)) {
    throw new HostLockStateError(
      `HOST_LOCK_NOT_DISPATCHABLE: lock handle is in non-dispatchable state "${durableLock.state}" (job=${durableLock.payload.jobId}).`,
    );
  }
}

function assertFreshLockHeartbeat(heartbeatAt: string, staleTimeoutMs: number): void {
  if (!Number.isSafeInteger(staleTimeoutMs) || staleTimeoutMs < 1) {
    throw new HostLockStateError('INVALID_STALE_TIMEOUT: staleTimeoutMs must be a positive integer.');
  }
  const heartbeatMs = Date.parse(heartbeatAt);
  if (!Number.isFinite(heartbeatMs) || Date.now() - heartbeatMs > staleTimeoutMs) {
    throw new HostLockStateError(
      `HOST_LOCK_EXPIRED: lock handle heartbeat is stale or invalid (heartbeatAt=${heartbeatAt}).`,
    );
  }
}

function assertDurableLockPathAndFreshness(
  durableLock: DurableHostLockHandle,
  expectedLockFilePath: string,
  staleTimeoutMs: number,
): void {
  const actualLockPath = normalizeLockPathForComparison(durableLock.lockFilePath);
  const expectedNormalized = normalizeLockPathForComparison(expectedLockFilePath);
  if (actualLockPath !== expectedNormalized) {
    throw new HostLockStateError(
      `HOST_LOCK_PATH_MISMATCH: lock handle is bound to ${durableLock.lockFilePath}, expected ${expectedLockFilePath}.`,
    );
  }
  assertFreshLockHeartbeat(durableLock.payload.heartbeatAt, staleTimeoutMs);
}

export function assertActiveDurableLock(
  durableLock: unknown,
  expectedLockFilePath: string,
  staleTimeoutMs: number,
): asserts durableLock is DurableHostLockHandle {
  if (!(durableLock instanceof DurableHostLockHandle)) {
    throw new HostLockStateError(
      'HOST_LOCK_REQUIRED: createOsascriptAppleEventRunner requires a live DurableHostLockHandle.',
    );
  }
  assertDurableLockHandleState(durableLock);
  assertDurableLockPathAndFreshness(durableLock, expectedLockFilePath, staleTimeoutMs);
}

export interface RunnerRecoveryLockBinding {
  readonly jobId: string;
  readonly hostLockId: string;
  readonly lockPath: string;
}

function assertValidRecoveryBinding(binding: RunnerRecoveryLockBinding): void {
  const invalidBindingError =
    'INVALID_RECOVERY_BINDING: recovery runner requires a valid COORDINATED_HOST_LOCK_PATH binding.';
  if (!binding || binding.lockPath !== COORDINATED_HOST_LOCK_PATH) {
    throw new HostLockStateError(invalidBindingError);
  }
  if (!isNonEmptyString(binding.jobId) || !isNonEmptyString(binding.hostLockId)) {
    throw new HostLockStateError(invalidBindingError);
  }
}

function isRegularSingleLinkFile(stat: { isFile(): boolean; nlink: number }): boolean {
  return stat.isFile() && stat.nlink === 1;
}

function assertSafeInitialRecoveryStat(before: Stats | null): asserts before is Stats {
  const unsafeError =
    'RECOVERY_LOCK_UNSAFE_OR_MISSING: expected regular single-link host lock at COORDINATED_HOST_LOCK_PATH.';
  if (!before || before.isSymbolicLink()) {
    throw new HostLockStateError(unsafeError);
  }
  if (!isRegularSingleLinkFile(before)) {
    throw new HostLockStateError(unsafeError);
  }
}

function hasSameFileIdentity(
  before: { readonly dev: number; readonly ino: number },
  after: { readonly dev: number; readonly ino: number },
): boolean {
  return after.dev === before.dev && after.ino === before.ino;
}

async function readVerifiedRecoveryLockPayload(
  lockPath: string,
  before: { readonly dev: number; readonly ino: number },
): Promise<HostLockPayload> {
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await open(lockPath, openFlags);
  try {
    const stat = await handle.stat();
    if (!isRegularSingleLinkFile(stat) || !hasSameFileIdentity(before, stat)) {
      throw new HostLockStateError('RECOVERY_LOCK_CHANGED: host lock identity changed during inspection.');
    }
    return JSON.parse(await handle.readFile('utf8')) as HostLockPayload;
  } finally {
    await handle.close();
  }
}

function assertStoppedRecoveryPayload(payload: HostLockPayload, binding: RunnerRecoveryLockBinding): void {
  const mismatchError =
    'RECOVERY_LOCK_MISMATCH_OR_LIVE_OWNER: recovery dispatch requires a matching stopped-owner host lock.';
  if (payload.jobId !== binding.jobId || payload.lockId !== binding.hostLockId) {
    throw new HostLockStateError(mismatchError);
  }
  if (probeProcessState(payload.pid) !== 'dead') {
    throw new HostLockStateError(mismatchError);
  }
}

export async function verifyStoppedRecoveryLockOnDisk(binding: RunnerRecoveryLockBinding): Promise<void> {
  assertValidRecoveryBinding(binding);
  const before = await lstat(binding.lockPath).catch(() => null);
  assertSafeInitialRecoveryStat(before);
  const payload = await readVerifiedRecoveryLockPayload(binding.lockPath, before);
  assertStoppedRecoveryPayload(payload, binding);
}

export async function verifyRunnerPreDispatchGate(params: {
  readonly durableLock?: DurableHostLockHandle;
  readonly recoveryBinding?: RunnerRecoveryLockBinding;
  readonly expectedLockFilePath: string;
  readonly staleTimeoutMs: number;
  readonly operation: unknown;
}): Promise<void> {
  if (params.recoveryBinding) {
    const operation = typeof params.operation === 'string' ? params.operation : '';
    if (!ALLOWED_RECOVERY_OPERATIONS.has(operation)) {
      throw new HostLockStateError(
        `RECOVERY_OPERATION_FORBIDDEN: operation "${operation || 'unknown'}" is not permitted on a recovery runner.`,
      );
    }
    await verifyStoppedRecoveryLockOnDisk(params.recoveryBinding);
    return;
  }
  assertActiveDurableLock(params.durableLock, params.expectedLockFilePath, params.staleTimeoutMs);
  await params.durableLock.verifyOnDiskOwnership();
}

export async function fenceRunnerLockForDispatch(params: {
  readonly durableLock?: DurableHostLockHandle;
  readonly recoveryBinding?: RunnerRecoveryLockBinding;
  readonly expectedLockFilePath: string;
  readonly staleTimeoutMs: number;
  readonly stepName: string;
  readonly appName: string;
  readonly emitLocked: () => Promise<void>;
}): Promise<boolean> {
  if (params.durableLock) {
    assertActiveDurableLock(params.durableLock, params.expectedLockFilePath, params.staleTimeoutMs);
    const shouldTransition =
      params.durableLock.state === 'reserved' || params.durableLock.state === 'response-received';
    if (shouldTransition) {
      await params.durableLock.transitionState('dispatched', {
        stepName: params.stepName,
        appName: params.appName,
      });
    } else {
      await params.durableLock.verifyOnDiskOwnership();
    }
    await params.emitLocked();
    return shouldTransition;
  }
  if (params.recoveryBinding) {
    await verifyStoppedRecoveryLockOnDisk(params.recoveryBinding);
  }
  return false;
}
