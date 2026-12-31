import {
  auditApplicationArtifacts,
  cleanupApplicationArtifacts,
  type ArtifactCleanupOptions,
} from '../src/server/local-artifact-remediation.ts';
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
  'Usage: tsx tools/local-backup.ts ' +
  'create <workspace-dir> <new-backup-dir> | ' +
  'restore <backup-dir> <new-workspace-dir> | ' +
  'create-application <data-root> <new-backup-dir> | ' +
  'restore-application <backup-dir> <new-data-root> | ' +
  'recovery-point <offline-data-root> <private-vault> | ' +
  'recover-latest <private-vault> <separate-private-parent> [nextCursor] | ' +
  'quarantine-orphans <data-root> <new-quarantine-dir> | ' +
  'reprovision-restored <restored-data-root> [--init-missing] | ' +
  'audit-artifacts <data-root> | ' +
  'cleanup-artifacts <data-root> [--dry-run] [--confirm-quarantine-orphans --quarantine-dir <new-quarantine-dir>] [--confirm-cleanup-derivatives]';

interface CleanupArgState {
  explicitDryRun: boolean;
  confirmQuarantineOrphans: boolean;
  confirmCleanupDerivatives: boolean;
  quarantineDir?: string;
}

interface BackupSummary {
  backupId: string;
  fileCount: number;
  totalBytes: number;
  manifestPath: string;
}

type TwoPathBackupAction = (source: string, destination: string) => Promise<BackupSummary>;
type CommandHandler = (args: readonly string[]) => Promise<void>;

const BOOLEAN_CLEANUP_FLAGS: Readonly<Record<string, (state: CleanupArgState) => void>> = {
  '--dry-run': (state) => {
    state.explicitDryRun = true;
  },
  '--confirm-quarantine-orphans': (state) => {
    state.confirmQuarantineOrphans = true;
  },
  '--confirm-cleanup-derivatives': (state) => {
    state.confirmCleanupDerivatives = true;
  },
};

function parseQuarantineDirValue(flags: readonly string[], index: number): { quarantineDir: string; nextIndex: number } {
  const flag = flags[index]!;
  if (flag.startsWith('--quarantine-dir=')) {
    const value = flag.slice('--quarantine-dir='.length);
    if (!value) throw new Error('Option --quarantine-dir requires a path argument');
    return { quarantineDir: value, nextIndex: index };
  }
  const value = flags[index + 1];
  if (!value || value.startsWith('--')) {
    throw new Error('Option --quarantine-dir requires a path argument');
  }
  return { quarantineDir: value, nextIndex: index + 1 };
}

function applyCleanupFlag(flags: readonly string[], index: number, state: CleanupArgState): number {
  const flag = flags[index]!;
  if (Object.hasOwn(BOOLEAN_CLEANUP_FLAGS, flag)) {
    BOOLEAN_CLEANUP_FLAGS[flag]!(state);
    return index;
  }
  if (flag === '--quarantine-dir' || flag.startsWith('--quarantine-dir=')) {
    const parsed = parseQuarantineDirValue(flags, index);
    state.quarantineDir = parsed.quarantineDir;
    return parsed.nextIndex;
  }
  throw new Error(`Unknown option: ${flag}\n${USAGE}`);
}

function validateCleanupState(state: CleanupArgState): void {
  const hasConfirmation = state.confirmQuarantineOrphans || state.confirmCleanupDerivatives;
  if (state.explicitDryRun && hasConfirmation) {
    throw new Error('Cannot combine --dry-run with confirmation flags');
  }
  if (state.confirmQuarantineOrphans && !state.quarantineDir) {
    throw new Error('Option --confirm-quarantine-orphans requires --quarantine-dir <new-quarantine-dir>');
  }
}

function parseCleanupArgs(args: readonly string[]): { dataRoot: string; options: ArtifactCleanupOptions } {
  const [dataRoot, ...flags] = args;
  if (!dataRoot || dataRoot.startsWith('--')) {
    throw new Error(USAGE);
  }
  const state: CleanupArgState = {
    explicitDryRun: false,
    confirmQuarantineOrphans: false,
    confirmCleanupDerivatives: false,
  };
  for (let i = 0; i < flags.length; i++) {
    i = applyCleanupFlag(flags, i, state);
  }
  validateCleanupState(state);
  return {
    dataRoot,
    options: {
      confirmQuarantineOrphans: state.confirmQuarantineOrphans,
      confirmCleanupDerivatives: state.confirmCleanupDerivatives,
      ...(state.quarantineDir !== undefined ? { quarantineDir: state.quarantineDir } : {}),
    },
  };
}

async function runAuditArtifacts(args: readonly string[]): Promise<void> {
  const [dataRoot, ...extra] = args;
  if (!dataRoot || dataRoot.startsWith('--')) throw new Error(USAGE);
  if (extra.length > 0) throw new Error(USAGE);
  const result = await auditApplicationArtifacts(dataRoot);
  process.stdout.write(`${JSON.stringify({ operation: 'audit-artifacts', ...result })}\n`);
}

async function runCleanupArtifacts(args: readonly string[]): Promise<void> {
  const { dataRoot, options } = parseCleanupArgs(args);
  const result = await cleanupApplicationArtifacts(dataRoot, options);
  process.stdout.write(`${JSON.stringify({ operation: 'cleanup-artifacts', ...result })}\n`);
}

async function runQuarantineOrphans(args: readonly string[]): Promise<void> {
  const [source, destination, ...extra] = args;
  if (!source || !destination || extra.length > 0) throw new Error(USAGE);
  const result = await quarantineOrphanArtifacts(source, destination);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function runReprovisionRestored(args: readonly string[]): Promise<void> {
  const [source, flag, ...extra] = args;
  if (!source || (flag && flag !== '--init-missing') || extra.length > 0) throw new Error(USAGE);
  const result = await completeRestoreReprovision(source, {
    initializeIfMissing: flag === '--init-missing',
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function runRecoverLatest(args: readonly string[]): Promise<void> {
  const [source, destination, ...extra] = args;
  if (!source || !destination) throw new Error(USAGE);
  if (extra.length > 1) throw new Error(USAGE);
  const result = await recoverLatest(source, destination, extra[0]);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.verified) process.exitCode = 2;
}

async function runRecoveryPoint(args: readonly string[]): Promise<void> {
  const [source, destination, ...extra] = args;
  if (!source || !destination) throw new Error(USAGE);
  if (extra.length > 0) throw new Error(USAGE);
  const point = await createRecoveryPoint(source, destination);
  process.stdout.write(`${JSON.stringify(point)}\n`);
  if (!point.verified) process.exitCode = 2;
}

async function runTwoPathBackupCommand(args: readonly string[], action: TwoPathBackupAction): Promise<void> {
  const [source, destination, ...extra] = args;
  if (!source || !destination) throw new Error(USAGE);
  if (extra.length > 0) throw new Error(USAGE);
  const result = await action(source, destination);
  process.stdout.write(`${JSON.stringify({
    backupId: result.backupId,
    fileCount: result.fileCount,
    totalBytes: result.totalBytes,
    manifestPath: result.manifestPath,
    applicationEncryptionAtRest: 'not-implemented',
  })}\n`);
}

const COMMAND_HANDLERS: Readonly<Record<string, CommandHandler>> = {
  'audit-artifacts': runAuditArtifacts,
  'cleanup-artifacts': runCleanupArtifacts,
  'quarantine-orphans': runQuarantineOrphans,
  'reprovision-restored': runReprovisionRestored,
  'recovery-point': runRecoveryPoint,
  'recover-latest': runRecoverLatest,
  create: (args) => runTwoPathBackupCommand(args, createLocalBackup),
  restore: (args) => runTwoPathBackupCommand(args, restoreLocalBackup),
  'create-application': (args) => runTwoPathBackupCommand(args, createApplicationBackup),
  'restore-application': (args) => runTwoPathBackupCommand(args, restoreApplicationBackup),
};

async function main(): Promise<void> {
  const [operation, ...rest] = process.argv.slice(2);
  const handler = operation && Object.hasOwn(COMMAND_HANDLERS, operation)
    ? COMMAND_HANDLERS[operation]
    : undefined;
  if (!handler) {
    throw new Error(USAGE);
  }
  await handler(rest);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Local backup operation failed'}\n`);
  process.exitCode = 1;
});
