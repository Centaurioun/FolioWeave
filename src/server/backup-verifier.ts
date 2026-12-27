import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, realpath, rename } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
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
  type NativeArtifactMetadata,
  type NativeJobRecord,
  type ProjectRecord,
  type StructuredArticle,
  type UploadedFileRecord,
  type VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  PersistedProjectDesignDnaStateSchema,
  validatePersistedProjectDesignDnaState,
} from './design-dna-state.ts';
import { NativeJobStore } from './native-job-store.ts';

export const STREAM_CHUNK_BYTES = 64 * 1024;
export const MAX_VERIFIER_MANIFEST_BYTES = 64 * 1024 * 1024;
export const DEFAULT_DRY_RUN_MAX_BLOB_BYTES = 64 * 1024 * 1024;

export const BLOB_REQUIRED_FILE_STATUSES: ReadonlySet<UploadedFileRecord['status']> = new Set([
  'importing',
  'parsed',
  'partially-parsed',
]);

export const OPTIONAL_LEGACY_BLOB_FILE_STATUSES: ReadonlySet<UploadedFileRecord['status']> = new Set([
  'rejected',
  'unsupported',
]);

export function fileStatusRequiresSourceBlob(status: UploadedFileRecord['status']): boolean {
  return BLOB_REQUIRED_FILE_STATUSES.has(status);
}

export const PersistedWorkspaceManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    projects: z.array(ProjectRecordSchema),
    files: z.array(UploadedFileRecordSchema),
    idmlReports: z.array(z.tuple([z.string(), IdmlInspectionReportSchema])),
    articles: z.array(z.tuple([z.string(), StructuredArticleSchema])),
    issuePlans: z.array(z.tuple([z.string(), VersionedIssuePlanSchema])),
    designProfiles: z.array(z.tuple([z.string(), DesignProfileSchema])),
    issueCompositions: z.array(z.tuple([z.string(), IssueCompositionRecordSchema])).optional(),
    issuePlanTransitions: z.array(IssuePlanTransitionAuditRecordSchema).optional(),
    designDnaStates: z.array(z.tuple([z.string(), PersistedProjectDesignDnaStateSchema])).optional(),
  })
  .strict();

export type PersistedWorkspaceManifest = z.infer<typeof PersistedWorkspaceManifestSchema>;

export interface RepositoryDryRunResult {
  executed: boolean;
  skippedReason?: 'disabled' | 'blob-bytes-exceed-threshold';
  totalBlobBytes: number;
  maxBlobBytes: number;
}

const WORKSPACE = 'workspace-v1.json';
const SOURCES = 'source-bytes';
const ARTIFACT_MANIFEST = 'artifact-manifest-v1.json';
const SOURCE_FILE_ID = /^file-[a-f0-9]{8}$/;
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
  /**
   * When true, runs a bounded read-only `ProjectRepository` dry-run load check after
   * streaming verification passes, provided total source blob bytes do not exceed
   * `maxDryRunBlobBytes`.
   */
  dryRunRepositoryLoad?: boolean;
  /**
   * Maximum total source blob bytes permitted before skipping the in-memory read-only
   * `ProjectRepository` dry-run load check (defaults to `DEFAULT_DRY_RUN_MAX_BLOB_BYTES`).
   */
  maxDryRunBlobBytes?: number;
  /** Optional observer invoked after the read-only dry-run load check completes or is skipped. */
  onRepositoryDryRun?: (result: RepositoryDryRunResult) => void;
}

export interface VerifyProjectStoreResult {
  projectIds: Set<string>;
  filesById: Map<string, UploadedFileRecord>;
  verifiedBlobTotalBytes: number;
  dryRun?: RepositoryDryRunResult;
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
  /**
   * When true, runs a bounded read-only `ProjectRepository` dry-run load check on `projects-v1`
   * after streaming verification passes.
   */
  dryRunRepositoryLoad?: boolean;
  /** Maximum total source blob bytes permitted for the read-only dry-run load check. */
  maxDryRunBlobBytes?: number;
  /** Optional observer invoked after the read-only dry-run load check completes or is skipped. */
  onRepositoryDryRun?: (result: RepositoryDryRunResult) => void;
}

export interface ApplicationPayloadNormalizationResult {
  /** Relative paths under the payload root that existed before normalization and were modified. */
  modifiedPaths: string[];
  /** Relative paths under the payload root that were newly created during normalization. */
  addedPaths: string[];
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
    maxDryRunBlobBytes?: number;
    onRepositoryDryRun?: (result: RepositoryDryRunResult) => void;
  },
): Promise<RepositoryDryRunResult> {
  const maxBlobBytes = options.maxDryRunBlobBytes ?? DEFAULT_DRY_RUN_MAX_BLOB_BYTES;
  if (!Number.isSafeInteger(maxBlobBytes) || maxBlobBytes < 0) {
    throw new Error('Invalid maxDryRunBlobBytes limit');
  }
  if (!options.enabled) {
    const result: RepositoryDryRunResult = {
      executed: false,
      skippedReason: 'disabled',
      totalBlobBytes,
      maxBlobBytes,
    };
    options.onRepositoryDryRun?.(result);
    return result;
  }
  if (totalBlobBytes > maxBlobBytes) {
    const result: RepositoryDryRunResult = {
      executed: false,
      skippedReason: 'blob-bytes-exceed-threshold',
      totalBlobBytes,
      maxBlobBytes,
    };
    options.onRepositoryDryRun?.(result);
    return result;
  }
  const { ProjectRepository } = await import('./repository.ts');
  const dryRunRepository = new ProjectRepository(projectRoot, undefined, { accessMode: 'read-only' });
  await dryRunRepository.ensureInitialized();
  const result: RepositoryDryRunResult = {
    executed: true,
    totalBlobBytes,
    maxBlobBytes,
  };
  options.onRepositoryDryRun?.(result);
  return result;
}

/**
 * Standalone streaming verifier for a `projects-v1` store.
 * Enforces strict Zod manifest schema, blob-status allowlist, lineage, Design DNA,
 * issue-plan transition, orphan, and SHA-256 parity with `ProjectRepository.initializeWorkspace`
 * in O(1) memory, and optionally runs a bounded read-only `ProjectRepository` dry-run load check
 * after streaming verification passes.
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
  const workspaceDigestKey = `${digestPrefix}${WORKSPACE}`;
  const preVerifiedWorkspace = options.verifiedDigests?.get(workspaceDigestKey);
  if (preVerifiedWorkspace !== undefined) {
    const actualSha256 = createHash('sha256').update(manifestBytes).digest('hex');
    options.onFileHashed?.(workspaceDigestKey);
    if (manifestBytes.length !== preVerifiedWorkspace.sizeBytes || actualSha256 !== preVerifiedWorkspace.sha256) {
      throw new Error('Persisted workspace manifest integrity check failed');
    }
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(manifestBytes.toString('utf8')) as unknown;
  } catch {
    throw new Error('Invalid project workspace manifest');
  }

  const parsedResult = PersistedWorkspaceManifestSchema.safeParse(parsedJson);
  if (!parsedResult.success) {
    throw new Error('Invalid project workspace manifest', { cause: parsedResult.error });
  }
  const parsed = parsedResult.data;

  const projects = parsed.projects;
  const files = parsed.files;
  const idmlReports = parsed.idmlReports;
  const articles = parsed.articles;
  const issuePlans = parsed.issuePlans;
  const designProfiles = parsed.designProfiles;
  const issueCompositions = parsed.issueCompositions ?? [];
  const issuePlanTransitions = parsed.issuePlanTransitions ?? [];
  const designDnaStates = parsed.designDnaStates ?? [];

  const projectsById = new Map<string, ProjectRecord>();
  const projectIds = new Set<string>();
  for (const project of projects) {
    if (projectIds.has(project.projectId)) {
      throw new Error('Persisted project manifest contains duplicate project IDs');
    }
    projectIds.add(project.projectId);
    projectsById.set(project.projectId, project);
  }

  const filesById = new Map<string, UploadedFileRecord>();
  const requiredBlobNames = new Set<string>();
  const optionalLegacyBlobNames = new Set<string>();
  for (const file of files) {
    if (!SOURCE_FILE_ID.test(file.fileId) || !projectIds.has(file.projectId) || filesById.has(file.fileId)) {
      throw new Error('Persisted source file identity or project reference is invalid');
    }
    filesById.set(file.fileId, file);
    if (fileStatusRequiresSourceBlob(file.status)) {
      requiredBlobNames.add(`${file.fileId}.blob`);
    } else if (OPTIONAL_LEGACY_BLOB_FILE_STATUSES.has(file.status)) {
      optionalLegacyBlobNames.add(`${file.fileId}.blob`);
    } else {
      throw new Error('Persisted source file status is unsupported');
    }
  }

  const blobsDir = join(root, SOURCES);
  if (files.length === 0) {
    await ensurePrivateDirectory(blobsDir, 'project source bytes directory');
  } else {
    await requirePrivateDirectory(blobsDir, 'project source bytes directory');
  }

  const projectBlobs = await readdir(blobsDir);
  const presentBlobs = new Set(projectBlobs);
  if (projectBlobs.some((name) => !requiredBlobNames.has(name) && !optionalLegacyBlobNames.has(name))) {
    throw new Error('Project backup is incomplete or contains untracked source bytes');
  }
  for (const requiredBlob of requiredBlobNames) {
    if (!presentBlobs.has(requiredBlob)) {
      throw new Error('Project backup is incomplete or contains untracked source bytes');
    }
  }

  let verifiedBlobTotalBytes = 0;
  for (const file of files) {
    const blobName = `${file.fileId}.blob`;
    const digestKey = `${digestPrefix}${SOURCES}/${blobName}`;
    if (!presentBlobs.has(blobName)) {
      if (options.verifiedDigests?.has(digestKey)) {
        throw new Error(`Persisted source integrity check failed: ${file.fileId}`);
      }
      continue;
    }
    const blobPath = join(blobsDir, blobName);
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

  for (const [id, value] of idmlReports) {
    const source = filesById.get(id);
    if (id !== value.fileId || source?.kind !== 'idml' || source.sha256 !== value.sha256) {
      throw new Error('Persisted IDML report reference is invalid');
    }
  }

  const articlesById = new Map<string, StructuredArticle>();
  for (const [id, value] of articles) {
    const source = filesById.get(value.sourceFileId);
    if (id !== value.articleId || source?.kind !== 'docx' || source.sha256 !== value.sourceSha256) {
      throw new Error('Persisted DOCX article reference is invalid');
    }
    articlesById.set(id, value);
  }

  const issuePlansById = new Map<string, VersionedIssuePlan>();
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
    const ownerPlan = issuePlansById.get(transition.planId);
    if (!projectIds.has(transition.projectId) || !ownerPlan || ownerPlan.projectId !== transition.projectId) {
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

  let dryRun: RepositoryDryRunResult | undefined;
  if (options.dryRunRepositoryLoad !== undefined || options.onRepositoryDryRun !== undefined) {
    dryRun = await runReadOnlyRepositoryDryRun(root, verifiedBlobTotalBytes, {
      enabled: options.dryRunRepositoryLoad === true,
      maxDryRunBlobBytes: options.maxDryRunBlobBytes,
      onRepositoryDryRun: options.onRepositoryDryRun,
    });
  }

  return { projectIds, filesById, verifiedBlobTotalBytes, ...(dryRun ? { dryRun } : {}) };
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

  // 1. Verify projects-v1 with streaming verification (and optional bounded read-only dry-run).
  const projectRoot = join(payload, 'projects-v1');
  const { projectIds } = await verifyProjectStore(projectRoot, {
    verifiedDigests: options.verifiedDigests,
    digestKeyPrefix: 'projects-v1/',
    maxFileBytes,
    onFileHashed: options.onFileHashed,
    dryRunRepositoryLoad: options.dryRunRepositoryLoad,
    maxDryRunBlobBytes: options.maxDryRunBlobBytes,
    onRepositoryDryRun: options.onRepositoryDryRun,
  });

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
  };
}
