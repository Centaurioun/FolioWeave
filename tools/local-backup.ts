import { recoverLatest } from '../src/server/recovery-vault.ts';
import { createRecoveryPoint } from '../src/server/verified-backup-cycle.ts';
import { createApplicationBackup, createLocalBackup, restoreApplicationBackup, restoreLocalBackup } from '../src/server/local-backup.ts';

async function main(): Promise<void> {
  const [operation, source, destination, ...extra] = process.argv.slice(2);
  if (operation === 'recover-latest' && extra.length <= 1 && source && destination) {
    const result = await recoverLatest(source, destination, extra[0]);
    process.stdout.write(JSON.stringify(result) + '\n');
    if (!result.verified) process.exitCode = 2;
    return;
  }
  if (operation === 'recovery-point' && !extra.length && source && destination) {
    const point = await createRecoveryPoint(source, destination);
    process.stdout.write(JSON.stringify(point) + '\n');
    if (!point.verified) process.exitCode = 2;
    return;
  }
  if (extra.length || !source || !destination || !['create', 'restore', 'create-application', 'restore-application'].includes(operation ?? '')) {
    throw new Error('Usage: tsx tools/local-backup.ts create <workspace-dir> <new-backup-dir> | restore <backup-dir> <new-workspace-dir> | create-application <data-root> <new-backup-dir> | restore-application <backup-dir> <new-data-root> | recovery-point <offline-data-root> <private-vault> | recover-latest <private-vault> <separate-private-parent> [nextCursor]');
  }
  const result = operation === 'create'
    ? await createLocalBackup(source, destination)
    : operation === 'restore'
      ? await restoreLocalBackup(source, destination)
      : operation === 'create-application'
        ? await createApplicationBackup(source, destination)
        : await restoreApplicationBackup(source, destination);
  process.stdout.write(`${JSON.stringify({ backupId: result.backupId, fileCount: result.fileCount, totalBytes: result.totalBytes, manifestPath: result.manifestPath, applicationEncryptionAtRest: 'not-implemented' })}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Local backup operation failed'}\n`);
  process.exitCode = 1;
});
