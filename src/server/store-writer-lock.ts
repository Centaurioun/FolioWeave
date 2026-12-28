import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { assertWriterFenceToken, type WriterFenceToken } from './writer-authority.ts';

const MAX_STORE_LOCK_BYTES = 4096;
const DEFAULT_LOCK_TIMEOUT_MS = 3000;
const DEFAULT_POLL_INTERVAL_MS = 15;
const UNSUPPORTED_DIR_SYNC_CODES = new Set(['EINVAL', 'ENOTSUP', 'EISDIR', 'ENOSYS']);

export interface StoreWriterLockPayload {
  readonly schemaVersion: 1;
  readonly lockId: string;
  readonly pid: number;
  readonly leaseEpoch: number | null;
  readonly acquiredAt: string;
  readonly lockPath: string;
}

export interface StoreWriterLockFileIdentity {
  readonly dev: number;
  readonly ino: number;
}

export type StoreWriterLockFormat =
  | 'structured-json'
  | 'legacy-pid'
  | 'empty'
  | 'malformed-or-unrecognized'
  | 'symlink-or-nonregular'
  | 'unreadable';

export type StoreWriterLockLiveness = 'alive' | 'dead' | 'unknown' | 'unverifiable';

export interface StoreWriterLockDiagnostics {
  readonly code: 'EEXIST';
  readonly storeName: string;
  readonly lockPath: string;
  readonly format: StoreWriterLockFormat;
  readonly liveness: StoreWriterLockLiveness;
  readonly pid: number | null;
  readonly lockId: string | null;
  readonly leaseEpoch: number | null;
  readonly acquiredAt: string | null;
  readonly dev: number | null;
  readonly ino: number | null;
  readonly stale: boolean;
  readonly reconciliationRequired: boolean;
}

export type StoreWriterLockVerificationResult = 'match' | 'missing' | 'mismatch' | 'unsafe';

export interface StoreWriterLockHandle {
  readonly lockPath: string;
  readonly lockId: string;
  readonly identity: StoreWriterLockFileIdentity;
  readonly payload: StoreWriterLockPayload;
  release(): Promise<void>;
}

export interface AcquireStoreWriterLockOptions {
  readonly lockPath: string;
  readonly storeName: string;
  readonly fenceToken?: WriterFenceToken;
  readonly lockTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly ensureParentDir?: boolean;
}

export interface ReconcileStaleStoreWriterLockOptions {
  readonly lockPath: string;
  readonly expectedIdentity: StoreWriterLockFileIdentity;
  readonly expectedLockId?: string | null;
  readonly expectedPid?: number;
  readonly storeName?: string;
  readonly fenceToken?: WriterFenceToken;
}

export interface ReconcileStaleStoreWriterLockResult {
  readonly status: 'removed' | 'already-missing';
  readonly lockPath: string;
  readonly removedDiagnostics: StoreWriterLockDiagnostics | null;
}

export type StoreWriterLockReconciliationReason =
  | 'unsafe-lock-file'
  | 'identity-mismatch'
  | 'lock-id-mismatch'
  | 'pid-mismatch'
  | 'unsupported-lock-format'
  | 'owner-not-dead';

export class StoreWriterLockConflictError extends Error {
  readonly code = 'EEXIST' as const;
  readonly diagnostics: StoreWriterLockDiagnostics;

  constructor(diagnostics: StoreWriterLockDiagnostics) {
    const detail =
      diagnostics.format === 'symlink-or-nonregular'
        ? 'writer lock file is unsafe (symlink, non-regular, hard-linked, or non-private)'
        : diagnostics.liveness === 'dead'
          ? 'stale writer lock requires explicit reconciliation'
          : diagnostics.liveness === 'alive'
            ? 'writer lock is held by a live process'
            : diagnostics.liveness === 'unverifiable'
              ? 'writer lock owner liveness is unverifiable'
              : 'writer lock is unreadable or malformed';
    super(
      `${diagnostics.storeName} ${detail} at ${diagnostics.lockPath} ` +
        `(pid=${diagnostics.pid ?? 'unknown'}, lockId=${diagnostics.lockId ?? 'none'}, ` +
        `leaseEpoch=${diagnostics.leaseEpoch ?? 'none'}, acquiredAt=${diagnostics.acquiredAt ?? 'unknown'}, ` +
        `format=${diagnostics.format}, liveness=${diagnostics.liveness})`,
    );
    this.name = 'StoreWriterLockConflictError';
    this.diagnostics = diagnostics;
  }
}

export class StoreWriterLockReleaseError extends Error {
  readonly lockPath: string;
  readonly verification: Exclude<StoreWriterLockVerificationResult, 'match' | 'missing'>;

  constructor(lockPath: string, verification: Exclude<StoreWriterLockVerificationResult, 'match' | 'missing'>) {
    super(`Refusing to unlink writer lock at ${lockPath}: file identity or lockId verification failed (${verification})`);
    this.name = 'StoreWriterLockReleaseError';
    this.lockPath = lockPath;
    this.verification = verification;
  }
}

export class StoreWriterLockReconciliationError extends Error {
  readonly reason: StoreWriterLockReconciliationReason;
  readonly diagnostics: StoreWriterLockDiagnostics;

  constructor(reason: StoreWriterLockReconciliationReason, diagnostics: StoreWriterLockDiagnostics) {
    super(
      `Refusing stale writer lock reconciliation at ${diagnostics.lockPath} (${reason}; ` +
        `pid=${diagnostics.pid ?? 'unknown'}, lockId=${diagnostics.lockId ?? 'none'}, ` +
        `format=${diagnostics.format}, liveness=${diagnostics.liveness})`,
    );
    this.name = 'StoreWriterLockReconciliationError';
    this.reason = reason;
    this.diagnostics = diagnostics;
  }
}

function ownedByCurrentUser(uid: number): boolean {
  return typeof process.getuid !== 'function' || uid === process.getuid();
}

function assertValidLockPath(lockPath: string): string {
  if (typeof lockPath !== 'string' || !path.isAbsolute(lockPath) || /[\u0000-\u001f\u007f]/.test(lockPath)) {
    throw new Error('STORE_WRITER_LOCK_PATH_INVALID');
  }
  return path.resolve(lockPath);
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function probePidLiveness(pid: number): Exclude<StoreWriterLockLiveness, 'unknown'> {
  if (pid === process.pid) return 'alive';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    if (isErrno(error, 'ESRCH')) return 'dead';
    return 'unverifiable';
  }
}

function isValidStructuredPayload(value: unknown): value is StoreWriterLockPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== 1) return false;
  if (typeof record.lockId !== 'string' || record.lockId.trim().length === 0 || record.lockId.length > 128) return false;
  if (typeof record.pid !== 'number' || !Number.isSafeInteger(record.pid) || record.pid <= 0) return false;
  if (
    record.leaseEpoch !== null &&
    (typeof record.leaseEpoch !== 'number' || !Number.isSafeInteger(record.leaseEpoch) || record.leaseEpoch < 1)
  ) {
    return false;
  }
  if (typeof record.acquiredAt !== 'string' || !Number.isFinite(Date.parse(record.acquiredAt))) return false;
  if (typeof record.lockPath !== 'string' || record.lockPath.length === 0) return false;
  return true;
}

function parseRawLockDiagnostics(
  raw: string,
  lockPath: string,
  storeName: string,
  identity: StoreWriterLockFileIdentity,
): StoreWriterLockDiagnostics {
  const base = {
    code: 'EEXIST' as const,
    storeName,
    lockPath,
    pid: null,
    lockId: null,
    leaseEpoch: null,
    acquiredAt: null,
    dev: identity.dev,
    ino: identity.ino,
  };
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ...base,
      format: 'empty',
      liveness: 'unknown',
      stale: false,
      reconciliationRequired: true,
    };
  }
  if (/^\d{1,10}$/.test(trimmed)) {
    const pid = Number(trimmed);
    if (Number.isSafeInteger(pid) && pid > 0) {
      const liveness = probePidLiveness(pid);
      return {
        ...base,
        format: 'legacy-pid',
        liveness,
        pid,
        stale: liveness === 'dead',
        reconciliationRequired: liveness !== 'alive',
      };
    }
    return {
      ...base,
      format: 'malformed-or-unrecognized',
      liveness: 'unknown',
      stale: false,
      reconciliationRequired: true,
    };
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (isValidStructuredPayload(parsed)) {
      const liveness = probePidLiveness(parsed.pid);
      return {
        ...base,
        format: 'structured-json',
        liveness,
        pid: parsed.pid,
        lockId: parsed.lockId,
        leaseEpoch: parsed.leaseEpoch,
        acquiredAt: parsed.acquiredAt,
        stale: liveness === 'dead',
        reconciliationRequired: liveness !== 'alive',
      };
    }
  } catch {
    // Fall through to malformed-or-unrecognized.
  }
  return {
    ...base,
    format: 'malformed-or-unrecognized',
    liveness: 'unknown',
    stale: false,
    reconciliationRequired: true,
  };
}

function unsafeDiagnostics(lockPath: string, storeName: string): StoreWriterLockDiagnostics {
  return {
    code: 'EEXIST',
    storeName,
    lockPath,
    format: 'symlink-or-nonregular',
    liveness: 'unknown',
    pid: null,
    lockId: null,
    leaseEpoch: null,
    acquiredAt: null,
    dev: null,
    ino: null,
    stale: false,
    reconciliationRequired: true,
  };
}

function unreadableDiagnostics(lockPath: string, storeName: string): StoreWriterLockDiagnostics {
  return {
    code: 'EEXIST',
    storeName,
    lockPath,
    format: 'unreadable',
    liveness: 'unknown',
    pid: null,
    lockId: null,
    leaseEpoch: null,
    acquiredAt: null,
    dev: null,
    ino: null,
    stale: false,
    reconciliationRequired: true,
  };
}

/**
 * Read-only, symlink-safe inspection of an existing store writer lock file over
 * `O_RDONLY | O_NOFOLLOW`. Never modifies, breaks, or unlinks the lock file.
 * Returns `null` when the lock file does not exist (`ENOENT`).
 */
export async function inspectStoreWriterLockFile(
  lockPathInput: string,
  storeName = 'Store',
): Promise<StoreWriterLockDiagnostics | null> {
  const lockPath = assertValidLockPath(lockPathInput);
  let before;
  try {
    before = await lstat(lockPath);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return null;
    return unreadableDiagnostics(lockPath, storeName);
  }
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== 1 ||
    !ownedByCurrentUser(before.uid) ||
    (before.mode & 0o077) !== 0 ||
    before.size > MAX_STORE_LOCK_BYTES
  ) {
    return unsafeDiagnostics(lockPath, storeName);
  }

  let handle: FileHandle | undefined;
  try {
    handle = await open(lockPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return null;
    if (isErrno(error, 'ELOOP')) return unsafeDiagnostics(lockPath, storeName);
    return unreadableDiagnostics(lockPath, storeName);
  }

  try {
    const opened = await handle.stat();
    if (
      !opened.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.nlink !== 1 ||
      !ownedByCurrentUser(opened.uid) ||
      (opened.mode & 0o077) !== 0 ||
      opened.size > MAX_STORE_LOCK_BYTES
    ) {
      return unsafeDiagnostics(lockPath, storeName);
    }
    const buf = Buffer.allocUnsafe(MAX_STORE_LOCK_BYTES);
    const { bytesRead } = await handle.read(buf, 0, MAX_STORE_LOCK_BYTES, 0);
    const raw = buf.subarray(0, bytesRead).toString('utf8');
    return parseRawLockDiagnostics(raw, lockPath, storeName, {
      dev: Number(opened.dev),
      ino: Number(opened.ino),
    });
  } catch {
    return unreadableDiagnostics(lockPath, storeName);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Verifies `(dev, ino)` identity and `lockId` over an `O_RDONLY | O_NOFOLLOW` descriptor.
 */
export async function verifyStoreWriterLockIdentity(
  lockPathInput: string,
  expectedIdentity: StoreWriterLockFileIdentity,
  expectedLockId: string,
): Promise<StoreWriterLockVerificationResult> {
  const lockPath = assertValidLockPath(lockPathInput);
  let before;
  try {
    before = await lstat(lockPath);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return 'missing';
    throw error;
  }
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== 1 ||
    !ownedByCurrentUser(before.uid) ||
    (before.mode & 0o077) !== 0 ||
    before.size > MAX_STORE_LOCK_BYTES
  ) {
    return 'unsafe';
  }
  if (Number(before.dev) !== expectedIdentity.dev || Number(before.ino) !== expectedIdentity.ino) {
    return 'mismatch';
  }

  let handle: FileHandle | undefined;
  try {
    handle = await open(lockPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return 'missing';
    if (isErrno(error, 'ELOOP')) return 'unsafe';
    throw error;
  }

  try {
    const opened = await handle.stat();
    if (
      !opened.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.nlink !== 1 ||
      !ownedByCurrentUser(opened.uid) ||
      (opened.mode & 0o077) !== 0 ||
      opened.size > MAX_STORE_LOCK_BYTES
    ) {
      return 'unsafe';
    }
    if (Number(opened.dev) !== expectedIdentity.dev || Number(opened.ino) !== expectedIdentity.ino) {
      return 'mismatch';
    }
    const buf = Buffer.allocUnsafe(MAX_STORE_LOCK_BYTES);
    const { bytesRead } = await handle.read(buf, 0, MAX_STORE_LOCK_BYTES, 0);
    const raw = buf.subarray(0, bytesRead).toString('utf8').trim();
    const parsed = JSON.parse(raw) as unknown;
    if (!isValidStructuredPayload(parsed)) {
      return 'mismatch';
    }
    return parsed.lockId === expectedLockId ? 'match' : 'mismatch';
  } catch (error) {
    if (error instanceof SyntaxError) {
      return 'mismatch';
    }
    throw error;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function unlinkIfSameIdentity(lockPath: string, identity: StoreWriterLockFileIdentity): Promise<void> {
  const current = await lstat(lockPath).catch(() => null);
  if (
    current &&
    current.isFile() &&
    !current.isSymbolicLink() &&
    current.nlink === 1 &&
    Number(current.dev) === identity.dev &&
    Number(current.ino) === identity.ino
  ) {
    await unlink(lockPath).catch((error) => {
      if (!isErrno(error, 'ENOENT')) throw error;
    });
  }
}

async function syncDirectoryBestEffort(directoryPath: string): Promise<void> {
  const dir = await open(directoryPath, fsConstants.O_RDONLY);
  try {
    await dir.sync().catch((error) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (!UNSUPPORTED_DIR_SYNC_CODES.has(String(code))) throw error;
    });
  } finally {
    await dir.close().catch(() => undefined);
  }
}

/**
 * Acquires an exclusive, fail-closed store writer lock (`O_CREAT | O_EXCL | O_NOFOLLOW`, `0o600`).
 * Writes and `sync()`s a structured JSON payload before returning, never auto-steals stale locks
 * on `EEXIST`, and verifies `(dev, ino)` + `lockId` over `O_RDONLY | O_NOFOLLOW` before unlinking
 * on release (closing the acquisition handle only after `unlink` completes).
 */
export async function acquireStoreWriterLock(options: AcquireStoreWriterLockOptions): Promise<StoreWriterLockHandle> {
  const lockPath = assertValidLockPath(options.lockPath);
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  assertWriterFenceToken(options.fenceToken);
  if (options.ensureParentDir) {
    await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  }

  const deadline = Date.now() + Math.max(0, lockTimeoutMs);

  while (true) {
    assertWriterFenceToken(options.fenceToken);
    let handle: FileHandle;
    try {
      handle = await open(
        lockPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
        0o600,
      );
    } catch (error) {
      if (!isErrno(error, 'EEXIST')) {
        throw error;
      }
      const diagnostics = await inspectStoreWriterLockFile(lockPath, options.storeName);
      if (!diagnostics) {
        continue;
      }
      if (
        diagnostics.format === 'symlink-or-nonregular' ||
        diagnostics.format === 'malformed-or-unrecognized' ||
        diagnostics.format === 'unreadable' ||
        diagnostics.liveness === 'dead' ||
        diagnostics.liveness === 'unverifiable'
      ) {
        throw new StoreWriterLockConflictError(diagnostics);
      }
      if (Date.now() >= deadline) {
        throw new StoreWriterLockConflictError(diagnostics);
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      continue;
    }

    let identity: StoreWriterLockFileIdentity | undefined;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || !ownedByCurrentUser(stat.uid) || (stat.mode & 0o077) !== 0) {
        throw new Error(`${options.storeName} writer lock file is not private and regular`);
      }
      identity = { dev: Number(stat.dev), ino: Number(stat.ino) };
      const payload: StoreWriterLockPayload = {
        schemaVersion: 1,
        lockId: randomUUID(),
        pid: process.pid,
        leaseEpoch: options.fenceToken?.leaseEpoch ?? null,
        acquiredAt: new Date().toISOString(),
        lockPath,
      };
      await handle.writeFile(`${JSON.stringify(payload)}\n`);
      await handle.sync();

      let released = false;
      const acquiredIdentity = identity;
      return {
        lockPath,
        lockId: payload.lockId,
        identity: acquiredIdentity,
        payload,
        release: async (): Promise<void> => {
          if (released) return;
          released = true;
          try {
            const verification = await verifyStoreWriterLockIdentity(lockPath, acquiredIdentity, payload.lockId);
            if (verification === 'mismatch' || verification === 'unsafe') {
              throw new StoreWriterLockReleaseError(lockPath, verification);
            }
            if (verification === 'match') {
              await unlink(lockPath).catch((unlinkError) => {
                if (!isErrno(unlinkError, 'ENOENT')) throw unlinkError;
              });
            }
          } finally {
            await handle.close().catch(() => undefined);
          }
        },
      };
    } catch (error) {
      try {
        if (identity) {
          await unlinkIfSameIdentity(lockPath, identity).catch(() => undefined);
        }
      } finally {
        await handle.close().catch(() => undefined);
      }
      throw error;
    }
  }
}

/**
 * Runs `action` while holding an exclusive fail-closed store writer lock.
 * Always releases the lock in `finally` without masking an error thrown by `action`.
 */
export async function withStoreWriterLock<T>(
  options: AcquireStoreWriterLockOptions,
  action: (lock: StoreWriterLockHandle) => Promise<T>,
): Promise<T> {
  const lock = await acquireStoreWriterLock(options);
  let actionFailed = false;
  try {
    return await action(lock);
  } catch (error) {
    actionFailed = true;
    throw error;
  } finally {
    if (actionFailed) {
      await lock.release().catch(() => undefined);
    } else {
      await lock.release();
    }
  }
}

/**
 * Explicitly reconciles and removes a confirmed stale store writer lock after verifying
 * `(dev, ino)` identity, `lockId` (or legacy PID format), private non-symlink file metadata,
 * and `ESRCH` liveness over an `O_RDONLY | O_NOFOLLOW` descriptor held open across `unlink`.
 */
export async function reconcileStaleStoreWriterLock(
  options: ReconcileStaleStoreWriterLockOptions,
): Promise<ReconcileStaleStoreWriterLockResult> {
  assertWriterFenceToken(options.fenceToken);
  const lockPath = assertValidLockPath(options.lockPath);
  const storeName = options.storeName ?? 'Store';

  let before;
  try {
    before = await lstat(lockPath);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      return { status: 'already-missing', lockPath, removedDiagnostics: null };
    }
    throw new StoreWriterLockReconciliationError('unsafe-lock-file', unreadableDiagnostics(lockPath, storeName));
  }

  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== 1 ||
    !ownedByCurrentUser(before.uid) ||
    (before.mode & 0o077) !== 0 ||
    before.size > MAX_STORE_LOCK_BYTES
  ) {
    throw new StoreWriterLockReconciliationError('unsafe-lock-file', unsafeDiagnostics(lockPath, storeName));
  }

  let handle: FileHandle;
  try {
    handle = await open(lockPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      return { status: 'already-missing', lockPath, removedDiagnostics: null };
    }
    if (isErrno(error, 'ELOOP')) {
      throw new StoreWriterLockReconciliationError('unsafe-lock-file', unsafeDiagnostics(lockPath, storeName));
    }
    throw new StoreWriterLockReconciliationError('unsafe-lock-file', unreadableDiagnostics(lockPath, storeName));
  }

  try {
    const opened = await handle.stat();
    if (
      !opened.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.nlink !== 1 ||
      !ownedByCurrentUser(opened.uid) ||
      (opened.mode & 0o077) !== 0 ||
      opened.size > MAX_STORE_LOCK_BYTES
    ) {
      throw new StoreWriterLockReconciliationError('unsafe-lock-file', unsafeDiagnostics(lockPath, storeName));
    }

    const identity: StoreWriterLockFileIdentity = { dev: Number(opened.dev), ino: Number(opened.ino) };
    const buf = Buffer.allocUnsafe(MAX_STORE_LOCK_BYTES);
    const { bytesRead } = await handle.read(buf, 0, MAX_STORE_LOCK_BYTES, 0);
    const raw = buf.subarray(0, bytesRead).toString('utf8');
    const diagnostics = parseRawLockDiagnostics(raw, lockPath, storeName, identity);

    if (identity.dev !== options.expectedIdentity.dev || identity.ino !== options.expectedIdentity.ino) {
      throw new StoreWriterLockReconciliationError('identity-mismatch', diagnostics);
    }

    if (diagnostics.format === 'structured-json') {
      if (
        typeof options.expectedLockId !== 'string' ||
        options.expectedLockId.length === 0 ||
        diagnostics.lockId !== options.expectedLockId
      ) {
        throw new StoreWriterLockReconciliationError('lock-id-mismatch', diagnostics);
      }
    } else if (diagnostics.format === 'legacy-pid') {
      if (options.expectedLockId !== undefined && options.expectedLockId !== null) {
        throw new StoreWriterLockReconciliationError('lock-id-mismatch', diagnostics);
      }
    } else {
      throw new StoreWriterLockReconciliationError('unsupported-lock-format', diagnostics);
    }

    if (options.expectedPid !== undefined && diagnostics.pid !== options.expectedPid) {
      throw new StoreWriterLockReconciliationError('pid-mismatch', diagnostics);
    }

    if (diagnostics.pid === null || diagnostics.liveness !== 'dead') {
      throw new StoreWriterLockReconciliationError('owner-not-dead', diagnostics);
    }

    assertWriterFenceToken(options.fenceToken);
    await unlink(lockPath).catch((unlinkError) => {
      if (!isErrno(unlinkError, 'ENOENT')) throw unlinkError;
    });
    await syncDirectoryBestEffort(path.dirname(lockPath));
    return { status: 'removed', lockPath, removedDiagnostics: diagnostics };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
