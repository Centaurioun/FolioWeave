import {
  auditApplicationArtifacts,
  cleanupApplicationArtifacts,
} from '../src/server/artifact-audit-cleanup.ts';
import { recoverLatest } from '../src/server/recovery-vault.ts';
import { createRecoveryPoint } from '../src/server/verified-backup-cycle.ts';
import {
  createApplicationBackup,
  createLocalBackup,
  restoreApplicationBackup,
  restoreLocalBackup,
} from '../src/server/local-backup.ts';

const USAGE =
  'Usage: tsx tools/local-backup.ts create <workspace-dir> <new-backup-dir> | ' +
  'restore <backup-dir> <new-workspace-dir> | ' +
  'create-application <data-root> <new-backup-dir> | ' +
  'restore-application <backup-dir> <new-data-root> | ' +
  'recovery-point <offline-data-root> <private-vault> | ' +
  'recover-latest <private-vault> <separate-private-parent> [nextCursor] | ' +
  'audit-artifacts <data-root> | ' +
  'cleanup-artifacts <data-root> [--dry-run] [--confirm-quarantine-orphans] [--quarantine-dir <new-dir>] [--confirm-cleanup-derivatives]';

async function main(): Promise<void> {
  const [operation, ...args] = process.argv.slice(2);
  if (operation === 'audit-artifacts') {
    const [dataRoot, ...extra] = args;
    if (!dataRoot || extra.length > 0) throw new Error(USAGE);
    const result = await auditApplicationArtifacts(dataRoot);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  if (operation === 'cleanup-artifacts') {
    const [dataRoot, ...flags] = args;
    if (!dataRoot) throw new Error(USAGE);
    let dryRun: boolean | undefined;
    let confirmQuarantineOrphans = false;
    let confirmCleanupDerivatives = false;
    let quarantineDir: string | undefined;
    for (let i = 0; i < flags.length; i += 1) {
      const flag = flags[i];
      if (flag === '--dry-run') {
        dryRun = true;
      } else if (flag === '--confirm-quarantine-orphans') {
        confirmQuarantineOrphans = true;
      } else if (flag === '--confirm-cleanup-derivatives') {
        confirmCleanupDerivatives = true;
      } else if (flag === '--quarantine-dir') {
        const value = flags[i + 1];
        if (!value || value.startsWith('--')) throw new Error(USAGE);
        quarantineDir = value;
        i += 1;
      } else {
        throw new Error(USAGE);
      }
    }
    const result = await cleanupApplicationArtifacts(dataRoot, {
      ...(dryRun !== undefined ? { dryRun } : {}),
      confirmQuarantineOrphans,
      confirmCleanupDerivatives,
      ...(quarantineDir ? { quarantineDir } : {}),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  const [source, destination, ...extra] = args;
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
    throw new Error(USAGE);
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
