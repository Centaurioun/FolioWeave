import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { chmod, lstat, open, readdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  STREAM_CHUNK_BYTES,
  streamHashPrivateFileWithIdentity,
  type BackupPayloadFileEntry,
  type VerifiedFileDigest,
  type VerifiedFileIdentity,
} from '../backup-verifier.ts';
import {
  applicationStoreRoots,
  RestorePostPublishSyncError,
  SOURCES,
  WORKSPACE,
  type LocalBackupOptions,
} from './backup-contracts.ts';
import { ownedByCurrentUser } from './backup-fs.ts';
import {
  hasExactSortedEntries,
  isSafePayloadEntryStat,
  verifyPersistedPayloadEntries,
} from './neon106/backup-inventory-helpers.ts';

export interface FileInodeIdentity {
  readonly dev: number;
  readonly ino: number;
}

export interface SealedRestoreAnchor {
  readonly relativePath: string;
  readonly expected: VerifiedFileIdentity;
}

export interface ApplicationDeltaState {
  readonly fileMap: Map<string, BackupPayloadFileEntry>;
  readonly identityMap: Map<string, FileInodeIdentity>;
  totalBytes: number;
}

export interface SealStagedLocalRestoreRequest {
  readonly rootDir: string;
  readonly expectedFiles: readonly BackupPayloadFileEntry[];
  readonly expectedIdentities: ReadonlyMap<string, FileInodeIdentity>;
  readonly expectedTotalBytes: number;
  readonly maxBytes: number;
}

export interface SealStagedApplicationRestoreRequest {
  readonly rootDir: string;
  readonly expectedFiles: readonly BackupPayloadFileEntry[];
  readonly expectedIdentities: ReadonlyMap<string, FileInodeIdentity>;
  readonly expectedTotalBytes: number;
  readonly maxFiles: number;
  readonly maxBytes: number;
  readonly validatePath: (relativePath: string) => void;
  readonly restoreState?: {
    readonly relativePath: string;
    readonly identity: VerifiedFileIdentity;
  };
  readonly label?: string;
}

export interface VerifyPublishedRestoreRequest {
  readonly target: string;
  readonly expectedRootIdentity: FileInodeIdentity;
  readonly anchors: readonly SealedRestoreAnchor[];
  readonly maxBytes: number;
}

export interface RestoreVerificationReceipt {
  readonly prePublishSealed: true;
  readonly postPublishRootVerified: true;
  readonly rootDev: number;
  readonly rootIno: number;
  readonly anchorCount: number;
  readonly verifiedAt: string;
}

export class RestorePostPublishVerificationError extends RestorePostPublishSyncError {
  readonly detail: string;

  constructor(target: string, detail: string, cause?: unknown) {
    super(target, dirname(target), cause ?? detail, 'post-rename-verification');
    this.name = 'RestorePostPublishVerificationError';
    this.detail = detail;
  }
}

function isPrivateOwnedDirectoryStat(metadata: Stats): boolean {
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) return false;
  return ownedByCurrentUser(metadata.uid) && (metadata.mode & 0o077) === 0;
}

function assertPrivateOwnedDirectoryStat(metadata: Stats, label: string): void {
  if (!isPrivateOwnedDirectoryStat(metadata)) {
    throw new Error(`${label} is unsafe`);
  }
}

function isPrivateSingleLinkStat(metadata: Stats): boolean {
  if (!metadata.isFile() || metadata.isSymbolicLink()) return false;
  if (metadata.nlink !== 1) return false;
  return (metadata.mode & 0o077) === 0 && ownedByCurrentUser(metadata.uid);
}

function hasSameFileIdentity(actual: Stats, fdStat: Stats, expectedSize: number): boolean {
  return actual.dev === fdStat.dev && actual.ino === fdStat.ino && actual.size === expectedSize;
}

function assertVerifiedFileIdentityMatches(params: {
  actual: VerifiedFileIdentity;
  expected: VerifiedFileIdentity;
  message: string;
}): void {
  const { actual, expected, message } = params;
  const contentMatches = actual.sizeBytes === expected.sizeBytes && actual.sha256 === expected.sha256;
  const inodeMatches = actual.dev === expected.dev && actual.ino === expected.ino;
  if (!contentMatches || !inodeMatches) {
    throw new Error(message);
  }
}

type FileHandle = Awaited<ReturnType<typeof open>>;

export async function writePrivateFileWithIdentity(
  filePath: string,
  bytes: Buffer,
): Promise<VerifiedFileIdentity> {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(filePath, flags, 0o600);
  let fdStat: Stats;
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    fdStat = await handle.stat();
  } finally {
    await handle.close();
  }
  await chmod(filePath, 0o600);
  const finalStat = await lstat(filePath);
  if (!isPrivateSingleLinkStat(finalStat) || !hasSameFileIdentity(finalStat, fdStat, bytes.length)) {
    throw new Error(`${filePath} changed while being written`);
  }
  return {
    sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    dev: fdStat.dev,
    ino: fdStat.ino,
  };
}

export async function copyAndHashPrivateFileWithIdentity(params: {
  sourceHandle: FileHandle;
  destinationPath: string;
  maxBytes: number;
  label?: string;
}): Promise<VerifiedFileIdentity> {
  const { sourceHandle, destinationPath, maxBytes, label } = params;
  const fileLabel = label ?? destinationPath;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error(`Invalid maxBytes limit for ${fileLabel}`);
  }
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const dstHandle = await open(destinationPath, flags, 0o600);
  let closed = false;
  try {
    const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    const hasher = createHash('sha256');
    let sizeBytes = 0;
    while (true) {
      const { bytesRead } = await sourceHandle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      sizeBytes += bytesRead;
      if (sizeBytes > maxBytes) {
        throw new Error(`${fileLabel} exceeds the supported size limit`);
      }
      const slice = bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
      hasher.update(slice);
      let written = 0;
      while (written < slice.length) {
        const result = await dstHandle.write(slice, written, slice.length - written);
        if (result.bytesWritten <= 0) {
          throw new Error(`Failed to write ${fileLabel}`);
        }
        written += result.bytesWritten;
      }
    }
    await dstHandle.sync();
    const fdStat = await dstHandle.stat();
    await dstHandle.close();
    closed = true;
    await chmod(destinationPath, 0o600);
    const finalStat = await lstat(destinationPath);
    if (!isPrivateSingleLinkStat(finalStat) || !hasSameFileIdentity(finalStat, fdStat, sizeBytes)) {
      throw new Error(`${destinationPath} changed while being written`);
    }
    return {
      sizeBytes,
      sha256: hasher.digest('hex'),
      dev: fdStat.dev,
      ino: fdStat.ino,
    };
  } catch (error) {
    if (!closed) {
      await dstHandle.close().catch(() => undefined);
    }
    await unlink(destinationPath).catch(() => undefined);
    throw error;
  }
}

async function applyDeltaPathRehash(params: {
  rootDir: string;
  relPath: string;
  state: ApplicationDeltaState;
  maxFiles: number;
  maxBytes: number;
  validateFilePath: (relativePath: string) => void;
  onFileHashed?: LocalBackupOptions['onFileHashed'];
}): Promise<void> {
  const { rootDir, relPath, state, maxFiles, maxBytes, validateFilePath, onFileHashed } = params;
  validateFilePath(relPath);
  const previous = state.fileMap.get(relPath);
  const remainingBytes = maxBytes - (state.totalBytes - (previous?.sizeBytes ?? 0));
  if (!previous && state.fileMap.size + 1 > maxFiles) {
    throw new Error('Application restore exceeds configured file or byte limit');
  }
  const updated = await streamHashPrivateFileWithIdentity(
    join(rootDir, ...relPath.split('/')),
    remainingBytes,
    relPath,
  );
  onFileHashed?.({ path: relPath, phase: 'delta-rehash' });
  state.totalBytes = state.totalBytes - (previous?.sizeBytes ?? 0) + updated.sizeBytes;
  state.fileMap.set(relPath, { path: relPath, sizeBytes: updated.sizeBytes, sha256: updated.sha256 });
  state.identityMap.set(relPath, { dev: updated.dev, ino: updated.ino });
  if (state.totalBytes > maxBytes || state.fileMap.size > maxFiles) {
    throw new Error('Application restore exceeds configured file or byte limit');
  }
}

export async function deltaRehashApplicationPaths(params: {
  rootDir: string;
  state: ApplicationDeltaState;
  modifiedPaths: readonly string[];
  addedPaths: readonly string[];
  maxFiles: number;
  maxBytes: number;
  validateFilePath: (relativePath: string) => void;
  onFileHashed?: LocalBackupOptions['onFileHashed'];
}): Promise<void> {
  const deltaPaths = [...new Set([...params.modifiedPaths, ...params.addedPaths])].sort();
  for (const relPath of deltaPaths) {
    await applyDeltaPathRehash({
      rootDir: params.rootDir,
      relPath,
      state: params.state,
      maxFiles: params.maxFiles,
      maxBytes: params.maxBytes,
      validateFilePath: params.validateFilePath,
      onFileHashed: params.onFileHashed,
    });
  }
}

export async function sealStagedLocalRestore(
  request: SealStagedLocalRestoreRequest,
): Promise<void> {
  const { rootDir, expectedFiles, expectedIdentities, expectedTotalBytes, maxBytes } = request;
  assertPrivateOwnedDirectoryStat(await lstat(rootDir), 'Local restore root');
  if (!hasExactSortedEntries(await readdir(rootDir), [SOURCES, WORKSPACE])) {
    throw new Error('Local restore final pre-publication integrity check failed: unexpected root entries');
  }
  const sourceDir = join(rootDir, SOURCES);
  assertPrivateOwnedDirectoryStat(await lstat(sourceDir), 'Local restore source bytes directory');
  const expectedSourceNames = new Set(
    expectedFiles
      .filter((entry) => entry.path.startsWith(`${SOURCES}/`))
      .map((entry) => entry.path.slice(SOURCES.length + 1)),
  );
  const actualSourceNames = await readdir(sourceDir);
  if (
    actualSourceNames.length !== expectedSourceNames.size ||
    actualSourceNames.some((name) => !expectedSourceNames.has(name))
  ) {
    throw new Error('Local restore final pre-publication integrity check failed: unexpected source entries');
  }
  await verifyPersistedPayloadEntries({
    expectedFiles,
    expectedIdentities,
    expectedTotalBytes,
    maxBytes,
    errorPrefix: 'Local restore',
    resolveFilePath: (relPath) =>
      relPath === WORKSPACE ? join(rootDir, WORKSPACE) : join(sourceDir, relPath.slice(SOURCES.length + 1)),
  });
}

async function scanApplicationStorePaths(params: {
  stores: readonly string[];
  rootDir: string;
  maxFiles: number;
  validatePath: (relativePath: string) => void;
  label: string;
}): Promise<Set<string>> {
  const { rootDir, maxFiles, validatePath, label } = params;
  const paths = new Set<string>();

  async function visit(currentPath: string, relativePath: string): Promise<void> {
    const metadata = await lstat(currentPath);
    if (!isSafePayloadEntryStat(metadata)) {
      throw new Error(`${label} contains an unsafe payload entry: ${relativePath}`);
    }
    validatePath(relativePath);
    if (metadata.isDirectory()) {
      for (const name of (await readdir(currentPath)).sort()) {
        await visit(join(currentPath, name), `${relativePath}/${name}`);
      }
      return;
    }
    paths.add(relativePath);
    if (paths.size > maxFiles) {
      throw new Error(`${label} exceeds configured file or byte limit`);
    }
  }

  for (const storeRoot of params.stores) {
    await visit(join(rootDir, storeRoot), storeRoot);
  }
  return paths;
}

async function verifyRestoreStateMarkerFile(params: {
  rootDir: string;
  restoreState: NonNullable<SealStagedApplicationRestoreRequest['restoreState']>;
  maxBytes: number;
  errorPrefix: string;
}): Promise<void> {
  const { rootDir, restoreState, maxBytes, errorPrefix } = params;
  const errorMessage = `${errorPrefix}: ${restoreState.relativePath}`;
  let actual: VerifiedFileIdentity;
  try {
    actual = await streamHashPrivateFileWithIdentity(
      join(rootDir, restoreState.relativePath),
      maxBytes,
      restoreState.relativePath,
    );
  } catch {
    throw new Error(errorMessage);
  }
  assertVerifiedFileIdentityMatches({ actual, expected: restoreState.identity, message: errorMessage });
}

function assertApplicationOnDiskPathParity(params: {
  onDiskPaths: ReadonlySet<string>;
  expectedFiles: readonly BackupPayloadFileEntry[];
  errorPrefix: string;
}): void {
  const { onDiskPaths, expectedFiles, errorPrefix } = params;
  if (onDiskPaths.size !== expectedFiles.length) {
    throw new Error(`${errorPrefix}: payload changed unexpectedly before publication`);
  }
  const expectedByPath = new Set(expectedFiles.map((entry) => entry.path));
  for (const relPath of onDiskPaths) {
    if (!expectedByPath.has(relPath)) {
      throw new Error(`${errorPrefix}: untracked file ${relPath}`);
    }
  }
}

export async function sealStagedApplicationRestore(
  request: SealStagedApplicationRestoreRequest,
): Promise<void> {
  const label = request.label ?? 'Application restore';
  const errorPrefix = `${label} final pre-publication integrity check failed`;
  assertPrivateOwnedDirectoryStat(await lstat(request.rootDir), `${label} root`);

  const stores = applicationStoreRoots(request.expectedFiles);
  const expectedRootEntries = request.restoreState ? [...stores, request.restoreState.relativePath] : stores;
  if (!hasExactSortedEntries(await readdir(request.rootDir), expectedRootEntries)) {
    throw new Error(`${errorPrefix}: unexpected or missing root entries`);
  }

  const onDiskPaths = await scanApplicationStorePaths({
    stores,
    rootDir: request.rootDir,
    maxFiles: request.maxFiles,
    validatePath: request.validatePath,
    label,
  });
  assertApplicationOnDiskPathParity({
    onDiskPaths,
    expectedFiles: request.expectedFiles,
    errorPrefix,
  });

  await verifyPersistedPayloadEntries({
    expectedFiles: request.expectedFiles,
    expectedIdentities: request.expectedIdentities,
    expectedTotalBytes: request.expectedTotalBytes,
    maxBytes: request.maxBytes,
    errorPrefix: label,
    resolveFilePath: (relPath) => join(request.rootDir, ...relPath.split('/')),
  });

  if (request.restoreState) {
    await verifyRestoreStateMarkerFile({
      rootDir: request.rootDir,
      restoreState: request.restoreState,
      maxBytes: request.maxBytes,
      errorPrefix,
    });
  }
}

function matchesPublishedRootIdentity(liveRootStat: Stats, expectedRootIdentity: FileInodeIdentity): boolean {
  if (!isPrivateOwnedDirectoryStat(liveRootStat)) return false;
  return liveRootStat.dev === expectedRootIdentity.dev && liveRootStat.ino === expectedRootIdentity.ino;
}

async function verifyPublishedRootStat(
  target: string,
  expectedRootIdentity: FileInodeIdentity,
): Promise<void> {
  const liveRootStat = await lstat(target);
  if (!matchesPublishedRootIdentity(liveRootStat, expectedRootIdentity)) {
    throw new RestorePostPublishVerificationError(target, 'live root identity or permissions changed');
  }
}

async function verifyPublishedAnchorFile(
  target: string,
  anchor: SealedRestoreAnchor,
  maxBytes: number,
): Promise<void> {
  const anchorPath = join(target, ...anchor.relativePath.split('/'));
  const actual = await streamHashPrivateFileWithIdentity(anchorPath, maxBytes, anchor.relativePath);
  assertVerifiedFileIdentityMatches({
    actual,
    expected: anchor.expected,
    message: `anchor mismatch for ${anchor.relativePath}`,
  });
}

export async function verifyPublishedRestoreRootAndAnchors(
  request: VerifyPublishedRestoreRequest,
): Promise<RestoreVerificationReceipt> {
  try {
    await verifyPublishedRootStat(request.target, request.expectedRootIdentity);
    for (const anchor of request.anchors) {
      await verifyPublishedAnchorFile(request.target, anchor, request.maxBytes);
    }
    return {
      prePublishSealed: true,
      postPublishRootVerified: true,
      rootDev: request.expectedRootIdentity.dev,
      rootIno: request.expectedRootIdentity.ino,
      anchorCount: request.anchors.length,
      verifiedAt: new Date().toISOString(),
    };
  } catch (error) {
    if (error instanceof RestorePostPublishVerificationError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new RestorePostPublishVerificationError(request.target, detail, error);
  }
}

export function collectSealedIdentities(
  files: readonly BackupPayloadFileEntry[],
  verifiedDigests: ReadonlyMap<string, VerifiedFileDigest>,
  expectedIdentities: ReadonlyMap<string, FileInodeIdentity>,
  anchorPaths: readonly string[],
): SealedRestoreAnchor[] {
  const anchors: SealedRestoreAnchor[] = [];
  const present = new Set(files.map(file => file.path));
  for (const relPath of anchorPaths) {
    const identity = expectedIdentities.get(relPath);
    const digest = verifiedDigests.get(relPath);
    if (!present.has(relPath) || !identity || !digest) continue;
    anchors.push({
      relativePath: relPath,
      expected: {
        sizeBytes: digest.sizeBytes,
        sha256: digest.sha256,
        dev: identity.dev,
        ino: identity.ino,
      },
    });
  }
  return anchors;
}
