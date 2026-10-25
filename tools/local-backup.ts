import { createLocalBackup, restoreLocalBackup } from '../src/server/local-backup.ts';

async function main(): Promise<void> {
  const [operation, source, destination, ...extra] = process.argv.slice(2);
  if (extra.length || !source || !destination || (operation !== 'create' && operation !== 'restore')) {
    throw new Error('Usage: tsx tools/local-backup.ts create <workspace-dir> <new-backup-dir> | restore <backup-dir> <new-workspace-dir>');
  }
  const result = operation === 'create'
    ? await createLocalBackup(source, destination)
    : await restoreLocalBackup(source, destination);
  process.stdout.write(`${JSON.stringify({ backupId: result.backupId, fileCount: result.fileCount, totalBytes: result.totalBytes, manifestPath: result.manifestPath })}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Local backup operation failed'}\n`);
  process.exitCode = 1;
});
