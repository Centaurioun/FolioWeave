import { recoverLatest } from '../src/server/recovery-vault.ts';
import { createRecoveryPoint } from '../src/server/verified-backup-cycle.ts';
import {
  completeRestoreReprovision,
  createApplicationBackup,
  createLocalBackup,
  quarantineOrphanArtifacts,
  restoreApplicationBackup,
  restoreLocalBackup,
} from '../src/server/local-backup.ts';

const USAGE =
  'Usage: tsx tools/local-backup.ts create <workspace-dir> <new-backup-dir> | ' +
  'restore <backup-dir> <new-workspace-dir> | create-application <data-root> <new-backup-dir> | ' +
  'restore-application <backup-dir> <new-data-root> | recovery-point <offline-data-root> <private-vault> | ' +
  'recover-latest <private-vault> <separate-private-parent> [nextCursor] | ' +
  'quarantine-orphans <data-root> <new-quarantine-dir> | ' +
  'reprovision-restored <restored-data-root> [--init-missing] [--authority-root <dir>] [--approval-store <file>]';

async function runVaultOperation(
  operation: string,
  source: string,
  destination: string,
  extra: string[],
): Promise<boolean> {
  if (operation === 'recover-latest' && extra.length <= 1) {
    const result = await recoverLatest(source, destination, extra[0]);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.verified) process.exitCode = 2;
    return true;
  }
  if (operation === 'recovery-point' && extra.length === 0) {
    const point = await createRecoveryPoint(source, destination);
    process.stdout.write(`${JSON.stringify(point)}\n`);
    if (!point.verified) process.exitCode = 2;
    return true;
  }
  return false;
}

interface ReprovisionCliOptions {
  initializeIfMissing: boolean;
  authorityRoot?: string;
  approvalStorePath?: string;
}

function parseReprovisionCliArgs(args: readonly string[]): ReprovisionCliOptions | null {
  const parsed: ReprovisionCliOptions = { initializeIfMissing: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--init-missing') {
      if (parsed.initializeIfMissing) return null;
      parsed.initializeIfMissing = true;
      continue;
    }
    if (arg === '--authority-root') {
      const value = args[index + 1];
      if (!value || parsed.authorityRoot !== undefined) return null;
      parsed.authorityRoot = value;
      index += 1;
      continue;
    }
    if (arg === '--approval-store') {
      const value = args[index + 1];
      if (!value || parsed.approvalStorePath !== undefined) return null;
      parsed.approvalStorePath = value;
      index += 1;
      continue;
    }
    return null;
  }
  return parsed;
}

async function runMaintenanceOperation(
  operation: string,
  source: string,
  destination: string | undefined,
  extra: string[],
): Promise<boolean> {
  if (operation === 'quarantine-orphans' && destination && extra.length === 0) {
    const result = await quarantineOrphanArtifacts(source, destination);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return true;
  }
  if (operation === 'reprovision-restored') {
    const reprovisionArgs = destination === undefined ? extra : [destination, ...extra];
    const parsed = parseReprovisionCliArgs(reprovisionArgs);
    if (!parsed) return false;
    const result = await completeRestoreReprovision(source, parsed);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return true;
  }
  return false;
}

async function runBackupOrRestore(operation: string, source: string, destination: string): Promise<void> {
  const result = operation === 'create'
    ? await createLocalBackup(source, destination)
    : operation === 'restore'
      ? await restoreLocalBackup(source, destination)
      : operation === 'create-application'
        ? await createApplicationBackup(source, destination)
        : await restoreApplicationBackup(source, destination);
  process.stdout.write(`${JSON.stringify({
    backupId: result.backupId,
    fileCount: result.fileCount,
    totalBytes: result.totalBytes,
    manifestPath: result.manifestPath,
    applicationEncryptionAtRest: 'not-implemented',
  })}\n`);
}

async function main(): Promise<void> {
  const [operation, source, destination, ...extra] = process.argv.slice(2);
  if (!operation || !source) throw new Error(USAGE);
  if (await runMaintenanceOperation(operation, source, destination, extra)) return;
  if (!destination) throw new Error(USAGE);
  if (await runVaultOperation(operation, source, destination, extra)) return;
  const standardOps = ['create', 'restore', 'create-application', 'restore-application'];
  if (extra.length > 0 || !standardOps.includes(operation)) {
    throw new Error(USAGE);
  }
  await runBackupOrRestore(operation, source, destination);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Local backup operation failed'}\n`);
  process.exitCode = 1;
});
