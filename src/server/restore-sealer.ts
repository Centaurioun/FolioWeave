import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { chmod, lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { streamHashPrivateFileWithIdentity, type BackupPayloadFileEntry, type VerifiedFileIdentity } from './backup-verifier.ts';

const WORKSPACE = 'workspace-v1.json';
const SOURCES = 'source-bytes';
const APP_STORE_ROOTS = ['projects-v1', 'artifacts-v1', 'native-jobs-v1'] as const;

export interface FileInodeIdentity {
  dev: number;
  ino: number;
}

export interface SealedRestoreAnchor {
  relativePath: string;
  expected: VerifiedFileIdentity;
}

export interface ApplicationDeltaState {
  fileMap: Map<string, BackupPayloadFileEntry>;
  identityMap: Map<string, FileInodeIdentity>;
  totalBytes: number;
}

export interface WritePrivateFileRequest {
  filePath: string;
  bytes: Buffer;
  label?: string;
}

export interface DeltaRehashApplicationPathsRequest {
  rootDir: string;
  modifiedPaths: readonly string[];
  addedPaths: readonly string[];
  state: ApplicationDeltaState;
  maxFiles: number;
  maxBytes: number;
  limitLabel: string;
  validatePath: (relPath: string) => void;
  onFileHashed?: (event: { path: string; phase: 'delta-rehash' }) => void;
}

export interface SealStagedLocalRestoreRequest {
  rootDir: string;
  expectedFiles: readonly BackupPayloadFileEntry[];
  expectedIdentities: ReadonlyMap<string, FileInodeIdentity>;
  expectedTotalBytes: number;
  maxBytes: number;
  label?: string;
}

export interface SealStagedApplicationRestoreRequest {
  rootDir: string;
  expectedFiles: readonly BackupPayloadFileEntry[];
  expectedIdentities: ReadonlyMap<string, FileInodeIdentity>;
  expectedTotalBytes: number;
  restoreState?: { relativePath: string; identity: VerifiedFileIdentity };
  maxFiles: number;
  maxBytes: number;
  validatePath: (relPath: string) => void;
  label?: string;
}

export interface VerifyPublishedRestoreRequest {
  target: string;
  expectedRootIdentity: FileInodeIdentity;
  anchors: readonly SealedRestoreAnchor[];
  maxBytes: number;
}

interface OwnershipCheck {
  metadata: Stats;
  message: string;
}

interface InodeComparison {
  actual: FileInodeIdentity;
  expected: FileInodeIdentity;
  message: string;
}

interface IdentityComparison {
  actual: VerifiedFileIdentity;
  expected: VerifiedFileIdentity;
  message: string;
}

interface PrivateDirCheck {
  dirPath: string;
  label: string;
}

interface FdFileStatCheck {
  fdStat: Stats;
  expectedSize: number;
  label: string;
}

interface FinalFileStatCheck {
  finalStat: Stats;
  fdStat: Stats;
  expectedSize: number;
  label: string;
}

interface HashFileRequest {
  filePath: string;
  maxBytes: number;
  label: string;
  errorMessage: string;
}

interface VerifyExpectedFileSetRequest {
  rootDir: string;
  expectedFiles: readonly BackupPayloadFileEntry[];
  expectedIdentities: ReadonlyMap<string, FileInodeIdentity>;
  expectedTotalBytes: number;
  maxBytes: number;
  errorPrefix: string;
}

interface LocalSourceEntriesCheck {
  sourceDir: string;
  expectedFiles: readonly BackupPayloadFileEntry[];
  errorPrefix: string;
}

interface StoreEntryStatCheck {
  metadata: Stats;
  relativePath: string;
  label: string;
}

interface ScanVisitContext {
  maxFiles: number;
  validatePath: (relPath: string) => void;
  label: string;
  paths: Set<string>;
}

interface ScanEntryTarget {
  currentPath: string;
  relativePath: string;
}

interface ApplicationSealContext {
  request: SealStagedApplicationRestoreRequest;
  label: string;
  errorPrefix: string;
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

function ownedByCurrentUser(metadata: Stats): boolean {
  return process.getuid === undefined || metadata.uid === process.getuid();
}

function assertPrivateOwnership(check: OwnershipCheck): void {
  if (check.metadata.isSymbolicLink()) throw new Error(check.message);
  if (!ownedByCurrentUser(check.metadata)) throw new Error(check.message);
  if ((check.metadata.mode & 0o077) !== 0) throw new Error(check.message);
}

function assertSameInode(comparison: InodeComparison): void {
  if (comparison.actual.dev !== comparison.expected.dev) throw new Error(comparison.message);
  if (comparison.actual.ino !== comparison.expected.ino) throw new Error(comparison.message);
}

function assertVerifiedIdentityMatch(comparison: IdentityComparison): void {
  if (comparison.actual.sizeBytes !== comparison.expected.sizeBytes) throw new Error(comparison.message);
  if (comparison.actual.sha256 !== comparison.expected.sha256) throw new Error(comparison.message);
  assertSameInode(comparison);
}

async function requirePrivateDir(check: PrivateDirCheck): Promise<void> {
  const metadata = await lstat(check.dirPath);
  const message = `${check.label} must be an owner-only, owned, non-symlink directory`;
  assertPrivateOwnership({ metadata, message });
  if (!metadata.isDirectory()) throw new Error(message);
}

function assertFdFileStat(check: FdFileStatCheck): void {
  const message = `${check.label} changed while being written`;
  if (!check.fdStat.isFile()) throw new Error(message);
  if (check.fdStat.nlink !== 1) throw new Error(message);
  if (check.fdStat.size !== check.expectedSize) throw new Error(message);
}

function assertFinalPrivateFileStat(check: FinalFileStatCheck): void {
  const message = `${check.label} changed while being written`;
  assertFdFileStat({ fdStat: check.finalStat, expectedSize: check.expectedSize, label: check.label });
  assertPrivateOwnership({ metadata: check.finalStat, message });
  assertSameInode({ actual: check.finalStat, expected: check.fdStat, message });
}

async function writeExclusiveFileAndStat(request: WritePrivateFileRequest): Promise<Stats> {
  const label = request.label ?? 'private file';
  const openFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(request.filePath, openFlags, 0o600);
  try {
    await handle.writeFile(request.bytes);
    await handle.sync();
    const fdStat = await handle.stat();
    assertFdFileStat({ fdStat, expectedSize: request.bytes.length, label });
    return fdStat;
  } finally {
    await handle.close();
  }
}

/**
 * Writes a private file exclusively (`O_CREAT | O_EXCL | O_NOFOLLOW`, `0o600`), fsyncs it,
 * verifies its final `(dev, ino)` and mode, and returns `{ sizeBytes, sha256, dev, ino }`.
 */
export async function writePrivateFileWithIdentity(request: WritePrivateFileRequest): Promise<VerifiedFileIdentity> {
  const label = request.label ?? 'private file';
  const sha256 = createHash('sha256').update(request.bytes).digest('hex');
  const fdStat = await writeExclusiveFileAndStat(request);
  await chmod(request.filePath, 0o600);
  const finalStat = await lstat(request.filePath);
  assertFinalPrivateFileStat({ finalStat, fdStat, expectedSize: request.bytes.length, label });
  return { sizeBytes: request.bytes.length, sha256, dev: fdStat.dev, ino: fdStat.ino };
}

function assertDeltaLimits(state: ApplicationDeltaState, request: DeltaRehashApplicationPathsRequest): void {
  const message = `${request.limitLabel} exceeds configured file or byte limit`;
  if (state.totalBytes > request.maxBytes) throw new Error(message);
  if (state.fileMap.size > request.maxFiles) throw new Error(message);
}

async function deltaRehashSinglePath(
  request: DeltaRehashApplicationPathsRequest,
  relPath: string,
): Promise<void> {
  const { state } = request;
  request.validatePath(relPath);
  const previous = state.fileMap.get(relPath);
  if (!previous && state.fileMap.size + 1 > request.maxFiles) {
    throw new Error(`${request.limitLabel} exceeds configured file or byte limit`);
  }
  const previousSize = previous?.sizeBytes ?? 0;
  const remainingBytes = request.maxBytes - (state.totalBytes - previousSize);
  const filePath = join(request.rootDir, ...relPath.split('/'));
  const updated = await streamHashPrivateFileWithIdentity(filePath, remainingBytes, relPath);
  request.onFileHashed?.({ path: relPath, phase: 'delta-rehash' });
  state.totalBytes = state.totalBytes - previousSize + updated.sizeBytes;
  state.fileMap.set(relPath, { path: relPath, sizeBytes: updated.sizeBytes, sha256: updated.sha256 });
  state.identityMap.set(relPath, { dev: updated.dev, ino: updated.ino });
  assertDeltaLimits(state, request);
}

/**
 * Delta-rehashes files modified or added during application payload normalization,
 * updating expected digests, byte totals, and `(dev, ino)` identities in place.
 */
export async function deltaRehashApplicationPaths(request: DeltaRehashApplicationPathsRequest): Promise<void> {
  const deltaPaths = [...new Set([...request.modifiedPaths, ...request.addedPaths])].sort();
  for (const relPath of deltaPaths) {
    await deltaRehashSinglePath(request, relPath);
  }
}

async function hashFileOrThrow(request: HashFileRequest): Promise<VerifiedFileIdentity> {
  try {
    return await streamHashPrivateFileWithIdentity(request.filePath, request.maxBytes, request.label);
  } catch {
    throw new Error(request.errorMessage);
  }
}

async function verifySingleExpectedFile(
  request: VerifyExpectedFileSetRequest,
  entry: BackupPayloadFileEntry,
): Promise<number> {
  const errorMessage = `${request.errorPrefix}: ${entry.path}`;
  const filePath = join(request.rootDir, ...entry.path.split('/'));
  const actual = await hashFileOrThrow({ filePath, maxBytes: request.maxBytes, label: entry.path, errorMessage });
  const expectedIdentity = request.expectedIdentities.get(entry.path);
  if (!expectedIdentity) throw new Error(errorMessage);
  assertVerifiedIdentityMatch({
    actual,
    expected: { sizeBytes: entry.sizeBytes, sha256: entry.sha256, dev: expectedIdentity.dev, ino: expectedIdentity.ino },
    message: errorMessage,
  });
  return actual.sizeBytes;
}

async function verifyExpectedFileSet(request: VerifyExpectedFileSetRequest): Promise<void> {
  let verifiedTotalBytes = 0;
  for (const entry of request.expectedFiles) {
    verifiedTotalBytes += await verifySingleExpectedFile(request, entry);
    if (verifiedTotalBytes > request.maxBytes) {
      throw new Error(`${request.errorPrefix}: ${entry.path}`);
    }
  }
  if (verifiedTotalBytes !== request.expectedTotalBytes) {
    throw new Error(`${request.errorPrefix}: total byte count mismatch`);
  }
}

async function verifyLocalSourceEntries(check: LocalSourceEntriesCheck): Promise<void> {
  const expectedSourceNames = new Set(
    check.expectedFiles.filter((e) => e.path.startsWith(`${SOURCES}/`)).map((e) => e.path.slice(SOURCES.length + 1)),
  );
  const actualSourceNames = await readdir(check.sourceDir);
  if (actualSourceNames.length !== expectedSourceNames.size) {
    throw new Error(`${check.errorPrefix}: unexpected source entries`);
  }
  if (actualSourceNames.some((name) => !expectedSourceNames.has(name))) {
    throw new Error(`${check.errorPrefix}: unexpected source entries`);
  }
}

/**
 * Callback-free pre-publication seal for a local workspace payload (backup or staged restore).
 */
export async function sealStagedLocalRestore(request: SealStagedLocalRestoreRequest): Promise<void> {
  const label = request.label ?? 'Local restore';
  const errorPrefix = `${label} final pre-publication integrity check failed`;
  await requirePrivateDir({ dirPath: request.rootDir, label: `${label} root` });
  const rootEntries = (await readdir(request.rootDir)).sort();
  if (rootEntries.join('\0') !== [SOURCES, WORKSPACE].sort().join('\0')) {
    throw new Error(`${errorPrefix}: unexpected root entries`);
  }
  const sourceDir = join(request.rootDir, SOURCES);
  await requirePrivateDir({ dirPath: sourceDir, label: `${label} source bytes directory` });
  await verifyLocalSourceEntries({ sourceDir, expectedFiles: request.expectedFiles, errorPrefix });
  await verifyExpectedFileSet({ ...request, errorPrefix });
}

function assertSafeStoreEntryStat(check: StoreEntryStatCheck): void {
  const message = `${check.label} contains an unsafe entry: ${check.relativePath}`;
  assertPrivateOwnership({ metadata: check.metadata, message });
  if (check.metadata.isDirectory()) return;
  if (!check.metadata.isFile()) throw new Error(message);
  if (check.metadata.nlink !== 1) throw new Error(message);
}

async function visitApplicationStoreEntry(context: ScanVisitContext, target: ScanEntryTarget): Promise<void> {
  const metadata = await lstat(target.currentPath);
  assertSafeStoreEntryStat({ metadata, relativePath: target.relativePath, label: context.label });
  context.validatePath(target.relativePath);
  if (metadata.isDirectory()) {
    const children = (await readdir(target.currentPath)).sort();
    for (const name of children) {
      await visitApplicationStoreEntry(context, {
        currentPath: join(target.currentPath, name),
        relativePath: `${target.relativePath}/${name}`,
      });
    }
    return;
  }
  context.paths.add(target.relativePath);
  if (context.paths.size > context.maxFiles) {
    throw new Error(`${context.label} exceeds configured file or byte limit`);
  }
}

async function scanApplicationStorePaths(ctx: ApplicationSealContext): Promise<Set<string>> {
  const context: ScanVisitContext = {
    maxFiles: ctx.request.maxFiles,
    validatePath: ctx.request.validatePath,
    label: ctx.label,
    paths: new Set<string>(),
  };
  for (const storeRoot of APP_STORE_ROOTS) {
    await visitApplicationStoreEntry(context, {
      currentPath: join(ctx.request.rootDir, storeRoot),
      relativePath: storeRoot,
    });
  }
  return context.paths;
}

async function verifyApplicationRootEntries(ctx: ApplicationSealContext): Promise<void> {
  const expectedRootEntries = ctx.request.restoreState
    ? [...APP_STORE_ROOTS, ctx.request.restoreState.relativePath].sort()
    : [...APP_STORE_ROOTS].sort();
  const actualRootEntries = (await readdir(ctx.request.rootDir)).sort();
  if (actualRootEntries.join('\0') !== expectedRootEntries.join('\0')) {
    throw new Error(`${ctx.errorPrefix}: unexpected or missing root entries`);
  }
}

function verifyApplicationPathSetParity(
  onDiskPaths: ReadonlySet<string>,
  ctx: ApplicationSealContext,
): void {
  if (onDiskPaths.size !== ctx.request.expectedFiles.length) {
    throw new Error(`${ctx.errorPrefix}: payload changed unexpectedly before publication`);
  }
  const expectedByPath = new Set(ctx.request.expectedFiles.map((entry) => entry.path));
  for (const relPath of onDiskPaths) {
    if (!expectedByPath.has(relPath)) {
      throw new Error(`${ctx.errorPrefix}: untracked file ${relPath}`);
    }
  }
}

async function verifyRestoreStateMarker(ctx: ApplicationSealContext): Promise<void> {
  if (!ctx.request.restoreState) return;
  const { relativePath, identity } = ctx.request.restoreState;
  const errorMessage = `${ctx.errorPrefix}: ${relativePath}`;
  const actualState = await hashFileOrThrow({
    filePath: join(ctx.request.rootDir, relativePath),
    maxBytes: ctx.request.maxBytes,
    label: relativePath,
    errorMessage,
  });
  assertVerifiedIdentityMatch({ actual: actualState, expected: identity, message: errorMessage });
}

/**
 * Callback-free pre-publication seal for an application payload (backup or staged restore),
 * covering all three store trees, normalization deltas, and optional restore-state marker.
 */
export async function sealStagedApplicationRestore(request: SealStagedApplicationRestoreRequest): Promise<void> {
  const label = request.label ?? 'Application restore';
  const errorPrefix = `${label} final pre-publication integrity check failed`;
  const ctx: ApplicationSealContext = { request, label, errorPrefix };
  await requirePrivateDir({ dirPath: request.rootDir, label: `${label} root` });
  await verifyApplicationRootEntries(ctx);
  const onDiskPaths = await scanApplicationStorePaths(ctx);
  verifyApplicationPathSetParity(onDiskPaths, ctx);
  await verifyExpectedFileSet({ ...request, errorPrefix });
  await verifyRestoreStateMarker(ctx);
}

async function verifyPublishedRoot(request: VerifyPublishedRestoreRequest): Promise<void> {
  const liveRootStat = await lstat(request.target);
  const detail = 'live root identity or permissions changed';
  try {
    assertPrivateOwnership({ metadata: liveRootStat, message: detail });
    if (!liveRootStat.isDirectory()) throw new Error(detail);
    if ((liveRootStat.mode & 0o777) !== 0o700) throw new Error(detail);
    assertSameInode({ actual: liveRootStat, expected: request.expectedRootIdentity, message: detail });
  } catch {
    throw new RestorePostPublishVerificationError(request.target, detail);
  }
}

async function verifyPublishedAnchor(
  request: VerifyPublishedRestoreRequest,
  anchor: SealedRestoreAnchor,
): Promise<void> {
  const anchorPath = join(request.target, ...anchor.relativePath.split('/'));
  const actual = await streamHashPrivateFileWithIdentity(anchorPath, request.maxBytes, anchor.relativePath);
  const detail = `anchor mismatch for ${anchor.relativePath}`;
  try {
    assertVerifiedIdentityMatch({ actual, expected: anchor.expected, message: detail });
  } catch {
    throw new RestorePostPublishVerificationError(request.target, detail);
  }
}

/**
 * Callback-free post-rename verification that the live restore target retained its staged
 * `(dev, ino)`, `0o700` owned non-symlink status, and sealed anchor file identities.
 */
export async function verifyPublishedRestoreRootAndAnchors(
  request: VerifyPublishedRestoreRequest,
): Promise<void> {
  try {
    await verifyPublishedRoot(request);
    for (const anchor of request.anchors) {
      await verifyPublishedAnchor(request, anchor);
    }
  } catch (error) {
    if (error instanceof RestorePostPublishVerificationError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new RestorePostPublishVerificationError(request.target, detail, error);
  }
}
