import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { assertBackupReady } from './backup-readiness.ts';
import {
  streamCopyAndHashPrivateFileWithIdentity,
  streamHashPrivateFileWithIdentity,
  verifyAndNormalizeApplicationPayload,
  verifyProjectStore,
  type BackupPayloadFileEntry,
  type VerifiedFileDigest,
} from '../backup-verifier.ts';
import { inspectAuthorityStorage } from '../execution-authority-files.ts';
import { inspectExecutionAuthority } from '../execution-authority-store.ts';
import { loadNativeApprovalKey } from '../native-approval-key.ts';
import { projectSourceBlobFileName } from '../project-store-contract.ts';
import {
  applicationDispositions,
  checkTransferCancellation,
  withTransferCancellation,
  APP_STORE_ROOTS,
  PRODUCTION_RECOVERY,
  APPLICATION_FORMAT,
  APPLICATION_MANIFEST,
  ApplicationManifestSchema,
  BACKUP_MANIFEST,
  BackupManifestSchema,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_FILES,
  MAX_MANIFEST_BYTES,
  SOURCES,
  WORKSPACE,
  type ApplicationTransferState,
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
  writePrivateFile,
} from './backup-fs.ts';
import {
  prepareLocalBackupSourceInventory,
  verifyPersistedApplicationPayloadForPublication,
  verifyPersistedLocalPayloadForPublication,
} from './backup-inventory.ts';
import { assertApplicationBackupQuiescent } from './backup-quiescence.ts';
import { acquireLocalDataLease } from './local-data-lease.ts';

interface ArchiveEndpointLabels {
  sourceLabel: string;
  destinationLabel: string;
  overlapError: string;
  existsError: string;
}

async function resolveArchiveEndpoints(
  sourceRoot: string,
  destination: string,
  options: LocalBackupOptions,
  labels: ArchiveEndpointLabels,
): Promise<{ maxBytes: number; maxFiles: number; source: string; target: string }> {
  const maxBytes = checkedLimit(options.maxBytes ?? DEFAULT_MAX_BYTES, DEFAULT_MAX_BYTES, 'maxBytes');
  const maxFiles = checkedLimit(options.maxFiles ?? DEFAULT_MAX_FILES, DEFAULT_MAX_FILES, 'maxFiles');
  const source = await requirePrivateDirectory(sourceRoot, labels.sourceLabel);
  const targetInput = requireAbsolute(destination, labels.destinationLabel);
  const targetParent = await requireDirectory(dirname(targetInput), 'backup parent');
  const target = join(targetParent, basename(targetInput));
  if (isWithin(source, target) || isWithin(target, source)) {
    throw new Error(labels.overlapError);
  }
  if (await exists(target)) throw new Error(labels.existsError);
  return { maxBytes, maxFiles, source, target };
}

async function collectApplicationStore(
  source: string,
  destination: string,
  storeRoot: string,
  state: ApplicationTransferState,
  maxBytes: number,
  maxFiles: number,
  onFileHashed?: LocalBackupOptions['onFileHashed'],
): Promise<void> {
  await mkdir(destination, { mode: 0o700 });
  const visit = async (current: string, relativePath: string): Promise<void> => {
    const metadata = await lstat(current);
    if (metadata.isSymbolicLink() || !ownedByCurrentUser(metadata.uid) || (metadata.mode & 0o077) !== 0) {
      throw new Error(`Unsafe ${storeRoot} backup path`);
    }
    if (metadata.isDirectory()) {
      validateApplicationPath(`${storeRoot}/${relativePath}`);
      for (const name of (await readdir(current)).sort()) {
        const nextRelative = relativePath ? `${relativePath}/${name}` : name;
        validateApplicationPath(`${storeRoot}/${nextRelative}`);
        await visit(join(current, name), nextRelative);
      }
      return;
    }
    if (!metadata.isFile() || metadata.nlink !== 1) {
      throw new Error(`Backup payload must be a single-link regular file: ${relativePath}`);
    }
    const path = `${storeRoot}/${relativePath}`;
    if (state.fileMap.size + 1 > maxFiles) {
      throw new Error('Application backup exceeds configured file or byte limit');
    }
    const remainingBytes = maxBytes - state.totalBytes;
    if (metadata.size > remainingBytes) {
      throw new Error('Application backup exceeds configured file or byte limit');
    }
    const destinationPath = join(destination, ...relativePath.split('/'));
    await mkdir(dirname(destinationPath), { recursive: true, mode: 0o700 });
    const copied = await streamCopyAndHashPrivateFileWithIdentity(current, destinationPath, remainingBytes, path);
    onFileHashed?.({ path, phase: 'transfer' });
    state.totalBytes += copied.sizeBytes;
    state.fileMap.set(path, { path, sizeBytes: copied.sizeBytes, sha256: copied.sha256 });
    state.identityMap.set(path, { dev: copied.dev, ino: copied.ino });
    if (state.fileMap.size > maxFiles || state.totalBytes > maxBytes) {
      throw new Error('Application backup exceeds configured file or byte limit');
    }
  };
  for (const name of (await readdir(source)).sort()) {
    validateApplicationPath(`${storeRoot}/${name}`);
    await visit(join(source, name), name);
  }
}

async function collectApplicationPayload(ctx: {
  source: string; payload: string; state: ApplicationTransferState;
  maxBytes: number; maxFiles: number; options: LocalBackupOptions;
}) {
  const { source, payload, state, maxBytes, maxFiles, options } = ctx;
  for (const storeRoot of APP_STORE_ROOTS) {
    const from = join(source, storeRoot);
    const to = join(payload, storeRoot);
    await requirePrivateDirectory(from, `${storeRoot} store`);
    await collectApplicationStore(from, to, storeRoot, state, maxBytes, maxFiles, options.onFileHashed);
  }
  // A previously recovered history stays inert through subsequent backup cycles.
  const prior = join(source, PRODUCTION_RECOVERY);
  if (await exists(prior)) {
    await requirePrivateDirectory(prior, 'production recovery');
    await collectApplicationStore(prior, join(payload, PRODUCTION_RECOVERY), PRODUCTION_RECOVERY,
      state, maxBytes, maxFiles, options.onFileHashed);
  }
  if (await exists(join(source, 'production-recipes-v1'))) {
    const { captureProductionHistory } = await import('./production-archive.ts');
    await captureProductionHistory({ source, payload, state, maxBytes, maxFiles, onFileHashed: options.onFileHashed });
  }
}

async function rehashNormalizedApplicationDelta(
  payload: string,
  state: ApplicationTransferState,
  modifiedPaths: readonly string[],
  addedPaths: readonly string[],
  maxBytes: number,
  maxFiles: number,
  onFileHashed?: LocalBackupOptions['onFileHashed'],
): Promise<void> {
  // Delta re-hash only files modified or newly created during normalization.
  const deltaPaths = [...new Set([...modifiedPaths, ...addedPaths])].sort();
  for (const relPath of deltaPaths) {
    validateApplicationFilePath(relPath);
    const previous = state.fileMap.get(relPath);
    const remainingBytes = maxBytes - (state.totalBytes - (previous?.sizeBytes ?? 0));
    if (!previous && state.fileMap.size + 1 > maxFiles) {
      throw new Error('Application backup exceeds configured file or byte limit');
    }
    const updated = await streamHashPrivateFileWithIdentity(join(payload, ...relPath.split('/')), remainingBytes, relPath);
    onFileHashed?.({ path: relPath, phase: 'delta-rehash' });
    state.totalBytes = state.totalBytes - (previous?.sizeBytes ?? 0) + updated.sizeBytes;
    state.fileMap.set(relPath, { path: relPath, sizeBytes: updated.sizeBytes, sha256: updated.sha256 });
    state.identityMap.set(relPath, { dev: updated.dev, ino: updated.ino });
    if (state.totalBytes > maxBytes || state.fileMap.size > maxFiles) {
      throw new Error('Application backup exceeds configured file or byte limit');
    }
  }
}

async function transferLocalBackupPayload(
  source: string,
  sourceDir: string,
  target: string,
  presentBlobFiles: Awaited<ReturnType<typeof prepareLocalBackupSourceInventory>>['presentBlobFiles'],
  maxBytes: number,
  maxFiles: number,
  onFileHashed?: LocalBackupOptions['onFileHashed'],
): Promise<{
  files: BackupPayloadFileEntry[];
  verifiedDigests: Map<string, VerifiedFileDigest>;
  expectedIdentities: Map<string, { dev: number; ino: number }>;
  totalBytes: number;
}> {
  const files: BackupPayloadFileEntry[] = [];
  const verifiedDigests = new Map<string, VerifiedFileDigest>();
  const expectedIdentities = new Map<string, { dev: number; ino: number }>();
  let totalBytes = 0;

  const workspaceDigest = await streamCopyAndHashPrivateFileWithIdentity(
    join(source, WORKSPACE),
    join(target, WORKSPACE),
    Math.min(maxBytes, MAX_MANIFEST_BYTES),
    WORKSPACE,
  );
  onFileHashed?.({ path: WORKSPACE, phase: 'transfer' });
  totalBytes += workspaceDigest.sizeBytes;
  if (totalBytes > maxBytes) throw new Error('Backup exceeds configured file or byte limit');
  files.push({ path: WORKSPACE, sizeBytes: workspaceDigest.sizeBytes, sha256: workspaceDigest.sha256 });
  verifiedDigests.set(WORKSPACE, { sizeBytes: workspaceDigest.sizeBytes, sha256: workspaceDigest.sha256 });
  expectedIdentities.set(WORKSPACE, { dev: workspaceDigest.dev, ino: workspaceDigest.ino });

  for (const metadata of presentBlobFiles) {
    const id = metadata.fileId;
    const blobName = projectSourceBlobFileName(id);
    const relPath = `${SOURCES}/${blobName}`;
    const remainingBytes = maxBytes - totalBytes;
    if (metadata.sizeBytes > remainingBytes) throw new Error('Backup exceeds configured file or byte limit');
    const copied = await streamCopyAndHashPrivateFileWithIdentity(
      join(sourceDir, blobName),
      join(target, SOURCES, blobName),
      remainingBytes,
      `source ${id}`,
    );
    onFileHashed?.({ path: relPath, phase: 'transfer' });
    if (copied.sizeBytes !== metadata.sizeBytes || copied.sha256 !== metadata.sha256) {
      throw new Error(`Source integrity check failed: ${id}`);
    }
    totalBytes += copied.sizeBytes;
    files.push({ path: relPath, sizeBytes: copied.sizeBytes, sha256: copied.sha256 });
    verifiedDigests.set(relPath, { sizeBytes: copied.sizeBytes, sha256: copied.sha256 });
    expectedIdentities.set(relPath, { dev: copied.dev, ino: copied.ino });
    if (files.length > maxFiles || totalBytes > maxBytes) {
      throw new Error('Backup exceeds configured file or byte limit');
    }
  }
  return { files, verifiedDigests, expectedIdentities, totalBytes };
}

/**
 * Creates a copy-only, directory-based backup of one validated project workspace.
 * It refuses an existing destination and publishes its manifest last, so an interrupted
 * backup has no valid completion marker and cannot be restored as complete.
 *
 * Concurrent-writer threat model & pre-publication boundary:
 * - Cooperative FolioWeave processes coordinate on the source root via `acquireLocalDataLease`
 *   (local POSIX `O_CREAT | O_EXCL | O_NOFOLLOW`; network filesystems and uncooperative writers
 *   are unsupported).
 * - Before publishing `backup-manifest-v1.json`, a final callback-free pass verifies the
 *   on-disk file set, `(dev, ino)` identity, and exact persisted-byte SHA-256 digest of every
 *   manifest entry in O(1) memory, failing closed on any pre-publication mutation or replacement.
 * - The integrity guarantee assumes the documented coordinated-writer model throughout backup
 *   creation and publication. Arbitrary non-cooperating mutation after final verification,
 *   including before completion-manifest publication, is outside that guarantee; subsequent
 *   restore verification remains responsible for detecting persisted-content mismatches. This
 *   does not claim immunity to sub-atomic kernel TOCTOU during the manifest write itself.
 * - Cancellation before manifest publication preserves the incomplete directory for inspection.
 */
async function createLocalBackupUnlocked(
  sourceRoot: string,
  destination: string,
  options: LocalBackupOptions = {},
): Promise<LocalBackupResult> {
  const { maxBytes, maxFiles, source, target } = await resolveArchiveEndpoints(sourceRoot, destination, options, {
    sourceLabel: 'source workspace',
    destinationLabel: 'backup destination',
    overlapError: 'Backup destination must be outside the source workspace',
    existsError: 'Backup destination already exists',
  });

  const { sourceDir, presentBlobFiles } = await prepareLocalBackupSourceInventory(source, maxBytes, maxFiles);

  // mkdir is the exclusive reservation; partial backups remain clearly incomplete rather
  // than being silently overwritten or removed after an interrupted write.
  await mkdir(target, { mode: 0o700 });
  await chmod(target, 0o700);
  try {
    const canonicalTarget = await realpath(target);
    if (isWithin(source, canonicalTarget)) throw new Error('Unsafe backup destination');
    await mkdir(join(target, SOURCES), { mode: 0o700 });
    const { files, verifiedDigests, expectedIdentities, totalBytes } = await transferLocalBackupPayload(
      source,
      sourceDir,
      target,
      presentBlobFiles,
      maxBytes,
      maxFiles,
      options.onFileHashed,
    );

    // The standalone verifier validates manifest schema, source identities, lineage and
    // persisted digests in O(1) memory, and optionally runs a bounded read-only dry-run.
    await verifyProjectStore(target, {
      verifiedDigests,
      maxFileBytes: maxBytes,
      onFileHashed: options.onFileHashed ? (relPath) => options.onFileHashed!({ path: relPath, phase: 'verify' }) : undefined,
      dryRunRepositoryLoad: options.dryRunRepositoryLoad ?? false,
      maxDryRunBlobBytes: options.maxDryRunBlobBytes,
      onRepositoryDryRun: options.onRepositoryDryRun,
    });

    await syncDirectory(join(target, SOURCES));
    await syncDirectory(target);
    const createdAt = (options.now ?? (() => new Date()))().toISOString();
    await verifyPersistedLocalPayloadForPublication(target, files, expectedIdentities, totalBytes, maxBytes);
    const manifest = BackupManifestSchema.parse({
      schemaVersion: 1,
      format: 'folioweave-local-backup-v1',
      backupId: randomUUID(),
      createdAt,
      fileCount: files.length,
      totalBytes,
      files,
    });
    const manifestBytes = Buffer.from(JSON.stringify(manifest));
    if (manifestBytes.length > MAX_MANIFEST_BYTES) {
      throw new Error('Backup manifest exceeds the supported size limit');
    }
    checkTransferCancellation(options);
    await writePrivateFile(join(target, BACKUP_MANIFEST), manifestBytes);
    await syncDirectory(target);
    return {
      backupId: manifest.backupId,
      fileCount: manifest.fileCount,
      totalBytes,
      manifestPath: join(target, BACKUP_MANIFEST),
    };
  } catch (error) {
    // Keep incomplete evidence for operator inspection; never remove or rotate backups.
    throw error;
  }
}

export async function createLocalBackup(
  sourceRoot: string,
  destination: string,
  options: LocalBackupOptions = {},
): Promise<LocalBackupResult> {
  options = withTransferCancellation(options);
  const source = requireAbsolute(sourceRoot, 'source workspace');
  const lease = await acquireLocalDataLease(dirname(source), { adjustRootPermissions: false });
  try {
    return await createLocalBackupUnlocked(sourceRoot, destination, options);
  } finally {
    await lease.release();
  }
}

async function capturePriorApprovalKeyDigest(source: string): Promise<string | undefined> {
  const keyPath = join(source, 'native-approval-hmac.key');
  if (!(await exists(keyPath))) return undefined;
  const loadedKey = await loadNativeApprovalKey({
    envKey: '',
    dataRoot: source,
    keyFile: keyPath,
  });
  if (!loadedKey) return undefined;
  return createHash('sha256').update(loadedKey, 'utf8').digest('hex');
}

function capturePriorAuthorityGeneration(source: string): string | undefined {
  const authorityRoot = join(source, 'execution-authority-v1');
  if (inspectAuthorityStorage(authorityRoot) !== 'present') return undefined;
  return inspectExecutionAuthority(authorityRoot).generation;
}

async function collectAuthorizationBoundary(source: string): Promise<AuthorizationBoundary | undefined> {
  const priorApprovalKeySha256 = await capturePriorApprovalKeyDigest(source);
  const priorAuthorityGeneration = capturePriorAuthorityGeneration(source);
  if (!priorApprovalKeySha256 && !priorAuthorityGeneration) return undefined;
  return {
    ...(priorApprovalKeySha256 ? { priorApprovalKeySha256 } : {}),
    ...(priorAuthorityGeneration ? { priorAuthorityGeneration } : {}),
  };
}

/**
 * Snapshots the three authoritative stores and any production history in a separate inert store.
 *
 * Concurrent-writer threat model & pre-publication boundary:
 * - Single-user local POSIX workstation model coordinated on `dataRoot` via
 *   `acquireLocalDataLease` (`LOCAL_DATA_LEASE_BOUNDARY`); network filesystems and external
 *   writers ignoring the lease are unsupported.
 * - After transfer, verification/normalization, delta re-hashing of modified/added files, and
 *   directory fsyncs complete (with no further user callbacks interleaved), a final
 *   pre-publication pass verifies exact path-set parity, file safety (`lstat`/`O_NOFOLLOW`/
 *   `nlink === 1`), `(dev, ino)` identity, and persisted-byte SHA-256 equality for every
 *   manifest entry before writing `application-backup-manifest-v1.json`.
 * - Does not claim immunity to arbitrary hostile same-OS-account mutation after publication
 *   (detected at restore time) or sub-atomic kernel TOCTOU during the manifest write syscall.
 * - Cancellation is checked between transfers and before writing the completion manifest.
 */
export async function createApplicationBackup(
  dataRoot: string,
  destination: string,
  options: LocalBackupOptions = {},
): Promise<LocalBackupResult> {
  options = withTransferCancellation(options);
  const { maxBytes, maxFiles, source, target } = await resolveArchiveEndpoints(dataRoot, destination, options, {
    sourceLabel: 'application data root',
    destinationLabel: 'application backup destination',
    overlapError: 'Application backup destination must be outside the data root',
    existsError: 'Application backup destination already exists',
  });
  const lease = await acquireLocalDataLease(source);
  try {
    await assertApplicationBackupQuiescent(source);
    await assertBackupReady(source);
    await mkdir(target, { mode: 0o700 });
    await chmod(target, 0o700);
    const payload = join(target, 'payload');
    await mkdir(payload, { mode: 0o700 });
    const state: ApplicationTransferState = { fileMap: new Map(), identityMap: new Map(), totalBytes: 0 };
    await collectApplicationPayload({ source, payload, state, maxBytes, maxFiles, options });
    if (state.fileMap.size === 0) throw new Error('Application backup has no durable payload');
    if (state.totalBytes > maxBytes || state.fileMap.size > maxFiles) {
      throw new Error('Application backup exceeds configured file or byte limit');
    }

    const { modifiedPaths, addedPaths, productionRecovery } = await verifyAndNormalizeApplicationPayload(payload, {
      verifiedDigests: state.fileMap,
      maxFileBytes: maxBytes,
      onFileHashed: options.onFileHashed ? (relPath) => options.onFileHashed!({ path: relPath, phase: 'verify' }) : undefined,
      dryRunRepositoryLoad: options.dryRunRepositoryLoad ?? false,
      maxDryRunBlobBytes: options.maxDryRunBlobBytes,
      onRepositoryDryRun: options.onRepositoryDryRun,
    });

    await rehashNormalizedApplicationDelta(payload, state, modifiedPaths, addedPaths, maxBytes, maxFiles, options.onFileHashed);

    const normalizedFiles = [...state.fileMap.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    await syncTreeDirectories(payload);

    // Final callback-free pre-publication seal: bind the completion manifest to the exact
    // persisted bytes and file identities on disk across all files (blobs, manifests,
    // native-job records, normalized files, and added files).
    const createdAt = (options.now ?? (() => new Date()))().toISOString();
    await verifyPersistedApplicationPayloadForPublication(
      payload,
      normalizedFiles,
      state.identityMap,
      state.totalBytes,
      maxFiles,
      maxBytes,
    );

    const authorizationBoundary = await collectAuthorizationBoundary(source);
    const manifest = ApplicationManifestSchema.parse({
      schemaVersion: 1,
      format: APPLICATION_FORMAT,
      backupId: randomUUID(),
      createdAt,
      fileCount: normalizedFiles.length,
      totalBytes: state.totalBytes,
      stores: applicationDispositions(productionRecovery),
      productionRecovery,
      files: normalizedFiles,
      ...(authorizationBoundary ? { authorizationBoundary } : {}),
    });
    checkTransferCancellation(options);
    await assertApplicationBackupQuiescent(source);
    await assertBackupReady(source);
    await writePrivateFile(join(target, APPLICATION_MANIFEST), Buffer.from(JSON.stringify(manifest)));
    await syncDirectory(target);
    return {
      backupId: manifest.backupId,
      fileCount: manifest.fileCount,
      totalBytes: state.totalBytes,
      manifestPath: join(target, APPLICATION_MANIFEST),
      productionRecovery,
    };
  } finally {
    await lease.release();
  }
}
