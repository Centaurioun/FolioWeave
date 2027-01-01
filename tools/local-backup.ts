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
  'restore <backup-dir> <new-workspace-dir> | create-application [--exclude-orphan-artifacts] <data-root> <new-backup-dir> | ' +
  'restore-application <backup-dir> <new-data-root> | recovery-point <offline-data-root> <private-vault> | ' +
  'recover-latest <private-vault> <separate-private-parent> [nextCursor] | ' +
  'quarantine-orphans <data-root> <new-quarantine-dir> | ' +
  'reprovision-restored <restored-data-root> [--init-missing] [--authority-root <dir>] [--approval-store <file>]';

function extractExcludeOrphanFlag(operation: string, args: string[]): {
  excludeOrphanArtifacts: boolean;
  remainingArgs: string[];
} {
  let excludeOrphanArtifacts = false;
  const remainingArgs: string[] = [];
  for (const arg of args) {
    if (arg === '--exclude-orphan-artifacts') {
      if (excludeOrphanArtifacts) throw new Error(USAGE);
      excludeOrphanArtifacts = true;
      continue;
    }
    remainingArgs.push(arg);
  }
  if (excludeOrphanArtifacts && operation !== 'create-application') {
    throw new Error(`--exclude-orphan-artifacts is only supported for create-application. ${USAGE}`);
  }
  return { excludeOrphanArtifacts, remainingArgs };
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

interface ReprovisionCliOptions {
  initializeIfMissing: boolean;
  authorityRoot?: string;
  approvalStorePath?: string;
}

const REPROVISION_VALUE_FLAGS: Record<string, 'authorityRoot' | 'approvalStorePath'> = {
  '--authority-root': 'authorityRoot',
  '--approval-store': 'approvalStorePath',
};

function applyReprovisionValueFlag(
  parsed: ReprovisionCliOptions,
  flag: string,
  value: string | undefined,
): boolean {
  const optionKey = REPROVISION_VALUE_FLAGS[flag];
  if (!optionKey || !value) return false;
  if (parsed[optionKey] !== undefined) return false;
  parsed[optionKey] = value;
  return true;
}

function applyReprovisionFlag(
  parsed: ReprovisionCliOptions,
  args: readonly string[],
  index: number,
): number | null {
  const arg = args[index];
  if (!arg) return null;
  if (arg === '--init-missing' && !parsed.initializeIfMissing) {
    parsed.initializeIfMissing = true;
    return index + 1;
  }
  if (!applyReprovisionValueFlag(parsed, arg, args[index + 1])) return null;
  return index + 2;
}

function parseReprovisionCliArgs(args: readonly string[]): ReprovisionCliOptions | null {
  const parsed: ReprovisionCliOptions = { initializeIfMissing: false };
  let index = 0;
  while (index < args.length) {
    const nextIndex = applyReprovisionFlag(parsed, args, index);
    if (nextIndex === null) return null;
    index = nextIndex;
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

async function runBackupOrRestore(
  operation: string,
  source: string,
  destination: string,
  excludeOrphanArtifacts: boolean,
): Promise<void> {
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
    ...('productionRecovery' in result ? { productionRecovery: result.productionRecovery } : {}),
    applicationEncryptionAtRest: 'not-implemented',
  })}\n`);
}

async function main(): Promise<void> {
  const [operation, ...rawArgs] = process.argv.slice(2);
  if (!operation) throw new Error(USAGE);
  const { excludeOrphanArtifacts, remainingArgs } = extractExcludeOrphanFlag(operation, rawArgs);
  const [source, destination, ...extra] = remainingArgs;
  if (!source) throw new Error(USAGE);
  if (await runMaintenanceOperation(operation, source, destination, extra)) return;
  if (!destination) throw new Error(USAGE);
  if (await runVaultOperation(operation, source, destination, extra)) return;
  const standardOps = ['create', 'restore', 'create-application', 'restore-application'];
  if (extra.length > 0 || !standardOps.includes(operation) || source.startsWith('-') || destination.startsWith('-')) {
    throw new Error(USAGE);
  }
  await runBackupOrRestore(operation, source, destination, excludeOrphanArtifacts);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Local backup operation failed'}\n`);
  process.exitCode = 1;
});
