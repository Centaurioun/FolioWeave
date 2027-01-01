import { constants as fsConstants, type Stats } from 'node:fs';
import { lstat, mkdir, open, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { assertWriterFenceToken, type WriterFenceToken } from './writer-authority.ts';

export interface StoreWriterLockErrorMessages {
  unsafe: string;
  unavailable: string;
  unreadable: string;
  invalid: string;
  unverifiable: string;
  held: string;
  emptyTimeout?: string;
}

export interface StoreWriterLockOptions {
  lockPath: string;
  fenceToken?: WriterFenceToken;
  lockTimeoutMs?: number;
  retryDelayMs?: number;
  ensureParentDir?: boolean;
  waitWhileHeld?: boolean;
  errors: StoreWriterLockErrorMessages;
  /** Optional test seam invoked after ESRCH detection and immediately before stale-lock inode re-check/unlink. */
  onBeforeStaleUnlink?: () => void | Promise<void>;
}

export interface LockIdentity {
  readonly dev: number;
  readonly ino: number;
}

const DEFAULT_LOCK_TIMEOUT_MS = 3000;
const DEFAULT_RETRY_DELAY_MS = 15;
const NO_FOLLOW_FLAG = fsConstants.O_NOFOLLOW ?? 0;

interface AcquiredLock {
  readonly handle: FileHandle;
  readonly identity: LockIdentity;
}

function isErrno(error: unknown, code: string): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return (error as NodeJS.ErrnoException).code === code;
}

function isSafeRegularLockStat(stat: { isFile(): boolean; nlink: number; mode: number }): boolean {
  if (!stat.isFile()) return false;
  if (stat.nlink !== 1) return false;
  return (stat.mode & 0o077) === 0;
}

function hasSameInode(stat: { dev: number; ino: number }, identity: LockIdentity): boolean {
  return stat.dev === identity.dev && stat.ino === identity.ino;
}

function isMatchingRegularLockFile(
  stat: { isFile(): boolean; isSymbolicLink(): boolean; dev: number; ino: number },
  identity: LockIdentity,
): boolean {
  if (!stat.isFile() || stat.isSymbolicLink()) return false;
  return hasSameInode(stat, identity);
}

function areBothStatsSafeRegularFiles(openedStat: Stats, pathStat: Stats): boolean {
  if (!isSafeRegularLockStat(openedStat)) return false;
  if (pathStat.isSymbolicLink()) return false;
  return isSafeRegularLockStat(pathStat);
}

async function lstatOrNull(lockPath: string): Promise<Stats | null> {
  try {
    return await lstat(lockPath);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return null;
    throw error;
  }
}

export async function unlinkIfSameInode(lockPath: string, identity: LockIdentity): Promise<boolean> {
  const current = await lstatOrNull(lockPath);
  if (!current || !isMatchingRegularLockFile(current, identity)) return false;
  try {
    await unlink(lockPath);
    return true;
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return false;
    throw error;
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function initializeNewLockHandle(
  handle: FileHandle,
  lockPath: string,
  errors: StoreWriterLockErrorMessages,
): Promise<AcquiredLock> {
  let identity: LockIdentity | undefined;
  try {
    const stat = await handle.stat();
    if (!isSafeRegularLockStat(stat)) {
      throw new Error(errors.unsafe);
    }
    identity = { dev: stat.dev, ino: stat.ino };
    await handle.writeFile(`${process.pid}\n`);
    await handle.sync();
    return { handle, identity };
  } catch (error) {
    if (identity) {
      await unlinkIfSameInode(lockPath, identity).catch(() => undefined);
    }
    await handle.close().catch(() => undefined);
    if (error instanceof Error && error.message === errors.unsafe) throw error;
    throw new Error(errors.unavailable);
  }
}

async function tryCreateLockFile(
  lockPath: string,
  noFollow: number,
  errors: StoreWriterLockErrorMessages,
): Promise<AcquiredLock | null> {
  let handle: FileHandle;
  try {
    handle = await open(
      lockPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollow,
      0o600,
    );
  } catch (error) {
    if (isErrno(error, 'EEXIST')) return null;
    throw new Error(errors.unavailable);
  }
  return initializeNewLockHandle(handle, lockPath, errors);
}

async function classifyExistingLockOpenError(
  lockPath: string,
  openError: unknown,
  errors: StoreWriterLockErrorMessages,
): Promise<null> {
  if (isErrno(openError, 'ENOENT')) return null;
  if (isErrno(openError, 'ELOOP')) throw new Error(errors.unsafe);
  const info = await lstat(lockPath).catch(() => null);
  if (!info) return null;
  if (info.isSymbolicLink() || !isSafeRegularLockStat(info)) {
    throw new Error(errors.unsafe);
  }
  throw new Error(errors.unreadable);
}

async function openExistingLockForRead(
  lockPath: string,
  noFollow: number,
  errors: StoreWriterLockErrorMessages,
): Promise<FileHandle | null> {
  try {
    return await open(lockPath, fsConstants.O_RDONLY | noFollow);
  } catch (openError) {
    return classifyExistingLockOpenError(lockPath, openError, errors);
  }
}

function parseOwnerPid(trimmedPid: string, invalidMessage: string): number {
  const ownerPid = /^\d+$/.test(trimmedPid) ? Number(trimmedPid) : Number.NaN;
  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) {
    throw new Error(invalidMessage);
  }
  return ownerPid;
}

function isOwnerProcessAlive(ownerPid: number, unverifiableMessage: string): boolean {
  if (ownerPid === process.pid) return true;
  try {
    process.kill(ownerPid, 0);
    return true;
  } catch (probeError) {
    if (isErrno(probeError, 'ESRCH')) return false;
    throw new Error(unverifiableMessage);
  }
}

function handleEmptyLockContent(errors: StoreWriterLockErrorMessages, deadline: number): 'wait' {
  if (Date.now() >= deadline) {
    throw new Error(errors.emptyTimeout ?? errors.held);
  }
  return 'wait';
}

async function handlePopulatedLockContent(
  trimmedPid: string,
  identity: LockIdentity,
  options: StoreWriterLockOptions,
  deadline: number,
): Promise<'retry-now' | 'wait'> {
  const ownerPid = parseOwnerPid(trimmedPid, options.errors.invalid);
  if (!isOwnerProcessAlive(ownerPid, options.errors.unverifiable)) {
    assertWriterFenceToken(options.fenceToken);
    await options.onBeforeStaleUnlink?.();
    await unlinkIfSameInode(options.lockPath, identity).catch(() => undefined);
    return 'retry-now';
  }
  const waitWhileHeld = options.waitWhileHeld ?? true;
  if (!waitWhileHeld || Date.now() >= deadline) {
    throw new Error(options.errors.held);
  }
  return 'wait';
}

async function evaluateExistingLockHandle(
  readHandle: FileHandle,
  options: StoreWriterLockOptions,
  deadline: number,
): Promise<'retry-now' | 'wait'> {
  const openedStat = await readHandle.stat();
  const pathStat = await lstat(options.lockPath).catch(() => null);
  if (!pathStat) return 'retry-now';
  if (!areBothStatsSafeRegularFiles(openedStat, pathStat)) {
    throw new Error(options.errors.unsafe);
  }
  if (!hasSameInode(openedStat, pathStat)) return 'retry-now';

  const trimmed = (await readHandle.readFile('utf8')).trim();
  if (trimmed.length === 0) {
    return handleEmptyLockContent(options.errors, deadline);
  }
  return handlePopulatedLockContent(
    trimmed,
    { dev: openedStat.dev, ino: openedStat.ino },
    options,
    deadline,
  );
}

async function inspectExistingLock(
  options: StoreWriterLockOptions,
  noFollow: number,
  deadline: number,
): Promise<'retry-now' | 'wait'> {
  const readHandle = await openExistingLockForRead(options.lockPath, noFollow, options.errors);
  if (!readHandle) return 'retry-now';
  try {
    return await evaluateExistingLockHandle(readHandle, options, deadline);
  } finally {
    await readHandle.close().catch(() => undefined);
  }
}

async function acquireStoreWriterLock(options: StoreWriterLockOptions): Promise<AcquiredLock> {
  assertWriterFenceToken(options.fenceToken);
  if (options.ensureParentDir) {
    await mkdir(path.dirname(options.lockPath), { recursive: true, mode: 0o700 });
  }

  const deadline = Date.now() + (options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  while (true) {
    assertWriterFenceToken(options.fenceToken);
    const acquired = await tryCreateLockFile(options.lockPath, NO_FOLLOW_FLAG, options.errors);
    if (acquired) return acquired;

    const nextAction = await inspectExistingLock(options, NO_FOLLOW_FLAG, deadline);
    if (nextAction === 'wait') {
      await sleep(retryDelayMs);
    }
  }
}

function captureFenceError(fenceToken?: WriterFenceToken): unknown {
  try {
    assertWriterFenceToken(fenceToken);
    return undefined;
  } catch (fenceError) {
    return fenceError;
  }
}

async function releaseStoreWriterLock(
  lockPath: string,
  identity: LockIdentity,
  handle: FileHandle,
  fenceToken?: WriterFenceToken,
): Promise<unknown> {
  try {
    const releaseFenceError = captureFenceError(fenceToken);
    await unlinkIfSameInode(lockPath, identity).catch(() => undefined);
    return releaseFenceError;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Coordinates single-writer access to a local store lock file using atomic
 * `O_CREAT | O_EXCL | O_NOFOLLOW` acquisition, `(dev, ino)`-verified stale-lock
 * reclamation and release unlinks, and `WriterFenceToken` checks before both
 * lock acquisition and lock release.
 */
export async function withStoreWriterLock<T>(
  options: StoreWriterLockOptions,
  action: () => Promise<T>,
): Promise<T> {
  assertWriterFenceToken(options.fenceToken);
  const { handle, identity } = await acquireStoreWriterLock(options);
  let actionFailed = false;
  try {
    return await action();
  } catch (error) {
    actionFailed = true;
    throw error;
  } finally {
    const releaseFenceError = await releaseStoreWriterLock(
      options.lockPath,
      identity,
      handle,
      options.fenceToken,
    );
    if (!actionFailed && releaseFenceError !== undefined) {
      throw releaseFenceError;
    }
  }
}
