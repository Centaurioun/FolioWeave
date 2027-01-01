import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { chmod, lstat, mkdir, realpath, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import {
  streamCopyAndHashPrivateFileWithIdentity,
  verifyAndNormalizeApplicationPayload,
  verifyProjectStore,
  type BackupPayloadFileEntry,
  type VerifiedFileDigest,
} from '../backup-verifier.ts';
import {
  deltaRehashApplicationPayload,
  sealApplicationRestoreTree,
  sealLocalRestoreTree,
  verifyPublishedRootIdentity,
  writePrivateFileWithIdentity,
} from '../restore-sealer.ts';
import {
  APP_STORE_ROOTS,
  checkTransferCancellation,
  withTransferCancellation,
  PRODUCTION_RECOVERY,
  APPLICATION_RESTORE_STATE,
  BACKUP_MANIFEST,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_FILES,
  RestorePostPublishSyncError,
  RestorePostPublishVerificationError,
  SOURCES,
  WORKSPACE,
  type LocalBackupOptions,
  type LocalBackupResult,
  type RestoreFileIdentity,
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
} from './backup-fs.ts';
import {
  validateApplicationBackupInventory,
  validateLocalBackupInventory,
} from './backup-inventory.ts';
import { acquireLocalDataLease } from './local-data-lease.ts';
import {
  collectSealedIdentities,
  type RestoreVerificationReceipt,
} from './restore-sealer.ts';

export type RestoreSealFaultPoint =
  | 'before-pre-publish-seal'
  | 'after-publish-parent-sync-before-verify';

export interface RestoreStagingOptions extends LocalBackupOptions {
  sealFault?: (point: RestoreSealFaultPoint) => void | Promise<void>;
}

export interface SealedLocalBackupResult extends LocalBackupResult {
  restoreVerification: RestoreVerificationReceipt;
}

export { RestorePostPublishVerificationError, type RestoreVerificationReceipt };

interface RestoreEndpointLabels {
  backupLabel: string;
  destinationLabel: string;
  existsError: string;
}

function isPostPublishError(error: unknown): boolean {
  return error instanceof RestorePostPublishSyncError || error instanceof RestorePostPublishVerificationError;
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

async function assertPublishTargetClear(parent: string, target: string, errorMessage: string): Promise<void> {
  const finalParent = await realpath(parent);
  if (finalParent !== parent || (await exists(target))) {
    throw new Error(errorMessage);
  }
}

function isPrivateStagedDirectory(stat: Stats): boolean {
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  return ownedByCurrentUser(stat.uid) && (stat.mode & 0o777) === 0o700;
}

async function readStagedRootIdentity(staged: string): Promise<RestoreFileIdentity> {
  const stagedStat = await lstat(staged);
  if (!isPrivateStagedDirectory(stagedStat)) {
    throw new Error('Staged restore root is unsafe before publication');
  }
  return { dev: stagedStat.dev, ino: stagedStat.ino };
}

/**
 * Publishes a pre-sealed staging directory to `target` via atomic `rename`, then verifies
 * post-rename root identity and runs the callback-free full-tree re-seal.
 * Preserves the documented single-user local POSIX lease model (`LOCAL_DATA_LEASE_BOUNDARY`)
 * without claiming kernel-atomic immunity to hostile same-account processes.
 */
async function publishStagedRestore(params: {
  parent: string;
  staged: string;
  target: string;
  anchorCount: number;
  options: RestoreStagingOptions;
  postRenameReseal: () => Promise<number>;
}): Promise<{ sealedFileCount: number; restoreVerification: RestoreVerificationReceipt }> {
  const { parent, staged, target, anchorCount, options, postRenameReseal } = params;
  await assertPublishTargetClear(parent, target, 'Restore destination changed or already exists');
  await options.fault?.('before-publish-chmod');
  await chmod(staged, 0o700);
  await options.fault?.('before-publish-staged-sync');
  await syncDirectory(staged);
  const expectedRootIdentity = await readStagedRootIdentity(staged);
  await options.fault?.('before-publish-rename');
  await assertPublishTargetClear(parent, target, 'Restore destination changed or already exists before rename');
  checkTransferCancellation(options);
  await rename(staged, target);
  try {
    await options.fault?.('after-publish-rename-before-parent-sync');
    await syncDirectory(parent);
  } catch (error) {
    throw new RestorePostPublishSyncError(target, parent, error);
  }
  try {
    await options.fault?.('after-publish-parent-sync-before-reseal');
    await options.sealFault?.('after-publish-parent-sync-before-verify');
    await verifyPublishedRootIdentity(target, expectedRootIdentity);
    const sealedFileCount = await postRenameReseal();
    return {
      sealedFileCount,
      restoreVerification: {
        prePublishSealed: true,
        postPublishRootVerified: true,
        rootDev: expectedRootIdentity.dev,
        rootIno: expectedRootIdentity.ino,
        anchorCount,
        verifiedAt: new Date().toISOString(),
      },
    };
  } catch (error) {
    if (error instanceof RestorePostPublishVerificationError) throw error;
    throw new RestorePostPublishVerificationError(target, error);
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
  expectedIdentities: Map<string, RestoreFileIdentity>;
}> {
  await mkdir(join(staged, SOURCES), { mode: 0o700 });
  const verifiedDigests = new Map<string, VerifiedFileDigest>();
  const expectedIdentities = new Map<string, RestoreFileIdentity>();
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
  await syncDirectory(join(staged, SOURCES));
  await syncDirectory(staged);
  return { verifiedDigests, expectedIdentities };
}

async function stageApplicationBackupFiles(
  payload: string,
  staged: string,
  files: Awaited<ReturnType<typeof validateApplicationBackupInventory>>['manifest']['files'],
  maxBytes: number,
  expectedTotalBytes: number,
  onFileHashed?: LocalBackupOptions['onFileHashed'],
): Promise<{
  verifiedDigests: Map<string, VerifiedFileDigest>;
  expectedFileMap: Map<string, BackupPayloadFileEntry>;
  expectedIdentities: Map<string, RestoreFileIdentity>;
  streamedBytes: number;
}> {
  for (const storeRoot of APP_STORE_ROOTS) {
    await mkdir(join(staged, storeRoot), { mode: 0o700 });
  }
  // A restored projects store includes its source-byte directory even when its
  // workspace has no required or retained source blobs. Keep this mutation in
  // the authorized restore staging path, not in the read-only verifier.
  await mkdir(join(staged, 'projects-v1', SOURCES), { mode: 0o700 });
  const verifiedDigests = new Map<string, VerifiedFileDigest>();
  const expectedFileMap = new Map<string, BackupPayloadFileEntry>();
  const expectedIdentities = new Map<string, RestoreFileIdentity>();
  let streamedBytes = 0;
  for (const file of files) {
    const sourcePath = join(payload, ...file.path.split('/'));
    const destinationPath = join(staged, ...file.path.split('/'));
    await mkdir(dirname(destinationPath), { recursive: true, mode: 0o700 });
    const copied = await streamCopyAndHashPrivateFileWithIdentity(sourcePath, destinationPath, maxBytes - streamedBytes, file.path);
    onFileHashed?.({ path: file.path, phase: 'transfer' });
    if (copied.sizeBytes !== file.sizeBytes || copied.sha256 !== file.sha256) {
      throw new Error(`Application backup payload integrity check failed: ${file.path}`);
    }
    streamedBytes += copied.sizeBytes;
    verifiedDigests.set(file.path, { sizeBytes: copied.sizeBytes, sha256: copied.sha256 });
    expectedFileMap.set(file.path, { path: file.path, sizeBytes: copied.sizeBytes, sha256: copied.sha256 });
    expectedIdentities.set(file.path, { dev: copied.dev, ino: copied.ino });
  }
  if (streamedBytes !== expectedTotalBytes) {
    throw new Error('Application backup has inconsistent size metadata');
  }
  return { verifiedDigests, expectedFileMap, expectedIdentities, streamedBytes };
}

/** Restores to a new location only. It verifies every backup digest, seals `(dev, ino)`
 * identities before rename, and verifies the published root after rename. */
async function restoreLocalBackupUnlocked(
  backupRoot: string,
  destination: string,
  options: RestoreStagingOptions = {},
): Promise<SealedLocalBackupResult> {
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
    const { verifiedDigests, expectedIdentities } = await stageLocalBackupFiles(
      backup, staged, manifest.files, maxBytes, options.onFileHashed,
    );
    const projectStoreResult = await verifyProjectStore(staged, {
      verifiedDigests,
      maxFileBytes: maxBytes,
      onFileHashed: options.onFileHashed ? (relPath) => options.onFileHashed!({ path: relPath, phase: 'verify' }) : undefined,
      dryRunRepositoryLoad: options.dryRunRepositoryLoad ?? true,
      maxDryRunBlobBytes: options.maxDryRunBlobBytes,
      onRepositoryDryRun: options.onRepositoryDryRun,
    });
    await options.fault?.('before-pre-publish-seal');
    await options.sealFault?.('before-pre-publish-seal');
    await sealLocalRestoreTree({
      root: staged,
      expectedFiles: manifest.files,
      expectedIdentities,
      expectedTotalBytes: manifest.totalBytes,
      maxBytes,
      phase: 'pre-publication',
    });
    const anchors = collectSealedIdentities(manifest.files, verifiedDigests, expectedIdentities, [WORKSPACE]);
    const { sealedFileCount, restoreVerification } = await publishStagedRestore({
      parent,
      staged,
      target,
      anchorCount: anchors.length,
      options,
      postRenameReseal: () => sealLocalRestoreTree({
        root: target,
        expectedFiles: manifest.files,
        expectedIdentities,
        expectedTotalBytes: manifest.totalBytes,
        maxBytes,
        phase: 'post-rename',
      }),
    });
    return {
      backupId: manifest.backupId,
      fileCount: manifest.fileCount,
      totalBytes: manifest.totalBytes,
      manifestPath: join(backup, BACKUP_MANIFEST),
      projectStoreVerification: {
        verifiedBlobTotalBytes: projectStoreResult.verifiedBlobTotalBytes,
        repositoryDryRun: projectStoreResult.dryRun,
      },
      restoreSeal: {
        sealedFileCount,
        postRenameVerified: true,
        restoreStateSealed: false,
      },
      restoreVerification,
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
  options: RestoreStagingOptions = {},
): Promise<SealedLocalBackupResult> {
  options = withTransferCancellation(options);
  const target = requireAbsolute(destination, 'restore destination');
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

async function writeAuthorizationResetMarker(staged: string) {
  return writePrivateFileWithIdentity(
    join(staged, APPLICATION_RESTORE_STATE),
    Buffer.from(JSON.stringify({
      schemaVersion: 1,
      format: 'folioweave-restore-state-v1',
      approvalStoreId: randomUUID(),
      authorizationResetRequired: true,
    })),
    APPLICATION_RESTORE_STATE,
  );
}

async function prepareAndSealStagedApplication(params: {
  payload: string;
  staged: string;
  files: Awaited<ReturnType<typeof validateApplicationBackupInventory>>['manifest']['files'];
  productionRecovery: LocalBackupResult['productionRecovery'];
  totalBytes: number;
  maxFiles: number;
  maxBytes: number;
  options: RestoreStagingOptions;
}): Promise<{
  anchorCount: number;
  expectedFiles: BackupPayloadFileEntry[];
  expectedIdentities: Map<string, RestoreFileIdentity>;
  expectedTotalBytes: number;
  restoreStateExpected: Awaited<ReturnType<typeof writePrivateFileWithIdentity>>;
  projectStoreVerification: LocalBackupResult['projectStoreVerification'];
}> {
  const { payload, staged, files, totalBytes, maxFiles, maxBytes, options } = params;
  const { verifiedDigests, expectedFileMap, expectedIdentities, streamedBytes } = await stageApplicationBackupFiles(
    payload, staged, files, maxBytes, totalBytes, options.onFileHashed,
  );
  const payloadVerification = await verifyAndNormalizeApplicationPayload(staged, {
    verifiedDigests,
    maxFileBytes: maxBytes,
    onFileHashed: options.onFileHashed ? (relPath) => options.onFileHashed!({ path: relPath, phase: 'verify' }) : undefined,
    dryRunRepositoryLoad: options.dryRunRepositoryLoad ?? true,
    maxDryRunBlobBytes: options.maxDryRunBlobBytes,
    onRepositoryDryRun: options.onRepositoryDryRun,
  });
  if (!isDeepStrictEqual(params.productionRecovery, payloadVerification.productionRecovery)) {
    throw new Error('PRODUCTION_RECOVERY_SUMMARY_CHANGED');
  }
  const expectedTotalBytes = await deltaRehashApplicationPayload({
    root: staged,
    modifiedPaths: payloadVerification.modifiedPaths,
    addedPaths: payloadVerification.addedPaths,
    fileMap: expectedFileMap,
    identityMap: expectedIdentities,
    initialTotalBytes: streamedBytes,
    maxFiles,
    maxBytes,
    limitErrorMessage: 'Application restore exceeds configured file or byte limit',
    onFileHashed: options.onFileHashed,
  });
  const expectedFiles = [...expectedFileMap.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const restoreStateExpected = await writeAuthorizationResetMarker(staged);
  await syncTreeDirectories(staged);
  await options.fault?.('before-pre-publish-seal');
  await options.sealFault?.('before-pre-publish-seal');
  await sealApplicationRestoreTree({
    root: staged,
    expectedFiles,
    expectedIdentities,
    expectedTotalBytes,
    restoreStateExpected,
    maxFiles,
    maxBytes,
    phase: 'pre-publication',
  });
  const payloadAnchors = collectSealedIdentities(expectedFiles, expectedFileMap, expectedIdentities, [
    'projects-v1/workspace-v1.json',
    'artifacts-v1/artifact-manifest-v1.json',
    ...expectedFiles.filter(file => file.path.startsWith(PRODUCTION_RECOVERY + '/')).map(file => file.path),
  ]);
  return {
    anchorCount: 1 + payloadAnchors.length,
    expectedFiles,
    expectedIdentities,
    expectedTotalBytes,
    restoreStateExpected,
    projectStoreVerification: payloadVerification.projectStoreVerification,
  };
}

/** Verifies a complete application backup, seals `(dev, ino)` parity, and atomically publishes a new data root. */
export async function restoreApplicationBackup(
  backupRoot: string,
  destination: string,
  options: RestoreStagingOptions = {},
): Promise<SealedLocalBackupResult> {
  options = withTransferCancellation(options);
  const { maxBytes, maxFiles, backup, parent, target } = await resolveRestoreEndpoints(backupRoot, destination, options, {
    backupLabel: 'application backup',
    destinationLabel: 'restored data root',
    existsError: 'Restore destination already exists',
  });

  const { manifest, manifestPath, payload, totalBytes } = await validateApplicationBackupInventory(
    backup, maxBytes, maxFiles,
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

    const prepared = await prepareAndSealStagedApplication({
      payload,
      staged,
      files: manifest.files,
      productionRecovery: manifest.productionRecovery,
      totalBytes,
      maxFiles,
      maxBytes,
      options,
    });
    const { sealedFileCount, restoreVerification } = await publishStagedRestore({
      parent,
      staged,
      target,
      anchorCount: prepared.anchorCount,
      options,
      postRenameReseal: () => sealApplicationRestoreTree({
        root: target,
        expectedFiles: prepared.expectedFiles,
        expectedIdentities: prepared.expectedIdentities,
        expectedTotalBytes: prepared.expectedTotalBytes,
        restoreStateExpected: prepared.restoreStateExpected,
        maxFiles,
        maxBytes,
        phase: 'post-rename',
      }),
    });
    return {
      backupId: manifest.backupId,
      fileCount: manifest.fileCount,
      totalBytes,
      manifestPath,
      projectStoreVerification: prepared.projectStoreVerification,
      productionRecovery: manifest.productionRecovery,
      restoreSeal: {
        sealedFileCount,
        postRenameVerified: true,
        restoreStateSealed: true,
      },
      restoreVerification,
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
