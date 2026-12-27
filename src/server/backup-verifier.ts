import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, realpath, rename } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  DesignProfileSchema,
  IdmlInspectionReportSchema,
  IssueCompositionRecordSchema,
  IssuePlanTransitionAuditRecordSchema,
  NativeArtifactMetadataSchema,
  ProjectRecordSchema,
  StructuredArticleSchema,
  UploadedFileRecordSchema,
  VersionedIssuePlanSchema,
  type IssuePlanTransitionAuditRecord,
  type NativeArtifactMetadata,
  type NativeJobRecord,
  type ProjectRecord,
  type StructuredArticle,
  type UploadedFileRecord,
} from '../../packages/contracts/src/index.ts';
import {
  PersistedProjectDesignDnaStateSchema,
  validatePersistedProjectDesignDnaState,
  type PersistedProjectDesignDnaState,
} from './design-dna-state.ts';
import { NativeJobStore } from './native-job-store.ts';
import {
  PROJECT_SOURCE_FILE_ID,
  classifySourceBlobEntries,
  isSourceBlobRequired,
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
const WORKSPACE_DB = 'workspace-v1.sqlite';
const SOURCES = 'source-bytes';
const EMBEDDED_ARTIFACTS = 'artifacts-v1';
const ARTIFACT_MANIFEST = 'artifact-manifest-v1.json';
const SAFE_ARTIFACT_ID = /^art_[a-f0-9-]{36}$/;
const ARTIFACT_BLOB_NAME = /^(art_[a-f0-9-]{36})\.blob$/;
function isSupportedArtifactKind(kind: string): kind is ArtifactKind {
  return kind === 'source' || kind === 'derivative' || kind === 'report';
}

const ARTIFACT_KINDS = ['source', 'derivative', 'report'] as const;
const APP_STORE_ROOTS = ['projects-v1', 'artifacts-v1', 'native-jobs-v1'] as const;

type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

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
   * relative path under the project root (e.g. `source-bytes/file-xxxxxxxx.blob`
   * or `workspace-v1.sqlite`) or under the application payload root.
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
  /**
   * When true (used by `verifyAndNormalizeApplicationPayload`), SQLite file rows whose
   * `artifact_id` is not in embedded `projects-v1/artifacts-v1` are returned in
   * `externalArtifactRefs` so the caller can verify them against top-level `artifacts-v1`.
   */
  allowExternalArtifacts?: boolean;
  /** Run a bounded, read-only ProjectRepository load after streaming checks pass. */
  dryRunRepositoryLoad?: boolean;
  /** Maximum total source bytes eligible for the in-memory dry-run load. */
  maxDryRunBlobBytes?: number;
  onRepositoryDryRun?: (result: RepositoryDryRunResult) => void;
}

export interface VerifyProjectStoreResult {
  projectIds: Set<string>;
  filesById: Map<string, UploadedFileRecord>;
  externalArtifactRefs: Array<{ file: UploadedFileRecord; artifactId: string }>;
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

async function readPrivateManifestFile(filePath: string, maxBytes: number, label: string): Promise<Buffer> {
  const before = await lstat(filePath);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0 || !ownedByCurrentUser(before.uid) || before.size > maxBytes) {
    throw new Error(`${label} is unsafe or exceeds the supported size limit`);
  }
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await handle.stat();
    if (
      !after.isFile() ||
      after.nlink !== 1 ||
      (after.mode & 0o077) !== 0 ||
      !ownedByCurrentUser(after.uid) ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      after.size > maxBytes
    ) {
      throw new Error(`${label} changed while being read`);
    }
    const bytes = await handle.readFile();
    if (bytes.length !== after.size) {
      throw new Error(`${label} changed while being read`);
    }
    const finalPathStat = await lstat(filePath);
    if (
      !finalPathStat.isFile() ||
      finalPathStat.isSymbolicLink() ||
      finalPathStat.nlink !== 1 ||
      (finalPathStat.mode & 0o077) !== 0 ||
      !ownedByCurrentUser(finalPathStat.uid) ||
      finalPathStat.dev !== after.dev ||
      finalPathStat.ino !== after.ino ||
      finalPathStat.size !== bytes.length
    ) {
      throw new Error(`${label} changed while being read`);
    }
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
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0 || !ownedByCurrentUser(before.uid) || before.size > maxBytes) {
    throw new Error(`${label} is unsafe or exceeds the supported size limit`);
  }
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await handle.stat();
    if (
      !after.isFile() ||
      after.nlink !== 1 ||
      (after.mode & 0o077) !== 0 ||
      !ownedByCurrentUser(after.uid) ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      after.size > maxBytes
    ) {
      throw new Error(`${label} changed while being read`);
    }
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
    if (
      !finalPathStat.isFile() ||
      finalPathStat.isSymbolicLink() ||
      finalPathStat.nlink !== 1 ||
      (finalPathStat.mode & 0o077) !== 0 ||
      !ownedByCurrentUser(finalPathStat.uid) ||
      finalPathStat.dev !== after.dev ||
      finalPathStat.ino !== after.ino ||
      finalPathStat.size !== sizeBytes
    ) {
      throw new Error(`${label} changed while being read`);
    }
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
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0 || !ownedByCurrentUser(before.uid) || before.size > maxBytes) {
    throw new Error(`${label} is unsafe or exceeds the supported size limit`);
  }
  const srcHandle = await open(sourcePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let dstHandle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const after = await srcHandle.stat();
    if (
      !after.isFile() ||
      after.nlink !== 1 ||
      (after.mode & 0o077) !== 0 ||
      !ownedByCurrentUser(after.uid) ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      after.size > maxBytes
    ) {
      throw new Error(`${label} changed while being read`);
    }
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
    if (
      !finalSrcStat.isFile() ||
      finalSrcStat.isSymbolicLink() ||
      finalSrcStat.nlink !== 1 ||
      (finalSrcStat.mode & 0o077) !== 0 ||
      !ownedByCurrentUser(finalSrcStat.uid) ||
      finalSrcStat.dev !== after.dev ||
      finalSrcStat.ino !== after.ino ||
      finalSrcStat.size !== sizeBytes
    ) {
      throw new Error(`${label} changed while being read`);
    }
    await dstHandle.sync();
    const dstFdStat = await dstHandle.stat();
    if (!dstFdStat.isFile() || dstFdStat.nlink !== 1 || dstFdStat.size !== sizeBytes) {
      throw new Error(`${label} changed while being written`);
    }
    await dstHandle.close();
    dstHandle = undefined;
    await chmod(destinationPath, 0o600);
    const finalDstStat = await lstat(destinationPath);
    if (
      !finalDstStat.isFile() ||
      finalDstStat.isSymbolicLink() ||
      finalDstStat.nlink !== 1 ||
      (finalDstStat.mode & 0o077) !== 0 ||
      !ownedByCurrentUser(finalDstStat.uid) ||
      finalDstStat.dev !== dstFdStat.dev ||
      finalDstStat.ino !== dstFdStat.ino ||
      finalDstStat.size !== sizeBytes
    ) {
      throw new Error(`${label} changed while being written`);
    }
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
  if (!(await pathExists(join(projectRoot, WORKSPACE_DB))) && (await pathExists(join(projectRoot, WORKSPACE)))) {
    ProjectRepository.verifyLegacyWorkspaceDryRun(projectRoot);
  } else {
    const dryRunRepository = new ProjectRepository(projectRoot, undefined, { accessMode: 'read-only' });
    try {
      await dryRunRepository.ensureInitialized();
    } finally {
      dryRunRepository.close();
    }
  }
  const result: RepositoryDryRunResult = { executed: true, totalBlobBytes, maxBlobBytes };
  options.onRepositoryDryRun?.(result);
  return result;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function verifyEmbeddedArtifactStore(
  artifactRoot: string,
  digestPrefix: string,
  options: {
    verifiedDigests?: ReadonlyMap<string, VerifiedFileDigest>;
    maxFileBytes: number;
    onFileHashed?: (relativePath: string) => void;
  },
): Promise<Map<string, NativeArtifactMetadata>> {
  const root = await requirePrivateDirectory(artifactRoot, 'project artifacts directory');
  const manifestPath = join(root, ARTIFACT_MANIFEST);
  const manifestBytes = await readPrivateManifestFile(manifestPath, MAX_VERIFIER_MANIFEST_BYTES, 'project artifact manifest');
  const manifestKey = `${digestPrefix}${ARTIFACT_MANIFEST}`;
  const preVerifiedManifest = options.verifiedDigests?.get(manifestKey);
  if (preVerifiedManifest !== undefined) {
    const actualSha256 = createHash('sha256').update(manifestBytes).digest('hex');
    options.onFileHashed?.(manifestKey);
    if (manifestBytes.length !== preVerifiedManifest.sizeBytes || actualSha256 !== preVerifiedManifest.sha256) {
      throw new Error('Artifact backup manifest integrity check failed');
    }
  } else {
    options.onFileHashed?.(manifestKey);
  }

  let artifactRecords: NativeArtifactMetadata[];
  try {
    const raw = JSON.parse(manifestBytes.toString('utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error();
    const record = raw as Record<string, unknown>;
    const keys = Object.keys(record);
    if (record.schemaVersion !== 1 || !Array.isArray(record.artifacts) || keys.some((key) => key !== 'schemaVersion' && key !== 'artifacts')) {
      throw new Error();
    }
    artifactRecords = record.artifacts.map((item: unknown) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error();
      return NativeArtifactMetadataSchema.parse(item);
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
  for (const entry of artifactRecords) {
    if (!SAFE_ARTIFACT_ID.test(entry.artifactId) || !isSupportedArtifactKind(entry.kind) || artifactsById.has(entry.artifactId)) {
      throw new Error('Artifact backup manifest is invalid');
    }
    artifactsById.set(entry.artifactId, entry);
    artifactsByKind.get(entry.kind)!.set(entry.artifactId, entry);
  }

  const objectsRoot = join(root, 'objects');
  if (await pathExists(objectsRoot)) {
    await requirePrivateDirectory(objectsRoot, 'project artifact objects directory');
    for (const kind of ARTIFACT_KINDS) {
      const kindDir = join(objectsRoot, kind);
      const expected = artifactsByKind.get(kind)!;
      if (!(await pathExists(kindDir))) {
        if (expected.size > 0) {
          throw new Error('Project backup is incomplete or contains untracked source bytes');
        }
        continue;
      }
      await requirePrivateDirectory(kindDir, `project artifact ${kind} directory`);
      const names = await readdir(kindDir);
      if (names.length !== expected.size) {
        throw new Error('Project backup is incomplete or contains untracked source bytes');
      }
      for (const name of names) {
        const match = ARTIFACT_BLOB_NAME.exec(name);
        if (!match || !expected.has(match[1]!)) {
          throw new Error('Project backup is incomplete or contains untracked source bytes');
        }
      }
    }
  } else if (artifactsById.size > 0) {
    throw new Error('Project backup is incomplete or contains untracked source bytes');
  }

  for (const artifact of artifactsById.values()) {
    const relPath = `${digestPrefix}objects/${artifact.kind}/${artifact.artifactId}.blob`;
    const blobPath = join(objectsRoot, artifact.kind, `${artifact.artifactId}.blob`);
    let valid: boolean;
    try {
      valid = await verifyPrivateBlobDigest(blobPath, artifact.sizeBytes, artifact.sha256, relPath, {
        verifiedDigests: options.verifiedDigests,
        maxFileBytes: options.maxFileBytes,
        label: relPath,
        onFileHashed: options.onFileHashed,
      });
    } catch {
      throw new Error(`Persisted source integrity check failed: ${artifact.artifactId}`);
    }
    if (!valid) {
      throw new Error(`Persisted source integrity check failed: ${artifact.artifactId}`);
    }
  }

  return artifactsById;
}

async function verifySqliteProjectStore(
  root: string,
  dbPath: string,
  options: VerifyProjectStoreOptions,
): Promise<VerifyProjectStoreResult> {
  const maxFileBytes = options.maxFileBytes ?? 1024 * 1024 * 1024;
  const digestPrefix = options.digestKeyPrefix ?? '';
  const dbDigestKey = `${digestPrefix}${WORKSPACE_DB}`;

  const actualDb = await streamHashPrivateFile(dbPath, maxFileBytes, 'workspace database');
  const preVerifiedDb = options.verifiedDigests?.get(dbDigestKey);
  if (preVerifiedDb !== undefined) {
    if (actualDb.sizeBytes !== preVerifiedDb.sizeBytes || actualDb.sha256 !== preVerifiedDb.sha256) {
      throw new Error('Persisted workspace manifest integrity check failed');
    }
  }

  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;
  const walExists = await pathExists(walPath);
  const shmExists = await pathExists(shmPath);
  if (options.verifiedDigests !== undefined && (walExists || shmExists)) {
    throw new Error('Persisted workspace database contains unexpected SQLite WAL sidecar files');
  }

  let hasNonEmptyWal = false;
  if (walExists) {
    const walStat = await lstat(walPath);
    if (!walStat.isFile() || walStat.isSymbolicLink() || (walStat.mode & 0o077) !== 0 || !ownedByCurrentUser(walStat.uid)) {
      throw new Error('Unsafe persisted project database');
    }
    hasNonEmptyWal = walStat.size > 0;
  }

  const dbTarget = hasNonEmptyWal ? dbPath : `${pathToFileURL(dbPath).href}?immutable=1`;
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbTarget, { readOnly: true });
  } catch {
    throw new Error('Invalid project workspace manifest');
  }

  const projectIds = new Set<string>();
  const projectsById = new Map<string, ProjectRecord>();
  const filesById = new Map<string, UploadedFileRecord>();
  const fileArtifactIds = new Map<string, string | null>();
  const idmlReports: Array<[string, ReturnType<typeof IdmlInspectionReportSchema.parse>]> = [];
  const articlesById = new Map<string, StructuredArticle>();
  const issuePlans: Array<[string, ReturnType<typeof VersionedIssuePlanSchema.parse>]> = [];
  const designProfiles: Array<[string, ReturnType<typeof DesignProfileSchema.parse>]> = [];
  const issueCompositions: Array<[string, ReturnType<typeof IssueCompositionRecordSchema.parse>]> = [];
  const issuePlanTransitions: IssuePlanTransitionAuditRecord[] = [];
  const designDnaStates: Array<[string, PersistedProjectDesignDnaState]> = [];

  try {
    let schemaRow: Record<string, unknown> | undefined;
    try {
      schemaRow = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as Record<string, unknown> | undefined;
    } catch {
      throw new Error('Invalid project workspace manifest');
    }
    if (!schemaRow || schemaRow.value !== '1') {
      throw new Error('Invalid project workspace manifest');
    }

    const projectRows = db.prepare('SELECT project_id, record_json FROM projects').all() as Array<Record<string, unknown>>;
    for (const row of projectRows) {
      let project: ProjectRecord;
      try {
        project = ProjectRecordSchema.parse(JSON.parse(String(row.record_json)));
      } catch {
        throw new Error('Invalid project workspace manifest');
      }
      if (project.projectId !== row.project_id || projectIds.has(project.projectId)) {
        throw new Error('Persisted project manifest contains duplicate project IDs');
      }
      projectIds.add(project.projectId);
      projectsById.set(project.projectId, project);
    }

    const fileRows = db.prepare('SELECT file_id, project_id, artifact_id, sha256, size_bytes, kind, record_json FROM files').all() as Array<Record<string, unknown>>;
    for (const row of fileRows) {
      let file: UploadedFileRecord;
      try {
        file = UploadedFileRecordSchema.parse(JSON.parse(String(row.record_json)));
      } catch {
        throw new Error('Invalid project workspace manifest');
      }
      const artifactId = row.artifact_id === null || row.artifact_id === undefined ? null : String(row.artifact_id);
      const blobRequired = isSourceBlobRequired(file.status);
      if (
        !PROJECT_SOURCE_FILE_ID.test(file.fileId) ||
        (artifactId !== null ? !SAFE_ARTIFACT_ID.test(artifactId) : blobRequired) ||
        file.fileId !== row.file_id ||
        file.projectId !== row.project_id ||
        file.sha256 !== row.sha256 ||
        file.sizeBytes !== row.size_bytes ||
        file.kind !== row.kind ||
        !projectIds.has(file.projectId) ||
        filesById.has(file.fileId)
      ) {
        throw new Error('Persisted source file identity or project reference is invalid');
      }
      filesById.set(file.fileId, file);
      fileArtifactIds.set(file.fileId, artifactId);
    }

    const reportRows = db.prepare('SELECT file_id, sha256, report_json FROM idml_reports').all() as Array<Record<string, unknown>>;
    for (const row of reportRows) {
      let report: ReturnType<typeof IdmlInspectionReportSchema.parse>;
      try {
        report = IdmlInspectionReportSchema.parse(JSON.parse(String(row.report_json)));
      } catch {
        throw new Error('Invalid project workspace manifest');
      }
      idmlReports.push([String(row.file_id), report]);
    }

    const articleRows = db.prepare('SELECT article_id, source_file_id, source_sha256, article_json FROM articles').all() as Array<Record<string, unknown>>;
    for (const row of articleRows) {
      let article: StructuredArticle;
      try {
        article = StructuredArticleSchema.parse(JSON.parse(String(row.article_json)));
      } catch {
        throw new Error('Invalid project workspace manifest');
      }
      const source = filesById.get(article.sourceFileId);
      if (
        String(row.article_id) !== article.articleId ||
        String(row.source_file_id) !== article.sourceFileId ||
        String(row.source_sha256) !== article.sourceSha256 ||
        source?.kind !== 'docx' ||
        source.sha256 !== article.sourceSha256
      ) {
        throw new Error('Persisted DOCX article reference is invalid');
      }
      articlesById.set(article.articleId, article);
    }

    const planRows = db.prepare('SELECT plan_id, project_id, version, plan_json FROM issue_plans').all() as Array<Record<string, unknown>>;
    for (const row of planRows) {
      let plan: ReturnType<typeof VersionedIssuePlanSchema.parse>;
      try {
        plan = VersionedIssuePlanSchema.parse(JSON.parse(String(row.plan_json)));
      } catch {
        throw new Error('Invalid project workspace manifest');
      }
      issuePlans.push([String(row.plan_id), plan]);
    }

    const profileRows = db.prepare('SELECT project_id, profile_json FROM design_profiles').all() as Array<Record<string, unknown>>;
    for (const row of profileRows) {
      let profile: ReturnType<typeof DesignProfileSchema.parse>;
      try {
        profile = DesignProfileSchema.parse(JSON.parse(String(row.profile_json)));
      } catch {
        throw new Error('Invalid project workspace manifest');
      }
      designProfiles.push([String(row.project_id), profile]);
    }

    const compRows = db.prepare('SELECT composition_id, project_id, record_json FROM issue_compositions').all() as Array<Record<string, unknown>>;
    for (const row of compRows) {
      let comp: ReturnType<typeof IssueCompositionRecordSchema.parse>;
      try {
        comp = IssueCompositionRecordSchema.parse(JSON.parse(String(row.record_json)));
      } catch {
        throw new Error('Invalid project workspace manifest');
      }
      issueCompositions.push([String(row.composition_id), comp]);
    }

    const hasTransitionsTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'issue_plan_transitions'").get(),
    );
    if (hasTransitionsTable) {
      const transitionRows = db.prepare('SELECT transition_id, plan_id, project_id, record_json FROM issue_plan_transitions').all() as Array<Record<string, unknown>>;
      for (const row of transitionRows) {
        let transition: IssuePlanTransitionAuditRecord;
        try {
          transition = IssuePlanTransitionAuditRecordSchema.parse(JSON.parse(String(row.record_json)));
        } catch {
          throw new Error('Invalid project workspace manifest');
        }
        if (
          transition.transitionId !== String(row.transition_id) ||
          transition.planId !== String(row.plan_id) ||
          transition.projectId !== String(row.project_id)
        ) {
          throw new Error('Persisted issue plan transition reference is invalid');
        }
        issuePlanTransitions.push(transition);
      }
    }

    const hasDesignDnaTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'design_dna_states'").get(),
    );
    if (hasDesignDnaTable) {
      const dnaRows = db.prepare('SELECT project_id, state_json FROM design_dna_states').all() as Array<Record<string, unknown>>;
      for (const row of dnaRows) {
        let state: PersistedProjectDesignDnaState;
        try {
          state = PersistedProjectDesignDnaStateSchema.parse(JSON.parse(String(row.state_json)));
        } catch {
          throw new Error('Invalid project workspace manifest');
        }
        designDnaStates.push([String(row.project_id), state]);
      }
    }
  } finally {
    db.close();
  }
  options.onFileHashed?.(dbDigestKey);

  for (const [id, value] of idmlReports) {
    const source = filesById.get(id);
    if (id !== value.fileId || source?.kind !== 'idml' || source.sha256 !== value.sha256) {
      throw new Error('Persisted IDML report reference is invalid');
    }
  }

  const issuePlansById = new Map<string, ReturnType<typeof VersionedIssuePlanSchema.parse>>();
  for (const [id, value] of issuePlans) {
    if (id !== value.planId || !projectIds.has(value.projectId)) {
      throw new Error('Persisted issue plan reference is invalid');
    }
    for (const item of value.articles) {
      const article = articlesById.get(item.articleId);
      if (!article || filesById.get(article.sourceFileId)?.projectId !== value.projectId) {
        throw new Error('Persisted issue plan contains a foreign or missing article');
      }
      if (item.targetIssueFileId && filesById.get(item.targetIssueFileId)?.projectId !== value.projectId) {
        throw new Error('Persisted issue plan contains a foreign layout target');
      }
    }
    issuePlansById.set(id, value);
  }

  for (const [id, value] of designProfiles) {
    if (!projectIds.has(id) || value.profileId.length === 0) {
      throw new Error('Persisted design profile reference is invalid');
    }
  }

  for (const [id, value] of issueCompositions) {
    if (id !== value.compositionId || !projectIds.has(value.projectId)) {
      throw new Error('Persisted composition reference is invalid');
    }
  }

  for (const transition of issuePlanTransitions) {
    const plan = issuePlansById.get(transition.planId);
    if (!projectIds.has(transition.projectId) || !plan || plan.projectId !== transition.projectId) {
      throw new Error('Persisted issue plan transition reference is invalid');
    }
  }

  const seenDesignDnaProjectIds = new Set<string>();
  for (const [id, value] of designDnaStates) {
    if (seenDesignDnaProjectIds.has(id)) {
      throw new Error(`Persisted Design DNA state contains duplicate project key: ${id}`);
    }
    const ownerProject = projectsById.get(id);
    if (!ownerProject) {
      throw new Error('Persisted Design DNA state project reference is invalid');
    }
    seenDesignDnaProjectIds.add(id);
    const ownedIdmlReports = idmlReports
      .map(([, report]) => report)
      .filter((report) => filesById.get(report.fileId)?.projectId === id);
    validatePersistedProjectDesignDnaState({
      projectId: ownerProject.projectId,
      publicationName: ownerProject.publicationTitle,
      isSampleData: ownerProject.isSampleData,
      ownedIdmlReports,
      state: value,
    });
  }

  const embeddedArtifactsRoot = join(root, EMBEDDED_ARTIFACTS);
  const embeddedArtifacts = (await pathExists(embeddedArtifactsRoot))
    ? await verifyEmbeddedArtifactStore(embeddedArtifactsRoot, `${digestPrefix}${EMBEDDED_ARTIFACTS}/`, {
        verifiedDigests: options.verifiedDigests,
        maxFileBytes,
        onFileHashed: options.onFileHashed,
      })
    : new Map<string, NativeArtifactMetadata>();

  const externalArtifactRefs: Array<{ file: UploadedFileRecord; artifactId: string }> = [];
  let verifiedBlobTotalBytes = 0;
  for (const [fileId, file] of filesById) {
    const artifactId = fileArtifactIds.get(fileId) ?? null;
    if (artifactId === null) {
      continue;
    }
    const embedded = embeddedArtifacts.get(artifactId);
    if (embedded) {
      if (embedded.kind !== 'source' || embedded.projectId !== file.projectId || embedded.sizeBytes !== file.sizeBytes || embedded.sha256 !== file.sha256) {
        throw new Error(`Persisted source integrity check failed: ${file.fileId}`);
      }
      verifiedBlobTotalBytes += file.sizeBytes;
    } else if (options.allowExternalArtifacts) {
      externalArtifactRefs.push({ file, artifactId });
      verifiedBlobTotalBytes += file.sizeBytes;
    } else {
      throw new Error(`Persisted source integrity check failed: ${file.fileId}`);
    }
  }

  const dryRun = await runReadOnlyRepositoryDryRun(root, verifiedBlobTotalBytes, {
    enabled: options.dryRunRepositoryLoad ?? false,
    sourceBytesDirectoryAvailable: true,
    maxDryRunBlobBytes: options.maxDryRunBlobBytes,
    onRepositoryDryRun: options.onRepositoryDryRun,
  });

  return { projectIds, filesById, externalArtifactRefs, verifiedBlobTotalBytes, dryRun };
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
  const dbPath = join(root, WORKSPACE_DB);
  if (await pathExists(dbPath)) {
    return await verifySqliteProjectStore(root, dbPath, options);
  }

  const maxFileBytes = options.maxFileBytes ?? 1024 * 1024 * 1024;
  const digestPrefix = options.digestKeyPrefix ?? '';

  const manifestPath = join(root, WORKSPACE);
  const manifestBytes = await readPrivateManifestFile(manifestPath, MAX_VERIFIER_MANIFEST_BYTES, 'workspace manifest');
  const workspaceDigestKey = `${digestPrefix}${WORKSPACE}`;
  const preVerifiedWorkspace = options.verifiedDigests?.get(workspaceDigestKey);
  if (preVerifiedWorkspace !== undefined) {
    const actualSha256 = createHash('sha256').update(manifestBytes).digest('hex');
    options.onFileHashed?.(workspaceDigestKey);
    if (manifestBytes.length !== preVerifiedWorkspace.sizeBytes || actualSha256 !== preVerifiedWorkspace.sha256) {
      throw new Error('Persisted workspace manifest integrity check failed');
    }
  }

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
  return { projectIds, filesById, externalArtifactRefs: [], verifiedBlobTotalBytes, dryRun };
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
  const projectRoot = join(payload, 'projects-v1');
  const projectStoreResult = await verifyProjectStore(projectRoot, {
    verifiedDigests: options.verifiedDigests,
    digestKeyPrefix: 'projects-v1/',
    maxFileBytes,
    onFileHashed: options.onFileHashed,
    allowExternalArtifacts: true,
    dryRunRepositoryLoad: options.dryRunRepositoryLoad,
    maxDryRunBlobBytes: options.maxDryRunBlobBytes,
    onRepositoryDryRun: options.onRepositoryDryRun,
  });
  const { projectIds, externalArtifactRefs } = projectStoreResult;

  // 2. Verify and normalize artifacts-v1 using pre-indexed Maps and one readdir per objects/<kind>.
  const artifactRoot = join(payload, 'artifacts-v1');
  const artifactManifestPath = join(artifactRoot, ARTIFACT_MANIFEST);
  const artifactBytes = await readPrivateManifestFile(artifactManifestPath, MAX_VERIFIER_MANIFEST_BYTES, 'artifact manifest');
  const artifactManifestKey = `artifacts-v1/${ARTIFACT_MANIFEST}`;
  const preVerifiedArtifactManifest = options.verifiedDigests?.get(artifactManifestKey);
  if (preVerifiedArtifactManifest !== undefined) {
    const actualSha256 = createHash('sha256').update(artifactBytes).digest('hex');
    options.onFileHashed?.(artifactManifestKey);
    if (artifactBytes.length !== preVerifiedArtifactManifest.sizeBytes || actualSha256 !== preVerifiedArtifactManifest.sha256) {
      throw new Error('Artifact backup manifest integrity check failed');
    }
  }

  let artifactRecords: NativeArtifactMetadata[];
  try {
    const raw = JSON.parse(artifactBytes.toString('utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error();
    const record = raw as Record<string, unknown>;
    const keys = Object.keys(record);
    if (record.schemaVersion !== 1 || !Array.isArray(record.artifacts) || keys.some((key) => key !== 'schemaVersion' && key !== 'artifacts')) {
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

  for (const entry of artifactRecords) {
    if (!SAFE_ARTIFACT_ID.test(entry.artifactId) || !isSupportedArtifactKind(entry.kind) || artifactsById.has(entry.artifactId)) {
      throw new Error('Artifact backup manifest is invalid');
    }
    artifactsById.set(entry.artifactId, entry);
    artifactsByKind.get(entry.kind)!.set(entry.artifactId, entry);
  }

  const normalizedArtifactBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, artifacts: artifactRecords }));
  if (Buffer.compare(normalizedArtifactBytes, artifactBytes) !== 0) {
    await replacePrivateFile(artifactManifestPath, normalizedArtifactBytes);
    modifiedPaths.push(`artifacts-v1/${ARTIFACT_MANIFEST}`);
  }

  const objectsRoot = await ensurePrivateDirectory(join(artifactRoot, 'objects'), 'artifact objects directory');
  for (const kind of ARTIFACT_KINDS) {
    const kindDir = await ensurePrivateDirectory(join(objectsRoot, kind), `artifact ${kind} directory`);
    const names = await readdir(kindDir);
    const expected = artifactsByKind.get(kind)!;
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

  const sourceArtifacts = artifactsByKind.get('source')!;
  for (const artifact of artifactsById.values()) {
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

  for (const ref of externalArtifactRefs) {
    const source = sourceArtifacts.get(ref.artifactId);
    if (!source || source.projectId !== ref.file.projectId || source.sizeBytes !== ref.file.sizeBytes || source.sha256 !== ref.file.sha256) {
      throw new Error(`Persisted source integrity check failed: ${ref.file.fileId}`);
    }
  }

  // 3. Verify and normalize native-jobs-v1 using pre-indexed Map lookups.
  const nativeJobsRoot = join(payload, 'native-jobs-v1');
  const beforeNativeJobList = (await readdir(nativeJobsRoot)).sort();
  const beforeNativeJobNames = new Set(beforeNativeJobList);
  if (options.verifiedDigests !== undefined) {
    for (const name of beforeNativeJobList) {
      const relPath = `native-jobs-v1/${name}`;
      const preVerified = options.verifiedDigests.get(relPath);
      if (preVerified !== undefined) {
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
