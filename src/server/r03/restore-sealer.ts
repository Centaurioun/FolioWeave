import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { chmod, lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  streamHashPrivateFileWithIdentity,
  type BackupPayloadFileEntry,
  type VerifiedFileDigest,
  type VerifiedFileIdentity,
} from '../backup-verifier.ts';
import {
  APP_STORE_ROOTS,
  EMBEDDED_ARTIFACTS,
  SOURCES,
  WORKSPACE,
  WORKSPACE_DB,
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

export class RestorePostPublishVerificationError extends Error {
  readonly published = true as const;
  readonly target: string;
  readonly detail: string;

  constructor(target: string, detail: string, cause?: unknown) {
    super(
      `Restore published at ${target}, but post-rename verification failed (${detail}); ` +
      'the restored destination was left intact for inspection',
      cause !== undefined ? { cause } : undefined,
    );
    this.name = 'RestorePostPublishVerificationError';
    this.target = target;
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

async function scanTreePaths(rootDir: string, startRelative: string): Promise<Set<string>> {
  const paths = new Set<string>();
  async function visit(currentPath: string, relativePath: string): Promise<void> {
    const metadata = await lstat(currentPath);
    if (!isSafePayloadEntryStat(metadata)) {
      throw new Error(`Local restore final pre-publication integrity check failed: unsafe entry ${relativePath}`);
    }
    if (metadata.isDirectory()) {
      for (const name of (await readdir(currentPath)).sort()) {
        await visit(join(currentPath, name), `${relativePath}/${name}`);
      }
      return;
    }
    paths.add(relativePath);
  }
  await visit(join(rootDir, startRelative), startRelative);
  return paths;
}

async function sealStagedSqliteLocalRestore(request: SealStagedLocalRestoreRequest): Promise<void> {
  const { rootDir, expectedFiles, expectedIdentities, expectedTotalBytes, maxBytes } = request;
  const hasEmbeddedArtifacts = expectedFiles.some((entry) => entry.path.startsWith(`${EMBEDDED_ARTIFACTS}/`));
  const expectedRoots = hasEmbeddedArtifacts ? [EMBEDDED_ARTIFACTS, WORKSPACE_DB] : [WORKSPACE_DB];
  if (!hasExactSortedEntries(await readdir(rootDir), expectedRoots)) {
    throw new Error('Local restore final pre-publication integrity check failed: unexpected root entries');
  }
  if (hasEmbeddedArtifacts) {
    const actualArtifactPaths = await scanTreePaths(rootDir, EMBEDDED_ARTIFACTS);
    const expectedArtifactPaths = new Set(
      expectedFiles.filter((entry) => entry.path.startsWith(`${EMBEDDED_ARTIFACTS}/`)).map((entry) => entry.path),
    );
    const mismatch = actualArtifactPaths.size !== expectedArtifactPaths.size ||
      [...actualArtifactPaths].some((relPath) => !expectedArtifactPaths.has(relPath));
    if (mismatch) {
      throw new Error('Local restore final pre-publication integrity check failed: unexpected artifact entries');
    }
  }
  await verifyPersistedPayloadEntries({
    expectedFiles,
    expectedIdentities,
    expectedTotalBytes,
    maxBytes,
    errorPrefix: 'Local restore',
    resolveFilePath: (relPath) => join(rootDir, ...relPath.split('/')),
  });
}

export async function sealStagedLocalRestore(
  request: SealStagedLocalRestoreRequest,
): Promise<void> {
  const { rootDir, expectedFiles, expectedIdentities, expectedTotalBytes, maxBytes } = request;
  assertPrivateOwnedDirectoryStat(await lstat(rootDir), 'Local restore root');
  if (expectedFiles.some((entry) => entry.path === WORKSPACE_DB)) {
    await sealStagedSqliteLocalRestore(request);
    return;
  }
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

  for (const storeRoot of APP_STORE_ROOTS) {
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

  const expectedRootEntries = request.restoreState
    ? [...APP_STORE_ROOTS, request.restoreState.relativePath]
    : [...APP_STORE_ROOTS];
  if (!hasExactSortedEntries(await readdir(request.rootDir), expectedRootEntries)) {
    throw new Error(`${errorPrefix}: unexpected or missing root entries`);
  }

  const onDiskPaths = await scanApplicationStorePaths({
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
  for (const relPath of anchorPaths) {
    const file = files.find((entry) => entry.path === relPath);
    const identity = expectedIdentities.get(relPath);
    const digest = verifiedDigests.get(relPath);
    if (!file || !identity || !digest) continue;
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
