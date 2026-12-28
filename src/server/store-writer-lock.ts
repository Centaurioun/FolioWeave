import { constants as fsConstants } from 'node:fs';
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

interface LockIdentity {
  readonly dev: number;
  readonly ino: number;
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as NodeJS.ErrnoException).code === code;
}

function isSafeRegularLockStat(stat: { isFile(): boolean; nlink: number; mode: number }): boolean {
  return stat.isFile() && stat.nlink === 1 && (stat.mode & 0o077) === 0;
}

async function unlinkIfSameInode(lockPath: string, identity: LockIdentity): Promise<boolean> {
  const current = await lstat(lockPath).catch((error) => {
    if (isErrno(error, 'ENOENT')) return null;
    throw error;
  });
  if (!current) return false;
  if (!current.isFile() || current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino) {
    return false;
  }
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

async function acquireStoreWriterLock(
  options: StoreWriterLockOptions,
): Promise<{ handle: FileHandle; identity: LockIdentity }> {
  const {
    lockPath,
    fenceToken,
    lockTimeoutMs = 3000,
    retryDelayMs = 15,
    ensureParentDir = false,
    waitWhileHeld = true,
    errors,
    onBeforeStaleUnlink,
  } = options;

  assertWriterFenceToken(fenceToken);
  if (ensureParentDir) {
    await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  }

  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const deadline = Date.now() + lockTimeoutMs;

  while (true) {
    assertWriterFenceToken(fenceToken);
    try {
      const handle = await open(
        lockPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollow,
        0o600,
      );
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
        throw error;
      }
    } catch (error) {
      if (!isErrno(error, 'EEXIST')) {
        if (error instanceof Error && error.message === errors.unsafe) throw error;
        throw new Error(errors.unavailable);
      }

      let readHandle: FileHandle;
      try {
        readHandle = await open(lockPath, fsConstants.O_RDONLY | noFollow);
      } catch (openError) {
        if (isErrno(openError, 'ENOENT')) continue;
        if (isErrno(openError, 'ELOOP')) throw new Error(errors.unsafe);
        const info = await lstat(lockPath).catch(() => null);
        if (!info) continue;
        if (info.isSymbolicLink() || !isSafeRegularLockStat(info)) {
          throw new Error(errors.unsafe);
        }
        throw new Error(errors.unreadable);
      }

      let shouldRetryImmediately = false;
      try {
        const openedStat = await readHandle.stat();
        const pathStat = await lstat(lockPath).catch(() => null);
        if (!pathStat) {
          shouldRetryImmediately = true;
        } else if (!isSafeRegularLockStat(openedStat) || pathStat.isSymbolicLink() || !isSafeRegularLockStat(pathStat)) {
          throw new Error(errors.unsafe);
        } else if (openedStat.dev !== pathStat.dev || openedStat.ino !== pathStat.ino) {
          shouldRetryImmediately = true;
        } else {
          const rawPid = await readHandle.readFile('utf8');
          const trimmed = rawPid.trim();
          if (trimmed.length === 0) {
            if (Date.now() >= deadline) {
              throw new Error(errors.emptyTimeout ?? errors.held);
            }
          } else {
            const ownerPid = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
            if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) {
              throw new Error(errors.invalid);
            }

            let alive = true;
            if (ownerPid !== process.pid) {
              try {
                process.kill(ownerPid, 0);
              } catch (probeError) {
                if (isErrno(probeError, 'ESRCH')) {
                  alive = false;
                } else {
                  throw new Error(errors.unverifiable);
                }
              }
            }

            if (!alive) {
              assertWriterFenceToken(fenceToken);
              await onBeforeStaleUnlink?.();
              await unlinkIfSameInode(lockPath, { dev: openedStat.dev, ino: openedStat.ino }).catch(() => undefined);
              shouldRetryImmediately = true;
            } else if (!waitWhileHeld || Date.now() >= deadline) {
              throw new Error(errors.held);
            }
          }
        }
      } finally {
        await readHandle.close().catch(() => undefined);
      }

      if (shouldRetryImmediately) {
        continue;
      }
      await sleep(retryDelayMs);
    }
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
    let releaseFenceError: unknown;
    try {
      try {
        assertWriterFenceToken(options.fenceToken);
      } catch (fenceError) {
        releaseFenceError = fenceError;
      }
      await unlinkIfSameInode(options.lockPath, identity).catch(() => undefined);
    } finally {
      await handle.close().catch(() => undefined);
    }
    if (!actionFailed && releaseFenceError !== undefined) {
      throw releaseFenceError;
    }
  }
}
