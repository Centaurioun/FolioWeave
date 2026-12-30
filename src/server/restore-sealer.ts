import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  streamHashPrivateFileWithIdentity,
  type BackupPayloadFileEntry,
  type VerifiedFileIdentity,
} from './backup-verifier.ts';
import {
  APP_STORE_ROOTS,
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

async function requirePrivateDirectoryStat(dirPath: string, label: string): Promise<void> {
  const metadata = await lstat(dirPath);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0 || !ownedByCurrentUser(metadata.uid)) {
    throw new Error(`${label} must be an owner-only, owned, non-symlink directory`);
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
  const handle = await open(
    filePath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  let fdStat: Awaited<ReturnType<typeof handle.stat>>;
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
    !finalStat.isFile() ||
    finalStat.isSymbolicLink() ||
    finalStat.nlink !== 1 ||
    (finalStat.mode & 0o077) !== 0 ||
    !ownedByCurrentUser(finalStat.uid) ||
    finalStat.dev !== fdStat.dev ||
    finalStat.ino !== fdStat.ino ||
    finalStat.size !== bytes.length
  ) {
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
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    !ownedByCurrentUser(stat.uid) ||
    (stat.mode & 0o777) !== 0o700 ||
    stat.dev !== expectedRoot.dev ||
    stat.ino !== expectedRoot.ino
  ) {
    throw new Error('Published restore root identity or permissions changed after rename');
  }
}

/**
 * Callback-free, O(1)-memory full-tree seal for a local `projects-v1` restore directory.
 * Runs both before `rename` (on `staged`) and after `syncDirectory(parent)` (on `target`).
 * Note: full-tree re-sealing trades an extra sequential disk read pass over the restored
 * corpus for end-to-end `(dev, ino)` and SHA-256 verification across the rename boundary.
 */
export async function sealLocalRestoreTree(
  root: string,
  expectedFiles: readonly BackupPayloadFileEntry[],
  expectedIdentities: ReadonlyMap<string, RestoreFileIdentity>,
  expectedTotalBytes: number,
  maxBytes: number,
  phase: 'pre-publication' | 'post-rename',
): Promise<number> {
  const labelPrefix = phase === 'pre-publication'
    ? 'Local restore pre-publication seal failed'
    : 'Local restore post-rename re-seal failed';

  await requirePrivateDirectoryStat(root, 'local restore root');
  const rootEntries = (await readdir(root)).sort();
  if (rootEntries.join('\0') !== [SOURCES, WORKSPACE].sort().join('\0')) {
    throw new Error(`${labelPrefix}: unexpected root entries`);
  }
  const sourceDir = join(root, SOURCES);
  await requirePrivateDirectoryStat(sourceDir, 'local restore source bytes directory');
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
    throw new Error(`${labelPrefix}: unexpected source entries`);
  }

  let verifiedTotalBytes = 0;
  for (const entry of expectedFiles) {
    const filePath = entry.path === WORKSPACE
      ? join(root, WORKSPACE)
      : join(sourceDir, entry.path.slice(SOURCES.length + 1));
    let actual: VerifiedFileIdentity;
    try {
      actual = await streamHashPrivateFileWithIdentity(filePath, maxBytes, entry.path);
    } catch {
      throw new Error(`${labelPrefix}: ${entry.path}`);
    }
    const expectedIdentity = expectedIdentities.get(entry.path);
    if (
      actual.sizeBytes !== entry.sizeBytes ||
      actual.sha256 !== entry.sha256 ||
      !expectedIdentity ||
      actual.dev !== expectedIdentity.dev ||
      actual.ino !== expectedIdentity.ino
    ) {
      throw new Error(`${labelPrefix}: ${entry.path}`);
    }
    verifiedTotalBytes += actual.sizeBytes;
    if (verifiedTotalBytes > maxBytes) {
      throw new Error(`${labelPrefix}: ${entry.path}`);
    }
  }
  if (verifiedTotalBytes !== expectedTotalBytes) {
    throw new Error(`${labelPrefix}: total byte count mismatch`);
  }
  return expectedFiles.length;
}

/**
 * Callback-free, O(1)-memory full-tree seal for an application restore directory
 * (`projects-v1`, `artifacts-v1`, `native-jobs-v1`, and `application-restore-state-v1.json`).
 * Runs both before `rename` (on `staged`) and after `syncDirectory(parent)` (on `target`).
 * Note: full-tree re-sealing trades an extra sequential disk read pass over the restored
 * corpus for end-to-end `(dev, ino)` and SHA-256 verification across the rename boundary.
 */
export async function sealApplicationRestoreTree(
  root: string,
  expectedFiles: readonly BackupPayloadFileEntry[],
  expectedIdentities: ReadonlyMap<string, RestoreFileIdentity>,
  expectedTotalBytes: number,
  restoreStateExpected: VerifiedFileIdentity,
  maxFiles: number,
  maxBytes: number,
  phase: 'pre-publication' | 'post-rename',
): Promise<number> {
  const labelPrefix = phase === 'pre-publication'
    ? 'Application restore pre-publication seal failed'
    : 'Application restore post-rename re-seal failed';

  await requirePrivateDirectoryStat(root, 'application restore root');
  const rootEntries = (await readdir(root)).sort();
  const expectedRootEntries = [...APP_STORE_ROOTS, APPLICATION_RESTORE_STATE].sort();
  if (rootEntries.join('\0') !== expectedRootEntries.join('\0')) {
    throw new Error(`${labelPrefix}: unexpected root entries`);
  }

  const onDiskPaths = new Set<string>();
  const visitStore = async (current: string, relativePath: string): Promise<void> => {
    const metadata = await lstat(current);
    if (
      metadata.isSymbolicLink() ||
      (!metadata.isDirectory() && !metadata.isFile()) ||
      !ownedByCurrentUser(metadata.uid) ||
      (metadata.mode & 0o077) !== 0 ||
      (metadata.isFile() && metadata.nlink !== 1)
    ) {
      throw new Error(`${labelPrefix}: unsafe entry ${relativePath}`);
    }
    if (metadata.isDirectory()) {
      validateApplicationPath(relativePath);
      for (const name of (await readdir(current)).sort()) {
        await visitStore(join(current, name), `${relativePath}/${name}`);
      }
    } else {
      validateApplicationFilePath(relativePath);
      onDiskPaths.add(relativePath);
      if (onDiskPaths.size > maxFiles) {
        throw new Error(`${labelPrefix}: file count limit exceeded`);
      }
    }
  };
  for (const storeRoot of APP_STORE_ROOTS) {
    await visitStore(join(root, storeRoot), storeRoot);
  }

  if (onDiskPaths.size !== expectedFiles.length) {
    throw new Error(`${labelPrefix}: payload file set changed unexpectedly`);
  }
  const expectedByPath = new Set(expectedFiles.map((entry) => entry.path));
  for (const relPath of onDiskPaths) {
    if (!expectedByPath.has(relPath)) {
      throw new Error(`${labelPrefix}: untracked file ${relPath}`);
    }
  }

  let verifiedTotalBytes = 0;
  for (const entry of expectedFiles) {
    const filePath = join(root, ...entry.path.split('/'));
    let actual: VerifiedFileIdentity;
    try {
      actual = await streamHashPrivateFileWithIdentity(filePath, maxBytes, entry.path);
    } catch {
      throw new Error(`${labelPrefix}: ${entry.path}`);
    }
    const expectedIdentity = expectedIdentities.get(entry.path);
    if (
      actual.sizeBytes !== entry.sizeBytes ||
      actual.sha256 !== entry.sha256 ||
      !expectedIdentity ||
      actual.dev !== expectedIdentity.dev ||
      actual.ino !== expectedIdentity.ino
    ) {
      throw new Error(`${labelPrefix}: ${entry.path}`);
    }
    verifiedTotalBytes += actual.sizeBytes;
    if (verifiedTotalBytes > maxBytes) {
      throw new Error(`${labelPrefix}: ${entry.path}`);
    }
  }
  if (verifiedTotalBytes !== expectedTotalBytes) {
    throw new Error(`${labelPrefix}: total byte count mismatch`);
  }

  let actualRestoreState: VerifiedFileIdentity;
  try {
    actualRestoreState = await streamHashPrivateFileWithIdentity(
      join(root, APPLICATION_RESTORE_STATE),
      MAX_MANIFEST_BYTES,
      APPLICATION_RESTORE_STATE,
    );
  } catch {
    throw new Error(`${labelPrefix}: ${APPLICATION_RESTORE_STATE}`);
  }
  if (
    actualRestoreState.sizeBytes !== restoreStateExpected.sizeBytes ||
    actualRestoreState.sha256 !== restoreStateExpected.sha256 ||
    actualRestoreState.dev !== restoreStateExpected.dev ||
    actualRestoreState.ino !== restoreStateExpected.ino
  ) {
    throw new Error(`${labelPrefix}: ${APPLICATION_RESTORE_STATE}`);
  }

  return expectedFiles.length + 1;
}

export async function deltaRehashApplicationPayload(
  root: string,
  modifiedPaths: readonly string[],
  addedPaths: readonly string[],
  fileMap: Map<string, BackupPayloadFileEntry>,
  identityMap: Map<string, RestoreFileIdentity>,
  initialTotalBytes: number,
  maxFiles: number,
  maxBytes: number,
  limitErrorMessage: string,
  onFileHashed?: (event: { path: string; phase: 'delta-rehash' }) => void,
): Promise<number> {
  let totalBytes = initialTotalBytes;
  const deltaPaths = [...new Set([...modifiedPaths, ...addedPaths])].sort();
  for (const relPath of deltaPaths) {
    validateApplicationFilePath(relPath);
    const previous = fileMap.get(relPath);
    const remainingBytes = maxBytes - (totalBytes - (previous?.sizeBytes ?? 0));
    if (!previous && fileMap.size + 1 > maxFiles) {
      throw new Error(limitErrorMessage);
    }
    const updated = await streamHashPrivateFileWithIdentity(join(root, ...relPath.split('/')), remainingBytes, relPath);
    onFileHashed?.({ path: relPath, phase: 'delta-rehash' });
    totalBytes = totalBytes - (previous?.sizeBytes ?? 0) + updated.sizeBytes;
    fileMap.set(relPath, { path: relPath, sizeBytes: updated.sizeBytes, sha256: updated.sha256 });
    identityMap.set(relPath, { dev: updated.dev, ino: updated.ino });
    if (totalBytes > maxBytes || fileMap.size > maxFiles) {
      throw new Error(limitErrorMessage);
    }
  }
  return totalBytes;
}
