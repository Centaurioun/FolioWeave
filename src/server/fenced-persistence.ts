import { randomBytes } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { chmod, link, lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { assertWriterFenceToken, type WriterFenceToken } from './writer-authority.ts';

export interface FencedAtomicReplaceFailure {
  readonly error: unknown;
  readonly renamed: boolean;
  readonly directorySynced: boolean;
}

export interface FencedAtomicReplaceOptions {
  targetPath: string;
  tempPath: string;
  content: Buffer | string;
  directoryPath?: string;
  fenceToken?: WriterFenceToken;
  mode?: number;
  chmodTarget?: boolean;
  ignoreUnsupportedDirSync?: boolean;
  onAfterWrite?: () => void | Promise<void>;
  onAfterSync?: () => void | Promise<void>;
  onBeforeRename?: () => void | Promise<void>;
  onAfterRename?: () => void | Promise<void>;
  onBeforeDirSync?: () => void | Promise<void>;
  onAfterDirSync?: () => void | Promise<void>;
  onFailure?: (failure: FencedAtomicReplaceFailure) => void | Promise<void>;
}

/**
 * Atomically writes `tempPath` (0o600, O_EXCL | O_NOFOLLOW), fsyncs it, re-verifies
 * the active WriterFenceToken right before rename, renames onto `targetPath`, and
 * syncs the parent directory.
 */
export async function fencedAtomicReplaceFile(options: FencedAtomicReplaceOptions): Promise<void> {
  assertWriterFenceToken(options.fenceToken);
  const mode = options.mode ?? 0o600;
  const directoryPath = options.directoryPath ?? path.dirname(options.targetPath);
  const handle = await open(
    options.tempPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    mode,
  );
  let handleClosed = false;
  let renamed = false;
  let directorySynced = false;
  try {
    try {
      await handle.writeFile(options.content);
      await options.onAfterWrite?.();
      await handle.sync();
      await options.onAfterSync?.();
    } finally {
      await handle.close();
      handleClosed = true;
    }
    await options.onBeforeRename?.();
    assertWriterFenceToken(options.fenceToken);
    await rename(options.tempPath, options.targetPath);
    renamed = true;
    await options.onAfterRename?.();
    if (options.chmodTarget) {
      await chmod(options.targetPath, mode);
    }
    await options.onBeforeDirSync?.();
    await syncDirectory(directoryPath, options.ignoreUnsupportedDirSync === true);
    directorySynced = true;
    await options.onAfterDirSync?.();
  } catch (error) {
    if (!handleClosed) {
      await handle.close().catch(() => undefined);
    }
    if (!renamed) {
      await unlink(options.tempPath).catch(() => undefined);
    }
    if (options.onFailure) {
      await options.onFailure({ error, renamed, directorySynced });
    }
    throw error;
  }
}

export interface FencedAppendJournalOptions {
  journalPath: string;
  line: string;
  fenceToken?: WriterFenceToken;
  invalidFileMessage: string;
  changedDuringOpenMessage: string;
  onBeforeWrite?: () => void | Promise<void>;
  onAfterWrite?: () => void | Promise<void>;
  onAfterSync?: () => void | Promise<void>;
  onWriteOrSyncError?: () => void;
}

/**
 * Appends a single line to a private (0o600, O_NOFOLLOW) append-only journal,
 * verifying inode identity and the active WriterFenceToken right before writing.
 */
export async function fencedAppendJournalLine(options: FencedAppendJournalOptions): Promise<void> {
  assertWriterFenceToken(options.fenceToken);
  const priorStat = await lstatOptional(options.journalPath);
  if (priorStat && (!priorStat.isFile() || priorStat.isSymbolicLink() || priorStat.nlink !== 1 || (priorStat.mode & 0o077) !== 0)) {
    throw new Error(options.invalidFileMessage);
  }
  const handle = await open(
    options.journalPath,
    constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    let opened;
    try {
      opened = await handle.stat();
      if (!opened.isFile() || opened.nlink !== 1 || (opened.mode & 0o077) !== 0 ||
          (priorStat && (opened.dev !== priorStat.dev || opened.ino !== priorStat.ino))) {
        throw new Error(options.changedDuringOpenMessage);
      }
    } catch (error) {
      options.onWriteOrSyncError?.();
      throw error;
    }
    await options.onBeforeWrite?.();
    // Verify the writer lease right before appending bytes so lock loss aborts cleanly
    // without touching the journal file or poisoning an unmutated tail.
    assertWriterFenceToken(options.fenceToken);
    try {
      await handle.writeFile(options.line);
      await options.onAfterWrite?.();
      await handle.sync();
      await options.onAfterSync?.();
    } catch (error) {
      options.onWriteOrSyncError?.();
      throw error;
    }
  } finally {
    await handle.close();
  }
}

export interface FencedSqliteTransactionOptions<T> {
  db: DatabaseSync;
  fenceToken?: WriterFenceToken;
  verifyIdentity: () => void;
  onBeforeCommit?: () => void;
  onPoison: () => void;
  fn: () => T;
}

/**
 * Executes a synchronous SQLite `BEGIN IMMEDIATE` transaction and verifies the
 * active WriterFenceToken both before opening the transaction and inside
 * `BEGIN IMMEDIATE` immediately before `COMMIT`.
 */
export function fencedSqliteTransaction<T>(options: FencedSqliteTransactionOptions<T>): T {
  assertWriterFenceToken(options.fenceToken);
  options.verifyIdentity();
  options.db.exec('BEGIN IMMEDIATE');
  let result: T;
  try {
    options.verifyIdentity();
    result = options.fn();
    options.onBeforeCommit?.();
    assertWriterFenceToken(options.fenceToken);
  } catch (error) {
    try {
      options.db.exec('ROLLBACK');
    } catch {
      options.onPoison();
    }
    throw error;
  }
  try {
    options.db.exec('COMMIT');
  } catch (error) {
    options.onPoison();
    try {
      options.db.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors after a failed commit; caller is already poisoned.
    }
    throw error;
  }
  return result;
}

export interface FencedLinkNewFileOptions {
  targetPath: string;
  tempPath: string;
  content: Buffer | string;
  directoryPath?: string;
  fenceToken?: WriterFenceToken;
  mode?: number;
  chmodBeforeLink?: number;
  ignoreEexist?: boolean;
  ignoreUnsupportedDirSync?: boolean;
  onBeforeLink?: () => void | Promise<void>;
}

/**
 * Writes `tempPath` (0o600, O_EXCL | O_NOFOLLOW), optionally chmods, fsyncs,
 * re-verifies the active WriterFenceToken right before `link`, unlinks `tempPath`,
 * and syncs the parent directory. Never overwrites an existing target.
 */
export async function fencedLinkNewFile(options: FencedLinkNewFileOptions): Promise<void> {
  assertWriterFenceToken(options.fenceToken);
  const mode = options.mode ?? 0o600;
  const directoryPath = options.directoryPath ?? path.dirname(options.targetPath);
  const handle = await open(
    options.tempPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    mode,
  );
  try {
    try {
      await handle.writeFile(options.content);
      if (options.chmodBeforeLink !== undefined) {
        await handle.chmod(options.chmodBeforeLink);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    await options.onBeforeLink?.();
    assertWriterFenceToken(options.fenceToken);
    await link(options.tempPath, options.targetPath).catch((error: NodeJS.ErrnoException) => {
      if (!(options.ignoreEexist && error.code === 'EEXIST')) throw error;
    });
  } finally {
    await unlink(options.tempPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  await syncDirectory(directoryPath, options.ignoreUnsupportedDirSync === true);
}

export interface FencedLockFileOptions {
  lockPath: string;
  fenceToken?: WriterFenceToken;
  unavailableErrorMessage?: string;
  ownerChangedErrorMessage?: string;
  onBeforeUnlink?: () => void | Promise<void>;
}

function isOwnedPrivateDirectory(stat: Stats): boolean {
  const uidMatches = typeof process.getuid !== 'function' || stat.uid === process.getuid();
  return stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0 && uidMatches;
}

async function acquireFencedLockHandle(options: FencedLockFileOptions): Promise<string> {
  assertWriterFenceToken(options.fenceToken);
  const unavailable = options.unavailableErrorMessage ?? 'fenced-lock-unavailable';
  const dir = path.dirname(options.lockPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const dirStat = await lstat(dir);
  if (!isOwnedPrivateDirectory(dirStat)) throw new Error(unavailable);
  const nonce = randomBytes(16).toString('hex');
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(
      options.lockPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
  } catch {
    throw new Error(unavailable);
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, nonce }));
    await handle.sync();
  } catch {
    await handle.close().catch(() => undefined);
    await unlink(options.lockPath).catch(() => undefined);
    throw new Error(unavailable);
  }
  await handle.close();
  return nonce;
}

async function releaseFencedLockHandle(options: FencedLockFileOptions, nonce: string): Promise<void> {
  const read = await open(options.lockPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let current: { pid?: number; nonce?: string };
  try {
    current = JSON.parse(await read.readFile('utf8')) as { pid?: number; nonce?: string };
  } finally {
    await read.close();
  }
  if (current.pid !== process.pid || current.nonce !== nonce) {
    throw new Error(options.ownerChangedErrorMessage ?? 'lock-owner-changed');
  }
  await options.onBeforeUnlink?.();
  assertWriterFenceToken(options.fenceToken);
  await unlink(options.lockPath);
}

/**
 * Acquires a private exclusive lock file under WriterFenceToken verification,
 * runs `fn`, verifies lock ownership and active fence token, and unlinks the lock.
 */
export async function withFencedLockFile<T>(
  options: FencedLockFileOptions,
  fn: () => Promise<T>,
): Promise<T> {
  const nonce = await acquireFencedLockHandle(options);
  let primaryError: unknown;
  let hasPrimaryError = false;
  try {
    return await fn();
  } catch (error) {
    primaryError = error;
    hasPrimaryError = true;
    throw error;
  } finally {
    try {
      await releaseFencedLockHandle(options, nonce);
    } catch (releaseError) {
      if (!hasPrimaryError) throw releaseError;
      void primaryError;
    }
  }
}

async function syncDirectory(directoryPath: string, ignoreUnsupported: boolean): Promise<void> {
  const dir = await open(directoryPath, constants.O_RDONLY);
  try {
    try {
      await dir.sync();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!ignoreUnsupported || !['EINVAL', 'ENOTSUP', 'EISDIR', 'ENOSYS'].includes(String(code))) {
        throw error;
      }
    }
  } finally {
    await dir.close();
  }
}

async function lstatOptional(filePath: string) {
  try {
    return await lstat(filePath);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}
