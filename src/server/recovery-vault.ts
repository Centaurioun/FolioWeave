import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { type FileHandle, lstat, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, sep } from 'node:path';
import { z } from 'zod';
import { restoreApplicationBackup } from './local-backup.ts';

const receipt = z.object({
  version: z.literal(1),
  backupId: z.string().min(1).max(160),
  manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
}).strict();
const namePattern = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d[.-]\d{3}Z-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const FATAL_RECOVERY_ERROR_CODES = new Set(['ENOSPC', 'EROFS', 'EDQUOT', 'EIO', 'EMFILE']);

type RecoveryReceipt = z.infer<typeof receipt>;
type RestoredBackupResult = Awaited<ReturnType<typeof restoreApplicationBackup>>;
type SkippedGeneration = { name: string; reason: string };

function isOwnedPrivateEntry(stat: Stats): boolean {
  const expectedUid = process.getuid?.();
  if (stat.uid !== expectedUid) return false;
  return (stat.mode & 0o077) === 0;
}

function isValidPrivateDirStat(stat: Stats): boolean {
  return stat.isDirectory() && isOwnedPrivateEntry(stat);
}

async function privateDirectory(dirPath: string): Promise<void> {
  if (!isAbsolute(dirPath) || dirPath === sep) throw new Error('PRIVATE_DIRECTORY_REQUIRED');
  const stat = await lstat(dirPath);
  if (!isValidPrivateDirStat(stat)) throw new Error('PRIVATE_DIRECTORY_REQUIRED');
  if (await realpath(dirPath) !== dirPath) throw new Error('PRIVATE_DIRECTORY_REQUIRED');
}

function isValidRecoveryFileStat(stat: Stats, limit: number): boolean {
  if (!stat.isFile() || stat.nlink !== 1) return false;
  if (!isOwnedPrivateEntry(stat)) return false;
  return stat.size <= limit;
}

async function readBoundedBytes(file: FileHandle, expectedSize: number): Promise<Buffer> {
  const bytes = Buffer.alloc(expectedSize + 1);
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  if (offset !== expectedSize) throw new Error('RECOVERY_METADATA_CHANGED');
  return bytes.subarray(0, offset);
}

async function privateBytes(filePath: string, limit: number): Promise<Buffer> {
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!isValidRecoveryFileStat(stat, limit)) throw new Error('INVALID_RECOVERY_METADATA');
    return await readBoundedBytes(file, stat.size);
  } finally {
    await file.close();
  }
}

export async function recordRecoveryPoint(generation: string, data: z.infer<typeof receipt>) {
  const bytes = JSON.stringify(receipt.parse(data));
  const file = await open(join(generation, 'restore-receipt.json'), 'wx', 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
}

async function readPoint(root: string, name: string): Promise<RecoveryReceipt> {
  const genPath = join(root, name);
  await privateDirectory(genPath);
  await privateDirectory(join(genPath, 'backup'));
  const data = receipt.parse(JSON.parse((await privateBytes(join(genPath, 'restore-receipt.json'), 4096)).toString('utf8')));
  const bytes = await privateBytes(join(genPath, 'backup', 'application-backup-manifest-v1.json'), 64 * 1024 * 1024);
  if (createHash('sha256').update(bytes).digest('hex') !== data.manifestSha256) throw new Error('MANIFEST_CHANGED');
  return data;
}

function pathsOverlap(first: string, second: string): boolean {
  if (first === second) return true;
  if (first.startsWith(second + sep)) return true;
  return second.startsWith(first + sep);
}

function matchesReceiptTotals(restored: RestoredBackupResult, data: RecoveryReceipt): boolean {
  if (restored.backupId !== data.backupId) return false;
  if (restored.fileCount !== data.fileCount) return false;
  return restored.totalBytes === data.totalBytes;
}

function hasVerifiedRepositoryDryRun(restored: RestoredBackupResult): boolean {
  const review = restored.projectStoreVerification;
  if (!review) return false;
  if (!review.repositoryDryRun.executed) return false;
  return review.repositoryDryRun.totalBlobBytes === review.verifiedBlobTotalBytes;
}

async function verifyRestoredGeneration(
  vault: string,
  name: string,
  restored: RestoredBackupResult,
  data: RecoveryReceipt,
): Promise<void> {
  if (!matchesReceiptTotals(restored, data)) throw new Error('RESTORED_COPY_REQUIRES_REVIEW');
  if (!hasVerifiedRepositoryDryRun(restored)) throw new Error('RESTORED_COPY_REQUIRES_REVIEW');
  const rechecked = await readPoint(vault, name);
  if (rechecked.manifestSha256 !== data.manifestSha256) throw new Error('RESTORED_COPY_REQUIRES_REVIEW');
}

function isEnoentError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  return 'code' in error && error.code === 'ENOENT';
}

function isFatalRecoveryError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (!('code' in error)) return false;
  return FATAL_RECOVERY_ERROR_CODES.has(String(error.code));
}

async function isDestinationPublished(destination: string): Promise<boolean> {
  try {
    await lstat(destination);
    return true;
  } catch (error) {
    if (isEnoentError(error)) return false;
    throw error;
  }
}

async function tryRecoverGeneration(
  vault: string,
  destinationParent: string,
  name: string,
  skipped: SkippedGeneration[],
) {
  const destination = join(destinationParent, 'recovered-' + randomUUID());
  let data: RecoveryReceipt;
  try {
    data = await readPoint(vault, name);
  } catch (error) {
    if (isFatalRecoveryError(error)) throw error;
    skipped.push({ name, reason: 'receipt-or-manifest-unavailable' });
    return null;
  }
  try {
    const restored = await restoreApplicationBackup(join(vault, name, 'backup'), destination, { dryRunRepositoryLoad: true });
    await verifyRestoredGeneration(vault, name, restored, data);
    return {
      verified: true,
      generation: name,
      destination,
      skipped,
      usedOlderGeneration: skipped.length > 0,
      activated: false,
      authorizationResetRequired: true,
      productionRecovery: restored.productionRecovery,
      ...data,
    };
  } catch (error) {
    if (await isDestinationPublished(destination)) {
      return { verified: false, activated: false, destination, skipped, reason: 'inspect-published-copy' };
    }
    if (isFatalRecoveryError(error)) throw error;
    skipped.push({ name, reason: 'restore-failed' });
    return null;
  }
}

function compareGenerationNamesDesc(a: string, b: string): number {
  // The writer uses ISO milliseconds. Accept earlier hyphen-form names as well.
  const left = a.slice(0, 19) + a.slice(20);
  const right = b.slice(0, 19) + b.slice(20);
  return left < right ? 1 : left > right ? -1 : a.localeCompare(b);
}

function parseGenerationCursorOffset(
  cursor: string | undefined,
  snapshot: string,
  totalGenerations: number,
): number {
  if (cursor === undefined) return 0;
  const offset = Number(cursor.split('.')[1]);
  const validOffset = Number.isSafeInteger(offset) && offset >= 12 && offset % 12 === 0 && offset < totalGenerations;
  if (!validOffset || cursor !== `${snapshot}.${offset}`) {
    throw new Error('RESTART_RECOVERY_SEARCH');
  }
  return offset;
}

export async function recoverLatest(vault: string, destinationParent: string, cursor?: string) {
  await privateDirectory(vault);
  await privateDirectory(destinationParent);
  if (pathsOverlap(vault, destinationParent)) throw new Error('SEPARATE_RECOVERY_PARENT_REQUIRED');
  const names = (await readdir(vault))
    .filter((name) => namePattern.test(name))
    .sort(compareGenerationNamesDesc);
  const snapshot = createHash('sha256').update(JSON.stringify([vault, destinationParent, names])).digest('hex');
  const offset = parseGenerationCursorOffset(cursor, snapshot, names.length);
  const skipped: SkippedGeneration[] = [];
  for (const name of names.slice(offset, offset + 12)) {
    const outcome = await tryRecoverGeneration(vault, destinationParent, name, skipped);
    if (outcome) {
      return {
        ...outcome,
        previouslySkipped: offset,
        ...(outcome.verified ? { usedOlderGeneration: offset > 0 || skipped.length > 0 } : {}),
      };
    }
  }
  const next = offset + skipped.length;
  return {
    verified: false,
    activated: false,
    skipped,
    previouslySkipped: offset,
    olderGenerationsRemaining: names.length > next,
    nextCursor: names.length > next ? `${snapshot}.${next}` : null,
  };
}
