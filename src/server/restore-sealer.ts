import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  streamHashPrivateFileWithIdentity,
  type BackupPayloadFileEntry,
  type VerifiedFileIdentity,
} from './backup-verifier.ts';
import { PROJECT_SOURCE_FILE_ID } from './project-store-contract.ts';

const WORKSPACE = 'workspace-v1.json';
const SOURCES = 'source-bytes';
const SOURCE_ID = PROJECT_SOURCE_FILE_ID;
const MAX_RESTORE_STATE_BYTES = 64 * 1024 * 1024;
export const APPLICATION_RESTORE_STATE = 'application-restore-state-v1.json';
export const APP_STORE_ROOTS = ['projects-v1', 'artifacts-v1', 'native-jobs-v1'] as const;

export interface RestoreFileIdentity {
  dev: number;
  ino: number;
}

export interface RestoreSealSummary {
  sealedFileCount: number;
  postRenameVerified: true;
  restoreStateSealed: boolean;
}

export class RestorePostPublishVerificationError extends Error {
  readonly published = true as const;
  readonly target: string;

  constructor(target: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      `Restore published at ${target}, but post-rename verification failed (${detail}); ` +
      'the restored destination is already in place and was not rolled back',
      { cause },
    );
    this.name = 'RestorePostPublishVerificationError';
    this.target = target;
  }
}

function ownedByCurrentUser(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
}

async function requirePrivateDirectoryStat(dirPath: string, label: string): Promise<void> {
  const metadata = await lstat(dirPath);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0 || !ownedByCurrentUser(metadata.uid)) {
    throw new Error(`${label} must be an owner-only, owned, non-symlink directory`);
  }
}

export function validateApplicationFilePath(value: string): void {
  if (typeof value !== 'string' || value.includes('\\') || value.includes('\0') || value.startsWith('/') || value.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('Application backup contains an unsafe path');
  }
  const [store, ...parts] = value.split('/');
  if (store === 'projects-v1') {
    if (parts.length === 1 && parts[0] === WORKSPACE) return;
    if (parts.length === 2 && parts[0] === SOURCES && SOURCE_ID.test(parts[1]!.slice(0, -5)) && parts[1]!.endsWith('.blob')) return;
  }
  if (store === 'artifacts-v1') {
    if (parts.length === 1 && parts[0] === 'artifact-manifest-v1.json') return;
    if (parts.length === 3 && parts[0] === 'objects' && ['source', 'derivative', 'report'].includes(parts[1]!) && /^art_[a-f0-9-]{36}\.blob$/.test(parts[2]!)) return;
  }
  if (store === 'native-jobs-v1') {
    if (parts.length === 1 && ['jobs.snapshot', 'jobs.journal'].includes(parts[0]!)) return;
    if (parts.length === 1 && /^jobs\.recovery-tail\.[a-f0-9-]{36}$/.test(parts[0]!)) return;
  }
  throw new Error('Application backup contains an unsupported store path');
}

export function validateApplicationPath(value: string): void {
  if (typeof value !== 'string' || value.includes('\\') || value.includes('\0') || value.startsWith('/') || value.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('Application backup contains an unsafe path');
  }
  const [store, ...parts] = value.split('/');
  if (APP_STORE_ROOTS.includes(store as (typeof APP_STORE_ROOTS)[number]) && parts.length === 0) return;
  if (store === 'projects-v1' && parts.length === 1 && parts[0] === SOURCES) return;
  if (store === 'artifacts-v1' && parts.length === 1 && parts[0] === 'objects') return;
  if (store === 'artifacts-v1' && parts.length === 2 && parts[0] === 'objects' && ['source', 'derivative', 'report'].includes(parts[1]!)) return;
  validateApplicationFilePath(value);
}

export async function scanApplicationPayloadPaths(payload: string, maxFiles: number): Promise<Set<string>> {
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
    await visit(join(payload, name), name);
  }
  return paths;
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
      MAX_RESTORE_STATE_BYTES,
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

export async function verifyPersistedApplicationPayloadForPublication(
  payload: string,
  expectedFiles: readonly BackupPayloadFileEntry[],
  expectedIdentities: ReadonlyMap<string, RestoreFileIdentity>,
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
  let verifiedTotalBytes = 0;
  for (const entry of expectedFiles) {
    const filePath = join(payload, ...entry.path.split('/'));
    let actual: VerifiedFileIdentity;
    try {
      actual = await streamHashPrivateFileWithIdentity(filePath, maxBytes, entry.path);
    } catch {
      throw new Error(`Application backup final pre-publication integrity check failed: ${entry.path}`);
    }
    const expectedIdentity = expectedIdentities.get(entry.path);
    if (
      actual.sizeBytes !== entry.sizeBytes ||
      actual.sha256 !== entry.sha256 ||
      !expectedIdentity ||
      actual.dev !== expectedIdentity.dev ||
      actual.ino !== expectedIdentity.ino
    ) {
      throw new Error(`Application backup final pre-publication integrity check failed: ${entry.path}`);
    }
    verifiedTotalBytes += actual.sizeBytes;
    if (verifiedTotalBytes > maxBytes) {
      throw new Error(`Application backup final pre-publication integrity check failed: ${entry.path}`);
    }
  }
  if (verifiedTotalBytes !== expectedTotalBytes) {
    throw new Error('Application backup final pre-publication integrity check failed: total byte count mismatch');
  }
}

export async function verifyPersistedLocalPayloadForPublication(
  target: string,
  expectedFiles: readonly BackupPayloadFileEntry[],
  expectedIdentities: ReadonlyMap<string, RestoreFileIdentity>,
  expectedTotalBytes: number,
  maxBytes: number,
): Promise<void> {
  const rootEntries = (await readdir(target)).sort();
  if (rootEntries.join('\0') !== [SOURCES, WORKSPACE].sort().join('\0')) {
    throw new Error('Local backup final pre-publication integrity check failed: unexpected root entries');
  }
  const sourceDir = join(target, SOURCES);
  await requirePrivateDirectoryStat(sourceDir, 'backup source bytes directory');
  const expectedSourceNames = new Set(
    expectedFiles.filter((entry) => entry.path.startsWith(`${SOURCES}/`)).map((entry) => entry.path.slice(SOURCES.length + 1)),
  );
  const actualSourceNames = await readdir(sourceDir);
  if (actualSourceNames.length !== expectedSourceNames.size || actualSourceNames.some((name) => !expectedSourceNames.has(name))) {
    throw new Error('Local backup final pre-publication integrity check failed: unexpected source entries');
  }
  let verifiedTotalBytes = 0;
  for (const entry of expectedFiles) {
    const filePath = entry.path === WORKSPACE ? join(target, WORKSPACE) : join(sourceDir, entry.path.slice(SOURCES.length + 1));
    let actual: VerifiedFileIdentity;
    try {
      actual = await streamHashPrivateFileWithIdentity(filePath, maxBytes, entry.path);
    } catch {
      throw new Error(`Local backup final pre-publication integrity check failed: ${entry.path}`);
    }
    const expectedIdentity = expectedIdentities.get(entry.path);
    if (
      actual.sizeBytes !== entry.sizeBytes ||
      actual.sha256 !== entry.sha256 ||
      !expectedIdentity ||
      actual.dev !== expectedIdentity.dev ||
      actual.ino !== expectedIdentity.ino
    ) {
      throw new Error(`Local backup final pre-publication integrity check failed: ${entry.path}`);
    }
    verifiedTotalBytes += actual.sizeBytes;
    if (verifiedTotalBytes > maxBytes) {
      throw new Error(`Local backup final pre-publication integrity check failed: ${entry.path}`);
    }
  }
  if (verifiedTotalBytes !== expectedTotalBytes) {
    throw new Error('Local backup final pre-publication integrity check failed: total byte count mismatch');
  }
}
