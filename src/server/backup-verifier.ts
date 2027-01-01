import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { chmod, lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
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
import { verifyAndNormalizeArtifactStore } from './r03/artifact-backup-verifier.ts';
import {
  exists,
  ownedByCurrentUser,
  readPrivateFile,
  requirePrivateDirectory,
} from './r03/backup-fs.ts';
import { PRODUCTION_RECOVERY, type ProductionRecovery } from './r03/backup-contracts.ts';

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
const APP_STORE_ROOTS = ['projects-v1', 'artifacts-v1', 'native-jobs-v1'] as const;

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
  productionRecovery?: ProductionRecovery;
  modifiedPaths: string[];
  addedPaths: string[];
  projectStoreVerification?: {
    verifiedBlobTotalBytes: number;
    repositoryDryRun: RepositoryDryRunResult;
  };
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

async function normalizeSingleNativeJob(params: {
  job: NativeJobRecord;
  jobStore: NativeJobStore;
  projectIds: ReadonlySet<string>;
  artifactsById: ReadonlyMap<string, NativeArtifactMetadata>;
  sourceArtifacts: ReadonlyMap<string, NativeArtifactMetadata>;
}): Promise<boolean> {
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

async function reconcileJobsAndAssertComplete(params: {
  jobStore: NativeJobStore;
  projectIds: ReadonlySet<string>;
  artifactsById: ReadonlyMap<string, NativeArtifactMetadata>;
  sourceArtifacts: ReadonlyMap<string, NativeArtifactMetadata>;
}): Promise<boolean> {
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
    const isMutatedStoreFile = name === 'jobs.journal' || name === 'jobs.snapshot';
    if (mutated && isMutatedStoreFile) modifiedPaths.push(relPath);
  }
}

async function verifyAndNormalizeNativeJobStore(params: {
  nativeJobsRoot: string;
  projectIds: ReadonlySet<string>;
  artifactsById: ReadonlyMap<string, NativeArtifactMetadata>;
  sourceArtifacts: ReadonlyMap<string, NativeArtifactMetadata>;
  options: VerifyApplicationPayloadOptions;
  maxFileBytes: number;
  modifiedPaths: string[];
  addedPaths: string[];
}): Promise<void> {
  const { nativeJobsRoot, projectIds, artifactsById, sourceArtifacts, options, maxFileBytes, modifiedPaths, addedPaths } = params;
  const beforeList = (await readdir(nativeJobsRoot)).sort();
  const beforeNames = new Set(beforeList);
  await verifyPreVerifiedNativeJobFiles(nativeJobsRoot, beforeList, options, maxFileBytes);

  const jobStore = new NativeJobStore(nativeJobsRoot);
  await jobStore.load();
  const mutated = await reconcileJobsAndAssertComplete({ jobStore, projectIds, artifactsById, sourceArtifacts });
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
    maxManifestBytes: MAX_VERIFIER_MANIFEST_BYTES,
    maxFileBytes,
    modifiedPaths,
    verifyBlobDigest: verifyPrivateBlobDigest,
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

  const productionRecovery = await exists(join(payload, PRODUCTION_RECOVERY))
    ? await (await import('./r03/production-history.ts')).verifyProductionHistory(payload, options.verifiedDigests, artifactsById)
    : undefined;
  return {
    ...(productionRecovery && { productionRecovery }),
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
