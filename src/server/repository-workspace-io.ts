import path from 'node:path';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open } from 'node:fs/promises';
import {
  isSourceBlobRequired,
  parseAndValidatePersistedWorkspace,
  projectSourceBlobFileName,
} from './project-store-contract.ts';
import {
  STREAM_CHUNK_BYTES,
  requireExistingPrivateDirectory,
  verifyBlobOnDisk,
} from './repository-blob-io.ts';
import { WorkspaceNotInitializedError } from './r06/source-storage.ts';

export const MAX_WORKSPACE_MANIFEST_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_WORKSPACE_STORED_FILES = 256;
export const DEFAULT_MAX_WORKSPACE_STORED_BYTES = 256 * 1024 * 1024;
export const DEFAULT_MAX_BLOB_CACHE_BYTES = 16 * 1024 * 1024;

export interface ResolvedRepositoryLimits {
  maxStoredFiles: number;
  maxStoredBytes: number;
  maxManifestBytes: number;
  maxBlobCacheBytes: number;
}

export function resolveRepositoryLimits(limits: {
  maxStoredFiles?: number;
  maxStoredBytes?: number;
  maxManifestBytes?: number;
  maxBlobCacheBytes?: number;
}): ResolvedRepositoryLimits {
  const maxManifestBytes = limits.maxManifestBytes ?? MAX_WORKSPACE_MANIFEST_BYTES;
  const validManifestLimit =
    Number.isSafeInteger(maxManifestBytes) && maxManifestBytes > 0 && maxManifestBytes <= MAX_WORKSPACE_MANIFEST_BYTES;
  if (!validManifestLimit) {
    throw new Error(
      `Invalid maxManifestBytes limit: must be a positive integer <= ${MAX_WORKSPACE_MANIFEST_BYTES}`,
    );
  }
  const configuredBlobCacheBytes = limits.maxBlobCacheBytes ?? DEFAULT_MAX_BLOB_CACHE_BYTES;
  if (!Number.isFinite(configuredBlobCacheBytes) || configuredBlobCacheBytes < 0) {
    throw new Error('Invalid maxBlobCacheBytes limit: must be a non-negative finite number');
  }
  return {
    maxStoredFiles: limits.maxStoredFiles ?? DEFAULT_MAX_WORKSPACE_STORED_FILES,
    maxStoredBytes: limits.maxStoredBytes ?? DEFAULT_MAX_WORKSPACE_STORED_BYTES,
    maxManifestBytes,
    maxBlobCacheBytes: Math.floor(configuredBlobCacheBytes),
  };
}

async function ensurePrivateDirectoryWritable(directoryPath: string, label: string): Promise<void> {
  await mkdir(directoryPath, { recursive: true, mode: 0o700 });
  const stat = await lstat(directoryPath);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Unsafe ${label}`);
  }
  if ((stat.mode & 0o077) !== 0) {
    await chmod(directoryPath, 0o700);
  }
}

export async function prepareWorkspaceDirectories(
  dataRoot: string,
  blobsDir: string,
  readOnly: boolean,
): Promise<void> {
  const notInit = (message: string) => new WorkspaceNotInitializedError(message);
  if (readOnly) {
    await requireExistingPrivateDirectory({
      directory: dataRoot,
      label: 'project persistence root',
      createNotInitializedError: notInit,
    });
    await requireExistingPrivateDirectory({
      directory: blobsDir,
      label: 'project source storage directory',
      createNotInitializedError: notInit,
    });
    return;
  }
  await ensurePrivateDirectoryWritable(dataRoot, 'project persistence root');
  await ensurePrivateDirectoryWritable(blobsDir, 'project source storage directory');
}

async function readManifestFileText(
  manifestPath: string,
  maxManifestBytes: number,
  onManifestStatFound: () => void,
): Promise<string> {
  const manifestStat = await lstat(manifestPath);
  onManifestStatFound();
  const safeFile = manifestStat.isFile() && !manifestStat.isSymbolicLink();
  const safeMeta = manifestStat.nlink === 1 && (manifestStat.mode & 0o077) === 0;
  if (!safeFile || !safeMeta) {
    throw new Error('Unsafe persisted project manifest');
  }
  if (manifestStat.size > maxManifestBytes) {
    throw new Error('Persisted project manifest exceeds the supported size limit');
  }
  const manifestHandle = await open(manifestPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    return await manifestHandle.readFile('utf8');
  } finally {
    await manifestHandle.close();
  }
}

export interface LoadedPersistedWorkspace {
  validated: ReturnType<typeof parseAndValidatePersistedWorkspace>;
  activeFileIds: Set<string>;
  activeBlobBytes: number;
}

export async function loadAndVerifyPersistedWorkspace(
  manifestPath: string,
  blobsDir: string,
  maxManifestBytes: number,
  onManifestStatFound: () => void,
): Promise<LoadedPersistedWorkspace> {
  const manifestBytes = await readManifestFileText(manifestPath, maxManifestBytes, onManifestStatFound);
  const validated = parseAndValidatePersistedWorkspace(manifestBytes);
  const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  const activeFileIds = new Set<string>();
  let activeBlobBytes = 0;
  for (const file of validated.workspace.files) {
    if (!isSourceBlobRequired(file.status)) continue;
    const blobPath = path.join(blobsDir, projectSourceBlobFileName(file.fileId));
    await verifyBlobOnDisk(blobPath, file, chunk);
    activeFileIds.add(file.fileId);
    activeBlobBytes += file.sizeBytes;
  }
  return { validated, activeFileIds, activeBlobBytes };
}

export function isMissingManifestError(error: unknown, manifestExists: boolean): boolean {
  if (manifestExists) return false;
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

export function createMissingManifestError(): WorkspaceNotInitializedError {
  return new WorkspaceNotInitializedError(
    'WORKSPACE_NOT_INITIALIZED: FolioWeave workspace is not initialized (workspace-v1.json manifest is missing); start the application once before launching MCP.',
  );
}
