import { randomUUID } from 'node:crypto';
import { chmod, mkdir, realpath, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import {
  streamCopyAndHashPrivateFile,
  verifyAndNormalizeApplicationPayload,
  verifyProjectStore,
  type VerifiedFileDigest,
} from '../backup-verifier.ts';
import { rebindRestoredExecutionAuthority } from '../execution-authority-store.ts';
import {
  APPLICATION_RESTORE_STATE,
  BACKUP_MANIFEST,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_FILES,
  RestorePostPublishSyncError,
  SOURCES,
  WORKSPACE,
  type LocalBackupOptions,
  type LocalBackupResult,
} from './backup-contracts.ts';
import { validateOptionalApplicationStores } from './authority-backup-helpers.ts';
import {
  checkedLimit,
  exists,
  isWithin,
  requireAbsolute,
  requireDirectory,
  requirePrivateDirectory,
  syncDirectory,
  syncTreeDirectories,
  writePrivateFile,
} from './backup-fs.ts';
import {
  validateApplicationBackupInventory,
  validateLocalBackupInventory,
} from './backup-inventory.ts';
import { acquireLocalDataLease } from './local-data-lease.ts';

interface RestoreEndpointLabels {
  backupLabel: string;
  destinationLabel: string;
  existsError: string;
}

async function resolveRestoreEndpoints(
  backupRoot: string,
  destination: string,
  options: LocalBackupOptions,
  labels: RestoreEndpointLabels,
): Promise<{ maxBytes: number; maxFiles: number; backup: string; parent: string; target: string }> {
  const maxBytes = checkedLimit(options.maxBytes ?? DEFAULT_MAX_BYTES, DEFAULT_MAX_BYTES, 'maxBytes');
  const maxFiles = checkedLimit(options.maxFiles ?? DEFAULT_MAX_FILES, DEFAULT_MAX_FILES, 'maxFiles');
  const backup = await requirePrivateDirectory(backupRoot, labels.backupLabel);
  const targetInput = requireAbsolute(destination, labels.destinationLabel);
  const parent = await requireDirectory(dirname(targetInput), 'restore parent');
  const target = join(parent, basename(targetInput));
  if (isWithin(backup, target) || isWithin(target, backup)) {
    throw new Error('Restore destination must be outside the backup');
  }
  if (await exists(target)) throw new Error(labels.existsError);
  return { maxBytes, maxFiles, backup, parent, target };
}

async function publishStagedRestore(
  parent: string,
  staged: string,
  target: string,
  options: LocalBackupOptions = {},
): Promise<void> {
  const finalParent = await realpath(parent);
  if (finalParent !== parent || await exists(target)) {
    throw new Error('Restore destination changed or already exists');
  }
  await options.fault?.('before-publish-chmod');
  await chmod(staged, 0o700);
  await options.fault?.('before-publish-staged-sync');
  await syncDirectory(staged);
  await options.fault?.('before-publish-rename');
  await rename(staged, target);
  try {
    await options.fault?.('after-publish-rename-before-parent-sync');
    await syncDirectory(parent);
  } catch (error) {
    throw new RestorePostPublishSyncError(target, parent, error);
  }
}

async function stageLocalBackupFiles(
  backup: string,
  staged: string,
  files: Awaited<ReturnType<typeof validateLocalBackupInventory>>['files'],
  maxBytes: number,
  onFileHashed?: LocalBackupOptions['onFileHashed'],
): Promise<Map<string, VerifiedFileDigest>> {
  await mkdir(join(staged, SOURCES), { mode: 0o700 });
  const verifiedDigests = new Map<string, VerifiedFileDigest>();
  for (const item of files) {
    const sourcePath = item.path === WORKSPACE ? join(backup, WORKSPACE) : join(backup, SOURCES, item.path.slice(SOURCES.length + 1));
    const destinationPath = item.path === WORKSPACE ? join(staged, WORKSPACE) : join(staged, SOURCES, item.path.slice(SOURCES.length + 1));
    const copied = await streamCopyAndHashPrivateFile(sourcePath, destinationPath, maxBytes, `backup payload ${item.path}`);
    onFileHashed?.({ path: item.path, phase: 'transfer' });
    if (copied.sizeBytes !== item.sizeBytes || copied.sha256 !== item.sha256) {
      throw new Error(`Backup payload integrity check failed: ${item.path}`);
    }
    verifiedDigests.set(item.path, copied);
  }
  await syncDirectory(join(staged, SOURCES));
  await syncDirectory(staged);
  return verifiedDigests;
}

async function stageApplicationBackupFiles(
  payload: string,
  staged: string,
  payloadRoots: readonly string[],
  files: Awaited<ReturnType<typeof validateApplicationBackupInventory>>['manifest']['files'],
  maxBytes: number,
  expectedTotalBytes: number,
  onFileHashed?: LocalBackupOptions['onFileHashed'],
): Promise<Map<string, VerifiedFileDigest>> {
  for (const storeRoot of payloadRoots) {
    await mkdir(join(staged, storeRoot), { mode: 0o700 });
  }
  // A restored projects store includes its source-byte directory even when its
  // workspace has no required or retained source blobs. Keep this mutation in
  // the authorized restore staging path, not in the read-only verifier.
  await mkdir(join(staged, 'projects-v1', SOURCES), { mode: 0o700 });
  const verifiedDigests = new Map<string, VerifiedFileDigest>();
  let streamedBytes = 0;
  for (const file of files) {
    const sourcePath = join(payload, ...file.path.split('/'));
    const destinationPath = join(staged, ...file.path.split('/'));
    await mkdir(dirname(destinationPath), { recursive: true, mode: 0o700 });
    const copied = await streamCopyAndHashPrivateFile(sourcePath, destinationPath, maxBytes - streamedBytes, file.path);
    onFileHashed?.({ path: file.path, phase: 'transfer' });
    if (copied.sizeBytes !== file.sizeBytes || copied.sha256 !== file.sha256) {
      throw new Error(`Application backup payload integrity check failed: ${file.path}`);
    }
    streamedBytes += copied.sizeBytes;
    verifiedDigests.set(file.path, copied);
  }
  if (streamedBytes !== expectedTotalBytes) {
    throw new Error('Application backup has inconsistent size metadata');
  }
  return verifiedDigests;
}

/** Restores to a new location only. It verifies every backup digest, then asks the normal
 * repository loader to validate workspace-to-source lineage before atomic publication. */
async function restoreLocalBackupUnlocked(
  backupRoot: string,
  destination: string,
  options: LocalBackupOptions = {},
): Promise<LocalBackupResult> {
  const { maxBytes, maxFiles, backup, parent, target } = await resolveRestoreEndpoints(backupRoot, destination, options, {
    backupLabel: 'backup root',
    destinationLabel: 'restore destination',
    existsError: 'Restore destination must not already exist',
  });

  const manifest = await validateLocalBackupInventory(backup, maxBytes, maxFiles);

  const staged = join(parent, `.${target.split(sep).at(-1)}.restore-${randomUUID()}`);
  let stagedCreated = false;
  try {
    await mkdir(staged, { mode: 0o700 });
    stagedCreated = true;
    const verifiedDigests = await stageLocalBackupFiles(backup, staged, manifest.files, maxBytes, options.onFileHashed);
    const projectStoreResult = await verifyProjectStore(staged, {
      verifiedDigests,
      maxFileBytes: maxBytes,
      onFileHashed: options.onFileHashed ? (relPath) => options.onFileHashed!({ path: relPath, phase: 'verify' }) : undefined,
      dryRunRepositoryLoad: options.dryRunRepositoryLoad ?? true,
      maxDryRunBlobBytes: options.maxDryRunBlobBytes,
      onRepositoryDryRun: options.onRepositoryDryRun,
    });
    await publishStagedRestore(parent, staged, target, options);
    return {
      backupId: manifest.backupId,
      fileCount: manifest.fileCount,
      totalBytes: manifest.totalBytes,
      manifestPath: join(backup, BACKUP_MANIFEST),
      projectStoreVerification: {
        verifiedBlobTotalBytes: projectStoreResult.verifiedBlobTotalBytes,
        repositoryDryRun: projectStoreResult.dryRun,
      },
    };
  } catch (error) {
    if (stagedCreated && !(error instanceof RestorePostPublishSyncError)) {
      await rm(staged, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  }
}

export async function restoreLocalBackup(
  backupRoot: string,
  destination: string,
  options: LocalBackupOptions = {},
): Promise<LocalBackupResult> {
  const target = requireAbsolute(destination, 'restore destination');
  // A legacy workspace may be restored beneath an arbitrary user-selected parent.
  // projects-v1 under the configured application root shares the server's lease;
  // neither path selection ever tightens caller-owned directory permissions.
  const configuredDataRoot = resolve(process.env.FOLIOWEAVE_DATA_DIR || join(homedir(), '.local', 'share', 'folioweave'));
  const isConfiguredProjectsStore = basename(target) === 'projects-v1' && dirname(target) === configuredDataRoot;
  const leaseRoot = isConfiguredProjectsStore ? configuredDataRoot : dirname(target);
  await options.fault?.('before-acquire-lease');
  const lease = await acquireLocalDataLease(leaseRoot, { adjustRootPermissions: false });
  try {
    return await restoreLocalBackupUnlocked(backupRoot, destination, options);
  } finally {
    await lease.release();
  }
}

/** Verifies a complete application backup and atomically publishes a new data root. */
export async function restoreApplicationBackup(
  backupRoot: string,
  destination: string,
  options: LocalBackupOptions = {},
): Promise<LocalBackupResult> {
  const { maxBytes, maxFiles, backup, parent, target } = await resolveRestoreEndpoints(backupRoot, destination, options, {
    backupLabel: 'application backup',
    destinationLabel: 'restored data root',
    existsError: 'Restore destination already exists',
  });

  const { manifest, manifestPath, payload, payloadRoots, hasExecutionAuthority, totalBytes } = await validateApplicationBackupInventory(
    backup,
    maxBytes,
    maxFiles,
  );

  await options.fault?.('before-acquire-lease');
  const lease = await acquireLocalDataLease(target, { adjustRootPermissions: false });
  const staged = join(parent, `.${basename(target)}.restore-${randomUUID()}`);
  let stagedCreated = false;
  try {
    await options.fault?.('after-acquire-lease-before-stage');
    if (await exists(target)) throw new Error('Restore destination already exists');
    await mkdir(staged, { mode: 0o700 });
    stagedCreated = true;
    const verifiedDigests = await stageApplicationBackupFiles(
      payload,
      staged,
      payloadRoots,
      manifest.files,
      maxBytes,
      totalBytes,
      options.onFileHashed,
    );
    const payloadVerification = await verifyAndNormalizeApplicationPayload(staged, {
      verifiedDigests,
      maxFileBytes: maxBytes,
      onFileHashed: options.onFileHashed ? (relPath) => options.onFileHashed!({ path: relPath, phase: 'verify' }) : undefined,
      dryRunRepositoryLoad: options.dryRunRepositoryLoad ?? true,
      maxDryRunBlobBytes: options.maxDryRunBlobBytes,
      onRepositoryDryRun: options.onRepositoryDryRun,
    });
    await validateOptionalApplicationStores(staged, maxBytes);
    if (hasExecutionAuthority) {
      await mkdir(join(staged, 'execution-authority-v1', 'recovery-receipts'), { mode: 0o700 });
    }
    await writePrivateFile(join(staged, APPLICATION_RESTORE_STATE), Buffer.from(JSON.stringify({
      schemaVersion: 2,
      format: 'folioweave-restore-state-v1',
      approvalStoreId: randomUUID(),
      authorizationResetRequired: true,
      fencedExternalExecutionAuthority: true,
      fencedExternalApprovalKey: true,
      fencedApprovalKeyFingerprints: manifest.fencedApprovalKeyFingerprints ?? [],
    })));
    await syncTreeDirectories(staged);
    await publishStagedRestore(parent, staged, target, options);
    if (hasExecutionAuthority) {
      const nowFn = options.now ? () => options.now!().getTime() : Date.now;
      rebindRestoredExecutionAuthority(join(target, 'execution-authority-v1'), nowFn);
      await syncTreeDirectories(join(target, 'execution-authority-v1'));
    }
    return {
      backupId: manifest.backupId,
      fileCount: manifest.fileCount,
      totalBytes,
      manifestPath,
      projectStoreVerification: payloadVerification.projectStoreVerification,
    };
  } catch (error) {
    if (stagedCreated && !(error instanceof RestorePostPublishSyncError)) {
      await rm(staged, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  } finally {
    await lease.release();
  }
}
