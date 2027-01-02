import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { fencedAppendJournalLine, fencedAtomicReplaceFile } from '../fenced-persistence.ts';
import { withStoreWriterLock, type StoreWriterLockErrorMessages } from '../store-writer-lock.ts';
import { assertWriterFenceToken, type WriterFenceToken } from '../writer-authority.ts';

const CLAIM_WRITER_LOCK_ERRORS: StoreWriterLockErrorMessages = {
  unsafe: 'CLAIM_WRITER_LOCK_UNSAFE',
  unavailable: 'CLAIM_WRITER_LOCK_UNAVAILABLE',
  unreadable: 'CLAIM_WRITER_LOCK_UNSAFE',
  invalid: 'CLAIM_WRITER_LOCK_INVALID',
  unverifiable: 'CLAIM_WRITER_LOCK_UNVERIFIABLE',
  held: 'CLAIM_WRITER_LOCK_HELD',
  emptyTimeout: 'CLAIM_WRITER_LOCK_HELD',
};

export const CLAIM_JOURNAL_FILENAME = 'approval-claims.journal';
export const CLAIM_WRITER_LOCK_FILENAME = 'claims.writer-lock';

const IGNORABLE_DIR_SYNC_CODES = new Set(['EINVAL', 'ENOTSUP', 'EISDIR', 'ENOSYS']);

function isPrivateRegularStat(stat: Stats): boolean {
  return stat.isFile() && stat.nlink === 1 && (stat.mode & 0o077) === 0;
}

function isPrivateRegularLstat(stat: Stats): boolean {
  return !stat.isSymbolicLink() && isPrivateRegularStat(stat);
}

function isSameInode(before: Stats, after: Stats): boolean {
  return before.dev === after.dev && before.ino === after.ino;
}

export function isMissingFileError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

export async function ensurePrivateJournalRoot(root: string): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (rootStat.mode & 0o077) !== 0) {
    throw new Error('Approval claim journal root must be a private, non-symlink directory');
  }
}

export async function verifyExistingPrivateJournalRoot(root: string): Promise<boolean> {
  let rootStat: Stats;
  try {
    rootStat = await lstat(root);
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (rootStat.mode & 0o077) !== 0) {
    throw new Error('Approval claim journal root must be a private, non-symlink directory');
  }
  return true;
}

export async function readPrivateClaimJournalFile(filePath: string): Promise<Buffer> {
  const before = await lstat(filePath);
  if (!isPrivateRegularLstat(before)) {
    throw new Error(`Approval claim journal file is not private and regular: ${path.basename(filePath)}`);
  }
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await handle.stat();
    if (!isPrivateRegularStat(after) || !isSameInode(before, after)) {
      throw new Error(`Approval claim journal file changed during read: ${path.basename(filePath)}`);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export async function syncJournalDirectory(root: string): Promise<void> {
  const dir = await open(root, constants.O_RDONLY);
  try {
    try {
      await dir.sync();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!IGNORABLE_DIR_SYNC_CODES.has(String(code))) throw error;
    }
  } finally {
    await dir.close();
  }
}

export async function preserveTornJournalTail(params: {
  root: string;
  tail: Buffer;
  fenceToken?: WriterFenceToken;
  fault?: (point: string) => void | Promise<void>;
}): Promise<void> {
  const recoveryPath = path.join(params.root, `claims.recovery-tail.${randomUUID()}`);
  const tempPath = `${recoveryPath}.tmp`;
  await fencedAtomicReplaceFile({
    targetPath: recoveryPath,
    tempPath,
    content: params.tail,
    directoryPath: params.root,
    fenceToken: params.fenceToken,
    ignoreUnsupportedDirSync: true,
    onAfterWrite: () => params.fault?.('recovery-tail-write'),
    onAfterSync: () => params.fault?.('recovery-tail-sync'),
  });
}

export async function quarantineAndTruncateTornTail(params: {
  root: string;
  journalPath: string;
  tailBytes: Buffer;
  completeLength: number;
  fenceToken?: WriterFenceToken;
  fault?: (point: string) => void | Promise<void>;
  onDiagnostic: (message: string) => void;
}): Promise<void> {
  assertWriterFenceToken(params.fenceToken);
  params.onDiagnostic(
    'Final unterminated approval claim journal bytes were quarantined in a private recovery sidecar.',
  );
  await preserveTornJournalTail({
    root: params.root,
    tail: params.tailBytes,
    fenceToken: params.fenceToken,
    fault: params.fault,
  });
  assertWriterFenceToken(params.fenceToken);
  const before = await lstat(params.journalPath);
  const handle = await open(params.journalPath, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await handle.stat();
    if (!isPrivateRegularStat(after) || !isSameInode(before, after)) {
      throw new Error('Approval claim journal changed before torn-tail recovery');
    }
    await handle.truncate(params.completeLength);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncJournalDirectory(params.root);
}

export async function appendClaimJournalLine(params: {
  journalPath: string;
  line: string;
  fenceToken?: WriterFenceToken;
  fault?: (point: string) => void | Promise<void>;
  onWriteOrSyncError: () => void;
}): Promise<void> {
  await fencedAppendJournalLine({
    journalPath: params.journalPath,
    line: params.line,
    fenceToken: params.fenceToken,
    invalidFileMessage: 'Approval claim journal must be a private regular file',
    changedDuringOpenMessage: 'Approval claim journal changed during open',
    onBeforeWrite: () => params.fault?.('claim-journal-before-write'),
    onAfterWrite: () => params.fault?.('claim-journal-write'),
    onAfterSync: () => params.fault?.('claim-journal-sync'),
    onWriteOrSyncError: params.onWriteOrSyncError,
  });
}

export { unlinkIfSameInode as unlinkClaimWriterLockIfSameInode } from '../store-writer-lock.ts';

export async function withClaimWriterLock<T>(
  params: {
    root: string;
    lockTimeoutMs: number;
    fenceToken?: WriterFenceToken;
  },
  action: () => Promise<T>,
): Promise<T> {
  return withStoreWriterLock(
    {
      lockPath: path.join(params.root, CLAIM_WRITER_LOCK_FILENAME),
      fenceToken: params.fenceToken,
      lockTimeoutMs: params.lockTimeoutMs,
      ensureParentDir: false,
      waitWhileHeld: true,
      errors: CLAIM_WRITER_LOCK_ERRORS,
    },
    action,
  );
}
