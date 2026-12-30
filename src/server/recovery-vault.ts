import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, sep } from 'node:path';
import { z } from 'zod';
import { restoreApplicationBackup } from './local-backup.ts';

const receipt = z.object({
  version: z.literal(1), backupId: z.string().min(1).max(160),
  manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  fileCount: z.number().int().nonnegative(), totalBytes: z.number().int().nonnegative(),
}).strict();
const namePattern = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

async function privateDirectory(path: string) {
  const stat = await lstat(path);
  if (!isAbsolute(path) || !stat.isDirectory() || path === sep || stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) || await realpath(path) !== path) throw new Error('PRIVATE_DIRECTORY_REQUIRED');
}
async function privateBytes(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 ||
        (stat.mode & 0o077) || stat.size > limit) throw new Error('INVALID_RECOVERY_METADATA');
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error('RECOVERY_METADATA_CHANGED');
    return bytes.subarray(0, offset);
  } finally { await file.close(); }
}
export async function recordRecoveryPoint(generation: string, data: z.infer<typeof receipt>) {
  const bytes = JSON.stringify(receipt.parse(data));
  const file = await open(join(generation, 'restore-receipt.json'), 'wx', 0o600);
  try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
}
async function readPoint(root: string, name: string) {
  const path = join(root, name);
  await privateDirectory(path);
  await privateDirectory(join(path, 'backup'));
  const data = receipt.parse(JSON.parse((await privateBytes(join(path, 'restore-receipt.json'), 4096)).toString('utf8')));
  const bytes = await privateBytes(join(path, 'backup', 'application-backup-manifest-v1.json'), 64 * 1024 * 1024);
  if (createHash('sha256').update(bytes).digest('hex') !== data.manifestSha256) throw new Error('MANIFEST_CHANGED');
  return data;
}

export async function recoverLatest(vault: string, destinationParent: string) {
  await privateDirectory(vault);
  await privateDirectory(destinationParent);
  if (vault === destinationParent || vault.startsWith(destinationParent + sep) ||
      destinationParent.startsWith(vault + sep)) throw new Error('SEPARATE_RECOVERY_PARENT_REQUIRED');
  const names = (await readdir(vault)).filter(name => namePattern.test(name)).sort().reverse();
  const skipped: Array<{ name: string; reason: string }> = [];
  for (const name of names.slice(0, 12)) {
    const destination = join(destinationParent, 'recovered-' + randomUUID());
    let data;
    try { data = await readPoint(vault, name); }
    catch { skipped.push({ name, reason: 'receipt-or-manifest-unavailable' }); continue; }
    try {
      const restored = await restoreApplicationBackup(join(vault, name, 'backup'), destination, { dryRunRepositoryLoad: true });
      const review = restored.projectStoreVerification;
      if (restored.backupId !== data.backupId || restored.fileCount !== data.fileCount || restored.totalBytes !== data.totalBytes ||
          !review?.repositoryDryRun.executed || review.repositoryDryRun.totalBlobBytes !== review.verifiedBlobTotalBytes ||
          (await readPoint(vault, name)).manifestSha256 !== data.manifestSha256) {
        throw new Error('RESTORED_COPY_REQUIRES_REVIEW');
      }
      return { verified: true, generation: name, destination, skipped, usedOlderGeneration: skipped.length > 0,
        activated: false, authorizationResetRequired: true, ...data };
    } catch (error) {
      const published = await lstat(destination).then(() => true, e => {
        if (e.code !== 'ENOENT') throw e;
        return false;
      });
      if (published) return { verified: false, activated: false, destination, skipped, reason: 'inspect-published-copy' };
      if (error && typeof error === 'object' && 'code' in error &&
          ['ENOSPC', 'EROFS', 'EDQUOT', 'EIO', 'EMFILE'].includes(String(error.code))) throw error;
      skipped.push({ name, reason: 'restore-failed' });
    }
  }
  return { verified: false, activated: false, skipped, olderGenerationsRemaining: names.length > skipped.length };
}
