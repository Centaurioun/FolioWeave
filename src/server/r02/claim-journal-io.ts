import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { fencedAppendJournalLine, fencedAtomicReplaceFile } from '../fenced-persistence.ts';
import {
  inspectPidLockFile,
  publishPidLockFile,
  releaseWriterLock,
  unlinkLockIfSameInode,
  WriterLockUnsafeError,
} from '../store-writer-lock.ts';
import { assertWriterFenceToken, type WriterFenceToken } from '../writer-authority.ts';

export const CLAIM_JOURNAL_FILENAME = 'approval-claims.journal';
export const CLAIM_WRITER_LOCK_FILENAME = 'claims.writer-lock';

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
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0) {
    throw new Error(`Approval claim journal file is not private and regular: ${path.basename(filePath)}`);
  }
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await handle.stat();
    if (!after.isFile() || after.nlink !== 1 || (after.mode & 0o077) !== 0 ||
        before.dev !== after.dev || before.ino !== after.ino) {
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
      if (!['EINVAL', 'ENOTSUP', 'EISDIR', 'ENOSYS'].includes(String(code))) throw error;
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
    if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino ||
        after.nlink !== 1 || (after.mode & 0o077) !== 0) {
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

async function acquireClaimWriterLock(lockPath: string, lockTimeoutMs: number) {
  const deadline = Date.now() + lockTimeoutMs;
  while (true) {
    try {
      return await publishPidLockFile(lockPath);
    } catch (error) {
      if (error instanceof WriterLockUnsafeError) throw new Error('CLAIM_WRITER_LOCK_UNSAFE');
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        if (error instanceof Error && error.message.startsWith('CLAIM_WRITER_LOCK_')) throw error;
        throw new Error('CLAIM_WRITER_LOCK_UNAVAILABLE');
      }
      const inspected = await inspectPidLockFile(lockPath);
      if (inspected.status === 'missing') continue;
      if (inspected.status === 'unsafe') throw new Error('CLAIM_WRITER_LOCK_UNSAFE');
      if (inspected.status === 'unreadable') throw new Error('CLAIM_WRITER_LOCK_UNAVAILABLE');
      const trimmed = inspected.rawText.trim();
      const ownerPid = Number(trimmed);
      if (trimmed.length > 0 && (!Number.isSafeInteger(ownerPid) || ownerPid <= 0)) {
        throw new Error('CLAIM_WRITER_LOCK_INVALID');
      }
      if (ownerPid > 0 && ownerPid !== process.pid) {
        let alive = true;
        try {
          process.kill(ownerPid, 0);
        } catch (probeError) {
          if ((probeError as NodeJS.ErrnoException).code === 'ESRCH') {
            alive = false;
          } else {
            throw new Error('CLAIM_WRITER_LOCK_UNVERIFIABLE');
          }
        }
        if (!alive) {
          await unlinkLockIfSameInode(lockPath, inspected).catch(() => false);
          continue;
        }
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
    await releaseWriterLock(lockPath, lockHandle);
  }
}
