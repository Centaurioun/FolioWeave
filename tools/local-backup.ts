import {
  auditApplicationArtifacts,
  cleanupApplicationArtifacts,
  type CleanupApplicationArtifactsOptions,
} from '../src/server/artifact-audit-cleanup.ts';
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
  'restore <backup-dir> <new-workspace-dir> | ' +
  'create-application <data-root> <new-backup-dir> | ' +
  'restore-application <backup-dir> <new-data-root> | ' +
  'recovery-point <offline-data-root> <private-vault> | ' +
  'recover-latest <private-vault> <separate-private-parent> [nextCursor] | ' +
  'quarantine-orphans <data-root> <new-quarantine-dir> | ' +
  'reprovision-restored <restored-data-root> [--init-missing] | ' +
  'audit-artifacts <data-root> | ' +
  'cleanup-artifacts <data-root> [--dry-run] [--confirm-quarantine-orphans] [--quarantine-dir <new-dir>] [--confirm-cleanup-derivatives]';

const BACKUP_OPERATIONS = new Map<string, typeof createLocalBackup>([
  ['create', createLocalBackup],
  ['restore', restoreLocalBackup],
  ['create-application', createApplicationBackup],
  ['restore-application', restoreApplicationBackup],
]);

function parseCleanupArtifactsFlags(flags: string[]): CleanupApplicationArtifactsOptions {
  let dryRun: boolean | undefined;
  let confirmQuarantineOrphans = false;
  let confirmCleanupDerivatives = false;
  let quarantineDir: string | undefined;

  for (let i = 0; i < flags.length; i += 1) {
    const flag = flags[i];
    switch (flag) {
      case '--dry-run':
        dryRun = true;
        break;
      case '--confirm-quarantine-orphans':
        confirmQuarantineOrphans = true;
        break;
      case '--confirm-cleanup-derivatives':
        confirmCleanupDerivatives = true;
        break;
      case '--quarantine-dir': {
        const value = flags[i + 1];
        if (!value || value.startsWith('--')) throw new Error(USAGE);
        quarantineDir = value;
        i += 1;
        break;
      }
      default:
        throw new Error(USAGE);
    }
  }

  return {
    ...(dryRun !== undefined ? { dryRun } : {}),
    confirmQuarantineOrphans,
    confirmCleanupDerivatives,
    ...(quarantineDir ? { quarantineDir } : {}),
  };
}

async function runAuditArtifactsCommand(args: string[]): Promise<void> {
  const [dataRoot, ...extra] = args;
  if (!dataRoot || extra.length > 0) throw new Error(USAGE);
  const result = await auditApplicationArtifacts(dataRoot);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function runCleanupArtifactsCommand(args: string[]): Promise<void> {
  const [dataRoot, ...flags] = args;
  if (!dataRoot) throw new Error(USAGE);
  const options = parseCleanupArtifactsFlags(flags);
  const result = await cleanupApplicationArtifacts(dataRoot, options);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function runQuarantineOrphansCommand(args: string[]): Promise<void> {
  const [source, destination, ...extra] = args;
  if (!source || !destination || extra.length > 0) throw new Error(USAGE);
  const result = await quarantineOrphanArtifacts(source, destination);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function runReprovisionRestoredCommand(args: string[]): Promise<void> {
  const [source, flag, ...extra] = args;
  if (!source || extra.length > 0) throw new Error(USAGE);
  if (flag && flag !== '--init-missing') throw new Error(USAGE);
  const result = await completeRestoreReprovision(source, {
    initializeIfMissing: flag === '--init-missing',
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function runRecoverLatestCommand(args: string[]): Promise<void> {
  const [source, destination, ...extra] = args;
  if (!source || !destination) throw new Error(USAGE);
  if (extra.length > 1) throw new Error(USAGE);
  const result = await recoverLatest(source, destination, extra[0]);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.verified) process.exitCode = 2;
}

async function runRecoveryPointCommand(args: string[]): Promise<void> {
  const [source, destination, ...extra] = args;
  if (!source || !destination) throw new Error(USAGE);
  if (extra.length > 0) throw new Error(USAGE);
  const point = await createRecoveryPoint(source, destination);
  process.stdout.write(`${JSON.stringify(point)}\n`);
  if (!point.verified) process.exitCode = 2;
}

async function runBackupOrRestoreCommand(operation: string, args: string[]): Promise<void> {
  const handler = BACKUP_OPERATIONS.get(operation);
  const [source, destination, ...extra] = args;
  if (!handler || extra.length > 0) throw new Error(USAGE);
  if (!source || !destination) throw new Error(USAGE);
  const result = await handler(source, destination);
  process.stdout.write(
    `${JSON.stringify({
      backupId: result.backupId,
      fileCount: result.fileCount,
      totalBytes: result.totalBytes,
      manifestPath: result.manifestPath,
      applicationEncryptionAtRest: 'not-implemented',
    })}\n`,
  );
}

const COMMAND_HANDLERS = new Map<string, (args: string[]) => Promise<void>>([
  ['audit-artifacts', runAuditArtifactsCommand],
  ['cleanup-artifacts', runCleanupArtifactsCommand],
  ['quarantine-orphans', runQuarantineOrphansCommand],
  ['reprovision-restored', runReprovisionRestoredCommand],
  ['recover-latest', runRecoverLatestCommand],
  ['recovery-point', runRecoveryPointCommand],
]);

async function main(): Promise<void> {
  const [operation, ...args] = process.argv.slice(2);
  const handler = operation ? COMMAND_HANDLERS.get(operation) : undefined;
  if (handler) {
    await handler(args);
    return;
  }
  await runBackupOrRestoreCommand(operation ?? '', args);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Local backup operation failed'}\n`);
  process.exitCode = 1;
});
