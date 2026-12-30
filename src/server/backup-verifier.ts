import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, realpath, rename } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  NativeArtifactMetadataSchema,
  type NativeArtifactMetadata,
  type NativeJobRecord,
  type UploadedFileRecord,
} from '../../packages/contracts/src/index.ts';
import { NativeJobStore } from './native-job-store.ts';
import {
  classifySourceBlobEntries,
  parseAndValidatePersistedWorkspace,
  projectSourceBlobFileName,
} from './project-store-contract.ts';

export const STREAM_CHUNK_BYTES = 64 * 1024;
export const MAX_VERIFIER_MANIFEST_BYTES = 64 * 1024 * 1024;
export const DEFAULT_DRY_RUN_MAX_BLOB_BYTES = 64 * 1024 * 1024;

export interface RepositoryDryRunResult {
  executed: boolean;
  skippedReason?: 'disabled' | 'blob-bytes-exceed-threshold' | 'source-bytes-directory-missing';
  totalBlobBytes: number;
  maxBlobBytes: number;
}

const WORKSPACE = 'workspace-v1.json';
const SOURCES = 'source-bytes';
const ARTIFACT_MANIFEST = 'artifact-manifest-v1.json';
const SAFE_ARTIFACT_ID = /^art_[a-f0-9-]{36}$/;
const ARTIFACT_BLOB_NAME = /^(art_[a-f0-9-]{36})\.blob$/;
const CONTENT_BLOB_NAME = /^([a-f0-9]{64})\.blob$/;
const SHARD_PREFIX_NAME = /^[a-f0-9]{2}$/;
const ARTIFACT_KINDS = ['source', 'derivative', 'report'] as const;
const APP_STORE_ROOTS = ['projects-v1', 'artifacts-v1', 'native-jobs-v1'] as const;

type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

function isSupportedArtifactKind(kind: string): kind is ArtifactKind {
  return kind === 'source' || kind === 'derivative' || kind === 'report';
}

export interface VerifiedFileDigest {
  sizeBytes: number;
  sha256: string;
}

export interface VerifiedFileIdentity extends VerifiedFileDigest {
  dev: number;
  ino: number;
}

export interface BackupPayloadFileEntry extends VerifiedFileDigest {
  path: string;
}

export interface VerifyProjectStoreOptions {
  /**
   * Optional transfer digests from Phase 1 streaming transfer, keyed by either
   * relative path under the project root (e.g. `source-bytes/file-xxxxxxxx.blob`)
   * or under the application payload root (`projects-v1/source-bytes/file-xxxxxxxx.blob`).
   * Persisted files are still stream-hashed at the verification boundary and must match
   * both store metadata and any supplied transfer digest.
   */
  verifiedDigests?: ReadonlyMap<string, VerifiedFileDigest>;
  /** Prefix used when looking up keys in `verifiedDigests` (e.g. `'projects-v1/'`). */
  digestKeyPrefix?: string;
  /** Maximum permitted size in bytes for any single source blob. */
  maxFileBytes?: number;
  /** Optional observer invoked whenever a file is hashed from disk during verification. */
  onFileHashed?: (relativePath: string) => void;
  /** Run a bounded, read-only ProjectRepository load after streaming checks pass. */
  dryRunRepositoryLoad?: boolean;
  /** Maximum total source bytes eligible for the in-memory dry-run load. */
  maxDryRunBlobBytes?: number;
  onRepositoryDryRun?: (result: RepositoryDryRunResult) => void;
}

export interface VerifyProjectStoreResult {
  projectIds: Set<string>;
  filesById: Map<string, UploadedFileRecord>;
  verifiedBlobTotalBytes: number;
  dryRun: RepositoryDryRunResult;
}

export interface VerifyApplicationPayloadOptions {
  /**
   * Optional transfer digests from Phase 1 streaming transfer, keyed by relative path
   * under the application payload root (e.g. `projects-v1/source-bytes/file-xxxxxxxx.blob`).
   * Persisted files are still stream-hashed at the verification boundary and must match
   * both store metadata and any supplied transfer digest.
   */
  verifiedDigests?: ReadonlyMap<string, VerifiedFileDigest>;
  /** Maximum permitted size in bytes for any single payload blob. */
  maxFileBytes?: number;
  /** Optional observer invoked whenever a file is hashed from disk during verification. */
  onFileHashed?: (relativePath: string) => void;
  /** Run a bounded, read-only ProjectRepository load after streaming checks pass. */
  dryRunRepositoryLoad?: boolean;
  maxDryRunBlobBytes?: number;
  onRepositoryDryRun?: (result: RepositoryDryRunResult) => void;
}

export interface ApplicationPayloadNormalizationResult {
  /** Relative paths under the payload root that existed before normalization and were modified. */
  modifiedPaths: string[];
  /** Relative paths under the payload root that were newly created during normalization. */
  addedPaths: string[];
  /** Separates streamed source-blob verification from the optional repository load check. */
  projectStoreVerification?: {
    verifiedBlobTotalBytes: number;
    repositoryDryRun: RepositoryDryRunResult;
  };
}

function ownedByCurrentUser(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
}

function requireAbsolutePath(value: string, label: string): string {
  if (typeof value !== 'string' || !value || value.includes('\0') || !isAbsolute(value)) {
    throw new Error(`${label} must be absolute`);
  }
  const resolved = resolve(value);
  if (resolved !== value) {
    throw new Error(`${label} must not contain traversal or noncanonical segments`);
  }
  return resolved;
}

async function requirePrivateDirectory(value: string, label: string): Promise<string> {
  const root = requireAbsolutePath(value, label);
  const metadata = await lstat(root);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0 || !ownedByCurrentUser(metadata.uid)) {
    throw new Error(`${label} must be an owner-only, owned, non-symlink directory`);
  }
  return await realpath(root);
}

async function ensurePrivateDirectory(value: string, label: string): Promise<string> {
  const root = requireAbsolutePath(value, label);
  try {
    return await requirePrivateDirectory(root, label);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await mkdir(root, { recursive: false, mode: 0o700 });
    await chmod(root, 0o700);
    return await requirePrivateDirectory(root, label);
  }
}

async function syncDirectory(value: string): Promise<void> {
  const file = await open(value, constants.O_RDONLY);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

type PrivateFileStat = Stats;

function isPrivateRegularPathStat(stat: PrivateFileStat): boolean {
  return (
    stat.isFile() &&
    !stat.isSymbolicLink() &&
    stat.nlink === 1 &&
    (stat.mode & 0o077) === 0 &&
    ownedByCurrentUser(stat.uid)
  );
}

function isPrivateRegularFdStat(stat: PrivateFileStat): boolean {
  return (
    stat.isFile() &&
    stat.nlink === 1 &&
    (stat.mode & 0o077) === 0 &&
    ownedByCurrentUser(stat.uid)
  );
}

function assertPrivateFileBeforeOpen(stat: PrivateFileStat, maxBytes: number, label: string): void {
  if (!isPrivateRegularPathStat(stat) || stat.size > maxBytes) {
    throw new Error(`${label} is unsafe or exceeds the supported size limit`);
  }
}

function assertOpenedPrivateFileMatches(
  before: PrivateFileStat,
  after: PrivateFileStat,
  maxBytes: number,
  label: string,
): void {
  if (
    !isPrivateRegularFdStat(after) ||
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    after.size > maxBytes
  ) {
    throw new Error(`${label} changed while being read`);
  }
}

function assertFinalPrivateFileIdentity(
  finalStat: PrivateFileStat,
  expectedDev: number,
  expectedIno: number,
  expectedSize: number,
  errorMessage: string,
): void {
  if (
    !isPrivateRegularPathStat(finalStat) ||
    finalStat.dev !== expectedDev ||
    finalStat.ino !== expectedIno ||
    finalStat.size !== expectedSize
  ) {
    throw new Error(errorMessage);
  }
}

async function readPrivateManifestFile(filePath: string, maxBytes: number, label: string): Promise<Buffer> {
  const before = await lstat(filePath);
  assertPrivateFileBeforeOpen(before, maxBytes, label);
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await handle.stat();
    assertOpenedPrivateFileMatches(before, after, maxBytes, label);
    const bytes = await handle.readFile();
    if (bytes.length !== after.size) {
      throw new Error(`${label} changed while being read`);
    }
    const finalPathStat = await lstat(filePath);
    assertFinalPrivateFileIdentity(finalPathStat, after.dev, after.ino, bytes.length, `${label} changed while being read`);
    return bytes;
  } finally {
    await handle.close();
  }
}

async function replacePrivateFile(filePath: string, bytes: Buffer): Promise<void> {
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, filePath);
  await chmod(filePath, 0o600);
  await syncDirectory(dirname(filePath));
}

/**
 * Streams a private regular file in fixed-size chunks to compute its exact byte length,
 * SHA-256 digest, and verified `(dev, ino)` identity without buffering the full file in RAM.
 */
export async function streamHashPrivateFileWithIdentity(
  filePath: string,
  maxBytes: number,
  label: string,
): Promise<VerifiedFileIdentity> {
  const before = await lstat(filePath);
  assertPrivateFileBeforeOpen(before, maxBytes, label);
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await handle.stat();
    assertOpenedPrivateFileMatches(before, after, maxBytes, label);
    const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    const hasher = createHash('sha256');
    let sizeBytes = 0;
    while (true) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      sizeBytes += bytesRead;
      if (sizeBytes > maxBytes) {
        throw new Error(`${label} exceeds the supported size limit`);
      }
      hasher.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }
    if (sizeBytes !== after.size) {
      throw new Error(`${label} changed while being read`);
    }
    const finalPathStat = await lstat(filePath);
    assertFinalPrivateFileIdentity(finalPathStat, after.dev, after.ino, sizeBytes, `${label} changed while being read`);
    return { sizeBytes, sha256: hasher.digest('hex'), dev: after.dev, ino: after.ino };
  } finally {
    await handle.close();
  }
}

/**
 * Streams a private regular file in fixed-size chunks to compute its exact byte length
 * and SHA-256 digest without buffering the full file in RAM.
 */
export async function streamHashPrivateFile(
  filePath: string,
  maxBytes: number,
  label: string,
): Promise<VerifiedFileDigest> {
  const { sizeBytes, sha256 } = await streamHashPrivateFileWithIdentity(filePath, maxBytes, label);
  return { sizeBytes, sha256 };
}

/**
 * Stream-copies a private regular file to a new exclusive destination (`O_CREAT | O_EXCL | O_NOFOLLOW`,
 * mode `0o600`) while computing its SHA-256 digest in O(1) memory, then fsyncs, chmods, and returns
 * the verified destination `(dev, ino)` identity along with `{ sizeBytes, sha256 }`.
 */
export async function streamCopyAndHashPrivateFileWithIdentity(
  sourcePath: string,
  destinationPath: string,
  maxBytes: number,
  label: string,
): Promise<VerifiedFileIdentity> {
  const before = await lstat(sourcePath);
  assertPrivateFileBeforeOpen(before, maxBytes, label);
  const srcHandle = await open(sourcePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let dstHandle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const after = await srcHandle.stat();
    assertOpenedPrivateFileMatches(before, after, maxBytes, label);
    dstHandle = await open(
      destinationPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    const hasher = createHash('sha256');
    let sizeBytes = 0;
    while (true) {
      const { bytesRead } = await srcHandle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      sizeBytes += bytesRead;
      if (sizeBytes > maxBytes) {
        throw new Error(`${label} exceeds the supported size limit`);
      }
      const slice = bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
      hasher.update(slice);
      let written = 0;
      while (written < bytesRead) {
        const result = await dstHandle.write(slice, written, bytesRead - written);
        if (result.bytesWritten <= 0) {
          throw new Error(`Failed to write backup payload: ${label}`);
        }
        written += result.bytesWritten;
      }
    }
    if (sizeBytes !== after.size) {
      throw new Error(`${label} changed while being read`);
    }
    const finalSrcStat = await lstat(sourcePath);
    assertFinalPrivateFileIdentity(finalSrcStat, after.dev, after.ino, sizeBytes, `${label} changed while being read`);
    await dstHandle.sync();
    const dstFdStat = await dstHandle.stat();
    if (!dstFdStat.isFile() || dstFdStat.nlink !== 1 || dstFdStat.size !== sizeBytes) {
      throw new Error(`${label} changed while being written`);
    }
    await dstHandle.close();
    dstHandle = undefined;
    await chmod(destinationPath, 0o600);
    const finalDstStat = await lstat(destinationPath);
    assertFinalPrivateFileIdentity(finalDstStat, dstFdStat.dev, dstFdStat.ino, sizeBytes, `${label} changed while being written`);
    return { sizeBytes, sha256: hasher.digest('hex'), dev: dstFdStat.dev, ino: dstFdStat.ino };
  } finally {
    if (dstHandle !== undefined) {
      await dstHandle.close().catch(() => undefined);
    }
    await srcHandle.close().catch(() => undefined);
  }
}

/**
 * Stream-copies a private regular file to a new exclusive destination (`O_CREAT | O_EXCL | O_NOFOLLOW`,
 * mode `0o600`) while computing its SHA-256 digest in O(1) memory, then fsyncs and chmods the target.
 */
export async function streamCopyAndHashPrivateFile(
  sourcePath: string,
  destinationPath: string,
  maxBytes: number,
  label: string,
): Promise<VerifiedFileDigest> {
  const { sizeBytes, sha256 } = await streamCopyAndHashPrivateFileWithIdentity(sourcePath, destinationPath, maxBytes, label);
  return { sizeBytes, sha256 };
}

async function verifyPrivateBlobDigest(
  blobPath: string,
  expectedSizeBytes: number,
  expectedSha256: string,
  digestKey: string,
  options: {
    verifiedDigests?: ReadonlyMap<string, VerifiedFileDigest>;
    maxFileBytes: number;
    label: string;
    onFileHashed?: (relativePath: string) => void;
  },
): Promise<boolean> {
  // Always stream-hash the persisted file on disk so verification is bound to the
  // exact bytes stored in the output payload rather than trusting transfer-time metadata.
  const actual = await streamHashPrivateFile(blobPath, options.maxFileBytes, options.label);
  options.onFileHashed?.(digestKey);
  if (actual.sizeBytes !== expectedSizeBytes || actual.sha256 !== expectedSha256) {
    return false;
  }
  const preVerified = options.verifiedDigests?.get(digestKey);
  if (preVerified !== undefined) {
    return actual.sizeBytes === preVerified.sizeBytes && actual.sha256 === preVerified.sha256;
  }
  return true;
}

async function runReadOnlyRepositoryDryRun(
  projectRoot: string,
  totalBlobBytes: number,
  options: {
    enabled: boolean;
    sourceBytesDirectoryAvailable: boolean;
    maxDryRunBlobBytes?: number;
    onRepositoryDryRun?: (result: RepositoryDryRunResult) => void;
  },
): Promise<RepositoryDryRunResult> {
  const maxBlobBytes = options.maxDryRunBlobBytes ?? DEFAULT_DRY_RUN_MAX_BLOB_BYTES;
  if (!Number.isSafeInteger(maxBlobBytes) || maxBlobBytes < 0) {
    throw new Error('Invalid maxDryRunBlobBytes limit');
  }
  if (!options.enabled || totalBlobBytes > maxBlobBytes) {
    const result: RepositoryDryRunResult = {
      executed: false,
      skippedReason: options.enabled ? 'blob-bytes-exceed-threshold' : 'disabled',
      totalBlobBytes,
      maxBlobBytes,
    };
    options.onRepositoryDryRun?.(result);
    return result;
  }
  if (!options.sourceBytesDirectoryAvailable) {
    const result: RepositoryDryRunResult = {
      executed: false,
      skippedReason: 'source-bytes-directory-missing',
      totalBlobBytes,
      maxBlobBytes,
    };
    options.onRepositoryDryRun?.(result);
    return result;
  }
  const { ProjectRepository } = await import('./repository.ts');
  const dryRunRepository = new ProjectRepository(projectRoot, undefined, { accessMode: 'read-only' });
  await dryRunRepository.ensureInitialized();
  const result: RepositoryDryRunResult = { executed: true, totalBlobBytes, maxBlobBytes };
  options.onRepositoryDryRun?.(result);
  return result;
}

/**
 * Standalone streaming verifier for a `projects-v1` store.
 * Enforces strict schema, lineage, orphan, and SHA-256 parity with
 * `ProjectRepository.initializeWorkspace` without buffering source blobs in RAM.
 * An optional bounded dry-run performs a second read-only repository load.
 */
export async function verifyProjectStore(
  projectRoot: string,
  options: VerifyProjectStoreOptions = {},
): Promise<VerifyProjectStoreResult> {
  const root = await requirePrivateDirectory(projectRoot, 'project store');
  const maxFileBytes = options.maxFileBytes ?? 1024 * 1024 * 1024;
  const digestPrefix = options.digestKeyPrefix ?? '';

  const manifestPath = join(root, WORKSPACE);
  const manifestBytes = await readPrivateManifestFile(manifestPath, MAX_VERIFIER_MANIFEST_BYTES, 'workspace manifest');
  verifyPreVerifiedManifestDigest(
    manifestBytes,
    `${digestPrefix}${WORKSPACE}`,
    options.verifiedDigests,
    options.onFileHashed,
    'Persisted workspace manifest integrity check failed',
  );

  const { projectIds, filesById } = parseAndValidatePersistedWorkspace(manifestBytes);

  const blobsDir = join(root, SOURCES);
  let sourceBytesDirectoryAvailable = true;
  try {
    await requirePrivateDirectory(blobsDir, 'project source bytes directory');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    sourceBytesDirectoryAvailable = false;
  }

  const projectBlobs = sourceBytesDirectoryAvailable ? await readdir(blobsDir) : [];
  const { presentBlobFiles, missingRequiredFileIds, untrackedEntries } = classifySourceBlobEntries(filesById, projectBlobs);
  if (missingRequiredFileIds.length > 0 || untrackedEntries.length > 0) {
    throw new Error('Project backup is incomplete or contains untracked source bytes');
  }

  const presentFileIds = new Set(presentBlobFiles.map((file) => file.fileId));
  if (options.verifiedDigests !== undefined) {
    for (const file of filesById.values()) {
      if (!presentFileIds.has(file.fileId)) {
        const digestKey = `${digestPrefix}${SOURCES}/${projectSourceBlobFileName(file.fileId)}`;
        if (options.verifiedDigests.has(digestKey)) {
          throw new Error(`Persisted source integrity check failed: ${file.fileId}`);
        }
      }
    }
  }

  let verifiedBlobTotalBytes = 0;
  for (const file of presentBlobFiles) {
    const blobName = projectSourceBlobFileName(file.fileId);
    const blobPath = join(blobsDir, blobName);
    const digestKey = `${digestPrefix}${SOURCES}/${blobName}`;
    let valid: boolean;
    try {
      valid = await verifyPrivateBlobDigest(blobPath, file.sizeBytes, file.sha256, digestKey, {
        verifiedDigests: options.verifiedDigests,
        maxFileBytes,
        label: `source ${file.fileId}`,
        onFileHashed: options.onFileHashed,
      });
    } catch {
      throw new Error(`Persisted source integrity check failed: ${file.fileId}`);
    }
    if (!valid) {
      throw new Error(`Persisted source integrity check failed: ${file.fileId}`);
    }
    verifiedBlobTotalBytes += file.sizeBytes;
  }

  const dryRun = await runReadOnlyRepositoryDryRun(root, verifiedBlobTotalBytes, {
    enabled: options.dryRunRepositoryLoad ?? false,
    sourceBytesDirectoryAvailable,
    maxDryRunBlobBytes: options.maxDryRunBlobBytes,
    onRepositoryDryRun: options.onRepositoryDryRun,
  });
  return { projectIds, filesById, verifiedBlobTotalBytes, dryRun };
}

function verifyPreVerifiedManifestDigest(
  manifestBytes: Buffer,
  digestKey: string,
  verifiedDigests: ReadonlyMap<string, VerifiedFileDigest> | undefined,
  onFileHashed: ((relativePath: string) => void) | undefined,
  errorMessage: string,
): void {
  const preVerified = verifiedDigests?.get(digestKey);
  if (preVerified === undefined) return;
  const actualSha256 = createHash('sha256').update(manifestBytes).digest('hex');
  onFileHashed?.(digestKey);
  if (manifestBytes.length !== preVerified.sizeBytes || actualSha256 !== preVerified.sha256) {
    throw new Error(errorMessage);
  }
}

function parseAndIndexArtifactManifest(artifactBytes: Buffer): {
  artifactRecords: NativeArtifactMetadata[];
  artifactsById: Map<string, NativeArtifactMetadata>;
  artifactsByKind: Map<ArtifactKind, Map<string, NativeArtifactMetadata>>;
  legacyByKind: Map<ArtifactKind, Map<string, NativeArtifactMetadata>>;
  expectedContentBlobs: Map<string, { sha256: string; sizeBytes: number }>;
} {
  let artifactRecords: NativeArtifactMetadata[];
  try {
    const raw = JSON.parse(artifactBytes.toString('utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error();
    const record = raw as Record<string, unknown>;
    const keys = Object.keys(record);
    if (
      record.schemaVersion !== 1 ||
      !Array.isArray(record.artifacts) ||
      keys.some((key) => key !== 'schemaVersion' && key !== 'artifacts')
    ) {
      throw new Error();
    }
    artifactRecords = record.artifacts.map((item: unknown) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error();
      const copy = { ...(item as Record<string, unknown>) };
      delete copy.materializations;
      return NativeArtifactMetadataSchema.parse(copy);
    });
  } catch {
    throw new Error('Artifact backup manifest is invalid');
  }

  const artifactsById = new Map<string, NativeArtifactMetadata>();
  const artifactsByKind = new Map<ArtifactKind, Map<string, NativeArtifactMetadata>>([
    ['source', new Map()],
    ['derivative', new Map()],
    ['report', new Map()],
  ]);
  const legacyByKind = new Map<ArtifactKind, Map<string, NativeArtifactMetadata>>([
    ['source', new Map()],
    ['derivative', new Map()],
    ['report', new Map()],
  ]);
  const expectedContentBlobs = new Map<string, { sha256: string; sizeBytes: number }>();

  for (const entry of artifactRecords) {
    if (
      !SAFE_ARTIFACT_ID.test(entry.artifactId) ||
      !isSupportedArtifactKind(entry.kind) ||
      artifactsById.has(entry.artifactId)
    ) {
      throw new Error('Artifact backup manifest is invalid');
    }
    artifactsById.set(entry.artifactId, entry);
    artifactsByKind.get(entry.kind)!.set(entry.artifactId, entry);
    if (entry.storageLayout === 'content-addressed-sha256') {
      const existing = expectedContentBlobs.get(entry.sha256);
      if (existing && existing.sizeBytes !== entry.sizeBytes) {
        throw new Error('Artifact backup manifest is invalid');
      }
      if (!existing) {
        expectedContentBlobs.set(entry.sha256, { sha256: entry.sha256, sizeBytes: entry.sizeBytes });
      }
    } else {
      legacyByKind.get(entry.kind)!.set(entry.artifactId, entry);
    }
  }

  return { artifactRecords, artifactsById, artifactsByKind, legacyByKind, expectedContentBlobs };
}

async function verifyAndNormalizeArtifactStore(
  artifactRoot: string,
  projectIds: ReadonlySet<string>,
  options: VerifyApplicationPayloadOptions,
  maxFileBytes: number,
  modifiedPaths: string[],
): Promise<{
  artifactsById: Map<string, NativeArtifactMetadata>;
  sourceArtifacts: Map<string, NativeArtifactMetadata>;
}> {
  const artifactManifestPath = join(artifactRoot, ARTIFACT_MANIFEST);
  const artifactBytes = await readPrivateManifestFile(artifactManifestPath, MAX_VERIFIER_MANIFEST_BYTES, 'artifact manifest');
  verifyPreVerifiedManifestDigest(
    artifactBytes,
    `artifacts-v1/${ARTIFACT_MANIFEST}`,
    options.verifiedDigests,
    options.onFileHashed,
    'Artifact backup manifest integrity check failed',
  );

  const { artifactRecords, artifactsById, artifactsByKind, legacyByKind, expectedContentBlobs } = parseAndIndexArtifactManifest(artifactBytes);

  const normalizedArtifactBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, artifacts: artifactRecords }));
  if (Buffer.compare(normalizedArtifactBytes, artifactBytes) !== 0) {
    await replacePrivateFile(artifactManifestPath, normalizedArtifactBytes);
    modifiedPaths.push(`artifacts-v1/${ARTIFACT_MANIFEST}`);
  }

  const objectsRoot = await ensurePrivateDirectory(join(artifactRoot, 'objects'), 'artifact objects directory');
  for (const kind of ARTIFACT_KINDS) {
    const kindDir = await ensurePrivateDirectory(join(objectsRoot, kind), `artifact ${kind} directory`);
    const names = await readdir(kindDir);
    const expected = legacyByKind.get(kind)!;
    if (names.length !== expected.size) {
      throw new Error('Artifact backup failed integrity or orphan checks');
    }
    for (const name of names) {
      const match = ARTIFACT_BLOB_NAME.exec(name);
      if (!match || !expected.has(match[1]!)) {
        throw new Error('Artifact backup failed integrity or orphan checks');
      }
    }
  }

  const shaRootPath = join(objectsRoot, 'sha256');
  let shaRootExists = false;
  try {
    await requirePrivateDirectory(shaRootPath, 'artifact sha256 directory');
    shaRootExists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (expectedContentBlobs.size > 0) {
      throw new Error('Artifact backup failed integrity or orphan checks');
    }
  }

  if (shaRootExists) {
    const seenContentHashes = new Set<string>();
    const shardNames = await readdir(shaRootPath);
    for (const shard of shardNames) {
      if (!SHARD_PREFIX_NAME.test(shard)) {
        throw new Error('Artifact backup failed integrity or orphan checks');
      }
      const shardDir = await requirePrivateDirectory(join(shaRootPath, shard), `artifact sha256 shard ${shard}`);
      const names = await readdir(shardDir);
      for (const name of names) {
        const match = CONTENT_BLOB_NAME.exec(name);
        if (!match || !match[1]!.startsWith(shard) || !expectedContentBlobs.has(match[1]!)) {
          throw new Error('Artifact backup failed integrity or orphan checks');
        }
        seenContentHashes.add(match[1]!);
      }
    }
    if (seenContentHashes.size !== expectedContentBlobs.size) {
      throw new Error('Artifact backup failed integrity or orphan checks');
    }
  }

  const verifiedContentHashes = new Set<string>();
  const sourceArtifacts = artifactsByKind.get('source')!;
  for (const artifact of artifactsById.values()) {
    if (artifact.storageLayout === 'content-addressed-sha256') {
      if (!verifiedContentHashes.has(artifact.sha256)) {
        const prefix = artifact.sha256.slice(0, 2);
        const relPath = `artifacts-v1/objects/sha256/${prefix}/${artifact.sha256}.blob`;
        const blobPath = join(shaRootPath, prefix, `${artifact.sha256}.blob`);
        let valid: boolean;
        try {
          valid = await verifyPrivateBlobDigest(blobPath, artifact.sizeBytes, artifact.sha256, relPath, {
            verifiedDigests: options.verifiedDigests,
            maxFileBytes,
            label: relPath,
            onFileHashed: options.onFileHashed,
          });
        } catch {
          throw new Error('Artifact backup failed integrity or orphan checks');
        }
        if (!valid) {
          throw new Error('Artifact backup failed integrity or orphan checks');
        }
        verifiedContentHashes.add(artifact.sha256);
      }
    } else {
      const relPath = `artifacts-v1/objects/${artifact.kind}/${artifact.artifactId}.blob`;
      const blobPath = join(objectsRoot, artifact.kind, `${artifact.artifactId}.blob`);
      let valid: boolean;
      try {
        valid = await verifyPrivateBlobDigest(blobPath, artifact.sizeBytes, artifact.sha256, relPath, {
          verifiedDigests: options.verifiedDigests,
          maxFileBytes,
          label: relPath,
          onFileHashed: options.onFileHashed,
        });
      } catch {
        throw new Error('Artifact backup failed integrity or orphan checks');
      }
      if (!valid) {
        throw new Error('Artifact backup failed integrity or orphan checks');
      }
    }

    if (!projectIds.has(artifact.projectId)) {
      throw new Error(`Artifact backup has a project reference outside the workspace: ${artifact.artifactId}`);
    }
    if (artifact.sourceArtifactId) {
      const source = sourceArtifacts.get(artifact.sourceArtifactId);
      if (!source || source.projectId !== artifact.projectId) {
        throw new Error(`Artifact backup has a missing or foreign source lineage: ${artifact.artifactId}`);
      }
    }
  }

  return { artifactsById, sourceArtifacts };
}

async function verifyAndNormalizeNativeJobStore(
  nativeJobsRoot: string,
  projectIds: ReadonlySet<string>,
  artifactsById: ReadonlyMap<string, NativeArtifactMetadata>,
  sourceArtifacts: ReadonlyMap<string, NativeArtifactMetadata>,
  options: VerifyApplicationPayloadOptions,
  maxFileBytes: number,
  modifiedPaths: string[],
  addedPaths: string[],
): Promise<void> {
  const beforeNativeJobList = (await readdir(nativeJobsRoot)).sort();
  const beforeNativeJobNames = new Set(beforeNativeJobList);
  if (options.verifiedDigests !== undefined) {
    for (const name of beforeNativeJobList) {
      const relPath = `native-jobs-v1/${name}`;
      const preVerified = options.verifiedDigests.get(relPath);
      if (preVerified === undefined) continue;
      let actual: VerifiedFileDigest;
      try {
        actual = await streamHashPrivateFile(join(nativeJobsRoot, name), maxFileBytes, relPath);
      } catch {
        throw new Error(`Native job backup integrity check failed: ${relPath}`);
      }
      options.onFileHashed?.(relPath);
      if (actual.sizeBytes !== preVerified.sizeBytes || actual.sha256 !== preVerified.sha256) {
        throw new Error(`Native job backup integrity check failed: ${relPath}`);
      }
    }
  }

  const jobStore = new NativeJobStore(nativeJobsRoot);
  await jobStore.load();
  const recoveredJobs = await jobStore.recover();
  let nativeJobsMutated = jobStore.getRecoveryDiagnostics().length > 0 || recoveredJobs.length > 0;

  const jobs = await jobStore.list();
  const jobsById = new Map<string, NativeJobRecord>(jobs.map((job) => [job.jobId, job]));

  for (const artifact of artifactsById.values()) {
    if (artifact.jobId && !jobsById.has(artifact.jobId)) {
      throw new Error(`Artifact backup refers to a missing native job: ${artifact.artifactId}`);
    }
  }

  for (const job of jobs) {
    if (!projectIds.has(job.projectId)) {
      throw new Error(`Native job backup has a project outside the workspace: ${job.jobId}`);
    }
    const sourceArtifact = sourceArtifacts.get(job.sourceArtifactId);
    if (!sourceArtifact || sourceArtifact.sha256 !== job.sourceSha256 || sourceArtifact.projectId !== job.projectId) {
      throw new Error(`Native job backup has a missing source artifact: ${job.jobId}`);
    }
    for (const artifactId of job.resultArtifactIds ?? []) {
      const result = artifactsById.get(artifactId);
      if (!result || result.projectId !== job.projectId || result.jobId !== job.jobId) {
        throw new Error(`Native job result artifact lineage is inconsistent: ${job.jobId}`);
      }
    }
    if (job.state === 'queued') {
      await jobStore.transition(job.jobId, 'failed', { failureCode: 'restore_requires_new_operation' });
      nativeJobsMutated = true;
    }
    const normalized = await jobStore.get(job.jobId);
    if (normalized?.state === 'running' || normalized?.state === 'unknown-outcome') {
      throw new Error('Native job backup contains unresolved work after recovery');
    }
  }

  const afterNativeJobNames = (await readdir(nativeJobsRoot)).sort();
  for (const name of afterNativeJobNames) {
    const relPath = `native-jobs-v1/${name}`;
    if (!beforeNativeJobNames.has(name)) {
      addedPaths.push(relPath);
    } else if (nativeJobsMutated && (name === 'jobs.journal' || name === 'jobs.snapshot')) {
      modifiedPaths.push(relPath);
    }
  }
}

/**
 * Standalone streaming cross-store verifier and normalizer for an application payload
 * (`projects-v1`, `artifacts-v1`, `native-jobs-v1`).
 *
 * Returns the exact relative paths modified or newly created during normalization so
 * callers can re-hash only the delta files instead of re-reading the entire corpus.
 */
export async function verifyAndNormalizeApplicationPayload(
  payload: string,
  options: VerifyApplicationPayloadOptions = {},
): Promise<ApplicationPayloadNormalizationResult> {
  const maxFileBytes = options.maxFileBytes ?? 1024 * 1024 * 1024;
  for (const root of APP_STORE_ROOTS) {
    await requirePrivateDirectory(join(payload, root), `restored ${root} store`);
  }

  const modifiedPaths: string[] = [];
  const addedPaths: string[] = [];

  // 1. Verify persisted project bytes first; an optional read-only repository load follows.
  const projectStoreResult = await verifyProjectStore(join(payload, 'projects-v1'), {
    verifiedDigests: options.verifiedDigests,
    digestKeyPrefix: 'projects-v1/',
    maxFileBytes,
    onFileHashed: options.onFileHashed,
    dryRunRepositoryLoad: options.dryRunRepositoryLoad,
    maxDryRunBlobBytes: options.maxDryRunBlobBytes,
    onRepositoryDryRun: options.onRepositoryDryRun,
  });
  const { projectIds } = projectStoreResult;

  // 2. Verify and normalize artifacts-v1 using pre-indexed Maps and one readdir per objects/<kind>.
  const { artifactsById, sourceArtifacts } = await verifyAndNormalizeArtifactStore(
    join(payload, 'artifacts-v1'),
    projectIds,
    options,
    maxFileBytes,
    modifiedPaths,
  );

  // 3. Verify and normalize native-jobs-v1 using pre-indexed Map lookups.
  await verifyAndNormalizeNativeJobStore(
    join(payload, 'native-jobs-v1'),
    projectIds,
    artifactsById,
    sourceArtifacts,
    options,
    maxFileBytes,
    modifiedPaths,
    addedPaths,
  );

  return {
    modifiedPaths: modifiedPaths.sort(),
    addedPaths: addedPaths.sort(),
    ...(options.dryRunRepositoryLoad !== undefined
      ? {
          projectStoreVerification: {
            verifiedBlobTotalBytes: projectStoreResult.verifiedBlobTotalBytes,
            repositoryDryRun: projectStoreResult.dryRun,
          },
        }
      : {}),
  };
}
