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
  APP_DISPOSITIONS,
  APP_STORE_ROOTS,
  APPLICATION_MANIFEST,
  ApplicationManifestSchema,
  BACKUP_MANIFEST,
  BackupManifestSchema,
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
  ownedByCurrentUser,
  parseWorkspace,
  readPrivateFile,
  requirePrivateDirectory,
  validateApplicationFilePath,
  validateApplicationPath,
  validateBackupPath,
} from './backup-fs.ts';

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

export async function prepareLocalBackupSourceInventory(
  source: string,
  maxBytes: number,
  maxFiles: number,
): Promise<LocalBackupSourceInventory> {
  let workspaceBytes: Buffer;
  try {
    workspaceBytes = await readPrivateFile(join(source, WORKSPACE), MAX_MANIFEST_BYTES, 'workspace manifest');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('Workspace manifest is missing; refusing to create a backup from an uninitialized store');
    }
    throw error;
  }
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
  const expectedFileCount = presentBlobFiles.length + 1;
  if (expectedFileCount > maxFiles || expectedTotalBytes > maxBytes) {
    throw new Error('Backup exceeds configured file or byte limit');
  }
  return { sourceDir, presentBlobFiles };
}

export async function validateLocalBackupInventory(
  backup: string,
  maxBytes: number,
  maxFiles: number,
): Promise<BackupManifest> {
  const manifestBytes = await readPrivateFile(join(backup, BACKUP_MANIFEST), MAX_MANIFEST_BYTES, 'backup manifest');
  let manifest: BackupManifest;
  try {
    manifest = BackupManifestSchema.parse(JSON.parse(manifestBytes.toString('utf8')));
  } catch {
    throw new Error('Backup manifest is invalid or incomplete');
  }
  if (manifest.fileCount !== manifest.files.length || manifest.totalBytes > maxBytes || manifest.fileCount > maxFiles) {
    throw new Error('Backup exceeds configured limits or is incomplete');
  }
  const rootEntries = (await readdir(backup)).sort();
  if (rootEntries.join('\0') !== [BACKUP_MANIFEST, SOURCES, WORKSPACE].sort().join('\0')) {
    throw new Error('Backup root is incomplete or contains unexpected files');
  }
  const seen = new Set<string>();
  let measuredBytes = 0;
  for (const file of manifest.files) {
    validateBackupPath(file.path);
    if (seen.has(file.path)) throw new Error('Backup manifest contains duplicate paths');
    seen.add(file.path);
    measuredBytes += file.sizeBytes;
  }
  if (!seen.has(WORKSPACE) || manifest.totalBytes !== measuredBytes || measuredBytes > maxBytes) {
    throw new Error('Backup manifest is incomplete or has inconsistent size metadata');
  }
  const workspaceEntry = manifest.files.find((file) => file.path === WORKSPACE);
  const workspaceBytes = await readPrivateFile(join(backup, WORKSPACE), MAX_MANIFEST_BYTES, 'backup workspace manifest');
  if (workspaceEntry?.sizeBytes !== workspaceBytes.length || workspaceEntry.sha256 !== digest(workspaceBytes)) {
    throw new Error('Backup workspace manifest integrity check failed');
  }
  const validatedWorkspace = parseWorkspace(workspaceBytes);
  const manifestSourceNames = manifest.files
    .filter((file) => file.path.startsWith(`${SOURCES}/`))
    .map((file) => file.path.slice(SOURCES.length + 1));
  const { missingRequiredFileIds, untrackedEntries } = classifySourceBlobEntries(
    validatedWorkspace.filesById,
    manifestSourceNames,
  );
  if (missingRequiredFileIds.length > 0 || untrackedEntries.length > 0 || manifest.files.length !== manifestSourceNames.length + 1) {
    throw new Error('Backup is incomplete or contains unexpected files');
  }
  const manifestSourceNameSet = new Set(manifestSourceNames);
  const backupSourceDir = join(backup, SOURCES);
  await requirePrivateDirectory(backupSourceDir, 'backup source directory');
  const directoryEntries = await readdir(backupSourceDir);
  if (directoryEntries.length !== manifestSourceNameSet.size || directoryEntries.some((name) => !manifestSourceNameSet.has(name))) {
    throw new Error('Backup source directory is incomplete or contains unexpected files');
  }
  return manifest;
}

export async function validateApplicationBackupInventory(
  backup: string,
  maxBytes: number,
  maxFiles: number,
): Promise<ValidatedApplicationBackupInventory> {
  const manifestPath = join(backup, APPLICATION_MANIFEST);
  const manifestBytes = await readPrivateFile(manifestPath, MAX_MANIFEST_BYTES, 'application backup manifest');
  let manifest: ApplicationManifest;
  try {
    manifest = ApplicationManifestSchema.parse(JSON.parse(manifestBytes.toString('utf8')));
  } catch {
    throw new Error('Application backup manifest is invalid or incomplete');
  }
  const rootEntries = (await readdir(backup)).sort();
  if (rootEntries.join('\0') !== [APPLICATION_MANIFEST, 'payload'].sort().join('\0')) {
    throw new Error('Application backup contains unexpected or incomplete root entries');
  }
  if (
    manifest.fileCount !== manifest.files.length ||
    manifest.fileCount > maxFiles ||
    manifest.totalBytes > maxBytes ||
    JSON.stringify(manifest.stores) !== JSON.stringify(APP_DISPOSITIONS)
  ) {
    throw new Error('Application backup manifest is inconsistent or exceeds configured limits');
  }
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const item of manifest.files) {
    validateApplicationFilePath(item.path);
    if (seen.has(item.path)) throw new Error('Application backup manifest contains duplicate paths');
    seen.add(item.path);
    totalBytes += item.sizeBytes;
  }
  if (totalBytes !== manifest.totalBytes || totalBytes > maxBytes || manifest.files.length > maxFiles) {
    throw new Error('Application backup has inconsistent size metadata');
  }
  const payload = join(backup, 'payload');
  await requirePrivateDirectory(payload, 'application backup payload');
  const payloadRoots = (await readdir(payload)).sort();
  if (payloadRoots.join('\0') !== [...APP_STORE_ROOTS].sort().join('\0')) {
    throw new Error('Application backup payload has missing or unexpected store roots');
  }
  for (const storeRoot of APP_STORE_ROOTS) {
    await requirePrivateDirectory(join(payload, storeRoot), `${storeRoot} backup store`);
  }
  const onDiskPaths = await scanApplicationPayloadPaths(payload, maxFiles);
  if (onDiskPaths.size !== manifest.files.length) {
    throw new Error('Application backup payload is incomplete or contains unmanifested files');
  }
  for (const relPath of onDiskPaths) {
    if (!seen.has(relPath)) {
      throw new Error('Application backup payload is incomplete or contains unmanifested files');
    }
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

export async function scanApplicationPayloadPaths(
  payload: string,
  maxFiles: number,
  ignoredRootFiles?: ReadonlySet<string>,
): Promise<Set<string>> {
  const paths = new Set<string>();
  const visit = async (current: string, relativePath: string): Promise<void> => {
    const metadata = await lstat(current);
    if (
      metadata.isSymbolicLink() ||
      (!metadata.isDirectory() && !metadata.isFile()) ||
      !ownedByCurrentUser(metadata.uid) ||
      (metadata.mode & 0o077) !== 0 ||
      (metadata.isFile() && metadata.nlink !== 1)
    ) {
      throw new Error('Application backup contains an unsafe payload entry');
    }
    if (metadata.isDirectory()) {
      validateApplicationPath(relativePath);
      for (const name of (await readdir(current)).sort()) {
        await visit(join(current, name), relativePath ? `${relativePath}/${name}` : name);
      }
    } else {
      validateApplicationPath(relativePath);
      paths.add(relativePath);
      if (paths.size > maxFiles) throw new Error('Application backup exceeds configured file or byte limit');
    }
  };
  for (const name of (await readdir(payload)).sort()) {
    if (ignoredRootFiles?.has(name)) continue;
    await visit(join(payload, name), name);
  }
  return paths;
}

async function verifyPersistedPayloadEntries(
  expectedFiles: readonly BackupPayloadFileEntry[],
  expectedIdentities: ReadonlyMap<string, { dev: number; ino: number }>,
  expectedTotalBytes: number,
  maxBytes: number,
  errorPrefix: string,
  resolveFilePath: (relPath: string) => string,
): Promise<void> {
  let verifiedTotalBytes = 0;
  for (const entry of expectedFiles) {
    const filePath = resolveFilePath(entry.path);
    let actual: Awaited<ReturnType<typeof streamHashPrivateFileWithIdentity>>;
    try {
      actual = await streamHashPrivateFileWithIdentity(filePath, maxBytes, entry.path);
    } catch {
      throw new Error(`${errorPrefix} final pre-publication integrity check failed: ${entry.path}`);
    }
    const expectedIdentity = expectedIdentities.get(entry.path);
    if (
      actual.sizeBytes !== entry.sizeBytes ||
      actual.sha256 !== entry.sha256 ||
      !expectedIdentity ||
      actual.dev !== expectedIdentity.dev ||
      actual.ino !== expectedIdentity.ino
    ) {
      throw new Error(`${errorPrefix} final pre-publication integrity check failed: ${entry.path}`);
    }
    verifiedTotalBytes += actual.sizeBytes;
    if (verifiedTotalBytes > maxBytes) {
      throw new Error(`${errorPrefix} final pre-publication integrity check failed: ${entry.path}`);
    }
  }
  if (verifiedTotalBytes !== expectedTotalBytes) {
    throw new Error(`${errorPrefix} final pre-publication integrity check failed: total byte count mismatch`);
  }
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
  const expectedRootEntries = [...APP_STORE_ROOTS, ...(extraRootFiles ? extraRootFiles.keys() : [])].sort();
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
  await verifyPersistedPayloadEntries(
    expectedFiles,
    expectedIdentities,
    expectedTotalBytes,
    maxBytes,
    label,
    (relPath) => join(payload, ...relPath.split('/')),
  );
  if (extraRootFiles) {
    for (const [name, expected] of extraRootFiles) {
      await verifyPersistedPayloadEntries(
        [{ path: name, sizeBytes: expected.sizeBytes, sha256: expected.sha256 }],
        new Map([[name, { dev: expected.dev, ino: expected.ino }]]),
        expected.sizeBytes,
        maxBytes,
        label,
        () => join(payload, name),
      );
    }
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
  const rootEntries = (await readdir(target)).sort();
  if (rootEntries.join('\0') !== [SOURCES, WORKSPACE].sort().join('\0')) {
    throw new Error(`${label} final pre-publication integrity check failed: unexpected root entries`);
  }
  const sourceDir = join(target, SOURCES);
  await requirePrivateDirectory(sourceDir, 'backup source bytes directory');
  const expectedSourceNames = new Set(
    expectedFiles.filter((entry) => entry.path.startsWith(`${SOURCES}/`)).map((entry) => entry.path.slice(SOURCES.length + 1)),
  );
  const actualSourceNames = await readdir(sourceDir);
  if (actualSourceNames.length !== expectedSourceNames.size || actualSourceNames.some((name) => !expectedSourceNames.has(name))) {
    throw new Error(`${label} final pre-publication integrity check failed: unexpected source entries`);
  }
  await verifyPersistedPayloadEntries(
    expectedFiles,
    expectedIdentities,
    expectedTotalBytes,
    maxBytes,
    label,
    (relPath) => (relPath === WORKSPACE ? join(target, WORKSPACE) : join(sourceDir, relPath.slice(SOURCES.length + 1))),
  );
}
