import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  parseAndValidatePersistedWorkspace,
  type ValidatedPersistedWorkspace,
} from '../project-store-contract.ts';
import {
  APP_STORE_ROOTS,
  HASH,
  SOURCE_ID,
  SOURCES,
  WORKSPACE,
} from './backup-contracts.ts';

function assertSafeApplicationRelativePath(value: string): string[] {
  if (
    typeof value !== 'string' ||
    value.includes('\\') ||
    value.includes('\0') ||
    value.startsWith('/') ||
    value.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    throw new Error('Application backup contains an unsafe path');
  }
  return value.split('/');
}

export function validateApplicationFilePath(value: string): void {
  const [store, ...parts] = assertSafeApplicationRelativePath(value);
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

export function validateApplicationPath(value: string): void {
  const [store, ...parts] = assertSafeApplicationRelativePath(value);
  if (APP_STORE_ROOTS.includes(store as (typeof APP_STORE_ROOTS)[number]) && parts.length === 0) return;
  if (store === 'projects-v1' && parts.length === 1 && parts[0] === SOURCES) return;
  if (store === 'artifacts-v1' && parts.length === 1 && parts[0] === 'objects') return;
  if (store === 'artifacts-v1' && parts.length === 2 && parts[0] === 'objects' && ['source', 'derivative', 'report'].includes(parts[1]!)) return;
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
  if (value === WORKSPACE) return;
  if (
    !value.startsWith(`${SOURCES}/`) ||
    value.includes('\\') ||
    value.includes('\0') ||
    value.split('/').some((part) => !part || part === '.' || part === '..') ||
    !SOURCE_ID.test(value.slice(SOURCES.length + 1, -5)) ||
    !value.endsWith('.blob')
  ) {
    throw new Error('Backup manifest contains an unsafe path');
  }
}

export function checkedLimit(value: number, ceiling: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) {
    throw new Error(`Invalid ${label} limit`);
  }
  return value;
}

export function requireAbsolute(value: string, label: string): string {
  if (typeof value !== 'string' || !value || value.includes('\0') || !isAbsolute(value)) {
    throw new Error(`${label} must be absolute`);
  }
  const resolved = resolve(value);
  if (resolved !== value) {
    throw new Error(`${label} must not contain traversal or noncanonical segments`);
  }
  return resolved;
}

export async function requirePrivateDirectory(value: string, label: string): Promise<string> {
  const root = requireAbsolute(value, label);
  const metadata = await lstat(root);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || (metadata.mode & 0o077) !== 0 || !ownedByCurrentUser(metadata.uid)) {
    throw new Error(`${label} must be an owner-only, owned, non-symlink directory`);
  }
  return await realpath(root);
}

export async function requireDirectory(value: string, label: string): Promise<string> {
  const root = requireAbsolute(value, label);
  const metadata = await lstat(root);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || !ownedByCurrentUser(metadata.uid)) {
    throw new Error(`${label} must be an owned, non-symlink directory`);
  }
  return await realpath(root);
}

export async function readPrivateFile(value: string, maxBytes: number, label: string): Promise<Buffer> {
  const before = await lstat(value);
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== 1 ||
    (before.mode & 0o077) !== 0 ||
    !ownedByCurrentUser(before.uid) ||
    before.size > maxBytes
  ) {
    throw new Error(`${label} is unsafe or exceeds the supported size limit`);
  }
  const file = await open(value, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await file.stat();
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
    const bytes = await file.readFile();
    if (bytes.length !== after.size) {
      throw new Error(`${label} changed while being read`);
    }
    const finalStat = await lstat(value);
    if (
      !finalStat.isFile() ||
      finalStat.isSymbolicLink() ||
      finalStat.nlink !== 1 ||
      (finalStat.mode & 0o077) !== 0 ||
      !ownedByCurrentUser(finalStat.uid) ||
      finalStat.dev !== after.dev ||
      finalStat.ino !== after.ino ||
      finalStat.size !== bytes.length
    ) {
      throw new Error(`${label} changed while being read`);
    }
    return bytes;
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

export async function exists(value: string): Promise<boolean> {
  try {
    await lstat(value);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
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
