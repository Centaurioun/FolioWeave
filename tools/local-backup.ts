import { recoverLatest } from '../src/server/recovery-vault.ts';
import { createRecoveryPoint } from '../src/server/verified-backup-cycle.ts';
import { createApplicationBackup, createLocalBackup, restoreApplicationBackup, restoreLocalBackup } from '../src/server/local-backup.ts';

const USAGE = 'Usage: tsx tools/local-backup.ts create <workspace-dir> <new-backup-dir> | restore <backup-dir> <new-workspace-dir> | create-application [--exclude-orphan-artifacts] <data-root> <new-backup-dir> | restore-application <backup-dir> <new-data-root> | recovery-point <offline-data-root> <private-vault> | recover-latest <private-vault> <separate-private-parent> [nextCursor]';

const VALID_OPERATIONS = new Set([
  'create',
  'restore',
  'create-application',
  'restore-application',
  'recovery-point',
  'recover-latest',
]);

async function main(): Promise<void> {
  const [operation, ...args] = process.argv.slice(2);
  if (!VALID_OPERATIONS.has(operation ?? '')) {
    throw new Error(USAGE);
  }
  let excludeOrphanArtifacts = false;
  const positional: string[] = [];
  for (const arg of args) {
    if (arg === '--exclude-orphan-artifacts') {
      if (excludeOrphanArtifacts) throw new Error(USAGE);
      excludeOrphanArtifacts = true;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(USAGE);
    }
    positional.push(arg);
  }
  const maxPositional = operation === 'recover-latest' ? 3 : 2;
  if (positional.length < 2 || positional.length > maxPositional) {
    throw new Error(USAGE);
  }
  if (excludeOrphanArtifacts && operation !== 'create-application') {
    throw new Error(`--exclude-orphan-artifacts is only supported for create-application. ${USAGE}`);
  }
  const [source, destination, nextCursor] = positional as [string, string, string | undefined];
  if (operation === 'recover-latest') {
    const result = await recoverLatest(source, destination, nextCursor);
    process.stdout.write(JSON.stringify(result) + '\n');
    if (!result.verified) process.exitCode = 2;
    return;
  }
  if (operation === 'recovery-point') {
    const point = await createRecoveryPoint(source, destination);
    process.stdout.write(JSON.stringify(point) + '\n');
    if (!point.verified) process.exitCode = 2;
    return;
  }
  const result = operation === 'create'
    ? await createLocalBackup(source, destination)
    : operation === 'restore'
      ? await restoreLocalBackup(source, destination)
      : operation === 'create-application'
        ? await createApplicationBackup(source, destination, excludeOrphanArtifacts ? { excludeOrphanArtifacts: true } : undefined)
        : await restoreApplicationBackup(source, destination);
  process.stdout.write(`${JSON.stringify({
    backupId: result.backupId,
    fileCount: result.fileCount,
    totalBytes: result.totalBytes,
    manifestPath: result.manifestPath,
    ...(result.excludedOrphanArtifacts !== undefined ? { excludedOrphanArtifacts: result.excludedOrphanArtifacts } : {}),
    applicationEncryptionAtRest: 'not-implemented',
  })}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Local backup operation failed'}\n`);
  process.exitCode = 1;
});
