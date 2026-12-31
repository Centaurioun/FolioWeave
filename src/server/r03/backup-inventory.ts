import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { BackupPayloadFileEntry } from '../backup-verifier.ts';
import {
  classifySourceBlobEntries,
  type ClassifiedSourceBlobEntries,
} from '../project-store-contract.ts';
import {
  ALL_APP_STORE_ROOTS,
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
  type BackupManifest,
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
  payloadRoots: string[];
  hasExecutionAuthority: boolean;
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

async function verifyApplicationPayloadDirectories(payload: string): Promise<string[]> {
  await requirePrivateDirectory(payload, 'application backup payload');
  const payloadRoots = (await readdir(payload)).sort();
  const hasMissingMandatory = APP_STORE_ROOTS.some((root) => !payloadRoots.includes(root));
  const hasUnexpectedRoot = payloadRoots.some(
    (root) => !ALL_APP_STORE_ROOTS.includes(root as (typeof ALL_APP_STORE_ROOTS)[number]),
  );
  if (hasMissingMandatory || hasUnexpectedRoot) {
    throw new Error('Application backup payload has missing or unexpected store roots');
  }
  for (const storeRoot of payloadRoots) {
    await requirePrivateDirectory(join(payload, storeRoot), `${storeRoot} backup store`);
  }
  return payloadRoots;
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
  if (JSON.stringify(manifest.stores) !== JSON.stringify(APP_DISPOSITIONS)) {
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
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch {
    throw new Error('Application backup manifest is invalid or incomplete');
  }
  if (
    rawManifest &&
    typeof rawManifest === 'object' &&
    !Array.isArray(rawManifest) &&
    (rawManifest as Record<string, unknown>).schemaVersion === 1
  ) {
    throw new Error(
      'Legacy application backup manifest (schemaVersion 1) is unsupported because it omits execution-authority-v1 and approval-claims-v1; create a schemaVersion 2 backup or migrate explicitly',
    );
  }
  let manifest: ApplicationManifest;
  try {
    manifest = ApplicationManifestSchema.parse(rawManifest);
  } catch {
    throw new Error('Application backup manifest is invalid or incomplete');
  }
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
  const payloadRoots = await verifyApplicationPayloadDirectories(payload);
  const onDiskPaths = await scanApplicationPayloadPaths(payload, maxFiles);
  if (!hasExactManifestPathParity({ onDiskPaths, manifestedPaths: seen, expectedCount: manifest.files.length })) {
    throw new Error('Application backup payload is incomplete or contains unmanifested files');
  }
  const hasExecutionAuthority = payloadRoots.includes('execution-authority-v1');
  if (hasExecutionAuthority && !seen.has('execution-authority-v1/execution-authority-v1.sqlite')) {
    throw new Error('Application backup payload is missing execution-authority-v1/execution-authority-v1.sqlite');
  }
  return { manifest, manifestPath, payload, payloadRoots, hasExecutionAuthority, totalBytes };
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

export async function scanApplicationPayloadPaths(payload: string, maxFiles: number): Promise<Set<string>> {
  const paths = new Set<string>();
  for (const name of (await readdir(payload)).sort()) {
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
): Promise<void> {
  const onDiskPaths = await scanApplicationPayloadPaths(payload, maxFiles);
  if (onDiskPaths.size !== expectedFiles.length) {
    throw new Error('Application backup payload changed unexpectedly before publication');
  }
  const expectedByPath = new Set(expectedFiles.map((entry) => entry.path));
  for (const relPath of onDiskPaths) {
    if (!expectedByPath.has(relPath)) {
      throw new Error(`Application backup payload contains an untracked file before publication: ${relPath}`);
    }
  }
  await verifyPersistedPayloadEntries({
    expectedFiles,
    expectedIdentities,
    expectedTotalBytes,
    maxBytes,
    errorPrefix: 'Application backup',
    resolveFilePath: (relPath) => join(payload, ...relPath.split('/')),
  });
}

export async function verifyPersistedLocalPayloadForPublication(
  target: string,
  expectedFiles: readonly BackupPayloadFileEntry[],
  expectedIdentities: ReadonlyMap<string, { dev: number; ino: number }>,
  expectedTotalBytes: number,
  maxBytes: number,
): Promise<void> {
  if (!hasExactSortedEntries(await readdir(target), [SOURCES, WORKSPACE])) {
    throw new Error('Local backup final pre-publication integrity check failed: unexpected root entries');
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
    throw new Error('Local backup final pre-publication integrity check failed: unexpected source entries');
  }
  await verifyPersistedPayloadEntries({
    expectedFiles,
    expectedIdentities,
    expectedTotalBytes,
    maxBytes,
    errorPrefix: 'Local backup',
    resolveFilePath: (relPath) =>
      relPath === WORKSPACE ? join(target, WORKSPACE) : join(sourceDir, relPath.slice(SOURCES.length + 1)),
  });
}
