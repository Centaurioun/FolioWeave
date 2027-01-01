import { recoverLatest } from '../src/server/recovery-vault.ts';
import { createRecoveryPoint } from '../src/server/verified-backup-cycle.ts';
import {
  completeRestoreReprovision,
  createApplicationBackup,
  createLocalBackup,
  quarantineOrphanArtifacts,
  restoreApplicationBackup,
  restoreLocalBackup,
  type CompleteRestoreReprovisionOptions,
} from '../src/server/local-backup.ts';

const USAGE =
  'Usage: tsx tools/local-backup.ts create <workspace-dir> <new-backup-dir> | ' +
  'restore <backup-dir> <new-workspace-dir> | create-application <data-root> <new-backup-dir> | ' +
  'restore-application <backup-dir> <new-data-root> | recovery-point <offline-data-root> <private-vault> | ' +
  'recover-latest <private-vault> <separate-private-parent> [nextCursor] | ' +
  'quarantine-orphans <data-root> <new-quarantine-dir> | ' +
  'reprovision-restored <restored-data-root> [--init-missing] [--authority-root <dir>] [--approval-store <file>] [--previous-key-sha256 <hex>]';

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

function parseReprovisionArgs(args: string[]): CompleteRestoreReprovisionOptions {
  let initializeIfMissing = false;
  let authorityRoot: string | undefined;
  let approvalStorePath: string | undefined;
  let previousKeySha256: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--init-missing') {
      if (initializeIfMissing) throw new Error(USAGE);
      initializeIfMissing = true;
      continue;
    }
    const next = args[i + 1];
    if (!next || next.startsWith('--')) throw new Error(USAGE);
    if (arg === '--authority-root' && authorityRoot === undefined) {
      authorityRoot = next;
      i += 1;
    } else if (arg === '--approval-store' && approvalStorePath === undefined) {
      approvalStorePath = next;
      i += 1;
    } else if (arg === '--previous-key-sha256' && previousKeySha256 === undefined) {
      previousKeySha256 = next;
      i += 1;
    } else {
      throw new Error(USAGE);
    }
  }
  return {
    initializeIfMissing,
    ...(authorityRoot !== undefined ? { authorityRoot } : {}),
    ...(approvalStorePath !== undefined ? { approvalStorePath } : {}),
    ...(previousKeySha256 !== undefined ? { previousKeySha256 } : {}),
  };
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
    const args = destination !== undefined ? [destination, ...extra] : extra;
    const result = await completeRestoreReprovision(source, parseReprovisionArgs(args));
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
