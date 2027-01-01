import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  streamHashPrivateFileWithIdentity,
  type BackupPayloadFileEntry,
  type VerifiedFileIdentity,
} from '../backup-verifier.ts';
import {
  classifySourceBlobEntries,
  type ClassifiedSourceBlobEntries,
} from '../project-store-contract.ts';
import {
  applicationDispositions,
  applicationStoreRoots,
  APPLICATION_MANIFEST,
  ApplicationManifestSchema,
  BACKUP_MANIFEST,
  BackupManifestSchema,
  legacyApplicationDispositionsV1,
  MAX_MANIFEST_BYTES,
  SOURCES,
  WORKSPACE,
  type ApplicationManifest,
  type ApplicationTransferState,
  type BackupManifest,
  type LocalBackupOptions,
} from './backup-contracts.ts';
import {
  digest,
  parseWorkspace,
  readPrivateFile,
  requirePrivateDirectory,
  validateApplicationFilePath,
  validateApplicationPath,
  validateBackupPath,
} from './backup-fs.ts';
import {
  hasExactSortedEntries,
  isSafePayloadEntryStat,
  measureUniqueManifestPaths,
  parseJsonManifest,
  verifyPersistedPayloadEntries,
} from './neon106/backup-inventory-helpers.ts';

export interface LocalBackupSourceInventory {
  sourceDir: string;
  presentBlobFiles: ClassifiedSourceBlobEntries['presentBlobFiles'];
}

export interface ValidatedApplicationBackupInventory {
  manifest: ApplicationManifest;
  manifestPath: string;
  payload: string;
  totalBytes: number;
}

function isEnoentError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  return 'code' in error && error.code === 'ENOENT';
}

async function readRequiredWorkspaceManifest(source: string): Promise<Buffer> {
  try {
    return await readPrivateFile(join(source, WORKSPACE), MAX_MANIFEST_BYTES, 'workspace manifest');
  } catch (error) {
    if (isEnoentError(error)) {
      throw new Error('Workspace manifest is missing; refusing to create a backup from an uninitialized store');
    }
    throw error;
  }
}

export async function prepareLocalBackupSourceInventory(
  source: string,
  maxBytes: number,
  maxFiles: number,
): Promise<LocalBackupSourceInventory> {
  const workspaceBytes = await readRequiredWorkspaceManifest(source);
  const validatedWorkspace = parseWorkspace(workspaceBytes);
  const sourceDir = join(source, SOURCES);
  await requirePrivateDirectory(sourceDir, 'source bytes directory');
  const entries = await readdir(sourceDir);
  const { presentBlobFiles, missingRequiredFileIds, untrackedEntries } = classifySourceBlobEntries(
    validatedWorkspace.filesById,
    entries,
  );
  if (missingRequiredFileIds.length > 0 || untrackedEntries.length > 0) {
    throw new Error('Source bytes directory is incomplete or contains untracked entries');
  }
  const expectedTotalBytes = workspaceBytes.length + presentBlobFiles.reduce((sum, file) => sum + file.sizeBytes, 0);
  if (presentBlobFiles.length + 1 > maxFiles || expectedTotalBytes > maxBytes) {
    throw new Error('Backup exceeds configured file or byte limit');
  }
  return { sourceDir, presentBlobFiles };
}

function hasExpectedSourceClassification(check: {
  missingRequiredFileIds: readonly string[];
  untrackedEntries: readonly string[];
  manifestFileCount: number;
  sourceNameCount: number;
}): boolean {
  if (check.missingRequiredFileIds.length > 0 || check.untrackedEntries.length > 0) return false;
  return check.manifestFileCount === check.sourceNameCount + 1;
}

async function verifyBackupSourceEntries(request: {
  backup: string;
  manifest: BackupManifest;
  workspaceBytes: Buffer;
}): Promise<void> {
  const { backup, manifest, workspaceBytes } = request;
  const validatedWorkspace = parseWorkspace(workspaceBytes);
  const manifestSourceNames = manifest.files
    .filter((file) => file.path.startsWith(`${SOURCES}/`))
    .map((file) => file.path.slice(SOURCES.length + 1));
  const { missingRequiredFileIds, untrackedEntries } = classifySourceBlobEntries(
    validatedWorkspace.filesById,
    manifestSourceNames,
  );
  if (!hasExpectedSourceClassification({
    missingRequiredFileIds,
    untrackedEntries,
    manifestFileCount: manifest.files.length,
    sourceNameCount: manifestSourceNames.length,
  })) {
    throw new Error('Backup is incomplete or contains unexpected files');
  }
  const manifestSourceNameSet = new Set(manifestSourceNames);
  const backupSourceDir = join(backup, SOURCES);
  await requirePrivateDirectory(backupSourceDir, 'backup source directory');
  const directoryEntries = await readdir(backupSourceDir);
  if (directoryEntries.length !== manifestSourceNameSet.size || directoryEntries.some((name) => !manifestSourceNameSet.has(name))) {
    throw new Error('Backup source directory is incomplete or contains unexpected files');
  }
}

function hasMatchingManifestCounts(check: {
  manifest: { fileCount: number; totalBytes: number; files: readonly unknown[] };
  maxBytes: number;
  maxFiles: number;
}): boolean {
  const { manifest, maxBytes, maxFiles } = check;
  if (manifest.fileCount !== manifest.files.length) return false;
  if (manifest.fileCount > maxFiles) return false;
  return manifest.totalBytes <= maxBytes;
}

function hasConsistentMeasuredTotal(check: {
  expectedBytes: number;
  measuredBytes: number;
  maxBytes: number;
}): boolean {
  if (check.expectedBytes !== check.measuredBytes) return false;
  return check.measuredBytes <= check.maxBytes;
}

function assertWorkspaceEntryMatchesBytes(check: {
  manifest: BackupManifest;
  workspaceBytes: Buffer;
}): void {
  const workspaceEntry = check.manifest.files.find((file) => file.path === WORKSPACE);
  if (!workspaceEntry || workspaceEntry.sizeBytes !== check.workspaceBytes.length) {
    throw new Error('Backup workspace manifest integrity check failed');
  }
  if (workspaceEntry.sha256 !== digest(check.workspaceBytes)) {
    throw new Error('Backup workspace manifest integrity check failed');
  }
}

export async function validateLocalBackupInventory(
  backup: string,
  maxBytes: number,
  maxFiles: number,
): Promise<BackupManifest> {
  const manifestBytes = await readPrivateFile(join(backup, BACKUP_MANIFEST), MAX_MANIFEST_BYTES, 'backup manifest');
  const manifest = parseJsonManifest(manifestBytes, BackupManifestSchema, 'Backup manifest is invalid or incomplete');
  if (!hasMatchingManifestCounts({ manifest, maxBytes, maxFiles })) {
    throw new Error('Backup exceeds configured limits or is incomplete');
  }
  if (!hasExactSortedEntries(await readdir(backup), [BACKUP_MANIFEST, SOURCES, WORKSPACE])) {
    throw new Error('Backup root is incomplete or contains unexpected files');
  }
  const { seen, totalBytes: measuredBytes } = measureUniqueManifestPaths(
    manifest.files,
    validateBackupPath,
    'Backup manifest contains duplicate paths',
  );
  if (!seen.has(WORKSPACE) || !hasConsistentMeasuredTotal({ expectedBytes: manifest.totalBytes, measuredBytes, maxBytes })) {
    throw new Error('Backup manifest is incomplete or has inconsistent size metadata');
  }
  const workspaceBytes = await readPrivateFile(join(backup, WORKSPACE), MAX_MANIFEST_BYTES, 'backup workspace manifest');
  assertWorkspaceEntryMatchesBytes({ manifest, workspaceBytes });
  await verifyBackupSourceEntries({ backup, manifest, workspaceBytes });
  return manifest;
}

async function verifyApplicationPayloadDirectories(payload: string, manifest: ApplicationManifest): Promise<void> {
  const roots = applicationStoreRoots(manifest.files);
  await requirePrivateDirectory(payload, 'application backup payload');
  if (!hasExactSortedEntries(await readdir(payload), roots)) {
    throw new Error('Application backup payload has missing or unexpected store roots');
  }
  for (const storeRoot of roots) {
    await requirePrivateDirectory(join(payload, storeRoot), `${storeRoot} backup store`);
  }
}

function assertValidApplicationManifest(request: {
  manifest: ApplicationManifest;
  maxBytes: number;
  maxFiles: number;
}): void {
  const { manifest, maxBytes, maxFiles } = request;
  if (!hasMatchingManifestCounts({ manifest, maxBytes, maxFiles })) {
    throw new Error('Application backup manifest is inconsistent or exceeds configured limits');
  }
  const serializedStores = JSON.stringify(manifest.stores);
  if (
    serializedStores !== JSON.stringify(applicationDispositions(manifest.productionRecovery)) &&
    serializedStores !== JSON.stringify(legacyApplicationDispositionsV1(manifest.productionRecovery))
  ) {
    throw new Error('Application backup manifest is inconsistent or exceeds configured limits');
  }
}

function hasExactManifestPathParity(check: {
  onDiskPaths: ReadonlySet<string>;
  manifestedPaths: ReadonlySet<string>;
  expectedCount: number;
}): boolean {
  if (check.onDiskPaths.size !== check.expectedCount) return false;
  return ![...check.onDiskPaths].some((relPath) => !check.manifestedPaths.has(relPath));
}

export async function validateApplicationBackupInventory(
  backup: string,
  maxBytes: number,
  maxFiles: number,
): Promise<ValidatedApplicationBackupInventory> {
  const manifestPath = join(backup, APPLICATION_MANIFEST);
  const manifestBytes = await readPrivateFile(manifestPath, MAX_MANIFEST_BYTES, 'application backup manifest');
  const manifest = parseJsonManifest(
    manifestBytes,
    ApplicationManifestSchema,
    'Application backup manifest is invalid or incomplete',
  );
  if (!hasExactSortedEntries(await readdir(backup), [APPLICATION_MANIFEST, 'payload'])) {
    throw new Error('Application backup contains unexpected or incomplete root entries');
  }
  assertValidApplicationManifest({ manifest, maxBytes, maxFiles });
  const { seen, totalBytes } = measureUniqueManifestPaths(
    manifest.files,
    validateApplicationFilePath,
    'Application backup manifest contains duplicate paths',
  );
  if (!hasConsistentMeasuredTotal({ expectedBytes: manifest.totalBytes, measuredBytes: totalBytes, maxBytes })) {
    throw new Error('Application backup has inconsistent size metadata');
  }
  const payload = join(backup, 'payload');
  await verifyApplicationPayloadDirectories(payload, manifest);
  const onDiskPaths = await scanApplicationPayloadPaths(payload, maxFiles);
  if (!hasExactManifestPathParity({ onDiskPaths, manifestedPaths: seen, expectedCount: manifest.files.length })) {
    throw new Error('Application backup payload is incomplete or contains unmanifested files');
  }
  return { manifest, manifestPath, payload, totalBytes };
}

export async function rehashApplicationNormalizationDeltas(
  payloadRoot: string,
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
    const updated = await streamHashPrivateFileWithIdentity(join(payloadRoot, ...relPath.split('/')), remainingBytes, relPath);
    onFileHashed?.({ path: relPath, phase: 'delta-rehash' });
    state.totalBytes = state.totalBytes - (previous?.sizeBytes ?? 0) + updated.sizeBytes;
    state.fileMap.set(relPath, { path: relPath, sizeBytes: updated.sizeBytes, sha256: updated.sha256 });
    state.identityMap.set(relPath, { dev: updated.dev, ino: updated.ino });
    if (state.totalBytes > maxBytes || state.fileMap.size > maxFiles) {
      throw new Error('Application backup exceeds configured file or byte limit');
    }
  }
}

async function visitApplicationPayloadEntry(request: {
  current: string;
  relativePath: string;
  paths: Set<string>;
  maxFiles: number;
}): Promise<void> {
  const { current, relativePath, paths, maxFiles } = request;
  const metadata = await lstat(current);
  if (!isSafePayloadEntryStat(metadata)) {
    throw new Error('Application backup contains an unsafe payload entry');
  }
  validateApplicationPath(relativePath);
  if (metadata.isDirectory()) {
    for (const name of (await readdir(current)).sort()) {
      await visitApplicationPayloadEntry({
        current: join(current, name),
        relativePath: relativePath ? `${relativePath}/${name}` : name,
        paths,
        maxFiles,
      });
    }
    return;
  }
  paths.add(relativePath);
  if (paths.size > maxFiles) {
    throw new Error('Application backup exceeds configured file or byte limit');
  }
}

export async function scanApplicationPayloadPaths(
  payload: string,
  maxFiles: number,
  ignoredRootFiles?: ReadonlySet<string>,
): Promise<Set<string>> {
  const paths = new Set<string>();
  for (const name of (await readdir(payload)).sort()) {
    if (ignoredRootFiles?.has(name)) continue;
    await visitApplicationPayloadEntry({ current: join(payload, name), relativePath: name, paths, maxFiles });
  }
  return paths;
}

export async function verifyPersistedApplicationPayloadForPublication(
  payload: string,
  expectedFiles: readonly BackupPayloadFileEntry[],
  expectedIdentities: ReadonlyMap<string, { dev: number; ino: number }>,
  expectedTotalBytes: number,
  maxFiles: number,
  maxBytes: number,
  label = 'Application backup',
  extraRootFiles?: ReadonlyMap<string, VerifiedFileIdentity>,
): Promise<void> {
  const rootEntries = (await readdir(payload)).sort();
  const expectedRootEntries = [
    ...applicationStoreRoots(expectedFiles),
    ...(extraRootFiles ? extraRootFiles.keys() : []),
  ].sort();
  if (rootEntries.join('\0') !== expectedRootEntries.join('\0')) {
    throw new Error(`${label} payload changed unexpectedly before publication`);
  }
  const ignoredRootFiles = extraRootFiles ? new Set(extraRootFiles.keys()) : undefined;
  const onDiskPaths = await scanApplicationPayloadPaths(payload, maxFiles, ignoredRootFiles);
  if (onDiskPaths.size !== expectedFiles.length) {
    throw new Error(`${label} payload changed unexpectedly before publication`);
  }
  const expectedByPath = new Set(expectedFiles.map((entry) => entry.path));
  for (const relPath of onDiskPaths) {
    if (!expectedByPath.has(relPath)) {
      throw new Error(`${label} payload contains an untracked file before publication: ${relPath}`);
    }
  }
  await verifyPersistedPayloadEntries({
    expectedFiles,
    expectedIdentities,
    expectedTotalBytes,
    maxBytes,
    errorPrefix: label,
    resolveFilePath: (relPath) => join(payload, ...relPath.split('/')),
  });
  if (extraRootFiles) await verifyExtraRootFiles(payload, extraRootFiles, maxBytes, label);
}

async function verifyExtraRootFiles(
  payload: string,
  extraRootFiles: ReadonlyMap<string, VerifiedFileIdentity>,
  maxBytes: number,
  label: string,
) {
  for (const [name, expected] of extraRootFiles) {
    await verifyPersistedPayloadEntries({
      expectedFiles: [{ path: name, sizeBytes: expected.sizeBytes, sha256: expected.sha256 }],
      expectedIdentities: new Map([[name, { dev: expected.dev, ino: expected.ino }]]),
      expectedTotalBytes: expected.sizeBytes,
      maxBytes,
      errorPrefix: label,
      resolveFilePath: () => join(payload, name),
    });
  }
}

export async function verifyPersistedLocalPayloadForPublication(
  target: string,
  expectedFiles: readonly BackupPayloadFileEntry[],
  expectedIdentities: ReadonlyMap<string, { dev: number; ino: number }>,
  expectedTotalBytes: number,
  maxBytes: number,
  label = 'Local backup',
): Promise<void> {
  if (!hasExactSortedEntries(await readdir(target), [SOURCES, WORKSPACE])) {
    throw new Error(`${label} final pre-publication integrity check failed: unexpected root entries`);
  }
  const sourceDir = join(target, SOURCES);
  await requirePrivateDirectory(sourceDir, 'backup source bytes directory');
  const expectedSourceNames = new Set(
    expectedFiles
      .filter((entry) => entry.path.startsWith(`${SOURCES}/`))
      .map((entry) => entry.path.slice(SOURCES.length + 1)),
  );
  const actualSourceNames = await readdir(sourceDir);
  if (actualSourceNames.length !== expectedSourceNames.size || actualSourceNames.some((name) => !expectedSourceNames.has(name))) {
    throw new Error(`${label} final pre-publication integrity check failed: unexpected source entries`);
  }
  await verifyPersistedPayloadEntries({
    expectedFiles,
    expectedIdentities,
    expectedTotalBytes,
    maxBytes,
    errorPrefix: label,
    resolveFilePath: (relPath) =>
      relPath === WORKSPACE ? join(target, WORKSPACE) : join(sourceDir, relPath.slice(SOURCES.length + 1)),
  });
}
