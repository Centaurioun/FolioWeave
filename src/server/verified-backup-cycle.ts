import { isDeepStrictEqual } from 'node:util';
import { recordRecoveryPoint } from './recovery-vault.ts';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { createApplicationBackup, restoreApplicationBackup } from './local-backup.ts';

async function resolveRoots(source: string, vault: string) {
  if (!isAbsolute(source) || !isAbsolute(vault)) throw new Error('ABSOLUTE_DIRECTORIES_REQUIRED');
  const [root, parent] = await Promise.all([realpath(source), realpath(vault)]);
  const stat = await lstat(parent);
  if (root !== source || parent !== vault) throw new Error('PRIVATE_CANONICAL_VAULT_REQUIRED');
  if (!stat.isDirectory() || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) {
    throw new Error('PRIVATE_CANONICAL_VAULT_REQUIRED');
  }
  for (const path of [relative(root, parent), relative(parent, root)]) {
    if (path !== '..' && !path.startsWith('..' + sep)) throw new Error('VAULT_MUST_BE_SEPARATE');
  }
  return { root, parent };
}

export async function createRecoveryPoint(source: string, vault: string) {
  const { root, parent } = await resolveRoots(source, vault);
  const generation = join(parent, new Date().toISOString().replaceAll(':', '-') + '-' + randomUUID());
  await mkdir(generation, { mode: 0o700 });
  const backupRoot = join(generation, 'backup');
  const restoredRoot = join(generation, 'restored');
  const backup = await createApplicationBackup(root, backupRoot);
  const manifestSha256 = createHash('sha256').update(await readFile(backup.manifestPath)).digest('hex');
  const restored = await restoreApplicationBackup(backupRoot, restoredRoot, { dryRunRepositoryLoad: true });
  const review = restored.projectStoreVerification;
  const rechecked = createHash('sha256').update(await readFile(backup.manifestPath)).digest('hex');
  if (rechecked !== manifestSha256 || restored.backupId !== backup.backupId) throw new Error('RESTORE_IDENTITY_MISMATCH');
  if (restored.fileCount !== backup.fileCount || restored.totalBytes !== backup.totalBytes) throw new Error('RESTORE_IDENTITY_MISMATCH');
  if (!isDeepStrictEqual(backup.productionRecovery, restored.productionRecovery)) throw new Error('RESTORE_IDENTITY_MISMATCH');
  const verified = review?.repositoryDryRun.executed === true &&
    review.verifiedBlobTotalBytes === review.repositoryDryRun.totalBlobBytes;
  if (verified) await recordRecoveryPoint(generation, { version: 1, manifestSha256,
    backupId: backup.backupId, fileCount: backup.fileCount, totalBytes: backup.totalBytes });
  return { backupRoot, restoredRoot, manifestSha256, backupId: backup.backupId,
    fileCount: backup.fileCount, bytes: backup.totalBytes, repositoryLoad: review?.repositoryDryRun,
    validationStatus: verified ? 'restore-and-repository-load-verified' : 'restored-validation-incomplete',
    productionRecovery: restored.productionRecovery, verified, authorizationResetRequired: true, encrypted: false };
}
