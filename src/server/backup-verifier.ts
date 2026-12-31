import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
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
import {
  ownedByCurrentUser,
  readPrivateFile,
  requireAbsolute,
  requirePrivateDirectory,
  syncDirectory,
} from './r03/backup-fs.ts';
import { LEDGER_FILENAME, UnifiedSqliteLedger } from './sqlite-ledger.ts';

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
const ARTIFACT_KINDS = ['source', 'derivative', 'report'] as const;
const APP_STORE_ROOTS = ['projects-v1', 'artifacts-v1', 'native-jobs-v1'] as const;
const MAX_ARTIFACT_DIAGNOSTIC_IDS = 20;

type ArtifactKind = (typeof ARTIFACT_KINDS)[number];
type FileHandle = Awaited<ReturnType<typeof open>>;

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
  verifiedDigests?: ReadonlyMap<string, VerifiedFileDigest>;
  digestKeyPrefix?: string;
  maxFileBytes?: number;
  onFileHashed?: (relativePath: string) => void;
  dryRunRepositoryLoad?: boolean;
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
  verifiedDigests?: ReadonlyMap<string, VerifiedFileDigest>;
  maxFileBytes?: number;
  onFileHashed?: (relativePath: string) => void;
  dryRunRepositoryLoad?: boolean;
  maxDryRunBlobBytes?: number;
  onRepositoryDryRun?: (result: RepositoryDryRunResult) => void;
}

export interface ApplicationPayloadNormalizationResult {
  modifiedPaths: string[];
  addedPaths: string[];
  projectStoreVerification?: {
    verifiedBlobTotalBytes: number;
    repositoryDryRun: RepositoryDryRunResult;
  };
}

function isSupportedArtifactKind(kind: string): kind is ArtifactKind {
  return kind === 'source' || kind === 'derivative' || kind === 'report';
}

function formatBoundedDiagnosticList(label: string, rawItems: readonly string[]): string | null {
  if (rawItems.length === 0) return null;
  const uniqueSorted = [...new Set(rawItems)].sort();
  if (uniqueSorted.length <= MAX_ARTIFACT_DIAGNOSTIC_IDS) {
    return `${label}=[${uniqueSorted.join(', ')}]`;
  }
  const shown = uniqueSorted.slice(0, MAX_ARTIFACT_DIAGNOSTIC_IDS).join(', ');
  const remaining = uniqueSorted.length - MAX_ARTIFACT_DIAGNOSTIC_IDS;
  return `${label}=[${shown}, +${remaining} more]`;
}

function formatArtifactIntegrityError(findings: {
  orphanIds: readonly string[];
  missingIds: readonly string[];
  corruptIds: readonly string[];
  unexpectedEntries: readonly string[];
}): string {
  const parts = [
    formatBoundedDiagnosticList('orphan', findings.orphanIds),
    formatBoundedDiagnosticList('missing', findings.missingIds),
    formatBoundedDiagnosticList('corrupt', findings.corruptIds),
    formatBoundedDiagnosticList('unexpected', findings.unexpectedEntries),
  ].filter((part): part is string => part !== null);
  const summary = parts.length > 0 ? ` (${parts.join('; ')})` : '';
  const hint = findings.orphanIds.length > 0
    ? '; quarantine orphan blobs offline with tools/local-backup.ts quarantine-orphans <data-root> <new-quarantine-dir>'
    : '';
  return `Artifact backup failed integrity or orphan checks${summary}${hint}`;
}

async function ensurePrivateDirectory(value: string, label: string): Promise<string> {
  const root = requireAbsolute(value, label);
  try {
    return await requirePrivateDirectory(root, label);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await mkdir(root, { recursive: false, mode: 0o700 });
    await chmod(root, 0o700);
    return requirePrivateDirectory(root, label);
  }
}

function isPrivateRegularFdStat(stat: Stats): boolean {
  if (!stat.isFile() || stat.nlink !== 1) return false;
  return (stat.mode & 0o077) === 0 && ownedByCurrentUser(stat.uid);
}

function isPrivateRegularPathStat(stat: Stats): boolean {
  return !stat.isSymbolicLink() && isPrivateRegularFdStat(stat);
}

function sameInode(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function assertPrivateFileBeforeOpen(stat: Stats, maxBytes: number, label: string): void {
  if (!isPrivateRegularPathStat(stat) || stat.size > maxBytes) {
    throw new Error(`${label} is unsafe or exceeds the supported size limit`);
  }
}

function assertOpenedPrivateFileMatches(before: Stats, after: Stats, maxBytes: number, label: string): void {
  if (!isPrivateRegularFdStat(after) || !sameInode(before, after) || after.size > maxBytes) {
    throw new Error(`${label} changed while being read`);
  }
}

function assertFinalPrivateFileIdentity(params: {
  finalStat: Stats;
  expectedDev: number;
  expectedIno: number;
  expectedSize: number;
  errorMessage: string;
}): void {
  const { finalStat, expectedDev, expectedIno, expectedSize, errorMessage } = params;
  if (!isPrivateRegularPathStat(finalStat)) throw new Error(errorMessage);
  if (finalStat.dev !== expectedDev || finalStat.ino !== expectedIno || finalStat.size !== expectedSize) {
    throw new Error(errorMessage);
  }
}

async function readPrivateManifestFile(filePath: string, maxBytes: number, label: string): Promise<Buffer> {
  return readPrivateFile(filePath, maxBytes, label);
}

async function replacePrivateFile(filePath: string, bytes: Buffer): Promise<void> {
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(temporary, flags, 0o600);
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

async function streamHandleAndHash(params: {
  srcHandle: FileHandle;
  dstHandle?: FileHandle;
  maxBytes: number;
  label: string;
}): Promise<{ sizeBytes: number; sha256: string }> {
  const { srcHandle, dstHandle, maxBytes, label } = params;
  const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  const hasher = createHash('sha256');
  let sizeBytes = 0;
  while (true) {
    const { bytesRead } = await srcHandle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) break;
    sizeBytes += bytesRead;
    if (sizeBytes > maxBytes) throw new Error(`${label} exceeds the supported size limit`);
    const slice = bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
    hasher.update(slice);
    if (dstHandle) await writeAllBytes(dstHandle, slice, label);
  }
  return { sizeBytes, sha256: hasher.digest('hex') };
}

async function writeAllBytes(handle: FileHandle, slice: Buffer, label: string): Promise<void> {
  let written = 0;
  while (written < slice.length) {
    const result = await handle.write(slice, written, slice.length - written);
    if (result.bytesWritten <= 0) {
      throw new Error(`Failed to write backup payload: ${label}`);
    }
    written += result.bytesWritten;
  }
}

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
    const { sizeBytes, sha256 } = await streamHandleAndHash({ srcHandle: handle, maxBytes, label });
    if (sizeBytes !== after.size) throw new Error(`${label} changed while being read`);
    const finalStat = await lstat(filePath);
    assertFinalPrivateFileIdentity({
      finalStat,
      expectedDev: after.dev,
      expectedIno: after.ino,
      expectedSize: sizeBytes,
      errorMessage: `${label} changed while being read`,
    });
    return { sizeBytes, sha256, dev: after.dev, ino: after.ino };
  } finally {
    await handle.close();
  }
}

export async function streamHashPrivateFile(
  filePath: string,
  maxBytes: number,
  label: string,
): Promise<VerifiedFileDigest> {
  const { sizeBytes, sha256 } = await streamHashPrivateFileWithIdentity(filePath, maxBytes, label);
  return { sizeBytes, sha256 };
}

async function finalizeCopiedDestination(params: {
  dstHandle: FileHandle;
  destinationPath: string;
  sizeBytes: number;
  label: string;
}): Promise<{ dev: number; ino: number }> {
  const { dstHandle, destinationPath, sizeBytes, label } = params;
  await dstHandle.sync();
  const dstFdStat = await dstHandle.stat();
  const invalidFd = !dstFdStat.isFile() || dstFdStat.nlink !== 1 || dstFdStat.size !== sizeBytes;
  if (invalidFd) throw new Error(`${label} changed while being written`);
  await dstHandle.close();
  await chmod(destinationPath, 0o600);
  const finalDstStat = await lstat(destinationPath);
  assertFinalPrivateFileIdentity({
    finalStat: finalDstStat,
    expectedDev: dstFdStat.dev,
    expectedIno: dstFdStat.ino,
    expectedSize: sizeBytes,
    errorMessage: `${label} changed while being written`,
  });
  return { dev: dstFdStat.dev, ino: dstFdStat.ino };
}

export async function streamCopyAndHashPrivateFileWithIdentity(
  sourcePath: string,
  destinationPath: string,
  maxBytes: number,
  label: string,
): Promise<VerifiedFileIdentity> {
  const before = await lstat(sourcePath);
  assertPrivateFileBeforeOpen(before, maxBytes, label);
  const srcHandle = await open(sourcePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let dstHandle: FileHandle | undefined;
  try {
    const after = await srcHandle.stat();
    assertOpenedPrivateFileMatches(before, after, maxBytes, label);
    const dstFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    dstHandle = await open(destinationPath, dstFlags, 0o600);
    const { sizeBytes, sha256 } = await streamHandleAndHash({ srcHandle, dstHandle, maxBytes, label });
    if (sizeBytes !== after.size) throw new Error(`${label} changed while being read`);
    const finalSrcStat = await lstat(sourcePath);
    assertFinalPrivateFileIdentity({
      finalStat: finalSrcStat,
      expectedDev: after.dev,
      expectedIno: after.ino,
      expectedSize: sizeBytes,
      errorMessage: `${label} changed while being read`,
    });
    const activeDst = dstHandle;
    dstHandle = undefined;
    const identity = await finalizeCopiedDestination({ dstHandle: activeDst, destinationPath, sizeBytes, label });
    return { sizeBytes, sha256, dev: identity.dev, ino: identity.ino };
  } finally {
    if (dstHandle !== undefined) await dstHandle.close().catch(() => undefined);
    await srcHandle.close().catch(() => undefined);
  }
}

export async function streamCopyAndHashPrivateFile(
  sourcePath: string,
  destinationPath: string,
  maxBytes: number,
  label: string,
): Promise<VerifiedFileDigest> {
  const { sizeBytes, sha256 } = await streamCopyAndHashPrivateFileWithIdentity(
    sourcePath,
    destinationPath,
    maxBytes,
    label,
  );
  return { sizeBytes, sha256 };
}

function matchesDigest(actual: VerifiedFileDigest, expected: VerifiedFileDigest): boolean {
  return actual.sizeBytes === expected.sizeBytes && actual.sha256 === expected.sha256;
}

async function verifyPrivateBlobDigest(params: {
  blobPath: string;
  expectedSizeBytes: number;
  expectedSha256: string;
  digestKey: string;
  verifiedDigests?: ReadonlyMap<string, VerifiedFileDigest>;
  maxFileBytes: number;
  label: string;
  onFileHashed?: (relativePath: string) => void;
}): Promise<boolean> {
  const actual = await streamHashPrivateFile(params.blobPath, params.maxFileBytes, params.label);
  params.onFileHashed?.(params.digestKey);
  if (!matchesDigest(actual, { sizeBytes: params.expectedSizeBytes, sha256: params.expectedSha256 })) {
    return false;
  }
  const preVerified = params.verifiedDigests?.get(params.digestKey);
  return preVerified === undefined || matchesDigest(actual, preVerified);
}

function resolveDryRunSkipReason(params: {
  enabled: boolean;
  totalBlobBytes: number;
  maxBlobBytes: number;
  sourceBytesDirectoryAvailable: boolean;
}): RepositoryDryRunResult['skippedReason'] | null {
  if (!params.enabled) return 'disabled';
  if (params.totalBlobBytes > params.maxBlobBytes) return 'blob-bytes-exceed-threshold';
  if (!params.sourceBytesDirectoryAvailable) return 'source-bytes-directory-missing';
  return null;
}

async function runReadOnlyRepositoryDryRun(params: {
  projectRoot: string;
  totalBlobBytes: number;
  enabled: boolean;
  sourceBytesDirectoryAvailable: boolean;
  maxDryRunBlobBytes?: number;
  onRepositoryDryRun?: (result: RepositoryDryRunResult) => void;
}): Promise<RepositoryDryRunResult> {
  const { projectRoot, totalBlobBytes, enabled, sourceBytesDirectoryAvailable, maxDryRunBlobBytes, onRepositoryDryRun } = params;
  const maxBlobBytes = maxDryRunBlobBytes ?? DEFAULT_DRY_RUN_MAX_BLOB_BYTES;
  if (!Number.isSafeInteger(maxBlobBytes) || maxBlobBytes < 0) {
    throw new Error('Invalid maxDryRunBlobBytes limit');
  }
  const skippedReason = resolveDryRunSkipReason({ enabled, totalBlobBytes, maxBlobBytes, sourceBytesDirectoryAvailable });
  let result: RepositoryDryRunResult;
  if (skippedReason) {
    result = { executed: false, skippedReason, totalBlobBytes, maxBlobBytes };
  } else {
    const { ProjectRepository } = await import('./repository.ts');
    const dryRunRepository = new ProjectRepository(projectRoot, undefined, { accessMode: 'read-only' });
    await dryRunRepository.ensureInitialized();
    result = { executed: true, totalBlobBytes, maxBlobBytes };
  }
  onRepositoryDryRun?.(result);
  return result;
}

async function checkSourceBytesDirectory(blobsDir: string): Promise<boolean> {
  try {
    await requirePrivateDirectory(blobsDir, 'project source bytes directory');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function verifyAbsentPreVerifiedSources(
  filesById: ReadonlyMap<string, UploadedFileRecord>,
  presentBlobFiles: readonly UploadedFileRecord[],
  digestPrefix: string,
  verifiedDigests?: ReadonlyMap<string, VerifiedFileDigest>,
): void {
  if (verifiedDigests === undefined) return;
  const presentFileIds = new Set(presentBlobFiles.map((file) => file.fileId));
  for (const file of filesById.values()) {
    if (presentFileIds.has(file.fileId)) continue;
    const digestKey = `${digestPrefix}${SOURCES}/${projectSourceBlobFileName(file.fileId)}`;
    if (verifiedDigests.has(digestKey)) {
      throw new Error(`Persisted source integrity check failed: ${file.fileId}`);
    }
  }
}

async function verifyPresentProjectBlobs(params: {
  blobsDir: string;
  presentBlobFiles: readonly UploadedFileRecord[];
  digestPrefix: string;
  maxFileBytes: number;
  options: VerifyProjectStoreOptions;
}): Promise<number> {
  const { blobsDir, presentBlobFiles, digestPrefix, maxFileBytes, options } = params;
  let totalBytes = 0;
  for (const file of presentBlobFiles) {
    const blobName = projectSourceBlobFileName(file.fileId);
    const blobPath = join(blobsDir, blobName);
    const digestKey = `${digestPrefix}${SOURCES}/${blobName}`;
    let valid = false;
    try {
      valid = await verifyPrivateBlobDigest({
        blobPath,
        expectedSizeBytes: file.sizeBytes,
        expectedSha256: file.sha256,
        digestKey,
        verifiedDigests: options.verifiedDigests,
        maxFileBytes,
        label: `source ${file.fileId}`,
        onFileHashed: options.onFileHashed,
      });
    } catch {
      throw new Error(`Persisted source integrity check failed: ${file.fileId}`);
    }
    if (!valid) throw new Error(`Persisted source integrity check failed: ${file.fileId}`);
    totalBytes += file.sizeBytes;
  }
  return totalBytes;
}

export async function verifyProjectStore(
  projectRoot: string,
  options: VerifyProjectStoreOptions = {},
): Promise<VerifyProjectStoreResult> {
  const root = await requirePrivateDirectory(projectRoot, 'project store');
  const maxFileBytes = options.maxFileBytes ?? 1024 * 1024 * 1024;
  const digestPrefix = options.digestKeyPrefix ?? '';

  const manifestBytes = await readPrivateManifestFile(join(root, WORKSPACE), MAX_VERIFIER_MANIFEST_BYTES, 'workspace manifest');
  verifyPreVerifiedManifestDigest({
    manifestBytes,
    digestKey: `${digestPrefix}${WORKSPACE}`,
    verifiedDigests: options.verifiedDigests,
    onFileHashed: options.onFileHashed,
    errorMessage: 'Persisted workspace manifest integrity check failed',
  });

  const { projectIds, filesById } = parseAndValidatePersistedWorkspace(manifestBytes);
  const blobsDir = join(root, SOURCES);
  const sourceBytesDirectoryAvailable = await checkSourceBytesDirectory(blobsDir);
  const projectBlobs = sourceBytesDirectoryAvailable ? await readdir(blobsDir) : [];
  const { presentBlobFiles, missingRequiredFileIds, untrackedEntries } = classifySourceBlobEntries(filesById, projectBlobs);
  if (missingRequiredFileIds.length > 0 || untrackedEntries.length > 0) {
    throw new Error('Project backup is incomplete or contains untracked source bytes');
  }

  verifyAbsentPreVerifiedSources(filesById, presentBlobFiles, digestPrefix, options.verifiedDigests);
  const verifiedBlobTotalBytes = await verifyPresentProjectBlobs({
    blobsDir,
    presentBlobFiles,
    digestPrefix,
    maxFileBytes,
    options,
  });

  const dryRun = await runReadOnlyRepositoryDryRun({
    projectRoot: root,
    totalBlobBytes: verifiedBlobTotalBytes,
    enabled: options.dryRunRepositoryLoad ?? false,
    sourceBytesDirectoryAvailable,
    maxDryRunBlobBytes: options.maxDryRunBlobBytes,
    onRepositoryDryRun: options.onRepositoryDryRun,
  });
  return { projectIds, filesById, verifiedBlobTotalBytes, dryRun };
}

function verifyPreVerifiedManifestDigest(params: {
  manifestBytes: Buffer;
  digestKey: string;
  verifiedDigests: ReadonlyMap<string, VerifiedFileDigest> | undefined;
  onFileHashed: ((relativePath: string) => void) | undefined;
  errorMessage: string;
}): void {
  const preVerified = params.verifiedDigests?.get(params.digestKey);
  if (preVerified === undefined) return;
  const actualSha256 = createHash('sha256').update(params.manifestBytes).digest('hex');
  params.onFileHashed?.(params.digestKey);
  if (params.manifestBytes.length !== preVerified.sizeBytes || actualSha256 !== preVerified.sha256) {
    throw new Error(params.errorMessage);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidManifestEnvelope(raw: unknown): raw is { schemaVersion: 1; artifacts: unknown[] } {
  if (!isPlainRecord(raw)) return false;
  if (raw.schemaVersion !== 1 || !Array.isArray(raw.artifacts)) return false;
  return !Object.keys(raw).some((k) => k !== 'schemaVersion' && k !== 'artifacts');
}

function extractArtifactManifestRecords(artifactBytes: Buffer): NativeArtifactMetadata[] {
  const raw = JSON.parse(artifactBytes.toString('utf8')) as unknown;
  if (!isValidManifestEnvelope(raw)) throw new Error();
  return raw.artifacts.map((item: unknown) => {
    if (!isPlainRecord(item)) throw new Error();
    const copy = { ...item };
    delete copy.materializations;
    return NativeArtifactMetadataSchema.parse(copy);
  });
}

function parseAndIndexArtifactManifest(artifactBytes: Buffer): {
  artifactRecords: NativeArtifactMetadata[];
  artifactsById: Map<string, NativeArtifactMetadata>;
  artifactsByKind: Map<ArtifactKind, Map<string, NativeArtifactMetadata>>;
} {
  let artifactRecords: NativeArtifactMetadata[];
  try {
    artifactRecords = extractArtifactManifestRecords(artifactBytes);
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

  return { artifactRecords, artifactsById, artifactsByKind };
}

interface ArtifactDirectoryFindings {
  orphanIds: string[];
  missingIds: string[];
  corruptIds: string[];
  unexpectedEntries: string[];
  missingIdSet: Set<string>;
}

function classifyArtifactDirectoryNames(params: {
  names: readonly string[];
  kind: ArtifactKind;
  expected: ReadonlyMap<string, NativeArtifactMetadata>;
  findings: ArtifactDirectoryFindings;
}): Set<string> {
  const { names, kind, expected, findings } = params;
  const presentIds = new Set<string>();
  for (const name of names) {
    const match = ARTIFACT_BLOB_NAME.exec(name);
    if (!match) {
      findings.unexpectedEntries.push(`objects/${kind}/${name}`);
      continue;
    }
    const artifactId = match[1]!;
    if (!expected.has(artifactId)) {
      findings.orphanIds.push(artifactId);
    } else {
      presentIds.add(artifactId);
    }
  }
  return presentIds;
}

async function scanSingleArtifactKindDirectory(params: {
  objectsRoot: string;
  kind: ArtifactKind;
  expected: ReadonlyMap<string, NativeArtifactMetadata>;
  findings: ArtifactDirectoryFindings;
}): Promise<void> {
  const { objectsRoot, kind, expected, findings } = params;
  const kindDir = await ensurePrivateDirectory(join(objectsRoot, kind), `artifact ${kind} directory`);
  const names = await readdir(kindDir);
  const presentIds = classifyArtifactDirectoryNames({ names, kind, expected, findings });
  for (const expectedId of expected.keys()) {
    if (!presentIds.has(expectedId)) {
      findings.missingIds.push(expectedId);
      findings.missingIdSet.add(expectedId);
    }
  }
}

async function scanArtifactDirectories(
  objectsRoot: string,
  artifactsByKind: ReadonlyMap<ArtifactKind, ReadonlyMap<string, NativeArtifactMetadata>>,
): Promise<ArtifactDirectoryFindings> {
  const findings: ArtifactDirectoryFindings = {
    orphanIds: [],
    missingIds: [],
    corruptIds: [],
    unexpectedEntries: [],
    missingIdSet: new Set<string>(),
  };
  for (const kind of ARTIFACT_KINDS) {
    await scanSingleArtifactKindDirectory({
      objectsRoot,
      kind,
      expected: artifactsByKind.get(kind)!,
      findings,
    });
  }
  return findings;
}

async function verifySingleArtifactBlob(params: {
  objectsRoot: string;
  artifact: NativeArtifactMetadata;
  options: VerifyApplicationPayloadOptions;
  maxFileBytes: number;
  findings: ArtifactDirectoryFindings;
}): Promise<void> {
  const { objectsRoot, artifact, options, maxFileBytes, findings } = params;
  if (findings.missingIdSet.has(artifact.artifactId)) return;
  const relPath = `artifacts-v1/objects/${artifact.kind}/${artifact.artifactId}.blob`;
  const blobPath = join(objectsRoot, artifact.kind, `${artifact.artifactId}.blob`);
  try {
    const valid = await verifyPrivateBlobDigest({
      blobPath,
      expectedSizeBytes: artifact.sizeBytes,
      expectedSha256: artifact.sha256,
      digestKey: relPath,
      verifiedDigests: options.verifiedDigests,
      maxFileBytes,
      label: relPath,
      onFileHashed: options.onFileHashed,
    });
    if (!valid) findings.corruptIds.push(artifact.artifactId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      findings.missingIds.push(artifact.artifactId);
    } else {
      findings.corruptIds.push(artifact.artifactId);
    }
  }
}

function assertArtifactLineage(
  artifact: NativeArtifactMetadata,
  projectIds: ReadonlySet<string>,
  sourceArtifacts: ReadonlyMap<string, NativeArtifactMetadata>,
): void {
  if (!projectIds.has(artifact.projectId)) {
    throw new Error(`Artifact backup has a project reference outside the workspace: ${artifact.artifactId}`);
  }
  if (!artifact.sourceArtifactId) return;
  const source = sourceArtifacts.get(artifact.sourceArtifactId);
  if (!source || source.projectId !== artifact.projectId) {
    throw new Error(`Artifact backup has a missing or foreign source lineage: ${artifact.artifactId}`);
  }
}

async function verifyAndNormalizeArtifactStore(params: {
  artifactRoot: string;
  projectIds: ReadonlySet<string>;
  options: VerifyApplicationPayloadOptions;
  maxFileBytes: number;
  modifiedPaths: string[];
}): Promise<{
  artifactsById: Map<string, NativeArtifactMetadata>;
  sourceArtifacts: Map<string, NativeArtifactMetadata>;
}> {
  const { artifactRoot, projectIds, options, maxFileBytes, modifiedPaths } = params;
  const artifactManifestPath = join(artifactRoot, ARTIFACT_MANIFEST);
  const artifactBytes = await readPrivateManifestFile(artifactManifestPath, MAX_VERIFIER_MANIFEST_BYTES, 'artifact manifest');
  verifyPreVerifiedManifestDigest({
    manifestBytes: artifactBytes,
    digestKey: `artifacts-v1/${ARTIFACT_MANIFEST}`,
    verifiedDigests: options.verifiedDigests,
    onFileHashed: options.onFileHashed,
    errorMessage: 'Artifact backup manifest integrity check failed',
  });

  const { artifactRecords, artifactsById, artifactsByKind } = parseAndIndexArtifactManifest(artifactBytes);
  const normalizedArtifactBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, artifacts: artifactRecords }));
  if (Buffer.compare(normalizedArtifactBytes, artifactBytes) !== 0) {
    await replacePrivateFile(artifactManifestPath, normalizedArtifactBytes);
    modifiedPaths.push(`artifacts-v1/${ARTIFACT_MANIFEST}`);
  }

  const objectsRoot = await ensurePrivateDirectory(join(artifactRoot, 'objects'), 'artifact objects directory');
  const findings = await scanArtifactDirectories(objectsRoot, artifactsByKind);
  const sourceArtifacts = artifactsByKind.get('source')!;
  for (const artifact of artifactsById.values()) {
    await verifySingleArtifactBlob({ objectsRoot, artifact, options, maxFileBytes, findings });
    assertArtifactLineage(artifact, projectIds, sourceArtifacts);
  }

  const hasFinding = findings.orphanIds.length > 0 ||
    findings.missingIds.length > 0 ||
    findings.corruptIds.length > 0 ||
    findings.unexpectedEntries.length > 0;
  if (hasFinding) {
    throw new Error(formatArtifactIntegrityError(findings));
  }

  return { artifactsById, sourceArtifacts };
}

async function verifySinglePreVerifiedJobFile(params: {
  nativeJobsRoot: string;
  name: string;
  preVerified: VerifiedFileDigest;
  maxFileBytes: number;
  onFileHashed?: (relativePath: string) => void;
}): Promise<void> {
  const relPath = `native-jobs-v1/${params.name}`;
  let actual: VerifiedFileDigest;
  try {
    actual = await streamHashPrivateFile(join(params.nativeJobsRoot, params.name), params.maxFileBytes, relPath);
  } catch {
    throw new Error(`Native job backup integrity check failed: ${relPath}`);
  }
  params.onFileHashed?.(relPath);
  if (!matchesDigest(actual, params.preVerified)) {
    throw new Error(`Native job backup integrity check failed: ${relPath}`);
  }
}

async function verifyPreVerifiedNativeJobFiles(
  nativeJobsRoot: string,
  beforeNativeJobList: readonly string[],
  options: VerifyApplicationPayloadOptions,
  maxFileBytes: number,
): Promise<void> {
  if (options.verifiedDigests === undefined) return;
  for (const name of beforeNativeJobList) {
    const preVerified = options.verifiedDigests.get(`native-jobs-v1/${name}`);
    if (preVerified === undefined) continue;
    await verifySinglePreVerifiedJobFile({
      nativeJobsRoot,
      name,
      preVerified,
      maxFileBytes,
      onFileHashed: options.onFileHashed,
    });
  }
}

function assertResultArtifactLineage(
  job: NativeJobRecord,
  artifactsById: ReadonlyMap<string, NativeArtifactMetadata>,
): void {
  for (const artifactId of job.resultArtifactIds ?? []) {
    const result = artifactsById.get(artifactId);
    const valid = result !== undefined && result.projectId === job.projectId && result.jobId === job.jobId;
    if (!valid) throw new Error(`Native job result artifact lineage is inconsistent: ${job.jobId}`);
  }
}

function assertJobArtifactReferences(
  job: NativeJobRecord,
  projectIds: ReadonlySet<string>,
  artifactsById: ReadonlyMap<string, NativeArtifactMetadata>,
  sourceArtifacts: ReadonlyMap<string, NativeArtifactMetadata>,
): void {
  if (!projectIds.has(job.projectId)) {
    throw new Error(`Native job backup has a project outside the workspace: ${job.jobId}`);
  }
  const sourceArtifact = sourceArtifacts.get(job.sourceArtifactId);
  const validSource = sourceArtifact !== undefined &&
    sourceArtifact.projectId === job.projectId &&
    sourceArtifact.sha256 === job.sourceSha256;
  if (!validSource) throw new Error(`Native job backup has a missing source artifact: ${job.jobId}`);
  assertResultArtifactLineage(job, artifactsById);
}

const MUTATED_NATIVE_JOB_FILES = new Set(['jobs.journal', 'jobs.snapshot', LEDGER_FILENAME]);

function assertArtifactJobLinksExist(
  artifactsById: ReadonlyMap<string, NativeArtifactMetadata>,
  jobsById: ReadonlyMap<string, NativeJobRecord>,
): void {
  for (const artifact of artifactsById.values()) {
    if (artifact.jobId && !jobsById.has(artifact.jobId)) {
      throw new Error(`Artifact backup refers to a missing native job: ${artifact.artifactId}`);
    }
  }
}

interface NativeJobReconciliationContext {
  projectIds: ReadonlySet<string>;
  artifactsById: ReadonlyMap<string, NativeArtifactMetadata>;
  sourceArtifacts: ReadonlyMap<string, NativeArtifactMetadata>;
}

async function normalizeSingleNativeJob(
  params: NativeJobReconciliationContext & { job: NativeJobRecord; jobStore: NativeJobStore },
): Promise<boolean> {
  const { job, jobStore, projectIds, artifactsById, sourceArtifacts } = params;
  assertJobArtifactReferences(job, projectIds, artifactsById, sourceArtifacts);
  let mutated = false;
  if (job.state === 'queued') {
    await jobStore.transition(job.jobId, 'failed', { failureCode: 'restore_requires_new_operation' });
    mutated = true;
  }
  const normalized = await jobStore.get(job.jobId);
  if (normalized?.state === 'running' || normalized?.state === 'unknown-outcome') {
    throw new Error('Native job backup contains unresolved work after recovery');
  }
  return mutated;
}

async function reconcileJobsAndAssertComplete(
  params: NativeJobReconciliationContext & { jobStore: NativeJobStore },
): Promise<boolean> {
  const { jobStore, projectIds, artifactsById, sourceArtifacts } = params;
  const recoveredJobs = await jobStore.recover();
  let mutated = jobStore.getRecoveryDiagnostics().length > 0 || recoveredJobs.length > 0;
  const jobs = await jobStore.list();
  const jobsById = new Map<string, NativeJobRecord>(jobs.map((job) => [job.jobId, job]));
  assertArtifactJobLinksExist(artifactsById, jobsById);
  for (const job of jobs) {
    if (await normalizeSingleNativeJob({ job, jobStore, projectIds, artifactsById, sourceArtifacts })) {
      mutated = true;
    }
  }
  return mutated;
}

async function normalizeNativeJobStoreWithLedger(
  params: NativeJobReconciliationContext & { nativeJobsRoot: string; ledger: UnifiedSqliteLedger | undefined },
): Promise<boolean> {
  const { nativeJobsRoot, ledger, projectIds, artifactsById, sourceArtifacts } = params;
  let mutated = false;
  try {
    if (ledger) {
      ledger.verifyIntegrity();
      // Approvals are excluded from application backups (`excluded-reauthorize`).
      ledger.clearApprovalsForBackup();
      mutated = true;
    }
    const jobStore = new NativeJobStore(nativeJobsRoot, ledger ? { ledger } : {});
    await jobStore.load();
    if (await reconcileJobsAndAssertComplete({ jobStore, projectIds, artifactsById, sourceArtifacts })) {
      mutated = true;
    }
    if (ledger) ledger.verifyIntegrity();
    return mutated;
  } finally {
    ledger?.checkpointAndClose();
  }
}

function collectNativeJobDeltaPaths(params: {
  afterNames: readonly string[];
  beforeNames: ReadonlySet<string>;
  mutated: boolean;
  modifiedPaths: string[];
  addedPaths: string[];
}): void {
  const { afterNames, beforeNames, mutated, modifiedPaths, addedPaths } = params;
  for (const name of afterNames) {
    const relPath = `native-jobs-v1/${name}`;
    if (!beforeNames.has(name)) {
      addedPaths.push(relPath);
      continue;
    }
    if (mutated && MUTATED_NATIVE_JOB_FILES.has(name)) modifiedPaths.push(relPath);
  }
}

async function verifyAndNormalizeNativeJobStore(
  params: NativeJobReconciliationContext & {
    nativeJobsRoot: string;
    options: VerifyApplicationPayloadOptions;
    maxFileBytes: number;
    modifiedPaths: string[];
    addedPaths: string[];
  },
): Promise<void> {
  const { nativeJobsRoot, projectIds, artifactsById, sourceArtifacts, options, maxFileBytes, modifiedPaths, addedPaths } = params;
  const beforeList = (await readdir(nativeJobsRoot)).sort();
  const beforeNames = new Set(beforeList);
  await verifyPreVerifiedNativeJobFiles(nativeJobsRoot, beforeList, options, maxFileBytes);

  const ledger = beforeNames.has(LEDGER_FILENAME)
    ? new UnifiedSqliteLedger(join(nativeJobsRoot, LEDGER_FILENAME))
    : undefined;
  const mutated = await normalizeNativeJobStoreWithLedger({
    nativeJobsRoot,
    ledger,
    projectIds,
    artifactsById,
    sourceArtifacts,
  });
  collectNativeJobDeltaPaths({
    afterNames: (await readdir(nativeJobsRoot)).sort(),
    beforeNames,
    mutated,
    modifiedPaths,
    addedPaths,
  });
}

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

  const projectStoreResult = await verifyProjectStore(join(payload, 'projects-v1'), {
    verifiedDigests: options.verifiedDigests,
    digestKeyPrefix: 'projects-v1/',
    maxFileBytes,
    onFileHashed: options.onFileHashed,
    dryRunRepositoryLoad: options.dryRunRepositoryLoad,
    maxDryRunBlobBytes: options.maxDryRunBlobBytes,
    onRepositoryDryRun: options.onRepositoryDryRun,
  });

  const { artifactsById, sourceArtifacts } = await verifyAndNormalizeArtifactStore({
    artifactRoot: join(payload, 'artifacts-v1'),
    projectIds: projectStoreResult.projectIds,
    options,
    maxFileBytes,
    modifiedPaths,
  });

  await verifyAndNormalizeNativeJobStore({
    nativeJobsRoot: join(payload, 'native-jobs-v1'),
    projectIds: projectStoreResult.projectIds,
    artifactsById,
    sourceArtifacts,
    options,
    maxFileBytes,
    modifiedPaths,
    addedPaths,
  });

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
