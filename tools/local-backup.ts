import {
  auditApplicationArtifacts,
  cleanupApplicationArtifacts,
  type ArtifactCleanupOptions,
} from '../src/server/local-artifact-remediation.ts';
import { recoverLatest } from '../src/server/recovery-vault.ts';
import { createRecoveryPoint } from '../src/server/verified-backup-cycle.ts';
import {
  createApplicationBackup,
  createLocalBackup,
  restoreApplicationBackup,
  restoreLocalBackup,
} from '../src/server/local-backup.ts';

const USAGE =
  'Usage: tsx tools/local-backup.ts ' +
  'create <workspace-dir> <new-backup-dir> | ' +
  'restore <backup-dir> <new-workspace-dir> | ' +
  'create-application <data-root> <new-backup-dir> | ' +
  'restore-application <backup-dir> <new-data-root> | ' +
  'recovery-point <offline-data-root> <private-vault> | ' +
  'recover-latest <private-vault> <separate-private-parent> [nextCursor] | ' +
  'audit-artifacts <data-root> | ' +
  'cleanup-artifacts <data-root> [--dry-run] [--confirm-quarantine-orphans --quarantine-dir <new-quarantine-dir>] [--confirm-cleanup-derivatives]';

function parseCleanupArgs(args: readonly string[]): { dataRoot: string; options: ArtifactCleanupOptions } {
  const [dataRoot, ...flags] = args;
  if (!dataRoot || dataRoot.startsWith('--')) {
    throw new Error(USAGE);
  }
  let explicitDryRun = false;
  let confirmQuarantineOrphans = false;
  let confirmCleanupDerivatives = false;
  let quarantineDir: string | undefined;

  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i]!;
    if (flag === '--dry-run') {
      explicitDryRun = true;
    } else if (flag === '--confirm-quarantine-orphans') {
      confirmQuarantineOrphans = true;
    } else if (flag === '--confirm-cleanup-derivatives') {
      confirmCleanupDerivatives = true;
    } else if (flag === '--quarantine-dir') {
      const value = flags[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('Option --quarantine-dir requires a path argument');
      }
      quarantineDir = value;
      i += 1;
    } else if (flag.startsWith('--quarantine-dir=')) {
      const value = flag.slice('--quarantine-dir='.length);
      if (!value) {
        throw new Error('Option --quarantine-dir requires a path argument');
      }
      quarantineDir = value;
    } else {
      throw new Error(`Unknown option: ${flag}\n${USAGE}`);
    }
  }

  if (explicitDryRun && (confirmQuarantineOrphans || confirmCleanupDerivatives)) {
    throw new Error('Cannot combine --dry-run with confirmation flags');
  }
  if (confirmQuarantineOrphans && !quarantineDir) {
    throw new Error('Option --confirm-quarantine-orphans requires --quarantine-dir <new-quarantine-dir>');
  }

  return {
    dataRoot,
    options: {
      confirmQuarantineOrphans,
      confirmCleanupDerivatives,
      ...(quarantineDir !== undefined ? { quarantineDir } : {}),
    },
  };
}

async function main(): Promise<void> {
  const [operation, ...rest] = process.argv.slice(2);
  if (operation === 'audit-artifacts') {
    const [dataRoot, ...extra] = rest;
    if (!dataRoot || extra.length > 0 || dataRoot.startsWith('--')) {
      throw new Error(USAGE);
    }
    const result = await auditApplicationArtifacts(dataRoot);
    process.stdout.write(`${JSON.stringify({ operation: 'audit-artifacts', ...result })}\n`);
    return;
  }

  if (operation === 'cleanup-artifacts') {
    const { dataRoot, options } = parseCleanupArgs(rest);
    const result = await cleanupApplicationArtifacts(dataRoot, options);
    process.stdout.write(`${JSON.stringify({ operation: 'cleanup-artifacts', ...result })}\n`);
    return;
  }

  const [source, destination, ...extra] = rest;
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
