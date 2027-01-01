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
  APP_STORE_ROOTS,
  checkTransferCancellation,
  withTransferCancellation,
  PRODUCTION_RECOVERY,
  APPLICATION_RESTORE_STATE,
  BACKUP_MANIFEST,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_FILES,
  RestorePostPublishSyncError,
  SOURCES,
  WORKSPACE,
  type AuthorizationBoundary,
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
import {
  collectSealedIdentities,
  deltaRehashApplicationPaths,
  RestorePostPublishVerificationError,
  sealStagedApplicationRestore,
  sealStagedLocalRestore,
  verifyPublishedRestoreRootAndAnchors,
  writePrivateFileWithIdentity,
  type ApplicationDeltaState,
  type FileInodeIdentity,
  type RestoreVerificationReceipt,
  type SealedRestoreAnchor,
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

async function readStagedRootIdentity(staged: string): Promise<FileInodeIdentity> {
  const stagedStat = await lstat(staged);
  if (!isPrivateStagedDirectory(stagedStat)) {
    throw new Error('Staged restore root is unsafe before publication');
  }
  return { dev: stagedStat.dev, ino: stagedStat.ino };
}

async function publishStagedRestore(params: {
  parent: string;
  staged: string;
  target: string;
  prePublishSeal: () => Promise<void>;
  anchors: readonly SealedRestoreAnchor[];
  maxBytes: number;
  options: RestoreStagingOptions;
}): Promise<RestoreVerificationReceipt> {
  const { parent, staged, target, prePublishSeal, anchors, maxBytes, options } = params;
  await assertPublishTargetClear(parent, target, 'Restore destination changed or already exists');
  await options.fault?.('before-publish-chmod');
  await chmod(staged, 0o700);
  await options.fault?.('before-publish-staged-sync');
  await syncDirectory(staged);
  await options.sealFault?.('before-pre-publish-seal');
  await prePublishSeal();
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
  await options.sealFault?.('after-publish-parent-sync-before-verify');
  return verifyPublishedRestoreRootAndAnchors({ target, expectedRootIdentity, anchors, maxBytes });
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
): Promise<ApplicationDeltaState> {
  for (const storeRoot of APP_STORE_ROOTS) {
    await mkdir(join(staged, storeRoot), { mode: 0o700 });
  }
  // A restored projects store includes its source-byte directory even when its
  // workspace has no required or retained source blobs. Keep this mutation in
  // the authorized restore staging path, not in the read-only verifier.
  await mkdir(join(staged, 'projects-v1', SOURCES), { mode: 0o700 });
  const fileMap = new Map<string, BackupPayloadFileEntry>();
  const identityMap = new Map<string, FileInodeIdentity>();
  let totalBytes = 0;
  for (const file of files) {
    const sourcePath = join(payload, ...file.path.split('/'));
    const destinationPath = join(staged, ...file.path.split('/'));
    await mkdir(dirname(destinationPath), { recursive: true, mode: 0o700 });
    const copied = await streamCopyAndHashPrivateFileWithIdentity(sourcePath, destinationPath, maxBytes - totalBytes, file.path);
    onFileHashed?.({ path: file.path, phase: 'transfer' });
    if (copied.sizeBytes !== file.sizeBytes || copied.sha256 !== file.sha256) {
      throw new Error(`Application backup payload integrity check failed: ${file.path}`);
    }
    totalBytes += copied.sizeBytes;
    fileMap.set(file.path, { path: file.path, sizeBytes: copied.sizeBytes, sha256: copied.sha256 });
    identityMap.set(file.path, { dev: copied.dev, ino: copied.ino });
  }
  if (totalBytes !== expectedTotalBytes) {
    throw new Error('Application backup has inconsistent size metadata');
  }
  return { fileMap, identityMap, totalBytes };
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
    const anchors = collectSealedIdentities(manifest.files, verifiedDigests, expectedIdentities, [WORKSPACE]);
    const restoreVerification = await publishStagedRestore({
      parent,
      staged,
      target,
      prePublishSeal: () =>
        sealStagedLocalRestore({
          rootDir: staged,
          expectedFiles: manifest.files,
          expectedIdentities,
          expectedTotalBytes: manifest.totalBytes,
          maxBytes,
        }),
      anchors,
      maxBytes,
      options,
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
  if (options.excludeOrphanArtifacts) {
    throw new Error('excludeOrphanArtifacts is only supported for createApplicationBackup');
  }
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

function buildRestoreStateMarkerPayload(
  authorizationBoundary: AuthorizationBoundary | undefined,
  now: (() => Date) | undefined,
): Record<string, unknown> {
  const restoredAt = (now ?? (() => new Date()))().toISOString();
  return {
    schemaVersion: 1,
    format: 'folioweave-restore-state-v1',
    approvalStoreId: randomUUID(),
    authorizationResetRequired: true,
    restoredAt,
    ...(authorizationBoundary?.priorApprovalKeySha256
      ? { priorApprovalKeySha256: authorizationBoundary.priorApprovalKeySha256 }
      : {}),
    ...(authorizationBoundary?.priorAuthorityGeneration
      ? { priorAuthorityGeneration: authorizationBoundary.priorAuthorityGeneration }
      : {}),
  };
}

async function writeAuthorizationResetMarker(
  staged: string,
  authorizationBoundary: AuthorizationBoundary | undefined,
  now: (() => Date) | undefined,
) {
  const restoreStatePayload = buildRestoreStateMarkerPayload(authorizationBoundary, now);
  return writePrivateFileWithIdentity(
    join(staged, APPLICATION_RESTORE_STATE),
    Buffer.from(JSON.stringify(restoreStatePayload)),
  );
}

async function prepareAndSealStagedApplication(params: {
  payload: string;
  staged: string;
  files: Awaited<ReturnType<typeof validateApplicationBackupInventory>>['manifest']['files'];
  authorizationBoundary?: AuthorizationBoundary;
  productionRecovery: LocalBackupResult['productionRecovery'];
  totalBytes: number;
  maxFiles: number;
  maxBytes: number;
  options: RestoreStagingOptions;
}): Promise<{
  anchors: SealedRestoreAnchor[];
  prePublishSeal: () => Promise<void>;
  projectStoreVerification: LocalBackupResult['projectStoreVerification'];
}> {
  const { payload, staged, files, authorizationBoundary, totalBytes, maxFiles, maxBytes, options } = params;
  const deltaState = await stageApplicationBackupFiles(
    payload, staged, files, maxBytes, totalBytes, options.onFileHashed,
  );
  const verifiedDigests = new Map<string, VerifiedFileDigest>(deltaState.fileMap);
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
  await deltaRehashApplicationPaths({
    rootDir: staged,
    state: deltaState,
    modifiedPaths: payloadVerification.modifiedPaths,
    addedPaths: payloadVerification.addedPaths,
    maxFiles,
    maxBytes,
    validateFilePath: validateApplicationFilePath,
    onFileHashed: options.onFileHashed,
  });

  const restoreStateIdentity = await writeAuthorizationResetMarker(staged, authorizationBoundary, options.now);
  await syncTreeDirectories(staged);

  const expectedFiles = [...deltaState.fileMap.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const prePublishSeal = () =>
    sealStagedApplicationRestore({
      rootDir: staged,
      expectedFiles,
      expectedIdentities: deltaState.identityMap,
      expectedTotalBytes: deltaState.totalBytes,
      maxFiles,
      maxBytes,
      validatePath: validateApplicationPath,
      restoreState: { relativePath: APPLICATION_RESTORE_STATE, identity: restoreStateIdentity },
      label: 'Application restore',
    });

  const anchors: SealedRestoreAnchor[] = [
    { relativePath: APPLICATION_RESTORE_STATE, expected: restoreStateIdentity },
    ...collectSealedIdentities(expectedFiles, deltaState.fileMap, deltaState.identityMap, [
      'projects-v1/workspace-v1.json',
      'artifacts-v1/artifact-manifest-v1.json',
      ...expectedFiles.filter(file => file.path.startsWith(PRODUCTION_RECOVERY + '/')).map(file => file.path),
    ]),
  ];
  return { anchors, prePublishSeal, projectStoreVerification: payloadVerification.projectStoreVerification };
}

/** Verifies a complete application backup, seals `(dev, ino)` parity, and atomically publishes a new data root. */
export async function restoreApplicationBackup(
  backupRoot: string,
  destination: string,
  options: RestoreStagingOptions = {},
): Promise<SealedLocalBackupResult> {
  if (options.excludeOrphanArtifacts) {
    throw new Error('excludeOrphanArtifacts is not supported for restoreApplicationBackup');
  }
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

    const { anchors, prePublishSeal, projectStoreVerification } = await prepareAndSealStagedApplication({
      payload,
      staged,
      files: manifest.files,
      authorizationBoundary: manifest.authorizationBoundary,
      productionRecovery: manifest.productionRecovery,
      totalBytes,
      maxFiles,
      maxBytes,
      options,
    });
    const restoreVerification = await publishStagedRestore({
      parent, staged, target, prePublishSeal, anchors, maxBytes, options,
    });
    return {
      backupId: manifest.backupId,
      fileCount: manifest.fileCount,
      totalBytes,
      manifestPath,
      projectStoreVerification,
      productionRecovery: manifest.productionRecovery,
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
