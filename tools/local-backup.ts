import { createApplicationBackup, createLocalBackup, restoreApplicationBackup, restoreLocalBackup } from '../src/server/local-backup.ts';

const USAGE = 'Usage: tsx tools/local-backup.ts create <workspace-dir> <new-backup-dir> | restore <backup-dir> <new-workspace-dir> | create-application [--exclude-orphan-artifacts] <data-root> <new-backup-dir> | restore-application <backup-dir> <new-data-root>';

async function main(): Promise<void> {
  const [operation, ...args] = process.argv.slice(2);
  if (!['create', 'restore', 'create-application', 'restore-application'].includes(operation ?? '')) {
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
  if (positional.length !== 2) {
    throw new Error(USAGE);
  }
  if (excludeOrphanArtifacts && operation !== 'create-application') {
    throw new Error(`--exclude-orphan-artifacts is only supported for create-application. ${USAGE}`);
  }
  const [source, destination] = positional as [string, string];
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
