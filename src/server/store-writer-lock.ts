import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';

export interface LockInodeIdentity {
  readonly dev: number;
  readonly ino: number;
}

export interface PublishedWriterLock extends LockInodeIdentity {
  readonly handle: FileHandle;
}

export type InspectedPidLock =
  | { readonly status: 'missing' }
  | { readonly status: 'unsafe' }
  | { readonly status: 'unreadable'; readonly error: unknown }
  | { readonly status: 'present'; readonly rawText: string; readonly dev: number; readonly ino: number };

export class WriterLockUnsafeError extends Error {
  constructor(message = 'WRITER_LOCK_UNSAFE') {
    super(message);
    this.name = 'WriterLockUnsafeError';
  }
}

/**
 * Publishes a private (0o600) writer lock file via atomic sibling temp creation,
 * fsync, and link(2) so contending callers never observe an empty lock file.
 * Always unlinks the sibling temp path in `finally` on both success and error.
 */
export async function publishPidLockFile(lockPath: string, pid: number = process.pid): Promise<PublishedWriterLock> {
  const tempPath = path.join(path.dirname(lockPath), `.${path.basename(lockPath)}.tmp.${pid}.${randomUUID()}`);
  let handle: FileHandle | undefined;
  let published = false;
  try {
    handle = await open(
      tempPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
      throw new WriterLockUnsafeError();
    }
    await handle.writeFile(`${pid}\n`);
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

/**
 * Inspects an existing lock file over O_RDONLY | O_NOFOLLOW | O_NONBLOCK,
 * capturing its (dev, ino) identity and tolerating the brief nlink === 2 window
 * between link(tempPath, lockPath) and unlink(tempPath).
 */
export async function inspectPidLockFile(lockPath: string): Promise<InspectedPidLock> {
  let handle: FileHandle;
  try {
    handle = await open(
      lockPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { status: 'missing' };
    if (code === 'ELOOP') return { status: 'unsafe' };
    return { status: 'unreadable', error };
  }
  try {
    const stat = await handle.stat();
    if (stat.nlink === 0) return { status: 'missing' };
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.nlink > 2) {
      return { status: 'unsafe' };
    }
    const rawText = await handle.readFile('utf8');
    return { status: 'present', rawText, dev: stat.dev, ino: stat.ino };
  } catch (error) {
    return { status: 'unreadable', error };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Verifies via lstat(lockPath) that the path is still the exact regular,
 * non-symlink (dev, ino) file before unlinking.
 */
export async function unlinkLockIfSameInode(lockPath: string, expected: LockInodeIdentity): Promise<boolean> {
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

/**
 * Releases a held writer lock by verifying (dev, ino) before unlinking while
 * the lock FileHandle is still open (preventing inode reuse), then closing it.
 */
export async function releaseWriterLock(lockPath: string, lock: PublishedWriterLock): Promise<boolean> {
  try {
    return await unlinkLockIfSameInode(lockPath, lock).catch(() => false);
  } finally {
    await lock.handle.close().catch(() => undefined);
  }
}
