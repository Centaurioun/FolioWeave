import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { link, lstat, mkdir, open, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';

export interface PublishedWriterLock {
  readonly handle: FileHandle;
  readonly dev: number;
  readonly ino: number;
}

export type InspectedPidLock =
  | { readonly status: 'missing' }
  | { readonly status: 'unsafe' }
  | { readonly status: 'unreadable' }
  | { readonly status: 'present'; readonly rawText: string; readonly dev: number; readonly ino: number };

export interface AtomicPidWriterLockErrors {
  readonly unsafe: string;
  readonly unavailable: string;
  readonly invalid: string;
  readonly unverifiable: string;
  readonly held: string;
  readonly heldByLiveProcess?: string;
}

export interface AtomicPidWriterLockOptions {
  readonly errors: AtomicPidWriterLockErrors;
  readonly ensureParentDir?: boolean;
  /**
   * When set, retry until this timeout elapses while a live process holds the lock.
   * When omitted, fail immediately on a live owner (bounded by `maxAttempts` for stale cleanup).
   */
  readonly timeoutMs?: number;
  readonly retryDelayMs?: number;
  readonly maxAttempts?: number;
  readonly rejectEmptyPid?: boolean;
  readonly onBeforeStaleUnlink?: (inspected: Extract<InspectedPidLock, { status: 'present' }>) => void | Promise<void>;
}

const DEFAULT_RETRY_DELAY_MS = 15;
const DEFAULT_MAX_ATTEMPTS = 2;

export async function publishPidLockFile(
  lockPath: string,
  unsafeErrorMessage = 'WRITER_LOCK_UNSAFE',
): Promise<PublishedWriterLock> {
  const tempPath = path.join(
    path.dirname(lockPath),
    `.${path.basename(lockPath)}.tmp.${process.pid}.${crypto.randomUUID()}`,
  );
  let handle: FileHandle | undefined;
  let published = false;
  try {
    handle = await open(
      tempPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
      throw new Error(unsafeErrorMessage);
    }
    await handle.writeFile(`${process.pid}\n`);
    await handle.sync();
    await link(tempPath, lockPath);
    published = true;
    return { handle, dev: stat.dev, ino: stat.ino };
  } catch (error) {
    if (!published && handle) {
      await handle.close().catch(() => undefined);
    }
    throw error;
  } finally {
    await unlink(tempPath).catch(() => undefined);
  }
}

export async function inspectPidLockFile(lockPath: string): Promise<InspectedPidLock> {
  let handle: FileHandle;
  try {
    handle = await open(
      lockPath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { status: 'missing' };
    if (code === 'ELOOP') return { status: 'unsafe' };
    return { status: 'unreadable' };
  }
  try {
    const stat = await handle.stat();
    if (stat.nlink === 0) return { status: 'missing' };
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.nlink > 2) {
      return { status: 'unsafe' };
    }
    const rawText = await handle.readFile('utf8');
    return { status: 'present', rawText, dev: stat.dev, ino: stat.ino };
  } catch {
    return { status: 'unreadable' };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function unlinkLockIfSameInode(
  lockPath: string,
  expected: { readonly dev: number; readonly ino: number },
): Promise<boolean> {
  let current;
  try {
    current = await lstat(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (!current.isFile() || current.isSymbolicLink() || current.dev !== expected.dev || current.ino !== expected.ino) {
    return false;
  }
  try {
    await unlink(lockPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function releaseAtomicPidWriterLock(
  lockPath: string,
  lock: PublishedWriterLock,
): Promise<boolean> {
  try {
    return await unlinkLockIfSameInode(lockPath, lock).catch(() => false);
  } finally {
    await lock.handle.close().catch(() => undefined);
  }
}

function parseLockOwnerPid(rawPid: string, invalidErrorMessage: string, rejectEmptyPid: boolean): number {
  const trimmed = rawPid.trim();
  if (trimmed.length === 0) {
    if (rejectEmptyPid) throw new Error(invalidErrorMessage);
    return 0;
  }
  const ownerPid = Number(trimmed);
  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) {
    throw new Error(invalidErrorMessage);
  }
  return ownerPid;
}

function isLockOwnerAlive(ownerPid: number, unverifiableErrorMessage: string): boolean {
  try {
    process.kill(ownerPid, 0);
    return true;
  } catch (probeError) {
    if ((probeError as NodeJS.ErrnoException).code === 'ESRCH') {
      return false;
    }
    throw new Error(unverifiableErrorMessage);
  }
}

export async function acquireAtomicPidWriterLock(
  lockPath: string,
  options: AtomicPidWriterLockOptions,
): Promise<PublishedWriterLock> {
  const { errors } = options;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const rejectEmptyPid = options.rejectEmptyPid ?? false;
  const deadline = options.timeoutMs === undefined ? undefined : Date.now() + options.timeoutMs;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;

  if (options.ensureParentDir) {
    await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  }

  let attempt = 0;
  while (true) {
    try {
      return await publishPidLockFile(lockPath, errors.unsafe);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        if (error instanceof Error && error.message === errors.unsafe) throw error;
        throw new Error(deadline === undefined ? errors.held : errors.unavailable);
      }

      if (deadline === undefined && attempt >= maxAttempts - 1) {
        throw new Error(errors.held);
      }

      const inspected = await inspectPidLockFile(lockPath);
      if (inspected.status === 'missing') {
        attempt += 1;
        continue;
      }
      if (inspected.status === 'unsafe') throw new Error(errors.unsafe);
      if (inspected.status === 'unreadable') throw new Error(errors.unavailable);

      const ownerPid = parseLockOwnerPid(inspected.rawText, errors.invalid, rejectEmptyPid);
      if (ownerPid > 0 && ownerPid !== process.pid && !isLockOwnerAlive(ownerPid, errors.unverifiable)) {
        await options.onBeforeStaleUnlink?.(inspected);
        await unlinkLockIfSameInode(lockPath, inspected).catch(() => false);
        attempt += 1;
        continue;
      }

      if (deadline === undefined) {
        throw new Error(errors.heldByLiveProcess ?? errors.held);
      }

      if (Date.now() >= deadline) {
        throw new Error(errors.held);
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
}

export async function withAtomicPidWriterLock<T>(
  lockPath: string,
  options: AtomicPidWriterLockOptions,
  action: (lock: PublishedWriterLock) => Promise<T>,
): Promise<T> {
  const lock = await acquireAtomicPidWriterLock(lockPath, options);
  try {
    return await action(lock);
  } finally {
    await releaseAtomicPidWriterLock(lockPath, lock);
  }
}
