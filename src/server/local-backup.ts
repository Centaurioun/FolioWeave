import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, unlinkSync, writeSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { homedir, hostname as osHostname } from 'node:os';
import { chmod, lstat, mkdir, open, readdir, realpath, rename, rm, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { ProjectRepository } from './repository.ts';
import { LocalArtifactStore } from './artifact-store.ts';
import { NativeJobStore } from './native-job-store.ts';
import { NativeArtifactMetadataSchema, type NativeArtifactMetadata } from '../../packages/contracts/src/index.ts';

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

export interface LocalBackupOptions {
  maxBytes?: number;
  maxFiles?: number;
  now?: () => Date;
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
 */
async function createLocalBackupUnlocked(sourceRoot: string, destination: string, options: LocalBackupOptions = {}): Promise<LocalBackupResult> {
  const maxBytes = checkedLimit(options.maxBytes ?? DEFAULT_MAX_BYTES, DEFAULT_MAX_BYTES, 'maxBytes');
  const maxFiles = checkedLimit(options.maxFiles ?? DEFAULT_MAX_FILES, DEFAULT_MAX_FILES, 'maxFiles');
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
  // The repository loader validates manifest schema, source identities and original hashes.
  // Read the existing manifest first so a backup request never seeds an empty store.
  await new ProjectRepository(source).ensureInitialized();
  const expectedIds = new Set<string>();
  for (const file of workspace.files) {
    if (!SOURCE_ID.test(file.fileId) || expectedIds.has(file.fileId)) throw new Error('Workspace contains an invalid or duplicate source identity');
    expectedIds.add(file.fileId);
  }
  const sourceDir = join(source, SOURCES);
  await requirePrivateDirectory(sourceDir, 'source bytes directory');
  const entries = await readdir(sourceDir);
  if (entries.length !== expectedIds.size || entries.some(name => !SOURCE_ID.test(name.slice(0, -5)) || !name.endsWith('.blob') || !expectedIds.has(name.slice(0, -5)))) {
    throw new Error('Source bytes directory is incomplete or contains untracked entries');
  }

  const files: Array<{ path: string; bytes: Buffer; sha256: string }> = [];
  files.push({ path: WORKSPACE, bytes: workspaceBytes, sha256: digest(workspaceBytes) });
  for (const id of [...expectedIds].sort()) {
    const bytes = await readPrivateFile(join(sourceDir, `${id}.blob`), maxBytes, `source ${id}`);
    const metadata = workspace.files.find((item) => item.fileId === id)!;
    if (bytes.length !== metadata.sizeBytes || digest(bytes) !== metadata.sha256) throw new Error(`Source integrity check failed: ${id}`);
    files.push({ path: `${SOURCES}/${id}.blob`, bytes, sha256: digest(bytes) });
  }
  const totalBytes = files.reduce((sum, file) => sum + file.bytes.length, 0);
  if (files.length > maxFiles || totalBytes > maxBytes) throw new Error('Backup exceeds configured file or byte limit');

  // mkdir is the exclusive reservation; partial backups remain clearly incomplete rather
  // than being silently overwritten or removed after an interrupted write.
  await mkdir(target, { mode: 0o700 });
  await chmod(target, 0o700);
  try {
    const canonicalTarget = await realpath(target);
    if (isWithin(source, canonicalTarget)) throw new Error('Unsafe backup destination');
    await mkdir(join(target, SOURCES), { mode: 0o700 });
    for (const item of files) {
      const filePath = item.path === WORKSPACE ? join(target, WORKSPACE) : join(target, SOURCES, item.path.slice(SOURCES.length + 1));
      await writePrivateFile(filePath, item.bytes);
    }
    await syncDirectory(join(target, SOURCES));
    await syncDirectory(target);
    const manifest = BackupManifestSchema.parse({
      schemaVersion: 1,
      format: 'folioweave-local-backup-v1',
      backupId: randomUUID(),
      createdAt: (options.now ?? (() => new Date()))().toISOString(),
      fileCount: files.length,
      totalBytes,
      files: files.map(({ path, bytes, sha256 }) => ({ path, sizeBytes: bytes.length, sha256 })),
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
  await mkdir(staged, { mode: 0o700 });
  try {
    await mkdir(join(staged, SOURCES), { mode: 0o700 });
    for (const item of manifest.files) {
      const sourcePath = item.path === WORKSPACE ? join(backup, WORKSPACE) : join(backup, SOURCES, item.path.slice(SOURCES.length + 1));
      const bytes = await readPrivateFile(sourcePath, maxBytes, `backup payload ${item.path}`);
      if (bytes.length !== item.sizeBytes || digest(bytes) !== item.sha256) throw new Error(`Backup payload integrity check failed: ${item.path}`);
      const destinationPath = item.path === WORKSPACE ? join(staged, WORKSPACE) : join(staged, SOURCES, item.path.slice(SOURCES.length + 1));
      await writePrivateFile(destinationPath, bytes);
    }
    await syncDirectory(join(staged, SOURCES));
    await syncDirectory(staged);
    await new ProjectRepository(staged).ensureInitialized();
    const finalParent = await realpath(parent);
    if (finalParent !== parent || await exists(target)) throw new Error('Restore destination changed or already exists');
    const reservation = await reserveNewDirectory(target);
    try { await rename(staged, target); }
    catch (error) { await removeOwnedEmptyDirectory(target, reservation).catch(() => undefined); throw error; }
    await chmod(target, 0o700);
    await syncDirectory(parent);
    return { backupId: manifest.backupId, fileCount: manifest.fileCount, totalBytes: manifest.totalBytes, manifestPath: join(backup, BACKUP_MANIFEST) };
  } catch (error) {
    await rm(staged, { recursive: true, force: true }).catch(() => undefined);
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
  const lease = await acquireLocalDataLease(leaseRoot, { adjustRootPermissions: false });
  try { return await restoreLocalBackupUnlocked(backupRoot, destination, options); }
  finally { await lease.release(); }
}

/** Creates a cold, application-wide snapshot of the three authoritative data stores. */
export async function createApplicationBackup(dataRoot: string, destination: string, options: LocalBackupOptions = {}): Promise<LocalBackupResult> {
  const maxBytes = checkedLimit(options.maxBytes ?? DEFAULT_MAX_BYTES, DEFAULT_MAX_BYTES, 'maxBytes');
  const maxFiles = checkedLimit(options.maxFiles ?? DEFAULT_MAX_FILES, DEFAULT_MAX_FILES, 'maxFiles');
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
    const files: Array<{ path: string; bytes: Buffer; sha256: string }> = [];
    for (const storeRoot of APP_STORE_ROOTS) {
      const from = join(source, storeRoot);
      const to = join(payload, storeRoot);
      await requirePrivateDirectory(from, `${storeRoot} store`);
      await collectApplicationStore(from, to, storeRoot, files, maxBytes, maxFiles);
    }
    if (files.length === 0) throw new Error('Application backup has no durable payload');
    const totalBytes = files.reduce((sum, file) => sum + file.bytes.length, 0);
    if (totalBytes > maxBytes || files.length > maxFiles) throw new Error('Application backup exceeds configured file or byte limit');
    await normalizeAndValidateApplicationPayload(payload);
    // Re-read normalized payload bytes for the authoritative bundle hashes.
    const normalizedFiles = await enumerateApplicationPayload(payload, maxBytes, maxFiles);
    const normalizedBytes = normalizedFiles.reduce((sum, file) => sum + file.bytes.length, 0);
    if (normalizedBytes > maxBytes) throw new Error('Application backup exceeds configured byte limit');
    await syncTreeDirectories(payload);
    const manifest = ApplicationManifestSchema.parse({
      schemaVersion: 1, format: APPLICATION_FORMAT, backupId: randomUUID(),
      createdAt: (options.now ?? (() => new Date()))().toISOString(),
      fileCount: normalizedFiles.length, totalBytes: normalizedBytes,
      stores: APP_DISPOSITIONS, files: normalizedFiles.map(({ path, bytes, sha256 }) => ({ path, sha256, sizeBytes: bytes.length })),
    });
    await writePrivateFile(join(target, APPLICATION_MANIFEST), Buffer.from(JSON.stringify(manifest)));
    await syncDirectory(target);
    return { backupId: manifest.backupId, fileCount: manifest.fileCount, totalBytes: normalizedBytes, manifestPath: join(target, APPLICATION_MANIFEST) };
  } finally { await lease.release(); }
}

/** Verifies a complete application backup and atomically publishes a new data root. */
export async function restoreApplicationBackup(backupRoot: string, destination: string, options: LocalBackupOptions = {}): Promise<LocalBackupResult> {
  const maxBytes = checkedLimit(options.maxBytes ?? DEFAULT_MAX_BYTES, DEFAULT_MAX_BYTES, 'maxBytes');
  const maxFiles = checkedLimit(options.maxFiles ?? DEFAULT_MAX_FILES, DEFAULT_MAX_FILES, 'maxFiles');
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
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const item of manifest.files) {
    validateApplicationFilePath(item.path);
    if (seen.has(item.path)) throw new Error('Application backup manifest contains duplicate paths');
    seen.add(item.path); totalBytes += item.sizeBytes;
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
  const actualFiles = await enumerateApplicationPayload(payload, maxBytes, maxFiles);
  if (actualFiles.length !== manifest.files.length || actualFiles.some(file => !seen.has(file.path))) {
    throw new Error('Application backup payload is incomplete or contains unmanifested files');
  }
  const payloadMap = new Map(actualFiles.map(item => [item.path, item]));
  for (const file of manifest.files) {
    const actual = payloadMap.get(file.path);
    if (!actual || actual.bytes.length !== file.sizeBytes || actual.sha256 !== file.sha256) {
      throw new Error(`Application backup payload integrity check failed: ${file.path}`);
    }
  }
  const lease = await acquireLocalDataLease(target);
  const staged = join(parent, `.${basename(target)}.restore-${randomUUID()}`);
  try {
    await mkdir(staged, { mode: 0o700 });
    for (const storeRoot of APP_STORE_ROOTS) await mkdir(join(staged, storeRoot), { mode: 0o700 });
    for (const file of actualFiles) {
      const destinationPath = join(staged, ...file.path.split('/'));
      await mkdir(dirname(destinationPath), { recursive: true, mode: 0o700 });
      await writePrivateFile(destinationPath, file.bytes);
    }
    await normalizeAndValidateApplicationPayload(staged);
    await writePrivateFile(join(staged, APPLICATION_RESTORE_STATE), Buffer.from(JSON.stringify({
      schemaVersion: 1,
      format: 'folioweave-restore-state-v1',
      approvalStoreId: randomUUID(),
      authorizationResetRequired: true,
    })));
    await syncTreeDirectories(staged);
    const reservation = await reserveNewDirectory(target);
    try { await rename(staged, target); }
    catch (error) { await removeOwnedEmptyDirectory(target, reservation).catch(() => undefined); throw error; }
    await chmod(target, 0o700);
    await syncDirectory(parent);
    return { backupId: manifest.backupId, fileCount: manifest.fileCount, totalBytes, manifestPath };
  } catch (error) {
    await rm(staged, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  } finally { await lease.release(); }
}

export interface OfflineArtifactAuditResult {
  status: 'clean' | 'issues-detected';
  auditedAt: string;
  counts: {
    orphanFiles: number;
    missingArtifacts: number;
    corruptArtifacts: number;
    totalIssues: number;
  };
  orphanFileIds: string[];
  missingArtifactIds: string[];
  corruptArtifactIds: string[];
}

export interface CleanupApplicationArtifactsOptions {
  dryRun?: boolean;
  confirmQuarantineOrphans?: boolean;
  confirmCleanupDerivatives?: boolean;
  quarantineDir?: string;
  now?: () => Date;
}

export interface OfflineArtifactCleanupResult {
  mode: 'dry-run' | 'applied';
  dryRun: boolean;
  auditedAt: string;
  auditBefore: OfflineArtifactAuditResult;
  auditAfter: OfflineArtifactAuditResult;
  plannedQuarantineOrphanIds: string[];
  plannedCleanupDerivativeIds: string[];
  quarantinedOrphanIds: string[];
  removedDerivativeIds: string[];
  quarantineDir: string | null;
  quarantineManifestPath: string | null;
}

function formatArtifactAuditSummary(
  audit: { orphanFileIds: string[]; missingArtifactIds: string[]; corruptArtifactIds: string[] },
  now: () => Date,
): OfflineArtifactAuditResult {
  const totalIssues =
    audit.orphanFileIds.length +
    audit.missingArtifactIds.length +
    audit.corruptArtifactIds.length;
  return {
    status: totalIssues === 0 ? 'clean' : 'issues-detected',
    auditedAt: now().toISOString(),
    counts: {
      orphanFiles: audit.orphanFileIds.length,
      missingArtifacts: audit.missingArtifactIds.length,
      corruptArtifacts: audit.corruptArtifactIds.length,
      totalIssues,
    },
    orphanFileIds: audit.orphanFileIds,
    missingArtifactIds: audit.missingArtifactIds,
    corruptArtifactIds: audit.corruptArtifactIds,
  };
}

/** Runs an offline, read-only artifact integrity audit under the exclusive data-root lease. */
export async function auditApplicationArtifacts(
  dataRoot: string,
  options: { now?: () => Date } = {},
): Promise<OfflineArtifactAuditResult> {
  const source = await requirePrivateDirectory(dataRoot, 'application data root');
  const lease = await acquireLocalDataLease(source);
  try {
    const artifactRoot = await requirePrivateDirectory(join(source, 'artifacts-v1'), 'artifacts-v1 store');
    if (!await exists(join(artifactRoot, 'artifact-manifest-v1.json'))) {
      throw new Error('Artifact manifest is missing; refusing to audit an uninitialized store');
    }
    const artifactStore = new LocalArtifactStore(artifactRoot);
    await artifactStore.load();
    const audit = await artifactStore.audit();
    return formatArtifactAuditSummary(audit, options.now ?? (() => new Date()));
  } finally {
    await lease.release();
  }
}

/**
 * Offline artifact maintenance under the exclusive data-root lease.
 * Defaults to dry-run; orphan remediation quarantines files outside artifacts-v1
 * with 0700/0600 permissions without deleting source bytes, and derivative cleanup
 * remains strictly bound to NativeJobStore terminal states.
 */
export async function cleanupApplicationArtifacts(
  dataRoot: string,
  options: CleanupApplicationArtifactsOptions = {},
): Promise<OfflineArtifactCleanupResult> {
  const confirmQuarantineOrphans = options.confirmQuarantineOrphans === true;
  const confirmCleanupDerivatives = options.confirmCleanupDerivatives === true;
  if (options.dryRun === true && (confirmQuarantineOrphans || confirmCleanupDerivatives)) {
    throw new Error('Cannot combine --dry-run with --confirm-quarantine-orphans or --confirm-cleanup-derivatives');
  }
  const dryRun = options.dryRun === true || (!confirmQuarantineOrphans && !confirmCleanupDerivatives);
  const now = options.now ?? (() => new Date());

  const source = await requirePrivateDirectory(dataRoot, 'application data root');
  const lease = await acquireLocalDataLease(source);
  try {
    const artifactRoot = await requirePrivateDirectory(join(source, 'artifacts-v1'), 'artifacts-v1 store');
    if (!await exists(join(artifactRoot, 'artifact-manifest-v1.json'))) {
      throw new Error('Artifact manifest is missing; refusing to inspect an uninitialized store');
    }

    let jobStore: NativeJobStore | null = null;
    const jobRootPath = join(source, 'native-jobs-v1');
    if (await exists(jobRootPath)) {
      const verifiedJobRoot = await requirePrivateDirectory(jobRootPath, 'native-jobs-v1 store');
      const candidateJobStore = new NativeJobStore(verifiedJobRoot);
      await candidateJobStore.load();
      jobStore = candidateJobStore;
    }

    const jobStateLookup = async (jobId: string) => {
      if (!jobStore) return null;
      return (await jobStore.get(jobId))?.state ?? null;
    };

    const artifactStore = new LocalArtifactStore(artifactRoot, { jobStateLookup });
    await artifactStore.load();
    const rawAuditBefore = await artifactStore.audit();
    const auditBefore = formatArtifactAuditSummary(rawAuditBefore, now);

    const artifacts = await artifactStore.list();
    const plannedCleanupDerivativeIds: string[] = [];
    for (const item of artifacts) {
      if (item.kind !== 'derivative' || !item.cleanupEligible || !item.jobId) continue;
      try {
        const state = await jobStateLookup(item.jobId);
        if (state === 'succeeded' || state === 'failed') plannedCleanupDerivativeIds.push(item.artifactId);
      } catch {
        // Fail closed when job state lookup is unavailable.
      }
    }
    plannedCleanupDerivativeIds.sort();

    if (dryRun) {
      return {
        mode: 'dry-run',
        dryRun: true,
        auditedAt: auditBefore.auditedAt,
        auditBefore,
        auditAfter: auditBefore,
        plannedQuarantineOrphanIds: [...auditBefore.orphanFileIds],
        plannedCleanupDerivativeIds,
        quarantinedOrphanIds: [],
        removedDerivativeIds: [],
        quarantineDir: null,
        quarantineManifestPath: null,
      };
    }

    let quarantinedOrphanIds: string[] = [];
    let quarantineDir: string | null = null;
    let quarantineManifestPath: string | null = null;
    if (confirmQuarantineOrphans && rawAuditBefore.orphanFileIds.length > 0) {
      const quarantineResult = await quarantineOrphanArtifacts(
        source,
        artifactRoot,
        new Set(artifacts.map((item) => item.artifactId)),
        options.quarantineDir,
        now,
      );
      quarantinedOrphanIds = quarantineResult.quarantinedOrphanIds;
      quarantineDir = quarantineResult.quarantineDir;
      quarantineManifestPath = quarantineResult.quarantineManifestPath;
    }

    let removedDerivativeIds: string[] = [];
    if (confirmCleanupDerivatives) {
      removedDerivativeIds = (await artifactStore.cleanupEligibleDerivatives()).sort();
    }

    const auditAfter = formatArtifactAuditSummary(await artifactStore.audit(), now);
    return {
      mode: 'applied',
      dryRun: false,
      auditedAt: auditAfter.auditedAt,
      auditBefore,
      auditAfter,
      plannedQuarantineOrphanIds: [...auditBefore.orphanFileIds],
      plannedCleanupDerivativeIds,
      quarantinedOrphanIds,
      removedDerivativeIds,
      quarantineDir,
      quarantineManifestPath,
    };
  } finally {
    await lease.release();
  }
}

async function quarantineOrphanArtifacts(
  dataRoot: string,
  artifactRoot: string,
  knownArtifactIds: Set<string>,
  requestedQuarantineDir: string | undefined,
  now: () => Date,
): Promise<{
  quarantineDir: string;
  quarantineManifestPath: string;
  quarantinedOrphanIds: string[];
}> {
  const orphans: Array<{ artifactId: string; kind: 'source' | 'derivative' | 'report'; sourcePath: string }> = [];
  for (const kind of ['source', 'derivative', 'report'] as const) {
    const dirPath = join(artifactRoot, 'objects', kind);
    const entries = await readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const match = /^(art_[a-f0-9-]{36})\.blob$/.exec(entry.name);
      if (match && !knownArtifactIds.has(match[1]!)) {
        orphans.push({ artifactId: match[1]!, kind, sourcePath: join(dirPath, entry.name) });
      }
    }
  }
  orphans.sort((a, b) => a.artifactId.localeCompare(b.artifactId) || a.kind.localeCompare(b.kind));

  let target: string;
  if (requestedQuarantineDir) {
    const targetInput = requireAbsolute(requestedQuarantineDir, 'quarantine directory');
    const targetParent = await requireDirectory(dirname(targetInput), 'quarantine parent');
    target = join(targetParent, basename(targetInput));
  } else {
    const defaultBase = join(dataRoot, 'artifacts-quarantine-v1');
    if (!await exists(defaultBase)) {
      await mkdir(defaultBase, { mode: 0o700 });
      await chmod(defaultBase, 0o700);
    }
    const verifiedBase = await requirePrivateDirectory(defaultBase, 'artifacts quarantine root');
    const stamp = now().toISOString().replace(/[:.]/g, '-');
    target = join(verifiedBase, `quarantine-${stamp}-${randomUUID().slice(0, 8)}`);
  }

  if (isWithin(artifactRoot, target) || isWithin(target, artifactRoot)) {
    throw new Error('Quarantine directory must be outside artifacts-v1');
  }
  if (await exists(target)) {
    throw new Error('Quarantine directory already exists');
  }

  await mkdir(target, { mode: 0o700 });
  await chmod(target, 0o700);
  const canonicalTarget = await realpath(target);
  if (isWithin(artifactRoot, canonicalTarget) || isWithin(canonicalTarget, artifactRoot)) {
    throw new Error('Quarantine directory must be outside artifacts-v1');
  }

  const manifestEntries: Array<{
    artifactId: string;
    kind: 'source' | 'derivative' | 'report';
    sha256: string;
    sizeBytes: number;
    relativePath: string;
  }> = [];
  const touchedKinds = new Set<'source' | 'derivative' | 'report'>();

  for (const orphan of orphans) {
    const bytes = await readPrivateFile(orphan.sourcePath, DEFAULT_MAX_BYTES, `orphan artifact ${orphan.artifactId}`);
    const kindDir = join(canonicalTarget, orphan.kind);
    if (!await exists(kindDir)) {
      await mkdir(kindDir, { mode: 0o700 });
      await chmod(kindDir, 0o700);
    }
    const destPath = join(kindDir, `${orphan.artifactId}.blob`);
    await writePrivateFile(destPath, bytes);
    manifestEntries.push({
      artifactId: orphan.artifactId,
      kind: orphan.kind,
      sha256: digest(bytes),
      sizeBytes: bytes.length,
      relativePath: `${orphan.kind}/${orphan.artifactId}.blob`,
    });
    touchedKinds.add(orphan.kind);
  }

  const quarantineManifestPath = join(canonicalTarget, 'quarantine-manifest-v1.json');
  await writePrivateFile(
    quarantineManifestPath,
    Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        format: 'folioweave-artifact-quarantine-v1',
        quarantinedAt: now().toISOString(),
        entries: manifestEntries,
      }),
    ),
  );
  await syncTreeDirectories(canonicalTarget);

  for (const orphan of orphans) {
    await unlink(orphan.sourcePath);
  }
  for (const kind of touchedKinds) {
    await syncDirectory(join(artifactRoot, 'objects', kind));
  }

  return {
    quarantineDir: canonicalTarget,
    quarantineManifestPath,
    quarantinedOrphanIds: [...new Set(orphans.map((item) => item.artifactId))].sort(),
  };
}

async function collectApplicationStore(source: string, destination: string, storeRoot: string,
  output: Array<{ path: string; bytes: Buffer; sha256: string }>, maxBytes: number, maxFiles: number): Promise<void> {
  await mkdir(destination, { mode: 0o700 });
  const visit = async (current: string, relativePath: string): Promise<void> => {
    const metadata = await lstat(current);
    if (metadata.isSymbolicLink() || !ownedByCurrentUser(metadata.uid) || (metadata.mode & 0o077) !== 0) throw new Error(`Unsafe ${storeRoot} backup path`);
    if (metadata.isDirectory()) {
      validateApplicationPath(`${storeRoot}/${relativePath}`);
      for (const name of (await readdir(current)).sort()) {
        const nextRelative = relativePath ? `${relativePath}/${name}` : name;
        validateApplicationPath(`${storeRoot}/${nextRelative}`);
        await visit(join(current, name), nextRelative);
      }
      return;
    }
    if (!metadata.isFile() || metadata.nlink !== 1) throw new Error(`Backup payload must be a single-link regular file: ${relativePath}`);
    const bytes = await readPrivateFile(current, maxBytes, `${storeRoot}/${relativePath}`);
    const path = `${storeRoot}/${relativePath}`;
    output.push({ path, bytes, sha256: digest(bytes) });
    if (output.length > maxFiles || output.reduce((sum, item) => sum + item.bytes.length, 0) > maxBytes) throw new Error('Application backup exceeds configured file or byte limit');
    const destinationPath = join(destination, ...relativePath.split('/'));
    await mkdir(dirname(destinationPath), { recursive: true, mode: 0o700 });
    await writePrivateFile(destinationPath, bytes);
  };
  for (const name of (await readdir(source)).sort()) {
    validateApplicationPath(`${storeRoot}/${name}`);
    await visit(join(source, name), name);
  }
}

async function enumerateApplicationPayload(payload: string, maxBytes: number, maxFiles: number): Promise<Array<{ path: string; bytes: Buffer; sha256: string }>> {
  const result: Array<{ path: string; bytes: Buffer; sha256: string }> = [];
  const visit = async (current: string, relativePath: string): Promise<void> => {
    const metadata = await lstat(current);
    if (metadata.isSymbolicLink() || !metadata.isDirectory() && !metadata.isFile() || !ownedByCurrentUser(metadata.uid) || (metadata.mode & 0o077) !== 0 || metadata.isFile() && metadata.nlink !== 1) throw new Error('Application backup contains an unsafe payload entry');
    if (metadata.isDirectory()) {
      validateApplicationPath(relativePath);
      for (const name of (await readdir(current)).sort()) await visit(join(current, name), relativePath ? `${relativePath}/${name}` : name);
    } else {
      validateApplicationPath(relativePath);
      const bytes = await readPrivateFile(current, maxBytes, relativePath);
      result.push({ path: relativePath, bytes, sha256: digest(bytes) });
      if (result.length > maxFiles || result.reduce((sum, file) => sum + file.bytes.length, 0) > maxBytes) throw new Error('Application backup exceeds configured file or byte limit');
    }
  };
  for (const name of (await readdir(payload)).sort()) await visit(join(payload, name), name);
  return result;
}

async function normalizeAndValidateApplicationPayload(payload: string): Promise<void> {
  for (const root of APP_STORE_ROOTS) await requirePrivateDirectory(join(payload, root), `restored ${root} store`);
  const projectRoot = join(payload, 'projects-v1');
  const workspaceBytes = await readPrivateFile(join(projectRoot, WORKSPACE), MAX_MANIFEST_BYTES, 'workspace manifest');
  const workspace = parseWorkspace(workspaceBytes);
  const expectedProjectFiles = new Set(workspace.files.map(file => `${file.fileId}.blob`));
  const projectBlobs = await readdir(join(projectRoot, SOURCES));
  if (projectBlobs.length !== expectedProjectFiles.size || projectBlobs.some(name => !expectedProjectFiles.has(name))) throw new Error('Project backup is incomplete or contains untracked source bytes');
  const repository = new ProjectRepository(projectRoot);
  await repository.ensureInitialized();
  const projectIds = new Set(repository.listProjects().map(project => project.projectId));

  const artifactRoot = join(payload, 'artifacts-v1');
  const artifactManifestPath = join(artifactRoot, 'artifact-manifest-v1.json');
  const artifactBytes = await readPrivateFile(artifactManifestPath, MAX_MANIFEST_BYTES, 'artifact manifest');
  let artifactRecords: NativeArtifactMetadata[];
  try {
    const raw = JSON.parse(artifactBytes.toString('utf8')) as { schemaVersion?: unknown; artifacts?: unknown };
    if (raw.schemaVersion !== 1 || !Array.isArray(raw.artifacts)) throw new Error();
    artifactRecords = raw.artifacts.map((item: unknown) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error();
      const copy = { ...(item as Record<string, unknown>) };
      delete copy.materializations;
      return NativeArtifactMetadataSchema.parse(copy);
    });
  } catch { throw new Error('Artifact backup manifest is invalid'); }
  await replacePrivateFile(artifactManifestPath, Buffer.from(JSON.stringify({ schemaVersion: 1, artifacts: artifactRecords })));
  const artifactStore = new LocalArtifactStore(artifactRoot);
  await artifactStore.load();
  const artifacts = await artifactStore.list();
  const audit = await artifactStore.audit();
  if (audit.missingArtifactIds.length || audit.corruptArtifactIds.length || audit.orphanFileIds.length) {
    const details: string[] = [];
    if (audit.orphanFileIds.length) details.push(`orphan=[${audit.orphanFileIds.join(', ')}]`);
    if (audit.missingArtifactIds.length) details.push(`missing=[${audit.missingArtifactIds.join(', ')}]`);
    if (audit.corruptArtifactIds.length) details.push(`corrupt=[${audit.corruptArtifactIds.join(', ')}]`);
    throw new Error(
      `Artifact backup failed integrity or orphan checks (${details.join('; ')}). ` +
      'Run offline `tsx tools/local-backup.ts audit-artifacts <data-root>` and `tsx tools/local-backup.ts cleanup-artifacts <data-root> --dry-run` to inspect and remediate.',
    );
  }
  const sourceArtifacts = new Map(artifacts.filter(item => item.kind === 'source').map(item => [item.artifactId, item]));
  for (const artifact of artifacts) {
    if (!projectIds.has(artifact.projectId)) throw new Error(`Artifact backup has a project reference outside the workspace: ${artifact.artifactId}`);
    if (artifact.sourceArtifactId) {
      const source = sourceArtifacts.get(artifact.sourceArtifactId);
      if (!source || source.projectId !== artifact.projectId) throw new Error(`Artifact backup has a missing or foreign source lineage: ${artifact.artifactId}`);
    }
    const objectRoot = join(artifactRoot, 'objects', artifact.kind);
    const names = await readdir(objectRoot);
    const expected = new Set(artifacts.filter(item => item.kind === artifact.kind).map(item => `${item.artifactId}.blob`));
    if (names.length !== expected.size || names.some(name => !expected.has(name))) throw new Error('Artifact backup contains missing or untracked object files');
  }

  const jobStore = new NativeJobStore(join(payload, 'native-jobs-v1'));
  await jobStore.load();
  await jobStore.recover();
  const jobs = await jobStore.list();
  const jobsById = new Map(jobs.map(job => [job.jobId, job]));
  for (const artifact of artifacts) {
    if (artifact.jobId && !jobsById.has(artifact.jobId)) throw new Error(`Artifact backup refers to a missing native job: ${artifact.artifactId}`);
  }
  for (const job of jobs) {
    if (!projectIds.has(job.projectId)) throw new Error(`Native job backup has a project outside the workspace: ${job.jobId}`);
    const sourceArtifact = sourceArtifacts.get(job.sourceArtifactId);
    if (!sourceArtifact || sourceArtifact.sha256 !== job.sourceSha256 || sourceArtifact.projectId !== job.projectId) throw new Error(`Native job backup has a missing source artifact: ${job.jobId}`);
    for (const artifactId of job.resultArtifactIds ?? []) {
      const result = artifacts.find(item => item.artifactId === artifactId);
      if (!result || result.projectId !== job.projectId || result.jobId !== job.jobId) throw new Error(`Native job result artifact lineage is inconsistent: ${job.jobId}`);
    }
    if (job.state === 'queued') await jobStore.transition(job.jobId, 'failed', { failureCode: 'restore_requires_new_operation' });
    const normalized = await jobStore.get(job.jobId);
    if (normalized?.state === 'running' || normalized?.state === 'unknown-outcome') throw new Error('Native job backup contains unresolved work after recovery');
  }
}

async function replacePrivateFile(filePath: string, bytes: Buffer): Promise<void> {
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  await rename(temporary, filePath);
  await chmod(filePath, 0o600);
  await syncDirectory(dirname(filePath));
}

async function syncTreeDirectories(root: string): Promise<void> {
  for (const name of await readdir(root)) {
    const target = join(root, name);
    const metadata = await lstat(target);
    if (metadata.isDirectory() && !metadata.isSymbolicLink()) await syncTreeDirectories(target);
  }
  await syncDirectory(root);
}

async function reserveNewDirectory(target: string): Promise<{ dev: number; ino: number }> {
  await mkdir(target, { mode: 0o700 });
  const stat = await lstat(target);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Restore destination reservation is unsafe');
  return { dev: stat.dev, ino: stat.ino };
}

async function removeOwnedEmptyDirectory(target: string, identity: { dev: number; ino: number }): Promise<void> {
  const current = await lstat(target);
  if (current.isDirectory() && !current.isSymbolicLink() && current.dev === identity.dev && current.ino === identity.ino && (await readdir(target)).length === 0) await rm(target);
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
    if (!after.isFile() || after.nlink !== 1 || before.dev !== after.dev || before.ino !== after.ino || after.size > maxBytes) throw new Error(`${label} changed while being read`);
    return await file.readFile();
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

function digest(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }
function ownedByCurrentUser(uid: number): boolean { return process.getuid === undefined || uid === process.getuid(); }
function isWithin(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
}
