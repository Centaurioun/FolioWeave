import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { link, lstat, mkdir, open, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { fencedAppendJournalLine, fencedAtomicReplaceFile } from '../fenced-persistence.ts';
import { assertWriterFenceToken, type WriterFenceToken } from '../writer-authority.ts';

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

interface PublishedClaimWriterLock {
  readonly handle: FileHandle;
  readonly dev: number;
  readonly ino: number;
}

type InspectedClaimWriterLock =
  | { readonly status: 'missing' }
  | { readonly status: 'unsafe' }
  | { readonly status: 'unreadable' }
  | { readonly status: 'present'; readonly rawText: string; readonly dev: number; readonly ino: number };

async function publishClaimWriterLockFile(lockPath: string): Promise<PublishedClaimWriterLock> {
  const tempPath = path.join(path.dirname(lockPath), `.${path.basename(lockPath)}.tmp.${process.pid}.${randomUUID()}`);
  let handle: FileHandle | undefined;
  let published = false;
  try {
    handle = await open(
      tempPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    const stat = await handle.stat();
    if (!isPrivateRegularStat(stat)) {
      throw new Error('CLAIM_WRITER_LOCK_UNSAFE');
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

async function inspectClaimWriterLockFile(lockPath: string): Promise<InspectedClaimWriterLock> {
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
    return { status: 'unreadable' };
  }
  try {
    const stat = await handle.stat();
    if (stat.nlink === 0) return { status: 'missing' };
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) return { status: 'unsafe' };
    if (stat.nlink > 2) return { status: 'unsafe' };
    const rawText = await handle.readFile('utf8');
    return { status: 'present', rawText, dev: stat.dev, ino: stat.ino };
  } catch {
    return { status: 'unreadable' };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function unlinkClaimWriterLockIfSameInode(
  lockPath: string,
  expected: { readonly dev: number; readonly ino: number },
): Promise<boolean> {
  let current: Stats;
  try {
    current = await lstat(lockPath);
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
  if (!current.isFile() || current.isSymbolicLink()) return false;
  if (current.dev !== expected.dev || current.ino !== expected.ino) return false;
  try {
    await unlink(lockPath);
    return true;
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
}

function parseClaimLockOwnerPid(rawText: string): number {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) return 0;
  const ownerPid = Number(trimmed);
  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) {
    throw new Error('CLAIM_WRITER_LOCK_INVALID');
  }
  return ownerPid;
}

function isLockOwnerProcessAlive(ownerPid: number): boolean {
  try {
    process.kill(ownerPid, 0);
    return true;
  } catch (probeError) {
    if ((probeError as NodeJS.ErrnoException).code === 'ESRCH') {
      return false;
    }
    throw new Error('CLAIM_WRITER_LOCK_UNVERIFIABLE');
  }
}

async function tryClearStaleLockFile(lockPath: string): Promise<boolean> {
  const inspected = await inspectClaimWriterLockFile(lockPath);
  if (inspected.status === 'missing') return true;
  if (inspected.status === 'unsafe') throw new Error('CLAIM_WRITER_LOCK_UNSAFE');
  if (inspected.status === 'unreadable') throw new Error('CLAIM_WRITER_LOCK_UNAVAILABLE');
  const ownerPid = parseClaimLockOwnerPid(inspected.rawText);
  if (ownerPid <= 0 || ownerPid === process.pid) return false;
  if (isLockOwnerProcessAlive(ownerPid)) return false;
  await unlinkClaimWriterLockIfSameInode(lockPath, inspected).catch(() => false);
  return true;
}

async function acquireClaimWriterLock(
  lockPath: string,
  lockTimeoutMs: number,
): Promise<PublishedClaimWriterLock> {
  const deadline = Date.now() + lockTimeoutMs;
  while (true) {
    try {
      return await publishClaimWriterLockFile(lockPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        if (error instanceof Error && error.message.startsWith('CLAIM_WRITER_LOCK_')) throw error;
        throw new Error('CLAIM_WRITER_LOCK_UNAVAILABLE');
      }
      if (await tryClearStaleLockFile(lockPath)) {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error('CLAIM_WRITER_LOCK_HELD');
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }
}

export async function withClaimWriterLock<T>(
  params: {
    root: string;
    lockTimeoutMs: number;
    fenceToken?: WriterFenceToken;
  },
  action: () => Promise<T>,
): Promise<T> {
  assertWriterFenceToken(params.fenceToken);
  const lockPath = path.join(params.root, CLAIM_WRITER_LOCK_FILENAME);
  const lock = await acquireClaimWriterLock(lockPath, params.lockTimeoutMs);
  try {
    return await action();
  } finally {
    try {
      await unlinkClaimWriterLockIfSameInode(lockPath, lock).catch(() => false);
    } finally {
      await lock.handle.close().catch(() => undefined);
    }
  }
}
