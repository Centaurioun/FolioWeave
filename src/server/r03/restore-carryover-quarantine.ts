import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DEFAULT_MAX_BYTES } from './backup-contracts.ts';
import {
  exists,
  isWithin,
  ownedByCurrentUser,
  requireAbsolute,
  requireDirectory,
  syncDirectory,
  syncTreeDirectories,
  writePrivateFile,
} from './backup-fs.ts';

const STREAM_CHUNK_BYTES = 64 * 1024;

export type CarryoverCategory =
  | 'execution-authority'
  | 'approval-hmac-key'
  | 'approval-records'
  | 'restored-approval-records'
  | 'approval-claims'
  | 'agent-proposals';

export interface QuarantinedCarryoverEntry {
  readonly category: CarryoverCategory;
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface LocalCarryoverTarget {
  readonly category: CarryoverCategory;
  readonly relativePath: string;
  readonly absolutePath: string;
}

export interface CarryoverQuarantineResult {
  readonly quarantineId: string;
  readonly quarantineRoot: string;
  readonly manifestPath: string;
  readonly totalBytes: number;
  readonly entries: readonly QuarantinedCarryoverEntry[];
}

interface CollectedCarryoverFile {
  readonly category: CarryoverCategory;
  readonly sourcePath: string;
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly dev: number;
  readonly ino: number;
}

function isOwnedSingleLinkRegularFile(stat: Stats): boolean {
  if (stat.isSymbolicLink() || !stat.isFile()) return false;
  if (stat.nlink !== 1) return false;
  return ownedByCurrentUser(stat.uid);
}

function isOwnedNonSymlinkDirectory(stat: Stats): boolean {
  if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
  return ownedByCurrentUser(stat.uid);
}

export async function resolveCarryoverQuarantineTarget(
  canonicalDataRoot: string,
  authorityRoot: string,
  quarantineDestination: string,
): Promise<string> {
  const targetInput = requireAbsolute(quarantineDestination, 'quarantine carryover directory');
  const targetParent = await requireDirectory(dirname(targetInput), 'quarantine parent');
  const target = join(targetParent, basename(targetInput));
  if (isWithin(canonicalDataRoot, target) || isWithin(target, canonicalDataRoot)) {
    throw new Error('Quarantine carryover directory must be outside the data root');
  }
  if (isWithin(authorityRoot, target) || isWithin(target, authorityRoot)) {
    throw new Error('Quarantine carryover directory must be outside the execution authority root');
  }
  const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error('Quarantine carryover directory must not be a symlink');
    }
    throw new Error('Quarantine carryover directory already exists');
  }
  if (await exists(target)) {
    throw new Error('Quarantine carryover directory already exists');
  }
  return target;
}

async function streamHashOwnedFileWithIdentity(
  filePath: string,
  maxBytes: number,
  label: string,
): Promise<{ sizeBytes: number; sha256: string; dev: number; ino: number }> {
  const before = await lstat(filePath);
  if (!isOwnedSingleLinkRegularFile(before) || before.size > maxBytes) {
    throw new Error(`PREMATURE_RESTORE_MARKER_REMOVAL: unsafe carry-over file cannot be quarantined (${label})`);
  }
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await handle.stat();
    if (!after.isFile() || after.nlink !== 1 || !ownedByCurrentUser(after.uid) ||
        after.dev !== before.dev || after.ino !== before.ino || after.size > maxBytes) {
      throw new Error(`PREMATURE_RESTORE_MARKER_REMOVAL: carry-over file changed while hashing (${label})`);
    }
    const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    const hasher = createHash('sha256');
    let sizeBytes = 0;
    while (true) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      sizeBytes += bytesRead;
      if (sizeBytes > maxBytes) {
        throw new Error(`PREMATURE_RESTORE_MARKER_REMOVAL: carry-over file exceeds size limit (${label})`);
      }
      hasher.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }
    if (sizeBytes !== after.size) {
      throw new Error(`PREMATURE_RESTORE_MARKER_REMOVAL: carry-over file changed while hashing (${label})`);
    }
    const finalStat = await lstat(filePath);
    if (!isOwnedSingleLinkRegularFile(finalStat) ||
        finalStat.dev !== after.dev || finalStat.ino !== after.ino || finalStat.size !== sizeBytes) {
      throw new Error(`PREMATURE_RESTORE_MARKER_REMOVAL: carry-over file changed while hashing (${label})`);
    }
    return { sizeBytes, sha256: hasher.digest('hex'), dev: after.dev, ino: after.ino };
  } finally {
    await handle.close();
  }
}

async function streamCopyOwnedFileAndVerify(
  candidate: CollectedCarryoverFile,
  destPath: string,
  maxBytes: number,
): Promise<void> {
  const srcHandle = await open(candidate.sourcePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let dstHandle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const srcStat = await srcHandle.stat();
    if (!srcStat.isFile() || srcStat.nlink !== 1 || !ownedByCurrentUser(srcStat.uid) ||
        srcStat.dev !== candidate.dev || srcStat.ino !== candidate.ino || srcStat.size !== candidate.sizeBytes) {
      throw new Error(`PREMATURE_RESTORE_MARKER_REMOVAL: carry-over file changed before quarantine copy (${candidate.relativePath})`);
    }
    const dstFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    dstHandle = await open(destPath, dstFlags, 0o600);
    const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    const hasher = createHash('sha256');
    let sizeBytes = 0;
    while (true) {
      const { bytesRead } = await srcHandle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      sizeBytes += bytesRead;
      if (sizeBytes > maxBytes) {
        throw new Error(`PREMATURE_RESTORE_MARKER_REMOVAL: carry-over file exceeds size limit (${candidate.relativePath})`);
      }
      const slice = bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
      hasher.update(slice);
      let written = 0;
      while (written < slice.length) {
        const res = await dstHandle.write(slice, written, slice.length - written);
        if (res.bytesWritten <= 0) {
          throw new Error(`PREMATURE_RESTORE_MARKER_REMOVAL: failed writing quarantined copy (${candidate.relativePath})`);
        }
        written += res.bytesWritten;
      }
    }
    const sha256 = hasher.digest('hex');
    if (sizeBytes !== candidate.sizeBytes || sha256 !== candidate.sha256) {
      throw new Error(`PREMATURE_RESTORE_MARKER_REMOVAL: quarantine copy integrity mismatch (${candidate.relativePath})`);
    }
    await dstHandle.sync();
    await dstHandle.close();
    dstHandle = undefined;
    await chmod(destPath, 0o600);
    await syncDirectory(dirname(destPath));
    const afterSrc = await lstat(candidate.sourcePath);
    if (afterSrc.dev !== candidate.dev || afterSrc.ino !== candidate.ino) {
      throw new Error(`PREMATURE_RESTORE_MARKER_REMOVAL: carry-over file changed during quarantine copy (${candidate.relativePath})`);
    }
    await unlink(candidate.sourcePath);
  } finally {
    if (dstHandle !== undefined) await dstHandle.close().catch(() => undefined);
    await srcHandle.close().catch(() => undefined);
  }
}

async function collectCarryoverTree(params: {
  category: CarryoverCategory;
  sourcePath: string;
  relativePath: string;
  files: CollectedCarryoverFile[];
  sourceDirsBottomUp: string[];
  emptyRelativeDirs: string[];
  maxBytes: number;
  runningTotalBytes: { value: number };
}): Promise<void> {
  const { category, sourcePath, relativePath, files, sourceDirsBottomUp, emptyRelativeDirs, maxBytes, runningTotalBytes } = params;
  const stat = await lstat(sourcePath);
  if (isOwnedSingleLinkRegularFile(stat)) {
    const identity = await streamHashOwnedFileWithIdentity(sourcePath, maxBytes - runningTotalBytes.value, relativePath);
    runningTotalBytes.value += identity.sizeBytes;
    if (runningTotalBytes.value > maxBytes) {
      throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: carry-over quarantine exceeds configured byte limit');
    }
    files.push({
      category,
      sourcePath,
      relativePath,
      sizeBytes: identity.sizeBytes,
      sha256: identity.sha256,
      dev: identity.dev,
      ino: identity.ino,
    });
    return;
  }
  if (!isOwnedNonSymlinkDirectory(stat)) {
    throw new Error(`PREMATURE_RESTORE_MARKER_REMOVAL: unsafe carry-over entry cannot be quarantined (${relativePath})`);
  }
  const names = (await readdir(sourcePath)).sort();
  if (names.length === 0) {
    emptyRelativeDirs.push(relativePath);
  } else {
    for (const name of names) {
      await collectCarryoverTree({
        category,
        sourcePath: join(sourcePath, name),
        relativePath: `${relativePath}/${name}`,
        files,
        sourceDirsBottomUp,
        emptyRelativeDirs,
        maxBytes,
        runningTotalBytes,
      });
    }
  }
  sourceDirsBottomUp.push(sourcePath);
}

async function ensurePrivateRelativeDir(root: string, relativeDir: string): Promise<void> {
  if (!relativeDir || relativeDir === '.') return;
  const parts = relativeDir.split('/');
  let cursor = root;
  for (const part of parts) {
    cursor = join(cursor, part);
    await mkdir(cursor, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    await chmod(cursor, 0o700);
  }
}

async function moveFileToQuarantine(
  candidate: CollectedCarryoverFile,
  destPath: string,
  maxBytes: number,
): Promise<void> {
  const current = await lstat(candidate.sourcePath);
  if (!isOwnedSingleLinkRegularFile(current) ||
      current.dev !== candidate.dev || current.ino !== candidate.ino || current.size !== candidate.sizeBytes) {
    throw new Error(`PREMATURE_RESTORE_MARKER_REMOVAL: carry-over file changed before quarantine (${candidate.relativePath})`);
  }
  try {
    await rename(candidate.sourcePath, destPath);
    await chmod(destPath, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    await streamCopyOwnedFileAndVerify(candidate, destPath, maxBytes);
  }
}

export async function quarantineLocalCarryoverArtifacts(params: {
  canonicalDataRoot: string;
  quarantineRoot: string;
  approvalStoreId: string;
  targets: readonly LocalCarryoverTarget[];
  now: () => Date;
  maxBytes?: number;
}): Promise<CarryoverQuarantineResult> {
  const { canonicalDataRoot, quarantineRoot, approvalStoreId, targets, now } = params;
  const maxBytes = params.maxBytes ?? DEFAULT_MAX_BYTES;

  const files: CollectedCarryoverFile[] = [];
  const sourceDirsBottomUp: string[] = [];
  const emptyRelativeDirs: string[] = [];
  const runningTotalBytes = { value: 0 };

  for (const target of targets) {
    await collectCarryoverTree({
      category: target.category,
      sourcePath: target.absolutePath,
      relativePath: target.relativePath,
      files,
      sourceDirsBottomUp,
      emptyRelativeDirs,
      maxBytes,
      runningTotalBytes,
    });
  }

  await mkdir(quarantineRoot, { mode: 0o700 });
  await chmod(quarantineRoot, 0o700);

  for (const emptyRel of emptyRelativeDirs) {
    await ensurePrivateRelativeDir(quarantineRoot, emptyRel);
  }

  const entries: QuarantinedCarryoverEntry[] = [];
  for (const file of files) {
    const relDir = dirname(file.relativePath);
    if (relDir !== '.') {
      await ensurePrivateRelativeDir(quarantineRoot, relDir);
    }
    const destPath = join(quarantineRoot, file.relativePath);
    await moveFileToQuarantine(file, destPath, maxBytes);
    entries.push({
      category: file.category,
      relativePath: file.relativePath,
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
    });
  }

  for (const sourceDir of sourceDirsBottomUp) {
    await rmdir(sourceDir);
  }

  await syncDirectory(canonicalDataRoot);
  await syncTreeDirectories(quarantineRoot);

  const quarantineId = randomUUID();
  const manifestPath = join(quarantineRoot, 'quarantine-manifest-v1.json');
  const manifestPayload = {
    schemaVersion: 1,
    format: 'folioweave-restore-carryover-quarantine-v1',
    quarantineId,
    createdAt: now().toISOString(),
    dataRoot: canonicalDataRoot,
    approvalStoreId,
    quarantinedCount: entries.length,
    totalBytes: runningTotalBytes.value,
    entries,
  };
  await writePrivateFile(manifestPath, Buffer.from(JSON.stringify(manifestPayload, null, 2)));
  await syncDirectory(quarantineRoot);

  return {
    quarantineId,
    quarantineRoot,
    manifestPath,
    totalBytes: runningTotalBytes.value,
    entries,
  };
}
