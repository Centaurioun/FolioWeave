import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, unlinkSync, writeSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { homedir, hostname as osHostname } from 'node:os';
import { chmod, lstat, mkdir, open, readdir, realpath, rename, rm, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  resolveBackupPipelineConfig,
  runBackupStreamPipeline,
  streamCopyAndHashPrivateFileWithIdentity,
  type BackupStreamPipelineOptions,
} from './backup-stream-pipeline.ts';
import {
  streamCopyAndHashPrivateFileWithIdentity as verifierStreamCopyAndHashPrivateFileWithIdentity,
  streamHashPrivateFileWithIdentity,
  verifyAndNormalizeApplicationPayload,
  verifyProjectStore,
  type BackupPayloadFileEntry,
  type VerifiedFileDigest,
} from './backup-verifier.ts';

const BACKUP_MANIFEST = 'backup-manifest-v1.json';
const WORKSPACE = 'workspace-v1.json';
const SOURCES = 'source-bytes';
const SOURCE_ID = /^file-[a-f0-9]{8}$/;
const HASH = /^[a-f0-9]{64}$/;
const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;
const DEFAULT_MAX_FILES = 20_000;
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const MAX_LEASE_LOCK_BYTES = 4096;
const APPLICATION_MANIFEST = 'application-backup-manifest-v1.json';
const APPLICATION_FORMAT = 'folioweave-application-backup-v1';
const APPLICATION_RESTORE_STATE = 'application-restore-state-v1.json';
const APP_STORE_ROOTS = ['projects-v1', 'artifacts-v1', 'native-jobs-v1'] as const;
export const APP_DISPOSITIONS = [
  { id: 'projects', disposition: 'included-and-validated' },
  { id: 'artifacts', disposition: 'included-and-validated' },
  { id: 'native-jobs', disposition: 'included-recovered-no-replay' },
  { id: 'native-job-writer-lock', disposition: 'refuse-if-present' },
  { id: 'approvals', disposition: 'excluded-reauthorize' },
  { id: 'native-discovery', disposition: 'excluded-recreate-empty' },
  { id: 'native-materializations', disposition: 'excluded-regenerable-copies' },
  { id: 'native-worker-locks', disposition: 'excluded-ephemeral' },
  { id: 'external-configured-stores', disposition: 'excluded-not-under-data-root' },
  { id: 'other-data-root-entries', disposition: 'excluded-unclassified' },
] as const;

export const LOCAL_DATA_LEASE_BOUNDARY = {
  isolationModel: 'single-user-local-os-account',
  filesystemRequirement: 'local-posix-o-excl-non-network',
  networkFilesystemsSupported: false,
  autoBreakStaleLocks: false,
  encryptionAtRest: 'os-volume-and-destination-required',
} as const;

const BackupFileSchema = z.object({ path: z.string().min(1).max(160), sha256: z.string().regex(HASH), sizeBytes: z.number().int().nonnegative().max(DEFAULT_MAX_BYTES) }).strict();
export const BackupManifestSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal('folioweave-local-backup-v1'),
  backupId: z.string().uuid(),
  createdAt: z.string().datetime(),
  fileCount: z.number().int().positive().max(DEFAULT_MAX_FILES),
  totalBytes: z.number().int().nonnegative().max(DEFAULT_MAX_BYTES),
  files: z.array(BackupFileSchema).min(1).max(DEFAULT_MAX_FILES),
}).strict();
export const ApplicationManifestSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal(APPLICATION_FORMAT),
  backupId: z.string().uuid(),
  createdAt: z.string().datetime(),
  fileCount: z.number().int().positive().max(DEFAULT_MAX_FILES),
  totalBytes: z.number().int().nonnegative().max(DEFAULT_MAX_BYTES),
  stores: z.array(z.object({ id: z.string().min(1).max(64), disposition: z.string().min(1).max(64) }).strict()).length(APP_DISPOSITIONS.length),
  files: z.array(BackupFileSchema).min(1).max(DEFAULT_MAX_FILES),
}).strict();

export type RestoreFaultPoint =
  | 'before-acquire-lease'
  | 'after-acquire-lease-before-stage'
  | 'before-publish-chmod'
  | 'before-publish-staged-sync'
  | 'before-publish-rename'
  | 'after-publish-rename-before-parent-sync';

export interface LocalBackupOptions {
  maxBytes?: number;
  maxFiles?: number;
  now?: () => Date;
  concurrency?: number;
  maxInFlightBytes?: number;
  chunkBytes?: number;
  onWorkerStart?: (activeWorkers: number) => void;
  onBudgetChange?: (inFlightBytes: number, activeWorkers: number) => void;
  onFileHashed?: (event: { path: string; phase: 'transfer' | 'verify' | 'delta-rehash' }) => void;
  /** Deterministic fault points used by focused recovery/atomicity tests. */
  fault?: (point: RestoreFaultPoint) => void | Promise<void>;
}

export interface LocalBackupResult {
  backupId: string;
  fileCount: number;
  totalBytes: number;
  manifestPath: string;
}

export interface LocalDataLease {
  readonly lockPath: string;
  release(): Promise<void>;
  releaseSync(): void;
}

export interface LocalDataLeaseDiagnostics {
  readonly code: 'EEXIST';
  readonly lockPath: string;
  readonly pid: number | null;
  readonly hostname: string | null;
  readonly acquiredAt: string | null;
  readonly status: 'parsed-json' | 'legacy-pid' | 'malformed-or-unrecognized' | 'symlink-or-nonregular' | 'unreadable';
}

export class LocalDataLeaseConflictError extends Error {
  readonly code = 'EEXIST' as const;
  readonly diagnostics: LocalDataLeaseDiagnostics;

  constructor(diagnostics: LocalDataLeaseDiagnostics) {
    super(
      `FolioWeave data root is active or has a stale lease at ${diagnostics.lockPath} ` +
      `(pid=${diagnostics.pid ?? 'unknown'}, hostname=${diagnostics.hostname ?? 'unknown'}, ` +
      `acquiredAt=${diagnostics.acquiredAt ?? 'unknown'}, status=${diagnostics.status}); ` +
      'stop all writers and inspect the lease before retrying',
    );
    this.name = 'LocalDataLeaseConflictError';
    this.diagnostics = diagnostics;
  }
}

export class RestorePostPublishSyncError extends Error {
  readonly published = true as const;
  readonly target: string;
  readonly parent: string;

  constructor(target: string, parent: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      `Restore published at ${target}, but syncing parent directory ${parent} failed (${detail}); ` +
      'the restored destination is already in place and was not rolled back',
      { cause },
    );
    this.name = 'RestorePostPublishSyncError';
    this.target = target;
    this.parent = parent;
  }
}

/**
 * Read-only, symlink-safe inspection of an existing lease lock file.
 * Never modifies, breaks, unlinks, or steals the lock.
 */
export function inspectLocalDataLeaseLockFile(lockPath: string): LocalDataLeaseDiagnostics {
  const base = {
    code: 'EEXIST' as const,
    lockPath,
    pid: null,
    hostname: null,
    acquiredAt: null,
  };
  let fd: number | undefined;
  try {
    const stat = lstatSync(lockPath);
    if (!stat.isFile() || stat.isSymbolicLink() || !ownedByCurrentUser(stat.uid) || stat.size > MAX_LEASE_LOCK_BYTES) {
      return { ...base, status: 'symlink-or-nonregular' };
    }
    fd = openSync(lockPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const openedStat = fstatSync(fd);
    if (!openedStat.isFile() || openedStat.dev !== stat.dev || openedStat.ino !== stat.ino || openedStat.size > MAX_LEASE_LOCK_BYTES) {
      return { ...base, status: 'symlink-or-nonregular' };
    }
    const buf = Buffer.allocUnsafe(MAX_LEASE_LOCK_BYTES);
    const bytesRead = readSync(fd, buf, 0, MAX_LEASE_LOCK_BYTES, 0);
    const raw = buf.subarray(0, bytesRead).toString('utf8').trim();
    if (!raw) return { ...base, status: 'malformed-or-unrecognized' };

    if (/^\d{1,10}$/.test(raw)) {
      const pid = Number(raw);
      return Number.isSafeInteger(pid) && pid > 0
        ? { ...base, pid, status: 'legacy-pid' }
        : { ...base, status: 'malformed-or-unrecognized' };
    }

    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const pid = typeof parsed.pid === 'number' && Number.isSafeInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
        const host = typeof parsed.hostname === 'string' && parsed.hostname.length > 0 && parsed.hostname.length <= 255
          ? parsed.hostname
          : null;
        const acquiredAt = typeof parsed.acquiredAt === 'string' && !Number.isNaN(Date.parse(parsed.acquiredAt))
          ? parsed.acquiredAt
          : null;
        if (pid !== null || host !== null || acquiredAt !== null) {
          return { ...base, pid, hostname: host, acquiredAt, status: 'parsed-json' };
        }
      }
    } catch {
      // Fall through to malformed-or-unrecognized.
    }
    return { ...base, status: 'malformed-or-unrecognized' };
  } catch {
    return { ...base, status: 'unreadable' };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore close errors during read-only inspection */ }
    }
  }
}

/**
 * Cross-process cold-snapshot lease shared by the server entrypoint and backup/restore
 * CLI.
 *
 * Security & consistency boundary (`FW-06-005`, `FW-05-008`):
 * - Single-user local workstation model: `0700`/`0600` owner-only permissions do not
 *   isolate same-OS-account processes, privileged users, or filesystem snapshots.
 * - Local POSIX filesystem coordination only: relies on atomic `O_CREAT | O_EXCL | O_NOFOLLOW`.
 *   Network filesystems (NFS/SMB) or external writers ignoring this lease are unsupported.
 * - Existing locks are never broken or reclaimed automatically: on `EEXIST`, inspect the
 *   structured PID/hostname/timestamp/lockPath diagnostics before removing a stale lock.
 */
export async function acquireLocalDataLease(dataRoot: string, options: { createRoot?: boolean; adjustRootPermissions?: boolean } = {}): Promise<LocalDataLease> {
  const root = requireAbsolute(dataRoot, 'data root');
  if (!basename(root)) throw new Error('Data root must not be the filesystem root');
  let parent: string;
  try { parent = await realpath(dirname(root)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !options.createRoot) throw error;
    await mkdir(dirname(root), { recursive: true, mode: 0o700 });
    parent = await realpath(dirname(root));
  }
  const canonicalRoot = join(parent, basename(root));
  let rootStat: Stats | undefined;
  try { rootStat = await lstat(canonicalRoot); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (!rootStat && options.createRoot) {
    await mkdir(canonicalRoot, { recursive: false, mode: 0o700 });
    rootStat = await lstat(canonicalRoot);
  }
  if (rootStat && (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !ownedByCurrentUser(rootStat.uid))) {
    throw new Error('Data root lease requires an owned, non-symlink directory');
  }
  if (options.adjustRootPermissions !== false && rootStat && (rootStat.mode & 0o077) !== 0) await chmod(canonicalRoot, 0o700);
  const lockPath = join(parent, `.${basename(canonicalRoot)}.folioweave-active.lock`);
  let fd: number;
  try { fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new LocalDataLeaseConflictError(inspectLocalDataLeaseLockFile(lockPath));
    }
    throw error;
  }
  const identity = fstatSync(fd);
  try {
    const leaseMetadata = JSON.stringify({
      schemaVersion: 1,
      pid: process.pid,
      hostname: osHostname() || 'unknown',
      acquiredAt: new Date().toISOString(),
      lockPath,
    });
    writeSync(fd, `${leaseMetadata}\n`);
    fsyncSync(fd);
    await chmod(lockPath, 0o600);
  } catch (error) {
    closeSync(fd);
    await unlink(lockPath).catch(() => undefined);
    throw error;
  }
  let released = false;
  const releaseSync = (): void => {
    if (released) return;
    released = true;
    try {
      const current = lstatSync(lockPath);
      if (current.isFile() && !current.isSymbolicLink() && current.dev === identity.dev && current.ino === identity.ino) unlinkSync(lockPath);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    finally { closeSync(fd); }
  };
  return { lockPath, release: async () => releaseSync(), releaseSync };
}

/**
 * Creates a copy-only, directory-based backup of one validated project workspace.
 * It refuses an existing destination and publishes its manifest last, so an interrupted
 * backup has no valid completion marker and cannot be restored as complete.
 *
 * Concurrent-writer threat model & pre-publication boundary:
 * - Cooperative FolioWeave processes coordinate on the source root via `acquireLocalDataLease`
 *   (local POSIX `O_CREAT | O_EXCL | O_NOFOLLOW`; network filesystems and uncooperative writers
 *   are unsupported).
 * - Before publishing `backup-manifest-v1.json`, a final callback-free pass verifies the
 *   on-disk file set, `(dev, ino)` identity, and exact persisted-byte SHA-256 digest of every
 *   manifest entry in O(1) memory, failing closed on any pre-publication mutation or replacement.
 * - This does not claim immunity to arbitrary hostile same-OS-account mutation after publication
 *   (which is checked at restore time) or sub-atomic kernel TOCTOU during the manifest write itself.
 * - Mid-flight cooperative cancellation (`AbortSignal`) is unsupported; thrown errors fail closed
 *   without creating a completion manifest.
 */
async function createLocalBackupUnlocked(sourceRoot: string, destination: string, options: LocalBackupOptions = {}): Promise<LocalBackupResult> {
  const maxBytes = checkedLimit(options.maxBytes ?? DEFAULT_MAX_BYTES, DEFAULT_MAX_BYTES, 'maxBytes');
  const maxFiles = checkedLimit(options.maxFiles ?? DEFAULT_MAX_FILES, DEFAULT_MAX_FILES, 'maxFiles');
  const pipeline = resolveBackupPipelineConfig(extractPipelineOptions(options));
  const source = await requirePrivateDirectory(sourceRoot, 'source workspace');
  const targetInput = requireAbsolute(destination, 'backup destination');
  const targetParent = await requireDirectory(dirname(targetInput), 'backup parent');
  const target = join(targetParent, basename(targetInput));
  if (isWithin(source, target) || isWithin(target, source)) throw new Error('Backup destination must be outside the source workspace');
  if (await exists(target)) throw new Error('Backup destination already exists');

  let workspaceBytes: Buffer;
  try { workspaceBytes = await readPrivateFile(join(source, WORKSPACE), MAX_MANIFEST_BYTES, 'workspace manifest'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('Workspace manifest is missing; refusing to create a backup from an uninitialized store');
    throw error;
  }
  const workspace = parseWorkspace(workspaceBytes);
  const filesById = new Map<string, { fileId: string; sizeBytes: number; sha256: string }>();
  let expectedTotalBytes = workspaceBytes.length;
  for (const file of workspace.files) {
    if (!SOURCE_ID.test(file.fileId) || filesById.has(file.fileId)) throw new Error('Workspace contains an invalid or duplicate source identity');
    filesById.set(file.fileId, file);
    expectedTotalBytes += file.sizeBytes;
  }
  const sourceDir = join(source, SOURCES);
  await requirePrivateDirectory(sourceDir, 'source bytes directory');
  const entries = await readdir(sourceDir);
  if (entries.length !== filesById.size || entries.some(name => !SOURCE_ID.test(name.slice(0, -5)) || !name.endsWith('.blob') || !filesById.has(name.slice(0, -5)))) {
    throw new Error('Source bytes directory is incomplete or contains untracked entries');
  }
  const expectedFileCount = filesById.size + 1;
  if (expectedFileCount > maxFiles || expectedTotalBytes > maxBytes) throw new Error('Backup exceeds configured file or byte limit');
  const blobTasks = [...filesById.keys()].sort(comparePaths).map((id) => ({
    id,
    sourcePath: join(sourceDir, `${id}.blob`),
    relativePath: `${SOURCES}/${id}.blob`,
    metadata: filesById.get(id)!,
  }));

  // mkdir is the exclusive reservation; partial backups remain clearly incomplete rather
  // than being silently overwritten or removed after an interrupted write.
  await mkdir(target, { mode: 0o700 });
  await chmod(target, 0o700);
  try {
    const canonicalTarget = await realpath(target);
    if (isWithin(source, canonicalTarget)) throw new Error('Unsafe backup destination');
    await mkdir(join(target, SOURCES), { mode: 0o700 });
    const verifiedDigests = new Map<string, VerifiedFileDigest>();
    const expectedIdentities = new Map<string, { dev: number; ino: number }>();

    const workspaceDigest = await verifierStreamCopyAndHashPrivateFileWithIdentity(join(source, WORKSPACE), join(target, WORKSPACE), Math.min(maxBytes, MAX_MANIFEST_BYTES), WORKSPACE);
    options.onFileHashed?.({ path: WORKSPACE, phase: 'transfer' });
    if (workspaceDigest.sizeBytes > maxBytes) throw new Error('Backup exceeds configured file or byte limit');
    verifiedDigests.set(WORKSPACE, { sizeBytes: workspaceDigest.sizeBytes, sha256: workspaceDigest.sha256 });
    expectedIdentities.set(WORKSPACE, { dev: workspaceDigest.dev, ino: workspaceDigest.ino });

    const { results: copiedBlobs } = await runBackupStreamPipeline(blobTasks, pipeline, async (task, context) => {
      const destinationPath = join(target, SOURCES, `${task.id}.blob`);
      const copied = await streamCopyAndHashPrivateFileWithIdentity(task.sourcePath, destinationPath, maxBytes, `source ${task.id}`, context);
      options.onFileHashed?.({ path: task.relativePath, phase: 'transfer' });
      if (copied.sizeBytes !== task.metadata.sizeBytes || copied.sha256 !== task.metadata.sha256) {
        throw new Error(`Source integrity check failed: ${task.id}`);
      }
      return { path: task.relativePath, sizeBytes: copied.sizeBytes, sha256: copied.sha256, dev: copied.dev, ino: copied.ino };
    });

    const files: BackupPayloadFileEntry[] = [
      { path: WORKSPACE, sizeBytes: workspaceDigest.sizeBytes, sha256: workspaceDigest.sha256 },
    ];
    let totalBytes = workspaceDigest.sizeBytes;
    for (const item of copiedBlobs) {
      totalBytes += item.sizeBytes;
      files.push({ path: item.path, sizeBytes: item.sizeBytes, sha256: item.sha256 });
      verifiedDigests.set(item.path, { sizeBytes: item.sizeBytes, sha256: item.sha256 });
      expectedIdentities.set(item.path, { dev: item.dev, ino: item.ino });
    }
    files.sort((a, b) => comparePaths(a.path, b.path));
    if (files.length > maxFiles || totalBytes > maxBytes) throw new Error('Backup exceeds configured file or byte limit');

    // The standalone verifier validates manifest schema, source identities, lineage and
    // persisted digests in O(1) memory without instantiating ProjectRepository.
    await verifyProjectStore(target, {
      verifiedDigests,
      maxFileBytes: maxBytes,
      onFileHashed: options.onFileHashed ? (relPath) => options.onFileHashed!({ path: relPath, phase: 'verify' }) : undefined,
    });

    await syncDirectory(join(target, SOURCES));
    await syncDirectory(target);
    await verifyPersistedLocalPayloadForPublication(target, files, expectedIdentities, totalBytes, maxBytes);
    const manifest = BackupManifestSchema.parse({
      schemaVersion: 1,
      format: 'folioweave-local-backup-v1',
      backupId: randomUUID(),
      createdAt: (options.now ?? (() => new Date()))().toISOString(),
      fileCount: files.length,
      totalBytes,
      files,
    });
    const manifestBytes = Buffer.from(JSON.stringify(manifest));
    if (manifestBytes.length > MAX_MANIFEST_BYTES) throw new Error('Backup manifest exceeds the supported size limit');
    await writePrivateFile(join(target, BACKUP_MANIFEST), manifestBytes);
    await syncDirectory(target);
    return { backupId: manifest.backupId, fileCount: manifest.fileCount, totalBytes, manifestPath: join(target, BACKUP_MANIFEST) };
  } catch (error) {
    // Keep incomplete evidence for operator inspection; never remove or rotate backups.
    throw error;
  }
}

export async function createLocalBackup(sourceRoot: string, destination: string, options: LocalBackupOptions = {}): Promise<LocalBackupResult> {
  const source = requireAbsolute(sourceRoot, 'source workspace');
  const lease = await acquireLocalDataLease(dirname(source), { adjustRootPermissions: false });
  try { return await createLocalBackupUnlocked(sourceRoot, destination, options); }
  finally { await lease.release(); }
}

/** Restores to a new location only. It verifies every backup digest, then asks the normal
 * repository loader to validate workspace-to-source lineage before atomic publication. */
async function restoreLocalBackupUnlocked(backupRoot: string, destination: string, options: LocalBackupOptions = {}): Promise<LocalBackupResult> {
  const maxBytes = checkedLimit(options.maxBytes ?? DEFAULT_MAX_BYTES, DEFAULT_MAX_BYTES, 'maxBytes');
  const maxFiles = checkedLimit(options.maxFiles ?? DEFAULT_MAX_FILES, DEFAULT_MAX_FILES, 'maxFiles');
  const pipeline = resolveBackupPipelineConfig(extractPipelineOptions(options));
  const backup = await requirePrivateDirectory(backupRoot, 'backup root');
  const targetInput = requireAbsolute(destination, 'restore destination');
  const parent = await requireDirectory(dirname(targetInput), 'restore parent');
  const target = join(parent, basename(targetInput));
  if (isWithin(backup, target) || isWithin(target, backup)) throw new Error('Restore destination must be outside the backup');
  if (await exists(target)) throw new Error('Restore destination must not already exist');

  const manifestBytes = await readPrivateFile(join(backup, BACKUP_MANIFEST), MAX_MANIFEST_BYTES, 'backup manifest');
  let manifest: z.infer<typeof BackupManifestSchema>;
  try { manifest = BackupManifestSchema.parse(JSON.parse(manifestBytes.toString('utf8'))); }
  catch { throw new Error('Backup manifest is invalid or incomplete'); }
  if (manifest.fileCount !== manifest.files.length || manifest.totalBytes > maxBytes || manifest.fileCount > maxFiles) throw new Error('Backup exceeds configured limits or is incomplete');
  const rootEntries = (await readdir(backup)).sort();
  if (rootEntries.join('\0') !== [BACKUP_MANIFEST, SOURCES, WORKSPACE].sort().join('\0')) throw new Error('Backup root is incomplete or contains unexpected files');
  const seen = new Set<string>();
  let measuredBytes = 0;
  for (const file of manifest.files) {
    validateBackupPath(file.path);
    if (seen.has(file.path)) throw new Error('Backup manifest contains duplicate paths');
    seen.add(file.path);
    measuredBytes += file.sizeBytes;
  }
  if (!seen.has(WORKSPACE) || manifest.totalBytes !== measuredBytes || measuredBytes > maxBytes) throw new Error('Backup manifest is incomplete or has inconsistent size metadata');
  const workspaceEntry = manifest.files.find(file => file.path === WORKSPACE);
  const workspaceBytes = await readPrivateFile(join(backup, WORKSPACE), MAX_MANIFEST_BYTES, 'backup workspace manifest');
  if (workspaceEntry?.sizeBytes !== workspaceBytes.length || workspaceEntry.sha256 !== digest(workspaceBytes)) throw new Error('Backup workspace manifest integrity check failed');
  const workspace = parseWorkspace(workspaceBytes);
  const expectedSourcePaths = new Set(workspace.files.map(file => `${SOURCES}/${file.fileId}.blob`));
  const manifestSourcePaths = new Set(manifest.files.filter(file => file.path.startsWith(`${SOURCES}/`)).map(file => file.path));
  if (expectedSourcePaths.size !== manifestSourcePaths.size || [...expectedSourcePaths].some(name => !manifestSourcePaths.has(name)) || manifest.files.length !== expectedSourcePaths.size + 1) {
    throw new Error('Backup is incomplete or contains unexpected files');
  }
  const backupSourceDir = join(backup, SOURCES);
  await requirePrivateDirectory(backupSourceDir, 'backup source directory');
  const directoryEntries = await readdir(backupSourceDir);
  if (directoryEntries.length !== expectedSourcePaths.size || directoryEntries.some(name => !expectedSourcePaths.has(`${SOURCES}/${name}`))) throw new Error('Backup source directory is incomplete or contains unexpected files');

  const staged = join(parent, `.${target.split(sep).at(-1)}.restore-${randomUUID()}`);
  let stagedCreated = false;
  try {
    await mkdir(staged, { mode: 0o700 });
    stagedCreated = true;
    await mkdir(join(staged, SOURCES), { mode: 0o700 });
    const { results: copiedFiles } = await runBackupStreamPipeline(manifest.files, pipeline, async (item, context) => {
      const sourcePath = item.path === WORKSPACE ? join(backup, WORKSPACE) : join(backup, SOURCES, item.path.slice(SOURCES.length + 1));
      const destinationPath = item.path === WORKSPACE ? join(staged, WORKSPACE) : join(staged, SOURCES, item.path.slice(SOURCES.length + 1));
      const copied = await streamCopyAndHashPrivateFileWithIdentity(sourcePath, destinationPath, maxBytes, `backup payload ${item.path}`, context);
      options.onFileHashed?.({ path: item.path, phase: 'transfer' });
      if (copied.sizeBytes !== item.sizeBytes || copied.sha256 !== item.sha256) {
        throw new Error(`Backup payload integrity check failed: ${item.path}`);
      }
      return { path: item.path, sizeBytes: copied.sizeBytes, sha256: copied.sha256 };
    });
    const verifiedDigests = new Map<string, VerifiedFileDigest>(
      copiedFiles.map((entry) => [entry.path, { sizeBytes: entry.sizeBytes, sha256: entry.sha256 }]),
    );
    await syncDirectory(join(staged, SOURCES));
    await syncDirectory(staged);
    await verifyProjectStore(staged, {
      verifiedDigests,
      maxFileBytes: maxBytes,
      onFileHashed: options.onFileHashed ? (relPath) => options.onFileHashed!({ path: relPath, phase: 'verify' }) : undefined,
    });
    await publishStagedRestore(parent, staged, target, options);
    return { backupId: manifest.backupId, fileCount: manifest.fileCount, totalBytes: manifest.totalBytes, manifestPath: join(backup, BACKUP_MANIFEST) };
  } catch (error) {
    if (stagedCreated && !(error instanceof RestorePostPublishSyncError)) {
      await rm(staged, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  }
}

export async function restoreLocalBackup(backupRoot: string, destination: string, options: LocalBackupOptions = {}): Promise<LocalBackupResult> {
  const target = requireAbsolute(destination, 'restore destination');
  // A legacy workspace may be restored beneath an arbitrary user-selected parent.
  // projects-v1 under the configured application root shares the server's lease;
  // neither path selection ever tightens caller-owned directory permissions.
  const configuredDataRoot = resolve(process.env.FOLIOWEAVE_DATA_DIR || join(homedir(), '.local', 'share', 'folioweave'));
  const isConfiguredProjectsStore = basename(target) === 'projects-v1' && dirname(target) === configuredDataRoot;
  const leaseRoot = isConfiguredProjectsStore ? configuredDataRoot : dirname(target);
  await options.fault?.('before-acquire-lease');
  const lease = await acquireLocalDataLease(leaseRoot, { adjustRootPermissions: false });
  try { return await restoreLocalBackupUnlocked(backupRoot, destination, options); }
  finally { await lease.release(); }
}

/**
 * Creates a cold, application-wide snapshot of the three authoritative data stores.
 *
 * Concurrent-writer threat model & pre-publication boundary:
 * - Single-user local POSIX workstation model coordinated on `dataRoot` via
 *   `acquireLocalDataLease` (`LOCAL_DATA_LEASE_BOUNDARY`); network filesystems and external
 *   writers ignoring the lease are unsupported.
 * - After transfer, verification/normalization, delta re-hashing of modified/added files, and
 *   directory fsyncs complete (with no further user callbacks interleaved), a final
 *   pre-publication pass verifies exact path-set parity, file safety (`lstat`/`O_NOFOLLOW`/
 *   `nlink === 1`), `(dev, ino)` identity, and persisted-byte SHA-256 equality for every
 *   manifest entry before writing `application-backup-manifest-v1.json`.
 * - Does not claim immunity to arbitrary hostile same-OS-account mutation after publication
 *   (detected at restore time) or sub-atomic kernel TOCTOU during the manifest write syscall.
 * - Mid-flight cooperative cancellation (`AbortSignal`) is unsupported; failures leave no
 *   completion manifest on disk.
 */
export async function createApplicationBackup(dataRoot: string, destination: string, options: LocalBackupOptions = {}): Promise<LocalBackupResult> {
  const maxBytes = checkedLimit(options.maxBytes ?? DEFAULT_MAX_BYTES, DEFAULT_MAX_BYTES, 'maxBytes');
  const maxFiles = checkedLimit(options.maxFiles ?? DEFAULT_MAX_FILES, DEFAULT_MAX_FILES, 'maxFiles');
  const pipeline = resolveBackupPipelineConfig(extractPipelineOptions(options));
  const source = await requirePrivateDirectory(dataRoot, 'application data root');
  const targetInput = requireAbsolute(destination, 'application backup destination');
  const targetParent = await requireDirectory(dirname(targetInput), 'backup parent');
  const target = join(targetParent, basename(targetInput));
  if (isWithin(source, target) || isWithin(target, source)) throw new Error('Application backup destination must be outside the data root');
  if (await exists(target)) throw new Error('Application backup destination already exists');
  const lease = await acquireLocalDataLease(source);
  try {
    await mkdir(target, { mode: 0o700 });
    await chmod(target, 0o700);
    const payload = join(target, 'payload');
    await mkdir(payload, { mode: 0o700 });
    // Pass 1: metadata-only tree enumeration with incremental fileCount and totalBytes accounting.
    const sourceMeta = await enumerateApplicationSourceMetadata(source, maxBytes, maxFiles);
    if (sourceMeta.fileCount === 0) throw new Error('Application backup has no durable payload');

    // Pre-create target store directories before launching concurrent copy workers.
    for (const storeRoot of APP_STORE_ROOTS) {
      await mkdir(join(payload, storeRoot), { mode: 0o700 });
    }
    for (const relativeDir of sourceMeta.directories) {
      await mkdir(join(payload, ...relativeDir.split('/')), { recursive: true, mode: 0o700 });
    }

    // Pass 2: bounded-concurrency streaming copy-and-hash from source to payload.
    const { results: copiedEntries } = await runBackupStreamPipeline(sourceMeta.files, pipeline, async (entry, context) => {
      const destinationPath = join(payload, ...entry.path.split('/'));
      const copied = await streamCopyAndHashPrivateFileWithIdentity(entry.fullPath, destinationPath, maxBytes, entry.path, context);
      options.onFileHashed?.({ path: entry.path, phase: 'transfer' });
      return { path: entry.path, sizeBytes: copied.sizeBytes, sha256: copied.sha256, dev: copied.dev, ino: copied.ino };
    });

    const state: ApplicationTransferState = { fileMap: new Map(), identityMap: new Map(), totalBytes: 0 };
    for (const entry of copiedEntries) {
      state.totalBytes += entry.sizeBytes;
      state.fileMap.set(entry.path, { path: entry.path, sizeBytes: entry.sizeBytes, sha256: entry.sha256 });
      state.identityMap.set(entry.path, { dev: entry.dev, ino: entry.ino });
    }
    if (state.fileMap.size === 0) throw new Error('Application backup has no durable payload');
    if (state.totalBytes > maxBytes || state.fileMap.size > maxFiles) throw new Error('Application backup exceeds configured file or byte limit');

    const { modifiedPaths, addedPaths } = await verifyAndNormalizeApplicationPayload(payload, {
      verifiedDigests: state.fileMap,
      maxFileBytes: maxBytes,
      onFileHashed: options.onFileHashed ? (relPath) => options.onFileHashed!({ path: relPath, phase: 'verify' }) : undefined,
    });

    // Delta re-hash only files modified or newly created during normalization.
    const deltaPaths = [...new Set([...modifiedPaths, ...addedPaths])].sort(comparePaths);
    for (const relPath of deltaPaths) {
      validateApplicationFilePath(relPath);
      const previous = state.fileMap.get(relPath);
      const remainingBytes = maxBytes - (state.totalBytes - (previous?.sizeBytes ?? 0));
      if (!previous && state.fileMap.size + 1 > maxFiles) {
        throw new Error('Application backup exceeds configured file or byte limit');
      }
      const updated = await streamHashPrivateFileWithIdentity(join(payload, ...relPath.split('/')), remainingBytes, relPath);
      options.onFileHashed?.({ path: relPath, phase: 'delta-rehash' });
      state.totalBytes = state.totalBytes - (previous?.sizeBytes ?? 0) + updated.sizeBytes;
      state.fileMap.set(relPath, { path: relPath, sizeBytes: updated.sizeBytes, sha256: updated.sha256 });
      state.identityMap.set(relPath, { dev: updated.dev, ino: updated.ino });
      if (state.totalBytes > maxBytes || state.fileMap.size > maxFiles) {
        throw new Error('Application backup exceeds configured file or byte limit');
      }
    }

    const normalizedFiles = [...state.fileMap.values()].sort((a, b) => comparePaths(a.path, b.path));
    await syncTreeDirectories(payload);

    // Final callback-free pre-publication seal: bind the completion manifest to the exact
    // persisted bytes and file identities on disk across all files (blobs, manifests,
    // native-job records, normalized files, and added files).
    await verifyPersistedApplicationPayloadForPublication(
      payload,
      normalizedFiles,
      state.identityMap,
      state.totalBytes,
      maxFiles,
      maxBytes,
    );

    const manifest = ApplicationManifestSchema.parse({
      schemaVersion: 1, format: APPLICATION_FORMAT, backupId: randomUUID(),
      createdAt: (options.now ?? (() => new Date()))().toISOString(),
      fileCount: normalizedFiles.length, totalBytes: state.totalBytes,
      stores: APP_DISPOSITIONS, files: normalizedFiles,
    });
    await writePrivateFile(join(target, APPLICATION_MANIFEST), Buffer.from(JSON.stringify(manifest)));
    await syncDirectory(target);
    return { backupId: manifest.backupId, fileCount: manifest.fileCount, totalBytes: state.totalBytes, manifestPath: join(target, APPLICATION_MANIFEST) };
  } finally { await lease.release(); }
}

/** Verifies a complete application backup and atomically publishes a new data root. */
export async function restoreApplicationBackup(backupRoot: string, destination: string, options: LocalBackupOptions = {}): Promise<LocalBackupResult> {
  const maxBytes = checkedLimit(options.maxBytes ?? DEFAULT_MAX_BYTES, DEFAULT_MAX_BYTES, 'maxBytes');
  const maxFiles = checkedLimit(options.maxFiles ?? DEFAULT_MAX_FILES, DEFAULT_MAX_FILES, 'maxFiles');
  const pipeline = resolveBackupPipelineConfig(extractPipelineOptions(options));
  const backup = await requirePrivateDirectory(backupRoot, 'application backup');
  const targetInput = requireAbsolute(destination, 'restored data root');
  const parent = await requireDirectory(dirname(targetInput), 'restore parent');
  const target = join(parent, basename(targetInput));
  if (isWithin(backup, target) || isWithin(target, backup)) throw new Error('Restore destination must be outside the backup');
  if (await exists(target)) throw new Error('Restore destination already exists');
  const manifestPath = join(backup, APPLICATION_MANIFEST);
  const manifestBytes = await readPrivateFile(manifestPath, MAX_MANIFEST_BYTES, 'application backup manifest');
  let manifest: z.infer<typeof ApplicationManifestSchema>;
  try { manifest = ApplicationManifestSchema.parse(JSON.parse(manifestBytes.toString('utf8'))); }
  catch { throw new Error('Application backup manifest is invalid or incomplete'); }
  const rootEntries = (await readdir(backup)).sort();
  if (rootEntries.join('\0') !== [APPLICATION_MANIFEST, 'payload'].sort().join('\0')) {
    throw new Error('Application backup contains unexpected or incomplete root entries');
  }
  if (manifest.fileCount !== manifest.files.length || manifest.fileCount > maxFiles || manifest.totalBytes > maxBytes ||
      JSON.stringify(manifest.stores) !== JSON.stringify(APP_DISPOSITIONS)) {
    throw new Error('Application backup manifest is inconsistent or exceeds configured limits');
  }
  const manifestByPath = new Map<string, { path: string; sha256: string; sizeBytes: number }>();
  let totalBytes = 0;
  for (const item of manifest.files) {
    validateApplicationFilePath(item.path);
    if (manifestByPath.has(item.path)) throw new Error('Application backup manifest contains duplicate paths');
    manifestByPath.set(item.path, item);
    totalBytes += item.sizeBytes;
  }
  if (totalBytes !== manifest.totalBytes || totalBytes > maxBytes || manifest.files.length > maxFiles) {
    throw new Error('Application backup has inconsistent size metadata');
  }
  const payload = join(backup, 'payload');
  await requirePrivateDirectory(payload, 'application backup payload');
  const payloadRoots = (await readdir(payload)).sort();
  if (payloadRoots.join('\0') !== [...APP_STORE_ROOTS].sort().join('\0')) {
    throw new Error('Application backup payload has missing or unexpected store roots');
  }
  for (const storeRoot of APP_STORE_ROOTS) await requirePrivateDirectory(join(payload, storeRoot), `${storeRoot} backup store`);
  // Metadata-only enumeration of payload files before streaming copy-and-verify.
  const actualMeta = await enumerateApplicationPayloadMetadata(payload, maxBytes, maxFiles);
  if (actualMeta.files.length !== manifest.files.length || actualMeta.files.some(file => !manifestByPath.has(file.path))) {
    throw new Error('Application backup payload is incomplete or contains unmanifested files');
  }
  for (const entry of actualMeta.files) {
    const expected = manifestByPath.get(entry.path);
    if (!expected || entry.sizeBytes !== expected.sizeBytes) {
      throw new Error(`Application backup payload integrity check failed: ${entry.path}`);
    }
  }

  await options.fault?.('before-acquire-lease');
  const lease = await acquireLocalDataLease(target, { adjustRootPermissions: false });
  const staged = join(parent, `.${basename(target)}.restore-${randomUUID()}`);
  let stagedCreated = false;
  try {
    await options.fault?.('after-acquire-lease-before-stage');
    if (await exists(target)) throw new Error('Restore destination already exists');
    await mkdir(staged, { mode: 0o700 });
    stagedCreated = true;
    for (const storeRoot of APP_STORE_ROOTS) await mkdir(join(staged, storeRoot), { mode: 0o700 });
    for (const relativeDir of actualMeta.directories) {
      await mkdir(join(staged, ...relativeDir.split('/')), { recursive: true, mode: 0o700 });
    }
    const { results: copiedFiles } = await runBackupStreamPipeline(actualMeta.files, pipeline, async (entry, context) => {
      const expected = manifestByPath.get(entry.path)!;
      const destinationPath = join(staged, ...entry.path.split('/'));
      const copied = await streamCopyAndHashPrivateFileWithIdentity(entry.fullPath, destinationPath, maxBytes, entry.path, context);
      options.onFileHashed?.({ path: entry.path, phase: 'transfer' });
      if (copied.sizeBytes !== expected.sizeBytes || copied.sha256 !== expected.sha256) {
        throw new Error(`Application backup payload integrity check failed: ${entry.path}`);
      }
      return { path: entry.path, sizeBytes: copied.sizeBytes, sha256: copied.sha256 };
    });
    const verifiedDigests = new Map<string, VerifiedFileDigest>();
    let streamedBytes = 0;
    for (const item of copiedFiles) {
      streamedBytes += item.sizeBytes;
      verifiedDigests.set(item.path, { sizeBytes: item.sizeBytes, sha256: item.sha256 });
    }
    if (streamedBytes !== totalBytes) {
      throw new Error('Application backup has inconsistent size metadata');
    }
    await verifyAndNormalizeApplicationPayload(staged, {
      verifiedDigests,
      maxFileBytes: maxBytes,
      onFileHashed: options.onFileHashed ? (relPath) => options.onFileHashed!({ path: relPath, phase: 'verify' }) : undefined,
    });
    await writePrivateFile(join(staged, APPLICATION_RESTORE_STATE), Buffer.from(JSON.stringify({
      schemaVersion: 1,
      format: 'folioweave-restore-state-v1',
      approvalStoreId: randomUUID(),
      authorizationResetRequired: true,
    })));
    await syncTreeDirectories(staged);
    await publishStagedRestore(parent, staged, target, options);
    return { backupId: manifest.backupId, fileCount: manifest.fileCount, totalBytes, manifestPath };
  } catch (error) {
    if (stagedCreated && !(error instanceof RestorePostPublishSyncError)) {
      await rm(staged, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  } finally { await lease.release(); }
}

interface ApplicationFileMetadataEntry {
  path: string;
  fullPath: string;
  sizeBytes: number;
}

interface ApplicationTreeMetadata {
  directories: string[];
  files: ApplicationFileMetadataEntry[];
  fileCount: number;
  totalBytes: number;
}

interface ApplicationTransferState {
  fileMap: Map<string, BackupPayloadFileEntry>;
  identityMap: Map<string, { dev: number; ino: number }>;
  totalBytes: number;
}

async function enumerateApplicationSourceMetadata(
  source: string,
  maxBytes: number,
  maxFiles: number,
): Promise<ApplicationTreeMetadata> {
  const directories: string[] = [];
  const files: ApplicationFileMetadataEntry[] = [];
  let fileCount = 0;
  let totalBytes = 0;

  for (const storeRoot of APP_STORE_ROOTS) {
    const storePath = join(source, storeRoot);
    await requirePrivateDirectory(storePath, `${storeRoot} store`);
    const visit = async (current: string, relativePath: string): Promise<void> => {
      const metadata = await lstat(current);
      if (metadata.isSymbolicLink() || !ownedByCurrentUser(metadata.uid) || (metadata.mode & 0o077) !== 0) {
        throw new Error(`Unsafe ${storeRoot} backup path`);
      }
      const qualified = `${storeRoot}/${relativePath}`;
      if (metadata.isDirectory()) {
        validateApplicationPath(qualified);
        directories.push(qualified);
        for (const name of (await readdir(current)).sort(comparePaths)) {
          const nextRelative = `${relativePath}/${name}`;
          validateApplicationPath(`${storeRoot}/${nextRelative}`);
          await visit(join(current, name), nextRelative);
        }
        return;
      }
      if (!metadata.isFile() || metadata.nlink !== 1) {
        throw new Error(`Backup payload must be a single-link regular file: ${relativePath}`);
      }
      validateApplicationPath(qualified);
      fileCount += 1;
      totalBytes += metadata.size;
      if (fileCount > maxFiles || totalBytes > maxBytes) {
        throw new Error('Application backup exceeds configured file or byte limit');
      }
      files.push({ path: qualified, fullPath: current, sizeBytes: metadata.size });
    };
    for (const name of (await readdir(storePath)).sort(comparePaths)) {
      validateApplicationPath(`${storeRoot}/${name}`);
      await visit(join(storePath, name), name);
    }
  }

  return { directories, files, fileCount, totalBytes };
}

async function enumerateApplicationPayloadMetadata(
  payload: string,
  maxBytes: number,
  maxFiles: number,
): Promise<ApplicationTreeMetadata> {
  const directories: string[] = [];
  const files: ApplicationFileMetadataEntry[] = [];
  let fileCount = 0;
  let totalBytes = 0;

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
      directories.push(relativePath);
      for (const name of (await readdir(current)).sort(comparePaths)) {
        await visit(join(current, name), relativePath ? `${relativePath}/${name}` : name);
      }
    } else {
      validateApplicationPath(relativePath);
      fileCount += 1;
      totalBytes += metadata.size;
      if (fileCount > maxFiles || totalBytes > maxBytes) {
        throw new Error('Application backup exceeds configured file or byte limit');
      }
      files.push({ path: relativePath, fullPath: current, sizeBytes: metadata.size });
    }
  };
  for (const name of (await readdir(payload)).sort(comparePaths)) {
    await visit(join(payload, name), name);
  }
  return { directories, files, fileCount, totalBytes };
}

async function verifyPersistedApplicationPayloadForPublication(
  payload: string,
  expectedFiles: readonly BackupPayloadFileEntry[],
  expectedIdentities: ReadonlyMap<string, { dev: number; ino: number }>,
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
    let actual: Awaited<ReturnType<typeof streamHashPrivateFileWithIdentity>>;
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

async function verifyPersistedLocalPayloadForPublication(
  target: string,
  expectedFiles: readonly BackupPayloadFileEntry[],
  expectedIdentities: ReadonlyMap<string, { dev: number; ino: number }>,
  expectedTotalBytes: number,
  maxBytes: number,
): Promise<void> {
  const rootEntries = (await readdir(target)).sort();
  if (rootEntries.join('\0') !== [SOURCES, WORKSPACE].sort().join('\0')) {
    throw new Error('Local backup final pre-publication integrity check failed: unexpected root entries');
  }
  const sourceDir = join(target, SOURCES);
  await requirePrivateDirectory(sourceDir, 'backup source bytes directory');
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
    let actual: Awaited<ReturnType<typeof streamHashPrivateFileWithIdentity>>;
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

async function scanApplicationPayloadPaths(payload: string, maxFiles: number): Promise<Set<string>> {
  const paths = new Set<string>();
  const visit = async (current: string, relativePath: string): Promise<void> => {
    const metadata = await lstat(current);
    if (metadata.isSymbolicLink() || (!metadata.isDirectory() && !metadata.isFile()) || !ownedByCurrentUser(metadata.uid) || (metadata.mode & 0o077) !== 0 || (metadata.isFile() && metadata.nlink !== 1)) {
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
  for (const name of (await readdir(payload)).sort()) await visit(join(payload, name), name);
  return paths;
}

async function syncTreeDirectories(root: string): Promise<void> {
  for (const name of await readdir(root)) {
    const target = join(root, name);
    const metadata = await lstat(target);
    if (metadata.isDirectory() && !metadata.isSymbolicLink()) await syncTreeDirectories(target);
  }
  await syncDirectory(root);
}

async function publishStagedRestore(
  parent: string,
  staged: string,
  target: string,
  options: LocalBackupOptions = {},
): Promise<void> {
  const finalParent = await realpath(parent);
  if (finalParent !== parent || await exists(target)) {
    throw new Error('Restore destination changed or already exists');
  }
  await options.fault?.('before-publish-chmod');
  await chmod(staged, 0o700);
  await options.fault?.('before-publish-staged-sync');
  await syncDirectory(staged);
  await options.fault?.('before-publish-rename');
  await rename(staged, target);
  try {
    await options.fault?.('after-publish-rename-before-parent-sync');
    await syncDirectory(parent);
  } catch (error) {
    throw new RestorePostPublishSyncError(target, parent, error);
  }
}

function validateApplicationFilePath(value: string): void {
  if (typeof value !== 'string' || value.includes('\\') || value.includes('\0') || value.startsWith('/') || value.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Application backup contains an unsafe path');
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

function validateApplicationPath(value: string): void {
  if (typeof value !== 'string' || value.includes('\\') || value.includes('\0') || value.startsWith('/') || value.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Application backup contains an unsafe path');
  const [store, ...parts] = value.split('/');
  if (APP_STORE_ROOTS.includes(store as typeof APP_STORE_ROOTS[number]) && parts.length === 0) return;
  if (store === 'projects-v1' && parts.length === 1 && parts[0] === SOURCES) return;
  if (store === 'artifacts-v1' && parts.length === 1 && parts[0] === 'objects') return;
  if (store === 'artifacts-v1' && parts.length === 2 && parts[0] === 'objects' && ['source', 'derivative', 'report'].includes(parts[1]!)) return;
  validateApplicationFilePath(value);
}

function parseWorkspace(bytes: Buffer): { files: Array<{ fileId: string; sizeBytes: number; sha256: string }> } {
  try {
    const value = JSON.parse(bytes.toString('utf8')) as { schemaVersion?: unknown; files?: unknown };
    if (value.schemaVersion !== 1 || !Array.isArray(value.files)) throw new Error();
    const files = value.files.map((raw: any) => {
      if (!raw || typeof raw !== 'object' || typeof raw.fileId !== 'string' || !SOURCE_ID.test(raw.fileId) ||
          !Number.isSafeInteger(raw.sizeBytes) || raw.sizeBytes < 0 || typeof raw.sha256 !== 'string' || !HASH.test(raw.sha256)) throw new Error();
      return { fileId: raw.fileId as string, sizeBytes: raw.sizeBytes as number, sha256: raw.sha256 as string };
    });
    return { files };
  } catch { throw new Error('Workspace manifest is invalid for backup'); }
}

function validateBackupPath(value: string): void {
  if (value === WORKSPACE) return;
  if (!value.startsWith(`${SOURCES}/`) || value.includes('\\') || value.includes('\0') || value.split('/').some(part => !part || part === '.' || part === '..') || !SOURCE_ID.test(value.slice(SOURCES.length + 1, -5)) || !value.endsWith('.blob')) {
    throw new Error('Backup manifest contains an unsafe path');
  }
}

function checkedLimit(value: number, ceiling: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) throw new Error(`Invalid ${label} limit`);
  return value;
}

function requireAbsolute(value: string, label: string): string {
  if (typeof value !== 'string' || !value || value.includes('\0') || !isAbsolute(value)) throw new Error(`${label} must be absolute`);
  const resolved = resolve(value);
  if (resolved !== value) throw new Error(`${label} must not contain traversal or noncanonical segments`);
  return resolved;
}

async function requirePrivateDirectory(value: string, label: string): Promise<string> {
  const root = requireAbsolute(value, label);
  const metadata = await lstat(root);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0 || !ownedByCurrentUser(metadata.uid)) throw new Error(`${label} must be an owner-only, owned, non-symlink directory`);
  return await realpath(root);
}

async function requireDirectory(value: string, label: string): Promise<string> {
  const root = requireAbsolute(value, label);
  const metadata = await lstat(root);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || !ownedByCurrentUser(metadata.uid)) throw new Error(`${label} must be an owned, non-symlink directory`);
  return await realpath(root);
}

async function readPrivateFile(value: string, maxBytes: number, label: string): Promise<Buffer> {
  const before = await lstat(value);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0 || !ownedByCurrentUser(before.uid) || before.size > maxBytes) throw new Error(`${label} is unsafe or exceeds the supported size limit`);
  const file = await open(value, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await file.stat();
    if (!after.isFile() || after.nlink !== 1 || (after.mode & 0o077) !== 0 || !ownedByCurrentUser(after.uid) || before.dev !== after.dev || before.ino !== after.ino || after.size > maxBytes) throw new Error(`${label} changed while being read`);
    const bytes = await file.readFile();
    if (bytes.length !== after.size) throw new Error(`${label} changed while being read`);
    const finalStat = await lstat(value);
    if (!finalStat.isFile() || finalStat.isSymbolicLink() || finalStat.nlink !== 1 || (finalStat.mode & 0o077) !== 0 || !ownedByCurrentUser(finalStat.uid) || finalStat.dev !== after.dev || finalStat.ino !== after.ino || finalStat.size !== bytes.length) throw new Error(`${label} changed while being read`);
    return bytes;
  } finally { await file.close(); }
}

async function writePrivateFile(filePath: string, bytes: Buffer): Promise<void> {
  const file = await open(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
  await chmod(filePath, 0o600);
}

async function syncDirectory(value: string): Promise<void> {
  const file = await open(value, constants.O_RDONLY);
  try { await file.sync(); } finally { await file.close(); }
}

async function exists(value: string): Promise<boolean> {
  try { await lstat(value); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

function extractPipelineOptions(options: LocalBackupOptions): BackupStreamPipelineOptions {
  return {
    concurrency: options.concurrency,
    maxInFlightBytes: options.maxInFlightBytes,
    chunkBytes: options.chunkBytes,
    onWorkerStart: options.onWorkerStart,
    onBudgetChange: options.onBudgetChange,
  };
}

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function digest(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }
function ownedByCurrentUser(uid: number): boolean { return process.getuid === undefined || uid === process.getuid(); }
function isWithin(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
}
