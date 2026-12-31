import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readFile, rm, type FileHandle } from 'node:fs/promises';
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

export async function openPrivateClaimJournalReadHandle(filePath: string): Promise<{
  handle: FileHandle;
  stat: Stats;
}> {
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
    return { handle, stat: after };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

export async function readExact(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
  if (length === 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await handle.read(buffer, total, length - total, offset + total);
    if (bytesRead <= 0) throw new Error('Unexpected EOF while reading approval claim journal');
    total += bytesRead;
  }
  return buffer;
}

export async function readClaimJournalBoundaryLine(params: {
  handle: FileHandle;
  byteOffset: number;
  lineByteLength: number;
  onInvalidSpan: () => Error;
  onDiverged: () => Error;
}): Promise<string> {
  const { handle, byteOffset, lineByteLength, onInvalidSpan, onDiverged } = params;
  if (lineByteLength <= 0 || lineByteLength > byteOffset) {
    throw onInvalidSpan();
  }
  const lineStart = byteOffset - lineByteLength;
  const readStart = lineStart > 0 ? lineStart - 1 : 0;
  const readLen = lineByteLength + (lineStart > 0 ? 1 : 0);
  const slice = await readExact(handle, readStart, readLen);
  if (slice.at(-1) !== 0x0a || (lineStart > 0 && slice[0] !== 0x0a)) {
    throw onDiverged();
  }
  return slice.subarray(lineStart > 0 ? 1 : 0, slice.length - 1).toString('utf8');
}

export async function readPrivateClaimJournalFile(filePath: string): Promise<Buffer> {
  const { handle } = await openPrivateClaimJournalReadHandle(filePath);
  try {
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
  line: string | Buffer;
  expectedSize?: number;
  fenceToken?: WriterFenceToken;
  fault?: (point: string) => void | Promise<void>;
  onWriteOrSyncError: () => void;
}): Promise<{ dev: number; ino: number }> {
  return fencedAppendJournalLine({
    journalPath: params.journalPath,
    line: params.line,
    expectedSize: params.expectedSize,
    fenceToken: params.fenceToken,
    invalidFileMessage: 'Approval claim journal must be a private regular file',
    changedDuringOpenMessage: 'Approval claim journal changed during open',
    onBeforeWrite: () => params.fault?.('claim-journal-before-write'),
    onAfterWrite: () => params.fault?.('claim-journal-write'),
    onAfterSync: () => params.fault?.('claim-journal-sync'),
    onWriteOrSyncError: params.onWriteOrSyncError,
  });
}

async function tryCreateExclusiveLockFile(lockPath: string): Promise<FileHandle> {
  const handle = await open(
    lockPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  const stat = await handle.stat();
  if (!isPrivateRegularStat(stat)) {
    await handle.close().catch(() => undefined);
    throw new Error('CLAIM_WRITER_LOCK_UNSAFE');
  }
  await handle.writeFile(`${process.pid}\n`);
  await handle.sync();
  return handle;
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
  const lockInfo = await lstat(lockPath).catch(() => null);
  if (!lockInfo) return true;
  if (!isPrivateRegularLstat(lockInfo)) {
    throw new Error('CLAIM_WRITER_LOCK_UNSAFE');
  }
  const rawPid = await readFile(lockPath, 'utf8').catch(() => '');
  const trimmed = rawPid.trim();
  const ownerPid = Number(trimmed);
  if (trimmed.length > 0 && (!Number.isSafeInteger(ownerPid) || ownerPid <= 0)) {
    throw new Error('CLAIM_WRITER_LOCK_INVALID');
  }
  if (ownerPid > 0 && ownerPid !== process.pid && !isLockOwnerProcessAlive(ownerPid)) {
    await rm(lockPath, { force: true }).catch(() => undefined);
    return true;
  }
  return false;
}

async function acquireClaimWriterLock(lockPath: string, lockTimeoutMs: number): Promise<FileHandle> {
  const deadline = Date.now() + lockTimeoutMs;
  while (true) {
    try {
      return await tryCreateExclusiveLockFile(lockPath);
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
  const lockHandle = await acquireClaimWriterLock(lockPath, params.lockTimeoutMs);
  try {
    return await action();
  } finally {
    await lockHandle.close().catch(() => undefined);
    await rm(lockPath, { force: true }).catch(() => undefined);
  }
}
