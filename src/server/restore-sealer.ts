import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { chmod, lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { streamHashPrivateFileWithIdentity, type BackupPayloadFileEntry, type VerifiedFileIdentity } from './backup-verifier.ts';

const WORKSPACE = 'workspace-v1.json';
const SOURCES = 'source-bytes';
const APP_STORE_ROOTS = ['projects-v1', 'artifacts-v1', 'native-jobs-v1'] as const;

export interface FileInodeIdentity { dev: number; ino: number; }
export interface SealedRestoreAnchor { relativePath: string; expected: VerifiedFileIdentity; }
export interface ApplicationDeltaState {
  fileMap: Map<string, BackupPayloadFileEntry>;
  identityMap: Map<string, FileInodeIdentity>;
  totalBytes: number;
}

export class RestorePostPublishVerificationError extends Error {
  readonly published = true as const;
  readonly target: string;
  readonly detail: string;

  constructor(target: string, detail: string, cause?: unknown) {
    super(
      `Restore published at ${target}, but post-rename verification failed (${detail}); ` +
      'the restored destination is already in place and was not rolled back',
      cause !== undefined ? { cause } : undefined,
    );
    this.name = 'RestorePostPublishVerificationError';
    this.target = target;
    this.detail = detail;
  }
}

function ownedByCurrentUser(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
}

async function requirePrivateDir(dirPath: string, label: string): Promise<void> {
  const metadata = await lstat(dirPath);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0 || !ownedByCurrentUser(metadata.uid)) {
    throw new Error(`${label} must be an owner-only, owned, non-symlink directory`);
  }
}

/**
 * Writes a private file exclusively (`O_CREAT | O_EXCL | O_NOFOLLOW`, `0o600`), fsyncs it,
 * verifies its final `(dev, ino)` and mode, and returns `{ sizeBytes, sha256, dev, ino }`.
 */
export async function writePrivateFileWithIdentity(
  filePath: string,
  bytes: Buffer,
  label = 'private file',
): Promise<VerifiedFileIdentity> {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const handle = await open(
    filePath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  let fdStat: Stats;
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    fdStat = await handle.stat();
    if (!fdStat.isFile() || fdStat.nlink !== 1 || fdStat.size !== bytes.length) {
      throw new Error(`${label} changed while being written`);
    }
  } finally {
    await handle.close();
  }
  await chmod(filePath, 0o600);
  const finalStat = await lstat(filePath);
  if (
    !finalStat.isFile() || finalStat.isSymbolicLink() || finalStat.nlink !== 1 ||
    (finalStat.mode & 0o077) !== 0 || !ownedByCurrentUser(finalStat.uid) ||
    finalStat.dev !== fdStat.dev || finalStat.ino !== fdStat.ino || finalStat.size !== bytes.length
  ) {
    throw new Error(`${label} changed while being written`);
  }
  return { sizeBytes: bytes.length, sha256, dev: fdStat.dev, ino: fdStat.ino };
}

/**
 * Delta-rehashes files modified or added during application payload normalization,
 * updating expected digests, byte totals, and `(dev, ino)` identities in place.
 */
export async function deltaRehashApplicationPaths(
  rootDir: string,
  modifiedPaths: readonly string[],
  addedPaths: readonly string[],
  state: ApplicationDeltaState,
  options: {
    maxFiles: number;
    maxBytes: number;
    limitLabel: string;
    validatePath: (relPath: string) => void;
    onFileHashed?: (event: { path: string; phase: 'delta-rehash' }) => void;
  },
): Promise<void> {
  const deltaPaths = [...new Set([...modifiedPaths, ...addedPaths])].sort();
  for (const relPath of deltaPaths) {
    options.validatePath(relPath);
    const previous = state.fileMap.get(relPath);
    const remainingBytes = options.maxBytes - (state.totalBytes - (previous?.sizeBytes ?? 0));
    if (!previous && state.fileMap.size + 1 > options.maxFiles) {
      throw new Error(`${options.limitLabel} exceeds configured file or byte limit`);
    }
    const updated = await streamHashPrivateFileWithIdentity(join(rootDir, ...relPath.split('/')), remainingBytes, relPath);
    options.onFileHashed?.({ path: relPath, phase: 'delta-rehash' });
    state.totalBytes = state.totalBytes - (previous?.sizeBytes ?? 0) + updated.sizeBytes;
    state.fileMap.set(relPath, { path: relPath, sizeBytes: updated.sizeBytes, sha256: updated.sha256 });
    state.identityMap.set(relPath, { dev: updated.dev, ino: updated.ino });
    if (state.totalBytes > options.maxBytes || state.fileMap.size > options.maxFiles) {
      throw new Error(`${options.limitLabel} exceeds configured file or byte limit`);
    }
  }
}

async function verifyExpectedFileSet(
  rootDir: string,
  expectedFiles: readonly BackupPayloadFileEntry[],
  expectedIdentities: ReadonlyMap<string, FileInodeIdentity>,
  expectedTotalBytes: number,
  maxBytes: number,
  errorPrefix: string,
): Promise<void> {
  let verifiedTotalBytes = 0;
  for (const entry of expectedFiles) {
    let actual: VerifiedFileIdentity;
    try {
      actual = await streamHashPrivateFileWithIdentity(join(rootDir, ...entry.path.split('/')), maxBytes, entry.path);
    } catch {
      throw new Error(`${errorPrefix}: ${entry.path}`);
    }
    const expectedIdentity = expectedIdentities.get(entry.path);
    if (
      actual.sizeBytes !== entry.sizeBytes || actual.sha256 !== entry.sha256 ||
      !expectedIdentity || actual.dev !== expectedIdentity.dev || actual.ino !== expectedIdentity.ino
    ) {
      throw new Error(`${errorPrefix}: ${entry.path}`);
    }
    verifiedTotalBytes += actual.sizeBytes;
    if (verifiedTotalBytes > maxBytes) throw new Error(`${errorPrefix}: ${entry.path}`);
  }
  if (verifiedTotalBytes !== expectedTotalBytes) {
    throw new Error(`${errorPrefix}: total byte count mismatch`);
  }
}

/**
 * Callback-free pre-publication seal for a local workspace payload (backup or staged restore).
 */
export async function sealStagedLocalRestore(
  rootDir: string,
  expectedFiles: readonly BackupPayloadFileEntry[],
  expectedIdentities: ReadonlyMap<string, FileInodeIdentity>,
  expectedTotalBytes: number,
  maxBytes: number,
  label = 'Local restore',
): Promise<void> {
  const errorPrefix = `${label} final pre-publication integrity check failed`;
  await requirePrivateDir(rootDir, `${label} root`);
  const rootEntries = (await readdir(rootDir)).sort();
  if (rootEntries.join('\0') !== [SOURCES, WORKSPACE].sort().join('\0')) {
    throw new Error(`${errorPrefix}: unexpected root entries`);
  }
  const sourceDir = join(rootDir, SOURCES);
  await requirePrivateDir(sourceDir, `${label} source bytes directory`);
  const expectedSourceNames = new Set(
    expectedFiles.filter((e) => e.path.startsWith(`${SOURCES}/`)).map((e) => e.path.slice(SOURCES.length + 1)),
  );
  const actualSourceNames = await readdir(sourceDir);
  if (actualSourceNames.length !== expectedSourceNames.size || actualSourceNames.some((n) => !expectedSourceNames.has(n))) {
    throw new Error(`${errorPrefix}: unexpected source entries`);
  }
  await verifyExpectedFileSet(rootDir, expectedFiles, expectedIdentities, expectedTotalBytes, maxBytes, errorPrefix);
}

async function scanApplicationStorePaths(
  rootDir: string,
  maxFiles: number,
  validatePath: (relPath: string) => void,
  label: string,
): Promise<Set<string>> {
  const paths = new Set<string>();
  const visit = async (current: string, relativePath: string): Promise<void> => {
    const metadata = await lstat(current);
    if (
      metadata.isSymbolicLink() || (!metadata.isDirectory() && !metadata.isFile()) ||
      !ownedByCurrentUser(metadata.uid) || (metadata.mode & 0o077) !== 0 || (metadata.isFile() && metadata.nlink !== 1)
    ) {
      throw new Error(`${label} contains an unsafe entry: ${relativePath}`);
    }
    validatePath(relativePath);
    if (metadata.isDirectory()) {
      for (const name of (await readdir(current)).sort()) await visit(join(current, name), `${relativePath}/${name}`);
      return;
    }
    paths.add(relativePath);
    if (paths.size > maxFiles) throw new Error(`${label} exceeds configured file or byte limit`);
  };
  for (const storeRoot of APP_STORE_ROOTS) await visit(join(rootDir, storeRoot), storeRoot);
  return paths;
}

/**
 * Callback-free pre-publication seal for an application payload (backup or staged restore),
 * covering all three store trees, normalization deltas, and optional restore-state marker.
 */
export async function sealStagedApplicationRestore(
  rootDir: string,
  expectedFiles: readonly BackupPayloadFileEntry[],
  expectedIdentities: ReadonlyMap<string, FileInodeIdentity>,
  expectedTotalBytes: number,
  options: {
    restoreState?: { relativePath: string; identity: VerifiedFileIdentity };
    maxFiles: number;
    maxBytes: number;
    validatePath: (relPath: string) => void;
    label?: string;
  },
): Promise<void> {
  const label = options.label ?? 'Application restore';
  const errorPrefix = `${label} final pre-publication integrity check failed`;
  await requirePrivateDir(rootDir, `${label} root`);
  const expectedRootEntries = options.restoreState
    ? [...APP_STORE_ROOTS, options.restoreState.relativePath].sort()
    : [...APP_STORE_ROOTS].sort();
  if ((await readdir(rootDir)).sort().join('\0') !== expectedRootEntries.join('\0')) {
    throw new Error(`${errorPrefix}: unexpected or missing root entries`);
  }
  const onDiskPaths = await scanApplicationStorePaths(rootDir, options.maxFiles, options.validatePath, label);
  if (onDiskPaths.size !== expectedFiles.length) {
    throw new Error(`${errorPrefix}: payload changed unexpectedly before publication`);
  }
  const expectedByPath = new Set(expectedFiles.map((entry) => entry.path));
  for (const relPath of onDiskPaths) {
    if (!expectedByPath.has(relPath)) throw new Error(`${errorPrefix}: untracked file ${relPath}`);
  }
  await verifyExpectedFileSet(rootDir, expectedFiles, expectedIdentities, expectedTotalBytes, options.maxBytes, errorPrefix);

  if (options.restoreState) {
    const { relativePath, identity } = options.restoreState;
    let actualState: VerifiedFileIdentity;
    try {
      actualState = await streamHashPrivateFileWithIdentity(join(rootDir, relativePath), options.maxBytes, relativePath);
    } catch {
      throw new Error(`${errorPrefix}: ${relativePath}`);
    }
    if (
      actualState.sizeBytes !== identity.sizeBytes || actualState.sha256 !== identity.sha256 ||
      actualState.dev !== identity.dev || actualState.ino !== identity.ino
    ) {
      throw new Error(`${errorPrefix}: ${relativePath}`);
    }
  }
}

/**
 * Callback-free post-rename verification that the live restore target retained its staged
 * `(dev, ino)`, `0o700` owned non-symlink status, and sealed anchor file identities.
 */
export async function verifyPublishedRestoreRootAndAnchors(
  target: string,
  expectedRootIdentity: FileInodeIdentity,
  anchors: readonly SealedRestoreAnchor[],
  maxBytes: number,
): Promise<void> {
  try {
    const liveRootStat = await lstat(target);
    if (
      !liveRootStat.isDirectory() || liveRootStat.isSymbolicLink() || !ownedByCurrentUser(liveRootStat.uid) ||
      (liveRootStat.mode & 0o777) !== 0o700 || liveRootStat.dev !== expectedRootIdentity.dev || liveRootStat.ino !== expectedRootIdentity.ino
    ) {
      throw new RestorePostPublishVerificationError(target, 'live root identity or permissions changed');
    }
    for (const anchor of anchors) {
      const actual = await streamHashPrivateFileWithIdentity(join(target, ...anchor.relativePath.split('/')), maxBytes, anchor.relativePath);
      if (
        actual.sizeBytes !== anchor.expected.sizeBytes || actual.sha256 !== anchor.expected.sha256 ||
        actual.dev !== anchor.expected.dev || actual.ino !== anchor.expected.ino
      ) {
        throw new RestorePostPublishVerificationError(target, `anchor mismatch for ${anchor.relativePath}`);
      }
    }
  } catch (error) {
    if (error instanceof RestorePostPublishVerificationError) throw error;
    throw new RestorePostPublishVerificationError(target, error instanceof Error ? error.message : String(error), error);
  }
}
