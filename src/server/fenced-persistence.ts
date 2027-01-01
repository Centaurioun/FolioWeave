import { constants } from 'node:fs';
import { chmod, link, lstat, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  assertWriterFencePolicy,
  assertWriterFenceToken,
  type WriterFencePolicy,
  type WriterFenceToken,
} from './writer-authority.ts';

function assertAtomicReplaceFence(options: { fencePolicy?: WriterFencePolicy; fenceToken?: WriterFenceToken }): void {
  if (options.fencePolicy !== undefined) {
    assertWriterFencePolicy(options.fencePolicy);
  }
  if (options.fenceToken !== undefined) {
    assertWriterFenceToken(options.fenceToken);
  }
}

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
  fencePolicy?: WriterFencePolicy;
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
 * the active WriterFenceToken/WriterFencePolicy right before rename, renames onto
 * `targetPath`, and syncs the parent directory.
 */
export async function fencedAtomicReplaceFile(options: FencedAtomicReplaceOptions): Promise<void> {
  assertAtomicReplaceFence(options);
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
    assertAtomicReplaceFence(options);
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

export interface FencedLinkNewFileOptions {
  targetPath: string;
  tempPath: string;
  content: Buffer | string;
  fencePolicy: WriterFencePolicy;
  directoryPath?: string;
  mode?: number;
  finalMode?: number;
  ignoreEexist?: boolean;
  ignoreUnsupportedDirSync?: boolean;
  onBeforeLink?: () => void | Promise<void>;
  onAfterLink?: () => void | Promise<void>;
}

/**
 * Atomically writes `tempPath` (0o600, O_EXCL | O_NOFOLLOW), fsyncs it, re-verifies
 * `fencePolicy` right before `link()`, links `tempPath` to `targetPath` without
 * replacing an existing target, unlinks `tempPath`, and syncs the parent directory.
 */
export async function fencedLinkNewFile(options: FencedLinkNewFileOptions): Promise<void> {
  assertWriterFencePolicy(options.fencePolicy);
  const mode = options.mode ?? 0o600;
  const directoryPath = options.directoryPath ?? path.dirname(options.targetPath);
  const handle = await open(
    options.tempPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    mode,
  );
  let handleClosed = false;
  try {
    try {
      await handle.writeFile(options.content);
      if (options.finalMode !== undefined) {
        await handle.chmod(options.finalMode);
      }
      await handle.sync();
    } finally {
      await handle.close();
      handleClosed = true;
    }
    await options.onBeforeLink?.();
    assertWriterFencePolicy(options.fencePolicy);
    await link(options.tempPath, options.targetPath).catch((error: NodeJS.ErrnoException) => {
      if (options.ignoreEexist === true && error.code === 'EEXIST') return;
      throw error;
    });
    await options.onAfterLink?.();
  } finally {
    if (!handleClosed) {
      await handle.close().catch(() => undefined);
    }
    await unlink(options.tempPath).catch(() => undefined);
  }
  await syncDirectory(directoryPath, options.ignoreUnsupportedDirSync === true);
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
