import { constants, type Stats } from 'node:fs';
import { chmod, lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export interface PathTarget {
  targetPath: string;
  label: string;
}

export interface FileIdentity {
  dev: number;
  ino: number;
}

export interface ReadPrivateFileSpec {
  targetPath: string;
  maxBytes: number;
  label: string;
}

export interface WritePrivateFileSpec {
  filePath: string;
  bytes: Buffer;
}

export interface PathContainmentSpec {
  parent: string;
  child: string;
}

export interface PathOverlapSpec {
  first: string;
  second: string;
}

interface OpenedFileCheckSpec {
  before: Stats;
  after: Stats;
  maxBytes: number;
}

interface OpenedPrivateFileSpec {
  file: FileHandle;
  targetPath: string;
  before: Stats;
  maxBytes: number;
  label: string;
}

interface FinalFileCheckSpec {
  finalStat: Stats;
  expected: FileIdentity;
  expectedSize: number;
}

export function ownedByCurrentUser(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
}

export function isOwnerOnlyMode(mode: number): boolean {
  return (mode & 0o077) === 0;
}

export function matchesFileIdentity(stat: Stats, identity: FileIdentity): boolean {
  return stat.dev === identity.dev && stat.ino === identity.ino;
}

export function isOwnedDirectoryStat(metadata: Stats): boolean {
  if (!metadata.isDirectory()) return false;
  if (metadata.isSymbolicLink()) return false;
  return ownedByCurrentUser(metadata.uid);
}

export function isPrivateDirectoryStat(metadata: Stats): boolean {
  return isOwnedDirectoryStat(metadata) && isOwnerOnlyMode(metadata.mode);
}

export function isPrivateRegularFileStat(stat: Stats): boolean {
  if (!stat.isFile()) return false;
  if (stat.isSymbolicLink()) return false;
  if (stat.nlink !== 1) return false;
  if (!isOwnerOnlyMode(stat.mode)) return false;
  return ownedByCurrentUser(stat.uid);
}

export function requireAbsolute(target: PathTarget): string {
  const { targetPath, label } = target;
  if (typeof targetPath !== 'string' || targetPath.length === 0) {
    throw new Error(`${label} must be absolute`);
  }
  if (targetPath.includes('\0') || !isAbsolute(targetPath)) {
    throw new Error(`${label} must be absolute`);
  }
  const resolved = resolve(targetPath);
  if (resolved !== targetPath) {
    throw new Error(`${label} must not contain traversal or noncanonical segments`);
  }
  return resolved;
}

export async function requirePrivateDirectory(target: PathTarget): Promise<string> {
  const root = requireAbsolute(target);
  const metadata = await lstat(root);
  if (!isPrivateDirectoryStat(metadata)) {
    throw new Error(`${target.label} must be an owner-only, owned, non-symlink directory`);
  }
  return await realpath(root);
}

export async function requireDirectory(target: PathTarget): Promise<string> {
  const root = requireAbsolute(target);
  const metadata = await lstat(root);
  if (!isOwnedDirectoryStat(metadata)) {
    throw new Error(`${target.label} must be an owned, non-symlink directory`);
  }
  return await realpath(root);
}

function isReadablePrivateFile(stat: Stats, maxBytes: number): boolean {
  return isPrivateRegularFileStat(stat) && stat.size <= maxBytes;
}

function isOpenedIdentityConsistent(spec: OpenedFileCheckSpec): boolean {
  if (!spec.after.isFile()) return false;
  if (spec.after.nlink !== 1) return false;
  if (spec.after.size > spec.maxBytes) return false;
  return matchesFileIdentity(spec.after, spec.before);
}

function isOpenedPrivateFileConsistent(spec: OpenedFileCheckSpec): boolean {
  if (!isReadablePrivateFile(spec.after, spec.maxBytes)) return false;
  return matchesFileIdentity(spec.after, spec.before);
}

function isFinalPrivateFileConsistent(spec: FinalFileCheckSpec): boolean {
  if (!isPrivateRegularFileStat(spec.finalStat)) return false;
  if (spec.finalStat.size !== spec.expectedSize) return false;
  return matchesFileIdentity(spec.finalStat, spec.expected);
}

async function readOpenedFileWithIdentity(
  spec: OpenedPrivateFileSpec,
): Promise<{ bytes: Buffer; identity: FileIdentity }> {
  const after = await spec.file.stat();
  if (!isOpenedIdentityConsistent({ before: spec.before, after, maxBytes: spec.maxBytes })) {
    throw new Error(`${spec.label} changed while being read`);
  }
  const bytes = await spec.file.readFile();
  return { bytes, identity: { dev: after.dev, ino: after.ino } };
}

async function readOpenedPrivateFile(spec: OpenedPrivateFileSpec): Promise<Buffer> {
  const after = await spec.file.stat();
  if (!isOpenedPrivateFileConsistent({ before: spec.before, after, maxBytes: spec.maxBytes })) {
    throw new Error(`${spec.label} changed while being read`);
  }
  const bytes = await spec.file.readFile();
  if (bytes.length !== after.size) {
    throw new Error(`${spec.label} changed while being read`);
  }
  const finalStat = await lstat(spec.targetPath);
  if (!isFinalPrivateFileConsistent({ finalStat, expected: after, expectedSize: bytes.length })) {
    throw new Error(`${spec.label} changed while being read`);
  }
  return bytes;
}

export async function readPrivateFileWithIdentity(
  spec: ReadPrivateFileSpec,
): Promise<{ bytes: Buffer; identity: FileIdentity }> {
  const before = await lstat(spec.targetPath);
  if (!isReadablePrivateFile(before, spec.maxBytes)) {
    throw new Error(`${spec.label} is unsafe or exceeds the supported size limit`);
  }
  const file = await open(spec.targetPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    return await readOpenedFileWithIdentity({ file, targetPath: spec.targetPath, before, maxBytes: spec.maxBytes, label: spec.label });
  } finally {
    await file.close();
  }
}

export async function readPrivateFile(spec: ReadPrivateFileSpec): Promise<Buffer> {
  const before = await lstat(spec.targetPath);
  if (!isReadablePrivateFile(before, spec.maxBytes)) {
    throw new Error(`${spec.label} is unsafe or exceeds the supported size limit`);
  }
  const file = await open(spec.targetPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    return await readOpenedPrivateFile({ file, targetPath: spec.targetPath, before, maxBytes: spec.maxBytes, label: spec.label });
  } finally {
    await file.close();
  }
}

export async function writePrivateFile(spec: WritePrivateFileSpec): Promise<void> {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const file = await open(spec.filePath, flags, 0o600);
  try {
    await file.writeFile(spec.bytes);
    await file.sync();
  } finally {
    await file.close();
  }
  await chmod(spec.filePath, 0o600);
}

export async function syncDirectory(dirPath: string): Promise<void> {
  const file = await open(dirPath, constants.O_RDONLY);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function isPathWithin(spec: PathContainmentSpec): boolean {
  const rel = relative(spec.parent, spec.child);
  if (rel === '') return true;
  if (rel === '..') return false;
  if (rel.startsWith(`..${sep}`)) return false;
  return !isAbsolute(rel);
}

export function pathsOverlap(spec: PathOverlapSpec): boolean {
  return isPathWithin({ parent: spec.first, child: spec.second })
    || isPathWithin({ parent: spec.second, child: spec.first });
}
