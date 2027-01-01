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
  'reprovision-restored <restored-data-root> [--init-missing] [--quarantine-carryover <new-quarantine-dir>] [--authority-root <dir>] [--approval-store <file>]';

function parseReprovisionFlags(args: readonly string[]): {
  initializeIfMissing: boolean;
  quarantineCarryoverDir?: string;
  authorityRoot?: string;
  approvalStorePath?: string;
} {
  let initializeIfMissing = false;
  let quarantineCarryoverDir: string | undefined;
  let authorityRoot: string | undefined;
  let approvalStorePath: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (flag === '--init-missing') {
      initializeIfMissing = true;
      continue;
    }
    if (flag === '--quarantine-carryover' || flag === '--authority-root' || flag === '--approval-store') {
      const value = args[i + 1];
      if (!value || value.startsWith('--')) throw new Error(USAGE);
      i += 1;
      if (flag === '--quarantine-carryover') {
        if (quarantineCarryoverDir !== undefined) throw new Error(USAGE);
        quarantineCarryoverDir = value;
      } else if (flag === '--authority-root') {
        if (authorityRoot !== undefined) throw new Error(USAGE);
        authorityRoot = value;
      } else {
        if (approvalStorePath !== undefined) throw new Error(USAGE);
        approvalStorePath = value;
      }
      continue;
    }
    throw new Error(USAGE);
  }
  return {
    initializeIfMissing,
    ...(quarantineCarryoverDir !== undefined ? { quarantineCarryoverDir } : {}),
    ...(authorityRoot !== undefined ? { authorityRoot } : {}),
    ...(approvalStorePath !== undefined ? { approvalStorePath } : {}),
  };
}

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
    const flagArgs = destination !== undefined ? [destination, ...extra] : extra;
    const options = parseReprovisionFlags(flagArgs);
    const result = await completeRestoreReprovision(source, options);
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
    ...('productionRecovery' in result ? { productionRecovery: result.productionRecovery } : {}),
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
