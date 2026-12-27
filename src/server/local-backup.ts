import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, unlinkSync, writeSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { homedir, hostname as osHostname } from 'node:os';
import { chmod, lstat, mkdir, open, readdir, realpath, rename, rm, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { ApprovalClaimEventSchema, type ApprovalClaimEvent } from './approval-claim-journal.ts';
import {
  streamCopyAndHashPrivateFile,
  streamCopyAndHashPrivateFileWithIdentity,
  streamHashPrivateFileWithIdentity,
  verifyAndNormalizeApplicationPayload,
  verifyProjectStore,
  type BackupPayloadFileEntry,
  type RepositoryDryRunResult,
  type VerifiedFileDigest,
} from './backup-verifier.ts';
import {
  PROJECT_SOURCE_FILE_ID,
  classifySourceBlobEntries,
  parseAndValidatePersistedWorkspace,
  projectSourceBlobFileName,
  type ValidatedPersistedWorkspace,
} from './project-store-contract.ts';

const BACKUP_MANIFEST = 'backup-manifest-v1.json';
const WORKSPACE = 'workspace-v1.json';
const SOURCES = 'source-bytes';
const SOURCE_ID = PROJECT_SOURCE_FILE_ID;
const HASH = /^[a-f0-9]{64}$/;
const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;
const DEFAULT_MAX_FILES = 20_000;
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const MAX_LEASE_LOCK_BYTES = 4096;
const APPLICATION_MANIFEST = 'application-backup-manifest-v1.json';
const APPLICATION_FORMAT = 'folioweave-application-backup-v1';
const APPLICATION_RESTORE_STATE = 'application-restore-state-v1.json';
const AUDIT_ARCHIVE_ROOT = 'audit-archive-v1';
const AUDIT_ARCHIVE_FILE = 'audit-archive-v1.json';
const AUDIT_ARCHIVE_PATH = `${AUDIT_ARCHIVE_ROOT}/${AUDIT_ARCHIVE_FILE}`;
const APP_STORE_ROOTS = ['projects-v1', 'artifacts-v1', 'native-jobs-v1'] as const;
const APP_PAYLOAD_ROOTS = [...APP_STORE_ROOTS, AUDIT_ARCHIVE_ROOT] as const;
const TERMINAL_EXECUTION_RUN_STATES = new Set(['succeeded', 'failed', 'retired']);
const TERMINAL_APPROVAL_CLAIM_STATES = new Set(['reconciled_completed', 'reconciled_aborted', 'rejected_before_consume']);
const TERMINAL_DURABLE_RECOVERY_STATES = new Set(['COMPLETED', 'RECONCILED', 'FAILED']);
const ZERO_DIGEST = '0'.repeat(64);
export const APP_DISPOSITIONS = [
  { id: 'projects', disposition: 'included-and-validated' },
  { id: 'artifacts', disposition: 'included-and-validated' },
  { id: 'native-jobs', disposition: 'included-recovered-no-replay' },
  { id: 'native-job-writer-lock', disposition: 'refuse-if-present' },
  { id: 'execution-authority-v1', disposition: 'excluded-reprovision-required' },
  { id: 'approval-claims-v1', disposition: 'excluded-reauthorize' },
  { id: 'native-approval-hmac.key', disposition: 'excluded-rotate-key' },
  { id: 'audit-archive', disposition: 'included-readonly-audit-archive' },
  { id: 'approvals', disposition: 'excluded-reauthorize' },
  { id: 'native-discovery', disposition: 'excluded-recreate-empty' },
  { id: 'native-materializations', disposition: 'excluded-regenerable-copies' },
  { id: 'native-worker-locks', disposition: 'excluded-ephemeral' },
  { id: 'external-configured-stores', disposition: 'excluded-not-under-data-root' },
  { id: 'other-data-root-entries', disposition: 'excluded-unclassified' },
] as const;

export const AuditArchiveSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal('folioweave-audit-archive-v1'),
  exportedAt: z.string().datetime(),
  readOnly: z.literal(true),
  executionAuthority: z.object({
    present: z.boolean(),
    generation: z.string().min(1).nullable(),
    runs: z.array(z.object({
      runId: z.string().min(1),
      productionRunId: z.string().min(1),
      actorId: z.string().min(1),
      scopeJson: z.string(),
      scopeDigest: z.string().regex(HASH),
      state: z.enum(['succeeded', 'failed', 'retired']),
      retirementDigest: z.string().regex(HASH).nullable(),
    }).strict()),
    retirements: z.array(z.object({
      retirementDigest: z.string().regex(HASH),
      runId: z.string().min(1),
      approvalId: z.string().min(1),
      admissionId: z.string().min(1).nullable(),
      reservationId: z.string().min(1).nullable(),
      recordJson: z.string(),
    }).strict()),
    audit: z.array(z.object({
      seq: z.number().int().positive(),
      at: z.number().int().nonnegative(),
      event: z.string().min(1),
      runId: z.string().min(1),
      detail: z.string(),
    }).strict()),
  }).strict(),
  approvalClaims: z.object({
    present: z.boolean(),
    events: z.array(ApprovalClaimEventSchema),
  }).strict(),
}).strict();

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
  onFileHashed?: (event: { path: string; phase: 'transfer' | 'verify' | 'delta-rehash' }) => void;
  /** Run a bounded read-only ProjectRepository load on restore (default true). */
  dryRunRepositoryLoad?: boolean;
  maxDryRunBlobBytes?: number;
  onRepositoryDryRun?: (result: RepositoryDryRunResult) => void;
  /** Deterministic fault points used by focused recovery/atomicity tests. */
  fault?: (point: RestoreFaultPoint) => void | Promise<void>;
}

export interface LocalBackupResult {
  backupId: string;
  fileCount: number;
  totalBytes: number;
  manifestPath: string;
  /** Present for restores; records source-byte verification separately from repository-load validation. */
  projectStoreVerification?: {
    verifiedBlobTotalBytes: number;
    repositoryDryRun: RepositoryDryRunResult;
  };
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
 * - The integrity guarantee assumes the documented coordinated-writer model throughout backup
 *   creation and publication. Arbitrary non-cooperating mutation after final verification,
 *   including before completion-manifest publication, is outside that guarantee; subsequent
 *   restore verification remains responsible for detecting persisted-content mismatches. This
 *   does not claim immunity to sub-atomic kernel TOCTOU during the manifest write itself.
 * - Mid-flight cooperative cancellation (`AbortSignal`) is unsupported; thrown errors fail closed
 *   without creating a completion manifest.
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
  const validatedWorkspace = parseWorkspace(workspaceBytes);
  const sourceDir = join(source, SOURCES);
  await requirePrivateDirectory(sourceDir, 'source bytes directory');
  const entries = await readdir(sourceDir);
  const { presentBlobFiles, missingRequiredFileIds, untrackedEntries } = classifySourceBlobEntries(validatedWorkspace.filesById, entries);
  if (missingRequiredFileIds.length > 0 || untrackedEntries.length > 0) {
    throw new Error('Source bytes directory is incomplete or contains untracked entries');
  }
  const expectedTotalBytes = workspaceBytes.length + presentBlobFiles.reduce((sum, file) => sum + file.sizeBytes, 0);
  const expectedFileCount = presentBlobFiles.length + 1;
  if (expectedFileCount > maxFiles || expectedTotalBytes > maxBytes) throw new Error('Backup exceeds configured file or byte limit');

  // mkdir is the exclusive reservation; partial backups remain clearly incomplete rather
  // than being silently overwritten or removed after an interrupted write.
  await mkdir(target, { mode: 0o700 });
  await chmod(target, 0o700);
  try {
    const canonicalTarget = await realpath(target);
    if (isWithin(source, canonicalTarget)) throw new Error('Unsafe backup destination');
    await mkdir(join(target, SOURCES), { mode: 0o700 });
    const files: BackupPayloadFileEntry[] = [];
    const verifiedDigests = new Map<string, VerifiedFileDigest>();
    const expectedIdentities = new Map<string, { dev: number; ino: number }>();
    let totalBytes = 0;

    const workspaceDigest = await streamCopyAndHashPrivateFileWithIdentity(join(source, WORKSPACE), join(target, WORKSPACE), Math.min(maxBytes, MAX_MANIFEST_BYTES), WORKSPACE);
    options.onFileHashed?.({ path: WORKSPACE, phase: 'transfer' });
    totalBytes += workspaceDigest.sizeBytes;
    if (totalBytes > maxBytes) throw new Error('Backup exceeds configured file or byte limit');
    files.push({ path: WORKSPACE, sizeBytes: workspaceDigest.sizeBytes, sha256: workspaceDigest.sha256 });
    verifiedDigests.set(WORKSPACE, { sizeBytes: workspaceDigest.sizeBytes, sha256: workspaceDigest.sha256 });
    expectedIdentities.set(WORKSPACE, { dev: workspaceDigest.dev, ino: workspaceDigest.ino });

    for (const metadata of presentBlobFiles) {
      const id = metadata.fileId;
      const blobName = projectSourceBlobFileName(id);
      const relPath = `${SOURCES}/${blobName}`;
      const remainingBytes = maxBytes - totalBytes;
      if (metadata.sizeBytes > remainingBytes) throw new Error('Backup exceeds configured file or byte limit');
      const copied = await streamCopyAndHashPrivateFileWithIdentity(join(sourceDir, blobName), join(target, SOURCES, blobName), remainingBytes, `source ${id}`);
      options.onFileHashed?.({ path: relPath, phase: 'transfer' });
      if (copied.sizeBytes !== metadata.sizeBytes || copied.sha256 !== metadata.sha256) throw new Error(`Source integrity check failed: ${id}`);
      totalBytes += copied.sizeBytes;
      files.push({ path: relPath, sizeBytes: copied.sizeBytes, sha256: copied.sha256 });
      verifiedDigests.set(relPath, { sizeBytes: copied.sizeBytes, sha256: copied.sha256 });
      expectedIdentities.set(relPath, { dev: copied.dev, ino: copied.ino });
      if (files.length > maxFiles || totalBytes > maxBytes) throw new Error('Backup exceeds configured file or byte limit');
    }

    // The standalone verifier validates manifest schema, source identities, lineage and
    // persisted digests in O(1) memory, and optionally runs a bounded read-only dry-run.
    await verifyProjectStore(target, {
      verifiedDigests,
      maxFileBytes: maxBytes,
      onFileHashed: options.onFileHashed ? (relPath) => options.onFileHashed!({ path: relPath, phase: 'verify' }) : undefined,
      dryRunRepositoryLoad: options.dryRunRepositoryLoad ?? false,
      maxDryRunBlobBytes: options.maxDryRunBlobBytes,
      onRepositoryDryRun: options.onRepositoryDryRun,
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
  const validatedWorkspace = parseWorkspace(workspaceBytes);
  const manifestSourceNames = manifest.files
    .filter(file => file.path.startsWith(`${SOURCES}/`))
    .map(file => file.path.slice(SOURCES.length + 1));
  const { missingRequiredFileIds, untrackedEntries } = classifySourceBlobEntries(validatedWorkspace.filesById, manifestSourceNames);
  if (missingRequiredFileIds.length > 0 || untrackedEntries.length > 0 || manifest.files.length !== manifestSourceNames.length + 1) {
    throw new Error('Backup is incomplete or contains unexpected files');
  }
  const manifestSourceNameSet = new Set(manifestSourceNames);
  const backupSourceDir = join(backup, SOURCES);
  await requirePrivateDirectory(backupSourceDir, 'backup source directory');
  const directoryEntries = await readdir(backupSourceDir);
  if (directoryEntries.length !== manifestSourceNameSet.size || directoryEntries.some(name => !manifestSourceNameSet.has(name))) {
    throw new Error('Backup source directory is incomplete or contains unexpected files');
  }

  const staged = join(parent, `.${target.split(sep).at(-1)}.restore-${randomUUID()}`);
  let stagedCreated = false;
  try {
    await mkdir(staged, { mode: 0o700 });
    stagedCreated = true;
    await mkdir(join(staged, SOURCES), { mode: 0o700 });
    const verifiedDigests = new Map<string, VerifiedFileDigest>();
    for (const item of manifest.files) {
      const sourcePath = item.path === WORKSPACE ? join(backup, WORKSPACE) : join(backup, SOURCES, item.path.slice(SOURCES.length + 1));
      const destinationPath = item.path === WORKSPACE ? join(staged, WORKSPACE) : join(staged, SOURCES, item.path.slice(SOURCES.length + 1));
      const copied = await streamCopyAndHashPrivateFile(sourcePath, destinationPath, maxBytes, `backup payload ${item.path}`);
      options.onFileHashed?.({ path: item.path, phase: 'transfer' });
      if (copied.sizeBytes !== item.sizeBytes || copied.sha256 !== item.sha256) throw new Error(`Backup payload integrity check failed: ${item.path}`);
      verifiedDigests.set(item.path, copied);
    }
    await syncDirectory(join(staged, SOURCES));
    await syncDirectory(staged);
    const projectStoreResult = await verifyProjectStore(staged, {
      verifiedDigests,
      maxFileBytes: maxBytes,
      onFileHashed: options.onFileHashed ? (relPath) => options.onFileHashed!({ path: relPath, phase: 'verify' }) : undefined,
      dryRunRepositoryLoad: options.dryRunRepositoryLoad ?? true,
      maxDryRunBlobBytes: options.maxDryRunBlobBytes,
      onRepositoryDryRun: options.onRepositoryDryRun,
    });
    await publishStagedRestore(parent, staged, target, options);
    return {
      backupId: manifest.backupId,
      fileCount: manifest.fileCount,
      totalBytes: manifest.totalBytes,
      manifestPath: join(backup, BACKUP_MANIFEST),
      projectStoreVerification: {
        verifiedBlobTotalBytes: projectStoreResult.verifiedBlobTotalBytes,
        repositoryDryRun: projectStoreResult.dryRun,
      },
    };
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
 * Creates a cold, application-wide snapshot of the supported authoritative data stores and a read-only audit archive.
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
  const source = await requirePrivateDirectory(dataRoot, 'application data root');
  const targetInput = requireAbsolute(destination, 'application backup destination');
  const targetParent = await requireDirectory(dirname(targetInput), 'backup parent');
  const target = join(targetParent, basename(targetInput));
  if (isWithin(source, target) || isWithin(target, source)) throw new Error('Application backup destination must be outside the data root');
  if (await exists(target)) throw new Error('Application backup destination already exists');
  const lease = await acquireLocalDataLease(source);
  try {
    const nowIso = (options.now ?? (() => new Date()))().toISOString();
    const auditArchiveBytes = await inspectQuiescenceAndBuildAuditArchive(source, nowIso);
    await mkdir(target, { mode: 0o700 });
    await chmod(target, 0o700);
    const payload = join(target, 'payload');
    await mkdir(payload, { mode: 0o700 });
    const state: ApplicationTransferState = { fileMap: new Map(), identityMap: new Map(), totalBytes: 0 };
    for (const storeRoot of APP_STORE_ROOTS) {
      const from = join(source, storeRoot);
      const to = join(payload, storeRoot);
      await requirePrivateDirectory(from, `${storeRoot} store`);
      await collectApplicationStore(from, to, storeRoot, state, maxBytes, maxFiles, options.onFileHashed);
    }
    if (state.fileMap.size + 1 > maxFiles || state.totalBytes + auditArchiveBytes.length > maxBytes) {
      throw new Error('Application backup exceeds configured file or byte limit');
    }
    const auditArchiveDir = join(payload, AUDIT_ARCHIVE_ROOT);
    await mkdir(auditArchiveDir, { mode: 0o700 });
    const auditArchivePath = join(auditArchiveDir, AUDIT_ARCHIVE_FILE);
    await writeReadOnlyPrivateFile(auditArchivePath, auditArchiveBytes);
    const auditArchiveIdentity = await streamHashPrivateFileWithIdentity(auditArchivePath, maxBytes - state.totalBytes, AUDIT_ARCHIVE_PATH);
    options.onFileHashed?.({ path: AUDIT_ARCHIVE_PATH, phase: 'transfer' });
    state.totalBytes += auditArchiveIdentity.sizeBytes;
    state.fileMap.set(AUDIT_ARCHIVE_PATH, { path: AUDIT_ARCHIVE_PATH, sizeBytes: auditArchiveIdentity.sizeBytes, sha256: auditArchiveIdentity.sha256 });
    state.identityMap.set(AUDIT_ARCHIVE_PATH, { dev: auditArchiveIdentity.dev, ino: auditArchiveIdentity.ino });

    if (state.fileMap.size === 0) throw new Error('Application backup has no durable payload');
    if (state.totalBytes > maxBytes || state.fileMap.size > maxFiles) throw new Error('Application backup exceeds configured file or byte limit');

    const { modifiedPaths, addedPaths } = await verifyAndNormalizeApplicationPayload(payload, {
      verifiedDigests: state.fileMap,
      maxFileBytes: maxBytes,
      onFileHashed: options.onFileHashed ? (relPath) => options.onFileHashed!({ path: relPath, phase: 'verify' }) : undefined,
      dryRunRepositoryLoad: options.dryRunRepositoryLoad ?? false,
      maxDryRunBlobBytes: options.maxDryRunBlobBytes,
      onRepositoryDryRun: options.onRepositoryDryRun,
    });

    // Delta re-hash only files modified or newly created during normalization.
    const deltaPaths = [...new Set([...modifiedPaths, ...addedPaths])].sort();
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

    const normalizedFiles = [...state.fileMap.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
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
      createdAt: nowIso,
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
  if (payloadRoots.join('\0') !== [...APP_PAYLOAD_ROOTS].sort().join('\0')) {
    throw new Error('Application backup payload has missing or unexpected store roots');
  }
  for (const storeRoot of APP_PAYLOAD_ROOTS) await requirePrivateDirectory(join(payload, storeRoot), `${storeRoot} backup store`);
  const onDiskPaths = await scanApplicationPayloadPaths(payload, maxFiles);
  if (onDiskPaths.size !== manifest.files.length) {
    throw new Error('Application backup payload is incomplete or contains unmanifested files');
  }
  for (const relPath of onDiskPaths) {
    if (!seen.has(relPath)) {
      throw new Error('Application backup payload is incomplete or contains unmanifested files');
    }
  }
  if (!seen.has(AUDIT_ARCHIVE_PATH)) {
    throw new Error('Application backup payload is missing the required audit archive');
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
    for (const storeRoot of APP_PAYLOAD_ROOTS) await mkdir(join(staged, storeRoot), { mode: 0o700 });
    // A restored projects store includes its source-byte directory even when its
    // workspace has no required or retained source blobs. Keep this mutation in
    // the authorized restore staging path, not in the read-only verifier.
    await mkdir(join(staged, 'projects-v1', SOURCES), { mode: 0o700 });
    const verifiedDigests = new Map<string, VerifiedFileDigest>();
    let streamedBytes = 0;
    for (const file of manifest.files) {
      const sourcePath = join(payload, ...file.path.split('/'));
      const destinationPath = join(staged, ...file.path.split('/'));
      await mkdir(dirname(destinationPath), { recursive: true, mode: 0o700 });
      const copied = await streamCopyAndHashPrivateFile(sourcePath, destinationPath, maxBytes - streamedBytes, file.path);
      if (file.path === AUDIT_ARCHIVE_PATH) {
        await chmod(destinationPath, 0o400);
      }
      options.onFileHashed?.({ path: file.path, phase: 'transfer' });
      if (copied.sizeBytes !== file.sizeBytes || copied.sha256 !== file.sha256) {
        throw new Error(`Application backup payload integrity check failed: ${file.path}`);
      }
      streamedBytes += copied.sizeBytes;
      verifiedDigests.set(file.path, copied);
    }
    if (streamedBytes !== totalBytes) {
      throw new Error('Application backup has inconsistent size metadata');
    }
    const payloadVerification = await verifyAndNormalizeApplicationPayload(staged, {
      verifiedDigests,
      maxFileBytes: maxBytes,
      onFileHashed: options.onFileHashed ? (relPath) => options.onFileHashed!({ path: relPath, phase: 'verify' }) : undefined,
      dryRunRepositoryLoad: options.dryRunRepositoryLoad ?? true,
      maxDryRunBlobBytes: options.maxDryRunBlobBytes,
      onRepositoryDryRun: options.onRepositoryDryRun,
    });
    await validateAuditArchivePayload(staged);
    await writePrivateFile(join(staged, APPLICATION_RESTORE_STATE), Buffer.from(JSON.stringify({
      schemaVersion: 1,
      format: 'folioweave-restore-state-v1',
      approvalStoreId: randomUUID(),
      authorizationResetRequired: true,
      executionAuthorityReprovisionRequired: true,
      approvalHmacKeyRotationRequired: true,
      restoredAt: (options.now ?? (() => new Date()))().toISOString(),
      backupId: manifest.backupId,
    })));
    await syncTreeDirectories(staged);
    await publishStagedRestore(parent, staged, target, options);
    return {
      backupId: manifest.backupId,
      fileCount: manifest.fileCount,
      totalBytes,
      manifestPath,
      projectStoreVerification: payloadVerification.projectStoreVerification,
    };
  } catch (error) {
    if (stagedCreated && !(error instanceof RestorePostPublishSyncError)) {
      await rm(staged, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  } finally { await lease.release(); }
}

interface ApplicationTransferState {
  fileMap: Map<string, BackupPayloadFileEntry>;
  identityMap: Map<string, { dev: number; ino: number }>;
  totalBytes: number;
}

async function collectApplicationStore(
  source: string,
  destination: string,
  storeRoot: string,
  state: ApplicationTransferState,
  maxBytes: number,
  maxFiles: number,
  onFileHashed?: LocalBackupOptions['onFileHashed'],
): Promise<void> {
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
    const path = `${storeRoot}/${relativePath}`;
    if (state.fileMap.size + 1 > maxFiles) throw new Error('Application backup exceeds configured file or byte limit');
    const remainingBytes = maxBytes - state.totalBytes;
    if (metadata.size > remainingBytes) throw new Error('Application backup exceeds configured file or byte limit');
    const destinationPath = join(destination, ...relativePath.split('/'));
    await mkdir(dirname(destinationPath), { recursive: true, mode: 0o700 });
    const copied = await streamCopyAndHashPrivateFileWithIdentity(current, destinationPath, remainingBytes, path);
    onFileHashed?.({ path, phase: 'transfer' });
    state.totalBytes += copied.sizeBytes;
    state.fileMap.set(path, { path, sizeBytes: copied.sizeBytes, sha256: copied.sha256 });
    state.identityMap.set(path, { dev: copied.dev, ino: copied.ino });
    if (state.fileMap.size > maxFiles || state.totalBytes > maxBytes) throw new Error('Application backup exceeds configured file or byte limit');
  };
  for (const name of (await readdir(source)).sort()) {
    validateApplicationPath(`${storeRoot}/${name}`);
    await visit(join(source, name), name);
  }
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

async function validateAuditArchivePayload(payload: string): Promise<void> {
  await requirePrivateDirectory(join(payload, AUDIT_ARCHIVE_ROOT), `restored ${AUDIT_ARCHIVE_ROOT} store`);
  const auditArchiveBytes = await readPrivateFile(join(payload, AUDIT_ARCHIVE_ROOT, AUDIT_ARCHIVE_FILE), MAX_MANIFEST_BYTES, 'audit archive');
  try {
    AuditArchiveSchema.parse(JSON.parse(auditArchiveBytes.toString('utf8')));
  } catch {
    throw new Error('Audit archive payload is invalid');
  }
}

async function inspectDurableRecoveryBarriers(rootDir: string, maxBytes: number): Promise<void> {
  const recoveryDir = join(rootDir, '.local', 'artifacts', 'recovery');
  if (!(await exists(recoveryDir))) return;
  await requirePrivateDirectory(recoveryDir, 'durable recovery store');
  const entries = (await readdir(recoveryDir)).sort();
  for (const name of entries) {
    if (!name.startsWith('job-') || !name.endsWith('.json')) continue;
    const bytes = await readPrivateFile(join(recoveryDir, name), maxBytes, `durable recovery record ${name}`);
    let record: { jobId?: unknown; state?: unknown; barrierActive?: unknown };
    try {
      const parsed = JSON.parse(bytes.toString('utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      record = parsed as { jobId?: unknown; state?: unknown; barrierActive?: unknown };
    } catch {
      throw new Error(`Application backup refused: corrupt DurableRecoveryStore record (${name})`);
    }
    const state = typeof record.state === 'string' ? record.state : '';
    if (record.barrierActive === true || state === 'UNKNOWN_RECOVERY_BARRIER' || !TERMINAL_DURABLE_RECOVERY_STATES.has(state)) {
      throw new Error(
        `Application backup refused: active DurableRecoveryStore barrier or unresolved recovery job (${String(record.jobId ?? name)}, state=${state || 'unknown'})`,
      );
    }
  }
}

async function inspectQuiescenceAndBuildAuditArchive(source: string, exportedAt: string): Promise<Buffer> {
  await inspectDurableRecoveryBarriers(source, MAX_MANIFEST_BYTES);

  const authorityRoot = join(source, 'execution-authority-v1');
  let authorityPresent = false;
  let generation: string | null = null;
  const runs: z.infer<typeof AuditArchiveSchema>['executionAuthority']['runs'] = [];
  const retirements: z.infer<typeof AuditArchiveSchema>['executionAuthority']['retirements'] = [];
  const auditRows: z.infer<typeof AuditArchiveSchema>['executionAuthority']['audit'] = [];

  if (await exists(authorityRoot)) {
    const canonicalAuthorityRoot = await requirePrivateDirectory(authorityRoot, 'execution-authority-v1 store');
    if (await exists(join(canonicalAuthorityRoot, '.execution-authority-provisioning.lock'))) {
      throw new Error('Application backup refused: execution-authority-v1 provisioning lock is active');
    }
    await inspectDurableRecoveryBarriers(canonicalAuthorityRoot, MAX_MANIFEST_BYTES);

    const dbPath = join(canonicalAuthorityRoot, 'execution-authority-v1.sqlite');
    if (await exists(dbPath)) {
      const dbStat = await lstat(dbPath);
      if (!dbStat.isFile() || dbStat.isSymbolicLink() || dbStat.nlink !== 1 || (dbStat.mode & 0o077) !== 0 || !ownedByCurrentUser(dbStat.uid)) {
        throw new Error('Application backup refused: execution-authority-v1.sqlite is unsafe');
      }
      authorityPresent = true;
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const idRow = db.prepare('SELECT generation FROM identity WHERE singleton=1').get() as Record<string, unknown> | undefined;
        if (!idRow || typeof idRow.generation !== 'string' || idRow.generation.length === 0) {
          throw new Error('Application backup refused: execution-authority-v1 identity metadata is invalid');
        }
        generation = idRow.generation;

        const unresolvedRun = db.prepare(
          "SELECT run_id, state FROM runs WHERE state NOT IN ('succeeded', 'failed', 'retired') ORDER BY run_id ASC LIMIT 1",
        ).get() as Record<string, unknown> | undefined;
        if (unresolvedRun) {
          throw new Error(
            `Application backup refused: unresolved execution-authority run exists (runId=${String(unresolvedRun.run_id)}, state=${String(unresolvedRun.state)})`,
          );
        }

        const activeReservation = db.prepare(
          "SELECT reservation_id, state, host_slot FROM reservations WHERE host_slot IS NOT NULL OR state NOT IN ('succeeded', 'failed', 'retired') ORDER BY reservation_id ASC LIMIT 1",
        ).get() as Record<string, unknown> | undefined;
        if (activeReservation) {
          throw new Error(
            `Application backup refused: active execution-authority reservation exists (reservationId=${String(activeReservation.reservation_id)}, state=${String(activeReservation.state)})`,
          );
        }

        const unresolvedAdmission = db.prepare(
          "SELECT admission_id, state FROM admissions WHERE state NOT IN ('succeeded', 'failed', 'retired') ORDER BY admission_id ASC LIMIT 1",
        ).get() as Record<string, unknown> | undefined;
        if (unresolvedAdmission) {
          throw new Error(
            `Application backup refused: unresolved execution-authority admission exists (admissionId=${String(unresolvedAdmission.admission_id)}, state=${String(unresolvedAdmission.state)})`,
          );
        }

        const runRows = db.prepare(
          'SELECT run_id, production_run_id, actor_id, scope_json, scope_digest, state, retirement_digest FROM runs ORDER BY run_id ASC',
        ).all() as Array<Record<string, unknown>>;
        for (const row of runRows) {
          const state = String(row.state);
          if (!TERMINAL_EXECUTION_RUN_STATES.has(state)) {
            throw new Error(`Application backup refused: non-terminal execution-authority run (${String(row.run_id)})`);
          }
          runs.push({
            runId: String(row.run_id),
            productionRunId: String(row.production_run_id),
            actorId: String(row.actor_id),
            scopeJson: String(row.scope_json),
            scopeDigest: String(row.scope_digest),
            state: state as 'succeeded' | 'failed' | 'retired',
            retirementDigest: row.retirement_digest === null ? null : String(row.retirement_digest),
          });
        }

        const retirementRows = db.prepare(
          'SELECT retirement_digest, run_id, approval_id, admission_id, reservation_id, record_json FROM retirements ORDER BY retirement_digest ASC',
        ).all() as Array<Record<string, unknown>>;
        for (const row of retirementRows) {
          retirements.push({
            retirementDigest: String(row.retirement_digest),
            runId: String(row.run_id),
            approvalId: String(row.approval_id),
            admissionId: row.admission_id === null ? null : String(row.admission_id),
            reservationId: row.reservation_id === null ? null : String(row.reservation_id),
            recordJson: String(row.record_json),
          });
        }

        const exportedAuditRows = db.prepare(
          'SELECT seq, at, event, run_id, detail FROM audit ORDER BY seq ASC',
        ).all() as Array<Record<string, unknown>>;
        for (const row of exportedAuditRows) {
          auditRows.push({
            seq: Number(row.seq),
            at: Number(row.at),
            event: String(row.event),
            runId: String(row.run_id),
            detail: String(row.detail),
          });
        }
      } finally {
        db.close();
      }
    }
  }

  const claimsRoot = join(source, 'approval-claims-v1');
  let claimsPresent = false;
  const claimEvents: ApprovalClaimEvent[] = [];

  if (await exists(claimsRoot)) {
    const canonicalClaimsRoot = await requirePrivateDirectory(claimsRoot, 'approval-claims-v1 store');
    if (await exists(join(canonicalClaimsRoot, 'claims.writer-lock'))) {
      throw new Error('Application backup refused: approval-claims-v1 writer lock is active');
    }
    const journalPath = join(canonicalClaimsRoot, 'approval-claims.journal');
    if (await exists(journalPath)) {
      claimsPresent = true;
      const bytes = await readPrivateFile(journalPath, MAX_MANIFEST_BYTES, 'approval-claims-v1 journal');
      if (bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a) {
        throw new Error('Application backup refused: approval-claims-v1 journal has an unrecovered torn tail');
      }
      const lines = bytes.toString('utf8').split('\n').filter(Boolean);
      let expectedSequence = 1;
      let expectedPreviousDigest = ZERO_DIGEST;
      const latestClaimState = new Map<string, string>();
      for (const line of lines) {
        let parsed: ApprovalClaimEvent;
        try {
          parsed = ApprovalClaimEventSchema.parse(JSON.parse(line));
        } catch {
          throw new Error('Application backup refused: approval-claims-v1 journal contains an invalid event');
        }
        if (parsed.sequence !== expectedSequence || parsed.previousDigest !== expectedPreviousDigest) {
          throw new Error('Application backup refused: approval-claims-v1 journal hash chain is inconsistent');
        }
        expectedSequence += 1;
        expectedPreviousDigest = parsed.digest;
        latestClaimState.set(parsed.claimId, parsed.state);
        claimEvents.push(parsed);
      }
      for (const [claimId, state] of latestClaimState.entries()) {
        if (!TERMINAL_APPROVAL_CLAIM_STATES.has(state)) {
          throw new Error(
            `Application backup refused: active approval claim requires reconciliation (claimId=${claimId}, state=${state})`,
          );
        }
      }
    }
  }

  const archive = AuditArchiveSchema.parse({
    schemaVersion: 1,
    format: 'folioweave-audit-archive-v1',
    exportedAt,
    readOnly: true,
    executionAuthority: {
      present: authorityPresent,
      generation,
      runs,
      retirements,
      audit: auditRows,
    },
    approvalClaims: {
      present: claimsPresent,
      events: claimEvents,
    },
  });
  const archiveBytes = Buffer.from(JSON.stringify(archive));
  if (archiveBytes.length > MAX_MANIFEST_BYTES) {
    throw new Error('Audit archive exceeds the supported size limit');
  }
  return archiveBytes;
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
  if (store === AUDIT_ARCHIVE_ROOT) {
    if (parts.length === 1 && parts[0] === AUDIT_ARCHIVE_FILE) return;
  }
  throw new Error('Application backup contains an unsupported store path');
}

function validateApplicationPath(value: string): void {
  if (typeof value !== 'string' || value.includes('\\') || value.includes('\0') || value.startsWith('/') || value.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Application backup contains an unsafe path');
  const [store, ...parts] = value.split('/');
  if (APP_PAYLOAD_ROOTS.includes(store as typeof APP_PAYLOAD_ROOTS[number]) && parts.length === 0) return;
  if (store === 'projects-v1' && parts.length === 1 && parts[0] === SOURCES) return;
  if (store === 'artifacts-v1' && parts.length === 1 && parts[0] === 'objects') return;
  if (store === 'artifacts-v1' && parts.length === 2 && parts[0] === 'objects' && ['source', 'derivative', 'report'].includes(parts[1]!)) return;
  validateApplicationFilePath(value);
}

function parseWorkspace(bytes: Buffer): ValidatedPersistedWorkspace {
  const validated = parseAndValidatePersistedWorkspace(bytes);
  for (const file of validated.workspace.files) {
    if (!HASH.test(file.sha256)) {
      throw new Error('Workspace manifest is invalid for backup');
    }
  }
  return validated;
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

async function writeReadOnlyPrivateFile(filePath: string, bytes: Buffer): Promise<void> {
  const file = await open(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
  await chmod(filePath, 0o400);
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
