import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { ProjectRepository } from './repository.ts';

const BACKUP_MANIFEST = 'backup-manifest-v1.json';
const WORKSPACE = 'workspace-v1.json';
const SOURCES = 'source-bytes';
const SOURCE_ID = /^file-[a-f0-9]{8}$/;
const HASH = /^[a-f0-9]{64}$/;
const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;
const DEFAULT_MAX_FILES = 20_000;
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;

const BackupFileSchema = z.object({ path: z.string().min(1).max(160), sha256: z.string().regex(HASH), sizeBytes: z.number().int().nonnegative().max(DEFAULT_MAX_BYTES) }).strict();
const BackupManifestSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal('folioweave-local-backup-v1'),
  backupId: z.string().uuid(),
  createdAt: z.string().datetime(),
  fileCount: z.number().int().positive().max(DEFAULT_MAX_FILES),
  totalBytes: z.number().int().nonnegative().max(DEFAULT_MAX_BYTES),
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

/**
 * Creates a copy-only, directory-based backup of one validated project workspace.
 * It refuses an existing destination and publishes its manifest last, so an interrupted
 * backup has no valid completion marker and cannot be restored as complete.
 */
export async function createLocalBackup(sourceRoot: string, destination: string, options: LocalBackupOptions = {}): Promise<LocalBackupResult> {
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

/** Restores to a new location only. It verifies every backup digest, then asks the normal
 * repository loader to validate workspace-to-source lineage before atomic publication. */
export async function restoreLocalBackup(backupRoot: string, destination: string, options: LocalBackupOptions = {}): Promise<LocalBackupResult> {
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
    await rename(staged, target);
    await chmod(target, 0o700);
    await syncDirectory(parent);
    return { backupId: manifest.backupId, fileCount: manifest.fileCount, totalBytes: manifest.totalBytes, manifestPath: join(backup, BACKUP_MANIFEST) };
  } catch (error) {
    await rm(staged, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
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
  if (!value || !isAbsolute(value)) throw new Error(`${label} must be absolute`);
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
