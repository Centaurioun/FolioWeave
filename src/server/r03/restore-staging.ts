import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, realpath, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import {
  streamCopyAndHashPrivateFileWithIdentity,
  verifyAndNormalizeApplicationPayload,
  verifyProjectStore,
  type VerifiedFileDigest,
} from '../backup-verifier.ts';
import {
  RestorePostPublishVerificationError,
  deltaRehashApplicationPaths,
  sealStagedApplicationRestore,
  sealStagedLocalRestore,
  verifyPublishedRestoreRootAndAnchors,
  writePrivateFileWithIdentity,
  type ApplicationDeltaState,
  type FileInodeIdentity,
  type SealedRestoreAnchor,
} from '../restore-sealer.ts';
import {
  APP_STORE_ROOTS,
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
import {
  checkedLimit,
  exists,
  isWithin,
  ownedByCurrentUser,
  requireAbsolute,
  requireDirectory,
  requirePrivateDirectory,
  syncDirectory,
  syncTreeDirectories,
  validateApplicationFilePath,
  validateApplicationPath,
} from './backup-fs.ts';
import {
  validateApplicationBackupInventory,
  validateLocalBackupInventory,
} from './backup-inventory.ts';
import { acquireLocalDataLease } from './local-data-lease.ts';

function isPostPublishError(error: unknown): boolean {
  return error instanceof RestorePostPublishSyncError || error instanceof RestorePostPublishVerificationError;
}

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
  anchors: readonly SealedRestoreAnchor[],
  maxBytes: number,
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
  const stagedStat = await lstat(staged);
  if (
    !stagedStat.isDirectory() ||
    stagedStat.isSymbolicLink() ||
    !ownedByCurrentUser(stagedStat.uid) ||
    (stagedStat.mode & 0o777) !== 0o700
  ) {
    throw new Error('Staged restore root is unsafe before publication');
  }
  const expectedRootIdentity: FileInodeIdentity = { dev: stagedStat.dev, ino: stagedStat.ino };
  await options.fault?.('before-publish-rename');
  if (await realpath(parent) !== parent || await exists(target)) {
    throw new Error('Restore destination changed or already exists before rename');
  }
  await rename(staged, target);
  try {
    await options.fault?.('after-publish-rename-before-parent-sync');
    await syncDirectory(parent);
  } catch (error) {
    throw new RestorePostPublishSyncError(target, parent, error);
  }
  try {
    await options.fault?.('after-publish-parent-sync-before-verify');
    await verifyPublishedRestoreRootAndAnchors({ target, expectedRootIdentity, anchors, maxBytes });
  } catch (error) {
    if (error instanceof RestorePostPublishVerificationError) throw error;
    throw new RestorePostPublishVerificationError(target, error instanceof Error ? error.message : String(error), error);
  }
}

async function stageLocalBackupFiles(
  backup: string,
  staged: string,
  files: Awaited<ReturnType<typeof validateLocalBackupInventory>>['files'],
  maxBytes: number,
  onFileHashed?: LocalBackupOptions['onFileHashed'],
): Promise<{
  verifiedDigests: Map<string, VerifiedFileDigest>;
  expectedIdentities: Map<string, FileInodeIdentity>;
}> {
  await mkdir(join(staged, SOURCES), { mode: 0o700 });
  const verifiedDigests = new Map<string, VerifiedFileDigest>();
  const expectedIdentities = new Map<string, FileInodeIdentity>();
  for (const item of files) {
    const sourcePath = item.path === WORKSPACE ? join(backup, WORKSPACE) : join(backup, SOURCES, item.path.slice(SOURCES.length + 1));
    const destinationPath = item.path === WORKSPACE ? join(staged, WORKSPACE) : join(staged, SOURCES, item.path.slice(SOURCES.length + 1));
    const copied = await streamCopyAndHashPrivateFileWithIdentity(sourcePath, destinationPath, maxBytes, `backup payload ${item.path}`);
    onFileHashed?.({ path: item.path, phase: 'transfer' });
    if (copied.sizeBytes !== item.sizeBytes || copied.sha256 !== item.sha256) {
      throw new Error(`Backup payload integrity check failed: ${item.path}`);
    }
    verifiedDigests.set(item.path, { sizeBytes: copied.sizeBytes, sha256: copied.sha256 });
    expectedIdentities.set(item.path, { dev: copied.dev, ino: copied.ino });
  }
  return { verifiedDigests, expectedIdentities };
}

async function stageApplicationBackupFiles(
  payload: string,
  staged: string,
  files: Awaited<ReturnType<typeof validateApplicationBackupInventory>>['manifest']['files'],
  maxBytes: number,
  expectedTotalBytes: number,
  onFileHashed?: LocalBackupOptions['onFileHashed'],
): Promise<ApplicationDeltaState> {
  for (const storeRoot of APP_STORE_ROOTS) {
    await mkdir(join(staged, storeRoot), { mode: 0o700 });
  }
  // A restored projects store includes its source-byte directory even when its
  // workspace has no required or retained source blobs. Keep this mutation in
  // the authorized restore staging path, not in the read-only verifier.
  await mkdir(join(staged, 'projects-v1', SOURCES), { mode: 0o700 });
  const state: ApplicationDeltaState = { fileMap: new Map(), identityMap: new Map(), totalBytes: 0 };
  for (const file of files) {
    const sourcePath = join(payload, ...file.path.split('/'));
    const destinationPath = join(staged, ...file.path.split('/'));
    await mkdir(dirname(destinationPath), { recursive: true, mode: 0o700 });
    const copied = await streamCopyAndHashPrivateFileWithIdentity(sourcePath, destinationPath, maxBytes - state.totalBytes, file.path);
    onFileHashed?.({ path: file.path, phase: 'transfer' });
    if (copied.sizeBytes !== file.sizeBytes || copied.sha256 !== file.sha256) {
      throw new Error(`Application backup payload integrity check failed: ${file.path}`);
    }
    state.totalBytes += copied.sizeBytes;
    state.fileMap.set(file.path, { path: file.path, sizeBytes: copied.sizeBytes, sha256: copied.sha256 });
    state.identityMap.set(file.path, { dev: copied.dev, ino: copied.ino });
  }
  if (state.totalBytes !== expectedTotalBytes) {
    throw new Error('Application backup has inconsistent size metadata');
  }
  return state;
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
    const { verifiedDigests, expectedIdentities } = await stageLocalBackupFiles(backup, staged, manifest.files, maxBytes, options.onFileHashed);
    const projectStoreResult = await verifyProjectStore(staged, {
      verifiedDigests,
      maxFileBytes: maxBytes,
      onFileHashed: options.onFileHashed ? (relPath) => options.onFileHashed!({ path: relPath, phase: 'verify' }) : undefined,
      dryRunRepositoryLoad: options.dryRunRepositoryLoad ?? true,
      maxDryRunBlobBytes: options.maxDryRunBlobBytes,
      onRepositoryDryRun: options.onRepositoryDryRun,
    });
    await syncDirectory(join(staged, SOURCES));
    await syncDirectory(staged);
    await options.fault?.('before-pre-publish-seal');
    await sealStagedLocalRestore({
      rootDir: staged,
      expectedFiles: manifest.files,
      expectedIdentities,
      expectedTotalBytes: manifest.totalBytes,
      maxBytes,
    });
    const workspaceEntry = manifest.files.find((file) => file.path === WORKSPACE)!;
    const workspaceIdentity = expectedIdentities.get(WORKSPACE)!;
    const anchors: SealedRestoreAnchor[] = [{
      relativePath: WORKSPACE,
      expected: { sizeBytes: workspaceEntry.sizeBytes, sha256: workspaceEntry.sha256, ...workspaceIdentity },
    }];
    await publishStagedRestore(parent, staged, target, anchors, maxBytes, options);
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
    if (stagedCreated && !isPostPublishError(error)) {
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

  const { manifest, manifestPath, payload, totalBytes } = await validateApplicationBackupInventory(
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
    const state = await stageApplicationBackupFiles(
      payload,
      staged,
      manifest.files,
      maxBytes,
      totalBytes,
      options.onFileHashed,
    );
    const payloadVerification = await verifyAndNormalizeApplicationPayload(staged, {
      verifiedDigests: state.fileMap,
      maxFileBytes: maxBytes,
      onFileHashed: options.onFileHashed ? (relPath) => options.onFileHashed!({ path: relPath, phase: 'verify' }) : undefined,
      dryRunRepositoryLoad: options.dryRunRepositoryLoad ?? true,
      maxDryRunBlobBytes: options.maxDryRunBlobBytes,
      onRepositoryDryRun: options.onRepositoryDryRun,
    });
    await deltaRehashApplicationPaths({
      rootDir: staged,
      modifiedPaths: payloadVerification.modifiedPaths,
      addedPaths: payloadVerification.addedPaths,
      state,
      maxFiles,
      maxBytes,
      limitLabel: 'Application restore',
      validatePath: validateApplicationFilePath,
      onFileHashed: options.onFileHashed,
    });
    const restoreStateIdentity = await writePrivateFileWithIdentity({
      filePath: join(staged, APPLICATION_RESTORE_STATE),
      bytes: Buffer.from(JSON.stringify({
        schemaVersion: 1,
        format: 'folioweave-restore-state-v1',
        approvalStoreId: randomUUID(),
        authorizationResetRequired: true,
      })),
      label: APPLICATION_RESTORE_STATE,
    });
    await syncTreeDirectories(staged);
    await options.fault?.('before-pre-publish-seal');
    const sealedFiles = [...state.fileMap.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    await sealStagedApplicationRestore({
      rootDir: staged,
      expectedFiles: sealedFiles,
      expectedIdentities: state.identityMap,
      expectedTotalBytes: state.totalBytes,
      restoreState: { relativePath: APPLICATION_RESTORE_STATE, identity: restoreStateIdentity },
      maxFiles,
      maxBytes,
      validatePath: validateApplicationPath,
      label: 'Application restore',
    });
    const workspacePath = `projects-v1/${WORKSPACE}`;
    const artifactManifestPath = 'artifacts-v1/artifact-manifest-v1.json';
    const anchors: SealedRestoreAnchor[] = [
      { relativePath: workspacePath, expected: { ...state.fileMap.get(workspacePath)!, ...state.identityMap.get(workspacePath)! } },
      { relativePath: artifactManifestPath, expected: { ...state.fileMap.get(artifactManifestPath)!, ...state.identityMap.get(artifactManifestPath)! } },
      { relativePath: APPLICATION_RESTORE_STATE, expected: restoreStateIdentity },
    ];
    await publishStagedRestore(parent, staged, target, anchors, maxBytes, options);
    return {
      backupId: manifest.backupId,
      fileCount: manifest.fileCount,
      totalBytes,
      manifestPath,
      projectStoreVerification: payloadVerification.projectStoreVerification,
    };
  } catch (error) {
    if (stagedCreated && !isPostPublishError(error)) {
      await rm(staged, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  } finally {
    await lease.release();
  }
}
