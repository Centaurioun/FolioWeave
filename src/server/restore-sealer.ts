import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { chmod, lstat, open, readdir, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import {
  streamHashPrivateFileWithIdentity,
  type BackupPayloadFileEntry,
  type VerifiedFileIdentity,
} from './backup-verifier.ts';
import {
  APP_STORE_ROOTS,
  applicationStoreRoots,
  APPLICATION_RESTORE_STATE,
  MAX_MANIFEST_BYTES,
  RestorePostPublishVerificationError,
  SOURCES,
  WORKSPACE,
  type RestoreFileIdentity,
  type RestoreSealSummary,
} from './r03/backup-contracts.ts';
import {
  ownedByCurrentUser,
  validateApplicationFilePath,
  validateApplicationPath,
} from './r03/backup-fs.ts';

export {
  APP_STORE_ROOTS,
  APPLICATION_RESTORE_STATE,
  RestorePostPublishVerificationError,
  type RestoreFileIdentity,
  type RestoreSealSummary,
};

export interface LocalRestoreSealParams {
  root: string;
  expectedFiles: readonly BackupPayloadFileEntry[];
  expectedIdentities: ReadonlyMap<string, RestoreFileIdentity>;
  expectedTotalBytes: number;
  maxBytes: number;
  phase: 'pre-publication' | 'post-rename';
}

export interface ApplicationRestoreSealParams {
  root: string;
  expectedFiles: readonly BackupPayloadFileEntry[];
  expectedIdentities: ReadonlyMap<string, RestoreFileIdentity>;
  expectedTotalBytes: number;
  restoreStateExpected: VerifiedFileIdentity;
  maxFiles: number;
  maxBytes: number;
  phase: 'pre-publication' | 'post-rename';
}

export interface DeltaRehashPayloadParams {
  root: string;
  modifiedPaths: readonly string[];
  addedPaths: readonly string[];
  fileMap: Map<string, BackupPayloadFileEntry>;
  identityMap: Map<string, RestoreFileIdentity>;
  initialTotalBytes: number;
  maxFiles: number;
  maxBytes: number;
  limitErrorMessage: string;
  onFileHashed?: (event: { path: string; phase: 'delta-rehash' }) => void;
}

interface VerifySealedFileParams {
  filePath: string;
  entry: BackupPayloadFileEntry;
  expectedIdentity: RestoreFileIdentity | undefined;
  maxBytes: number;
  labelPrefix: string;
}

interface VerifySealedFileListParams {
  expectedFiles: readonly BackupPayloadFileEntry[];
  expectedIdentities: ReadonlyMap<string, RestoreFileIdentity>;
  expectedTotalBytes: number;
  maxBytes: number;
  labelPrefix: string;
  resolvePath: (entry: BackupPayloadFileEntry) => string;
}

interface CollectStorePathsParams {
  stores: readonly string[];
  root: string;
  maxFiles: number;
  labelPrefix: string;
}

interface VisitStoreEntryParams {
  current: string;
  relativePath: string;
  onDiskPaths: Set<string>;
  maxFiles: number;
  labelPrefix: string;
}

function isOwnedPrivateMode(stat: Stats): boolean {
  if ((stat.mode & 0o077) !== 0) return false;
  return ownedByCurrentUser(stat.uid);
}

function isPrivateDirectory(stat: Stats): boolean {
  if (stat.isSymbolicLink()) return false;
  if (!stat.isDirectory()) return false;
  return isOwnedPrivateMode(stat);
}

function isSingleLinkRegularFile(stat: Stats, expectedSize: number): boolean {
  if (!stat.isFile()) return false;
  if (stat.nlink !== 1) return false;
  return stat.size === expectedSize;
}

function matchesWrittenFileStat(finalStat: Stats, fdStat: Stats, expectedSize: number): boolean {
  if (finalStat.isSymbolicLink()) return false;
  if (!isSingleLinkRegularFile(finalStat, expectedSize)) return false;
  if (!isOwnedPrivateMode(finalStat)) return false;
  return finalStat.dev === fdStat.dev && finalStat.ino === fdStat.ino;
}

function isSafeStoreEntryStat(metadata: Stats): boolean {
  if (metadata.isSymbolicLink()) return false;
  if (!isOwnedPrivateMode(metadata)) return false;
  if (metadata.isDirectory()) return true;
  return metadata.isFile() && metadata.nlink === 1;
}

function matchesVerifiedIdentity(
  actual: VerifiedFileIdentity,
  expected: VerifiedFileIdentity,
): boolean {
  if (actual.sizeBytes !== expected.sizeBytes) return false;
  if (actual.sha256 !== expected.sha256) return false;
  if (actual.dev !== expected.dev) return false;
  return actual.ino === expected.ino;
}

function matchesEntryIdentity(
  actual: VerifiedFileIdentity,
  entry: BackupPayloadFileEntry,
  expectedIdentity: RestoreFileIdentity | undefined,
): boolean {
  if (!expectedIdentity) return false;
  return matchesVerifiedIdentity(actual, {
    sizeBytes: entry.sizeBytes,
    sha256: entry.sha256,
    dev: expectedIdentity.dev,
    ino: expectedIdentity.ino,
  });
}

async function requirePrivateDirectoryStat(dirPath: string, label: string): Promise<void> {
  const metadata = await lstat(dirPath);
  if (!isPrivateDirectory(metadata)) {
    throw new Error(`${label} must be an owner-only, owned, non-symlink directory`);
  }
}

async function requireExactDirectoryEntries(
  dirPath: string,
  expectedNames: readonly string[],
  errorMessage: string,
): Promise<void> {
  const actual = (await readdir(dirPath)).sort();
  const expected = [...expectedNames].sort();
  if (actual.join('\0') !== expected.join('\0')) {
    throw new Error(errorMessage);
  }
}

async function writeAndSyncPrivateHandle(
  handle: FileHandle,
  bytes: Buffer,
  label: string,
): Promise<Stats> {
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    const fdStat = await handle.stat();
    if (!isSingleLinkRegularFile(fdStat, bytes.length)) {
      throw new Error(`${label} changed while being written`);
    }
    return fdStat;
  } finally {
    await handle.close();
  }
}

/**
 * Exclusively creates a `0o600` private file (`O_CREAT | O_EXCL | O_NOFOLLOW`), fsyncs it,
 * verifies its post-chmod `(dev, ino)` identity, and returns `{ sizeBytes, sha256, dev, ino }`.
 */
export async function writePrivateFileWithIdentity(
  filePath: string,
  bytes: Buffer,
  label: string,
): Promise<VerifiedFileIdentity> {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(filePath, flags, 0o600);
  const fdStat = await writeAndSyncPrivateHandle(handle, bytes, label);
  await chmod(filePath, 0o600);
  const finalStat = await lstat(filePath);
  if (!matchesWrittenFileStat(finalStat, fdStat, bytes.length)) {
    throw new Error(`${label} changed while being written`);
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { sizeBytes: bytes.length, sha256, dev: fdStat.dev, ino: fdStat.ino };
}

/**
 * Verifies that a published restore target root retains the exact `(dev, ino)` identity
 * and `0o700` owner-only non-symlink directory status captured before `rename`.
 */
export async function verifyPublishedRootIdentity(
  target: string,
  expectedRoot: RestoreFileIdentity,
): Promise<void> {
  const stat = await lstat(target);
  if (!isPrivateDirectory(stat) || (stat.mode & 0o777) !== 0o700) {
    throw new Error('Published restore root identity or permissions changed after rename');
  }
  if (stat.dev !== expectedRoot.dev || stat.ino !== expectedRoot.ino) {
    throw new Error('Published restore root identity or permissions changed after rename');
  }
}

async function verifySealedFile(params: VerifySealedFileParams): Promise<number> {
  let actual: VerifiedFileIdentity;
  try {
    actual = await streamHashPrivateFileWithIdentity(
      params.filePath,
      params.maxBytes,
      params.entry.path,
    );
  } catch {
    throw new Error(`${params.labelPrefix}: ${params.entry.path}`);
  }
  if (!matchesEntryIdentity(actual, params.entry, params.expectedIdentity)) {
    throw new Error(`${params.labelPrefix}: ${params.entry.path}`);
  }
  return actual.sizeBytes;
}

async function verifySealedFileList(params: VerifySealedFileListParams): Promise<void> {
  let verifiedTotalBytes = 0;
  for (const entry of params.expectedFiles) {
    verifiedTotalBytes += await verifySealedFile({
      filePath: params.resolvePath(entry),
      entry,
      expectedIdentity: params.expectedIdentities.get(entry.path),
      maxBytes: params.maxBytes,
      labelPrefix: params.labelPrefix,
    });
    if (verifiedTotalBytes > params.maxBytes) {
      throw new Error(`${params.labelPrefix}: ${entry.path}`);
    }
  }
  if (verifiedTotalBytes !== params.expectedTotalBytes) {
    throw new Error(`${params.labelPrefix}: total byte count mismatch`);
  }
}

/**
 * Callback-free, O(1)-memory full-tree seal for a local `projects-v1` restore directory.
 * Runs both before `rename` (on `staged`) and after `syncDirectory(parent)` (on `target`).
 * Note: full-tree re-sealing trades an extra sequential disk read pass over the restored
 * corpus for end-to-end `(dev, ino)` and SHA-256 verification across the rename boundary.
 */
export async function sealLocalRestoreTree(params: LocalRestoreSealParams): Promise<number> {
  const labelPrefix = params.phase === 'pre-publication'
    ? 'Local restore final pre-publication integrity check failed — Local restore pre-publication seal failed'
    : 'Local restore post-rename re-seal failed';

  await requirePrivateDirectoryStat(params.root, 'local restore root');
  await requireExactDirectoryEntries(params.root, [SOURCES, WORKSPACE], `${labelPrefix}: unexpected root entries`);

  const sourceDir = join(params.root, SOURCES);
  await requirePrivateDirectoryStat(sourceDir, 'local restore source bytes directory');
  const expectedSourceNames = params.expectedFiles
    .filter((entry) => entry.path.startsWith(`${SOURCES}/`))
    .map((entry) => entry.path.slice(SOURCES.length + 1));
  await requireExactDirectoryEntries(sourceDir, expectedSourceNames, `${labelPrefix}: unexpected source entries`);

  await verifySealedFileList({
    expectedFiles: params.expectedFiles,
    expectedIdentities: params.expectedIdentities,
    expectedTotalBytes: params.expectedTotalBytes,
    maxBytes: params.maxBytes,
    labelPrefix,
    resolvePath: (entry) => (
      entry.path === WORKSPACE
        ? join(params.root, WORKSPACE)
        : join(sourceDir, entry.path.slice(SOURCES.length + 1))
    ),
  });
  return params.expectedFiles.length;
}

async function visitApplicationStoreEntry(params: VisitStoreEntryParams): Promise<void> {
  const metadata = await lstat(params.current);
  if (!isSafeStoreEntryStat(metadata)) {
    throw new Error(`${params.labelPrefix}: unsafe entry ${params.relativePath}`);
  }
  if (!metadata.isDirectory()) {
    validateApplicationFilePath(params.relativePath);
    params.onDiskPaths.add(params.relativePath);
    if (params.onDiskPaths.size > params.maxFiles) {
      throw new Error(`${params.labelPrefix}: file count limit exceeded`);
    }
    return;
  }
  validateApplicationPath(params.relativePath);
  for (const name of (await readdir(params.current)).sort()) {
    await visitApplicationStoreEntry({
      ...params,
      current: join(params.current, name),
      relativePath: `${params.relativePath}/${name}`,
    });
  }
}

async function collectApplicationStorePaths(params: CollectStorePathsParams): Promise<Set<string>> {
  const onDiskPaths = new Set<string>();
  for (const storeRoot of params.stores) {
    await visitApplicationStoreEntry({
      current: join(params.root, storeRoot),
      relativePath: storeRoot,
      onDiskPaths,
      maxFiles: params.maxFiles,
      labelPrefix: params.labelPrefix,
    });
  }
  return onDiskPaths;
}

function assertPayloadPathParity(
  onDiskPaths: ReadonlySet<string>,
  expectedFiles: readonly BackupPayloadFileEntry[],
  labelPrefix: string,
): void {
  if (onDiskPaths.size !== expectedFiles.length) {
    throw new Error(`${labelPrefix}: payload file set changed unexpectedly`);
  }
  const expectedByPath = new Set(expectedFiles.map((entry) => entry.path));
  for (const relPath of onDiskPaths) {
    if (!expectedByPath.has(relPath)) {
      throw new Error(`${labelPrefix}: untracked file ${relPath}`);
    }
  }
}

async function verifyRestoreStateFile(
  root: string,
  expected: VerifiedFileIdentity,
  labelPrefix: string,
): Promise<void> {
  let actual: VerifiedFileIdentity;
  try {
    actual = await streamHashPrivateFileWithIdentity(
      join(root, APPLICATION_RESTORE_STATE),
      MAX_MANIFEST_BYTES,
      APPLICATION_RESTORE_STATE,
    );
  } catch {
    throw new Error(`${labelPrefix}: ${APPLICATION_RESTORE_STATE}`);
  }
  if (!matchesVerifiedIdentity(actual, expected)) {
    throw new Error(`${labelPrefix}: ${APPLICATION_RESTORE_STATE}`);
  }
}

/**
 * Callback-free, O(1)-memory full-tree seal for an application restore directory
 * (`projects-v1`, `artifacts-v1`, `native-jobs-v1`, and `application-restore-state-v1.json`).
 * Runs both before `rename` (on `staged`) and after `syncDirectory(parent)` (on `target`).
 * Note: full-tree re-sealing trades an extra sequential disk read pass over the restored
 * corpus for end-to-end `(dev, ino)` and SHA-256 verification across the rename boundary.
 */
export async function sealApplicationRestoreTree(
  params: ApplicationRestoreSealParams,
): Promise<number> {
  const labelPrefix = params.phase === 'pre-publication'
    ? 'Application restore final pre-publication integrity check failed — Application restore pre-publication seal failed'
    : 'Application restore post-rename re-seal failed';

  const stores = applicationStoreRoots(params.expectedFiles);
  await requirePrivateDirectoryStat(params.root, 'application restore root');
  await requireExactDirectoryEntries(
    params.root,
    [...stores, APPLICATION_RESTORE_STATE],
    `${labelPrefix}: unexpected root entries`,
  );
  const onDiskPaths = await collectApplicationStorePaths({
    stores,
    root: params.root,
    maxFiles: params.maxFiles,
    labelPrefix,
  });
  assertPayloadPathParity(onDiskPaths, params.expectedFiles, labelPrefix);
  await verifySealedFileList({
    expectedFiles: params.expectedFiles,
    expectedIdentities: params.expectedIdentities,
    expectedTotalBytes: params.expectedTotalBytes,
    maxBytes: params.maxBytes,
    labelPrefix,
    resolvePath: (entry) => join(params.root, ...entry.path.split('/')),
  });
  await verifyRestoreStateFile(params.root, params.restoreStateExpected, labelPrefix);
  return params.expectedFiles.length + 1;
}

async function rehashSingleDeltaPath(
  params: DeltaRehashPayloadParams,
  relPath: string,
  totalBytes: number,
): Promise<number> {
  validateApplicationFilePath(relPath);
  const previous = params.fileMap.get(relPath);
  const remainingBytes = params.maxBytes - (totalBytes - (previous?.sizeBytes ?? 0));
  if (!previous && params.fileMap.size + 1 > params.maxFiles) {
    throw new Error(params.limitErrorMessage);
  }
  const fullPath = join(params.root, ...relPath.split('/'));
  const updated = await streamHashPrivateFileWithIdentity(fullPath, remainingBytes, relPath);
  params.onFileHashed?.({ path: relPath, phase: 'delta-rehash' });
  const nextTotalBytes = totalBytes - (previous?.sizeBytes ?? 0) + updated.sizeBytes;
  params.fileMap.set(relPath, { path: relPath, sizeBytes: updated.sizeBytes, sha256: updated.sha256 });
  params.identityMap.set(relPath, { dev: updated.dev, ino: updated.ino });
  if (nextTotalBytes > params.maxBytes || params.fileMap.size > params.maxFiles) {
    throw new Error(params.limitErrorMessage);
  }
  return nextTotalBytes;
}

export async function deltaRehashApplicationPayload(
  params: DeltaRehashPayloadParams,
): Promise<number> {
  let totalBytes = params.initialTotalBytes;
  const deltaPaths = [...new Set([...params.modifiedPaths, ...params.addedPaths])].sort();
  for (const relPath of deltaPaths) {
    totalBytes = await rehashSingleDeltaPath(params, relPath, totalBytes);
  }
  return totalBytes;
}
