import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { type FileHandle, chmod, lstat, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  parseAndValidatePersistedWorkspace,
  type ValidatedPersistedWorkspace,
} from '../project-store-contract.ts';
import {
  APP_STORE_ROOTS,
  EMBEDDED_ARTIFACTS,
  HASH,
  SOURCE_ID,
  SOURCES,
  WORKSPACE,
  WORKSPACE_DB,
} from './backup-contracts.ts';

const APP_STORE_ROOT_SET: ReadonlySet<string> = new Set(APP_STORE_ROOTS);
const ARTIFACT_OBJECT_KINDS = new Set(['source', 'derivative', 'report']);
const ARTIFACT_BLOB_PATTERN = /^art_[a-f0-9-]{36}\.blob$/;
const NATIVE_JOB_FILES = new Set(['jobs.snapshot', 'jobs.journal']);
const NATIVE_JOB_RECOVERY_PATTERN = /^jobs\.recovery-tail\.[a-f0-9-]{36}$/;

function hasUnsafePathSegment(parts: string[]): boolean {
  return parts.some((part) => !part || part === '.' || part === '..');
}

function hasUnsafePathChars(value: string): boolean {
  return value.includes('\\') || value.includes('\0');
}

function isValidSourceBlobName(name: string): boolean {
  return name.endsWith('.blob') && SOURCE_ID.test(name.slice(0, -5));
}

function assertSafeApplicationRelativePath(value: string): string[] {
  if (typeof value !== 'string' || value.startsWith('/')) {
    throw new Error('Application backup contains an unsafe path');
  }
  if (hasUnsafePathChars(value)) {
    throw new Error('Application backup contains an unsafe path');
  }
  const parts = value.split('/');
  if (hasUnsafePathSegment(parts)) {
    throw new Error('Application backup contains an unsafe path');
  }
  return parts;
}

function isValidProjectsFilePath(parts: string[]): boolean {
  if (parts.length === 1) return parts[0] === WORKSPACE || parts[0] === WORKSPACE_DB;
  if (parts.length === 2 && parts[0] === SOURCES && isValidSourceBlobName(parts[1]!)) return true;
  if (parts.length === 2 && parts[0] === EMBEDDED_ARTIFACTS && parts[1] === 'artifact-manifest-v1.json') return true;
  return (
    parts.length === 4 &&
    parts[0] === EMBEDDED_ARTIFACTS &&
    parts[1] === 'objects' &&
    ARTIFACT_OBJECT_KINDS.has(parts[2]!) &&
    ARTIFACT_BLOB_PATTERN.test(parts[3]!)
  );
}

function isValidArtifactsFilePath(parts: string[]): boolean {
  if (parts.length === 1) return parts[0] === 'artifact-manifest-v1.json';
  return (
    parts.length === 3 &&
    parts[0] === 'objects' &&
    ARTIFACT_OBJECT_KINDS.has(parts[1]!) &&
    ARTIFACT_BLOB_PATTERN.test(parts[2]!)
  );
}

function isValidNativeJobsFilePath(parts: string[]): boolean {
  if (parts.length !== 1) return false;
  const name = parts[0]!;
  return NATIVE_JOB_FILES.has(name) || NATIVE_JOB_RECOVERY_PATTERN.test(name);
}

const APPLICATION_STORE_VALIDATORS: ReadonlyMap<string, (parts: string[]) => boolean> = new Map([
  ['projects-v1', isValidProjectsFilePath],
  ['artifacts-v1', isValidArtifactsFilePath],
  ['native-jobs-v1', isValidNativeJobsFilePath],
]);

export function validateApplicationFilePath(value: string): void {
  const [store, ...parts] = assertSafeApplicationRelativePath(value);
  const validator = store ? APPLICATION_STORE_VALIDATORS.get(store) : undefined;
  if (!validator || !validator(parts)) {
    throw new Error('Application backup contains an unsupported store path');
  }
}

function isValidApplicationDirectoryPath(target: { store: string; parts: string[] }): boolean {
  const { store, parts } = target;
  if (parts.length === 0) return APP_STORE_ROOT_SET.has(store);
  if (store === 'projects-v1') {
    if (parts.length === 1 && (parts[0] === SOURCES || parts[0] === EMBEDDED_ARTIFACTS)) return true;
    if (parts[0] === EMBEDDED_ARTIFACTS && parts[1] === 'objects') {
      return parts.length === 2 || (parts.length === 3 && ARTIFACT_OBJECT_KINDS.has(parts[2]!));
    }
    return false;
  }
  if (store === 'artifacts-v1' && parts[0] === 'objects') {
    return parts.length === 1 || (parts.length === 2 && ARTIFACT_OBJECT_KINDS.has(parts[1]!));
  }
  return false;
}

export function validateApplicationPath(value: string): void {
  const [store, ...parts] = assertSafeApplicationRelativePath(value);
  if (store && isValidApplicationDirectoryPath({ store, parts })) return;
  validateApplicationFilePath(value);
}

export function parseWorkspace(bytes: Buffer): ValidatedPersistedWorkspace {
  const validated = parseAndValidatePersistedWorkspace(bytes);
  for (const file of validated.workspace.files) {
    if (!HASH.test(file.sha256)) {
      throw new Error('Workspace manifest is invalid for backup');
    }
  }
  return validated;
}

export function validateBackupPath(value: string): void {
  if (value === WORKSPACE || value === WORKSPACE_DB) return;
  if (typeof value !== 'string' || value.startsWith('/') || hasUnsafePathChars(value)) {
    throw new Error('Backup manifest contains an unsafe path');
  }
  const parts = value.split('/');
  if (hasUnsafePathSegment(parts)) {
    throw new Error('Backup manifest contains an unsafe path');
  }
  if (parts.length === 2 && parts[0] === SOURCES && isValidSourceBlobName(parts[1]!)) return;
  if (parts.length === 2 && parts[0] === EMBEDDED_ARTIFACTS && parts[1] === 'artifact-manifest-v1.json') return;
  if (
    parts.length === 4 &&
    parts[0] === EMBEDDED_ARTIFACTS &&
    parts[1] === 'objects' &&
    ARTIFACT_OBJECT_KINDS.has(parts[2]!) &&
    ARTIFACT_BLOB_PATTERN.test(parts[3]!)
  ) {
    return;
  }
  throw new Error('Backup manifest contains an unsafe path');
}

export async function checkpointProjectSqlite(projectRoot: string): Promise<void> {
  const dbPath = join(projectRoot, WORKSPACE_DB);
  if (!(await exists(dbPath))) return;
  const stat = await lstat(dbPath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || !ownedByCurrentUser(stat.uid)) {
    throw new Error('Unsafe workspace database for backup');
  }
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    db.close();
  }
  await chmod(dbPath, 0o600);
}

export async function scanEmbeddedArtifactPaths(
  artifactRoot: string,
  prefix: string,
  maxFiles: number,
): Promise<Set<string>> {
  const paths = new Set<string>();
  const visit = async (current: string, relativePath: string): Promise<void> => {
    const metadata = await lstat(current);
    if (
      metadata.isSymbolicLink() ||
      (!metadata.isDirectory() && !metadata.isFile()) ||
      !ownedByCurrentUser(metadata.uid) ||
      (metadata.mode & 0o077) !== 0 ||
      (metadata.isFile() && metadata.nlink !== 1)
    ) {
      throw new Error(`Unsafe ${prefix} backup path`);
    }
    if (metadata.isDirectory()) {
      for (const name of (await readdir(current)).sort()) {
        await visit(join(current, name), `${relativePath}/${name}`);
      }
    } else {
      validateBackupPath(relativePath);
      paths.add(relativePath);
      if (paths.size > maxFiles) {
        throw new Error('Backup exceeds configured file or byte limit');
      }
    }
  };
  await visit(artifactRoot, prefix);
  return paths;
}

export function checkedLimit(value: number, ceiling: number, label: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Invalid ${label} limit`);
  }
  if (value < 1 || value > ceiling) {
    throw new Error(`Invalid ${label} limit`);
  }
  return value;
}

export function requireAbsolute(value: string, label: string): string {
  if (typeof value !== 'string' || !value) {
    throw new Error(`${label} must be absolute`);
  }
  if (value.includes('\0') || !isAbsolute(value)) {
    throw new Error(`${label} must be absolute`);
  }
  const resolved = resolve(value);
  if (resolved !== value) {
    throw new Error(`${label} must not contain traversal or noncanonical segments`);
  }
  return resolved;
}

function isOwnedDirectory(metadata: Stats): boolean {
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) return false;
  return ownedByCurrentUser(metadata.uid);
}

export async function requirePrivateDirectory(value: string, label: string): Promise<string> {
  const root = requireAbsolute(value, label);
  const metadata = await lstat(root);
  if (!isOwnedDirectory(metadata) || (metadata.mode & 0o077) !== 0) {
    throw new Error(`${label} must be an owner-only, owned, non-symlink directory`);
  }
  return await realpath(root);
}

export async function requireDirectory(value: string, label: string): Promise<string> {
  const root = requireAbsolute(value, label);
  const metadata = await lstat(root);
  if (!isOwnedDirectory(metadata)) {
    throw new Error(`${label} must be an owned, non-symlink directory`);
  }
  return await realpath(root);
}

function isOwnedPrivateRegularFile(check: { stat: Stats; maxBytes: number }): boolean {
  const { stat, maxBytes } = check;
  if (!stat.isFile() || stat.nlink !== 1) return false;
  if (stat.size > maxBytes || (stat.mode & 0o077) !== 0) return false;
  return ownedByCurrentUser(stat.uid);
}

function isSameInode(expected: Stats, actual: Stats): boolean {
  return expected.dev === actual.dev && expected.ino === actual.ino;
}

function isUnchangedPrivateFile(check: {
  before: Stats;
  after: Stats;
  maxBytes: number;
  byteLength?: number;
}): boolean {
  const { before, after, maxBytes, byteLength } = check;
  if (after.isSymbolicLink() || !isOwnedPrivateRegularFile({ stat: after, maxBytes })) return false;
  if (!isSameInode(before, after)) return false;
  return byteLength === undefined || after.size === byteLength;
}

async function readAndVerifyOpenPrivateFile(request: {
  file: FileHandle;
  filePath: string;
  before: Stats;
  maxBytes: number;
  label: string;
}): Promise<Buffer> {
  const { file, filePath, before, maxBytes, label } = request;
  const after = await file.stat();
  if (!isUnchangedPrivateFile({ before, after, maxBytes })) {
    throw new Error(`${label} changed while being read`);
  }
  const bytes = await file.readFile();
  if (bytes.length !== after.size) {
    throw new Error(`${label} changed while being read`);
  }
  const finalStat = await lstat(filePath);
  if (!isUnchangedPrivateFile({ before: after, after: finalStat, maxBytes, byteLength: bytes.length })) {
    throw new Error(`${label} changed while being read`);
  }
  return bytes;
}

export async function readPrivateFile(value: string, maxBytes: number, label: string): Promise<Buffer> {
  const before = await lstat(value);
  if (before.isSymbolicLink() || !isOwnedPrivateRegularFile({ stat: before, maxBytes })) {
    throw new Error(`${label} is unsafe or exceeds the supported size limit`);
  }
  const file = await open(value, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    return await readAndVerifyOpenPrivateFile({ file, filePath: value, before, maxBytes, label });
  } finally {
    await file.close();
  }
}

export async function writePrivateFile(filePath: string, bytes: Buffer): Promise<void> {
  const file = await open(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
  await chmod(filePath, 0o600);
}

export async function syncDirectory(value: string): Promise<void> {
  const file = await open(value, constants.O_RDONLY);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function syncTreeDirectories(root: string): Promise<void> {
  for (const name of await readdir(root)) {
    const target = join(root, name);
    const metadata = await lstat(target);
    if (metadata.isDirectory() && !metadata.isSymbolicLink()) {
      await syncTreeDirectories(target);
    }
  }
  await syncDirectory(root);
}

function isEnoentError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  return 'code' in error && error.code === 'ENOENT';
}

export async function exists(value: string): Promise<boolean> {
  try {
    await lstat(value);
    return true;
  } catch (error) {
    if (isEnoentError(error)) return false;
    throw error;
  }
}

export function digest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function ownedByCurrentUser(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
}

export function isWithin(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
}
