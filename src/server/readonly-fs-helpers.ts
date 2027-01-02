import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, type Stats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_READONLY_MAX_METADATA_BYTES = 32 * 1024 * 1024;
export const DEFAULT_READONLY_MAX_ARTIFACT_BYTES = 128 * 1024 * 1024;

export interface ReadOnlyFileOptions {
  maxBytes: number;
  unsafeMessage: string;
  changedMessage: string;
  tooLargeMessage: string;
}

export interface JournalTailInspectOptions {
  maxBytes: number;
  tornTailDiagnostic: string;
  unsafeDiagnostic: string;
}

export function isMissingFsError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function hasCurrentUid(stat: Stats): boolean {
  if (typeof process.getuid !== 'function') return true;
  return stat.uid === process.getuid();
}

function hasPrivatePermissions(stat: Stats): boolean {
  return (stat.mode & 0o077) === 0;
}

export function isOwnedPrivateDirectoryStat(stat: Stats): boolean {
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  return hasPrivatePermissions(stat) && hasCurrentUid(stat);
}

export function isOwnedPrivateFileStat(stat: Stats): boolean {
  if (!stat.isFile() || stat.isSymbolicLink()) return false;
  if (stat.nlink !== 1) return false;
  return hasPrivatePermissions(stat) && hasCurrentUid(stat);
}

export function isSameFileIdentity(before: Stats, after: Stats): boolean {
  if (Number(before.dev) !== Number(after.dev)) return false;
  return Number(before.ino) === Number(after.ino);
}

export function isUnchangedFileStat(before: Stats, after: Stats): boolean {
  if (!isSameFileIdentity(before, after)) return false;
  if (before.size !== after.size) return false;
  return before.mtimeMs === after.mtimeMs;
}

export async function assertOwnedPrivateDirectory(
  dirPath: string,
  errorMessage: string,
): Promise<Stats | null> {
  let stat: Stats;
  try {
    stat = await lstat(dirPath);
  } catch (error) {
    if (isMissingFsError(error)) return null;
    throw error;
  }
  if (!isOwnedPrivateDirectoryStat(stat)) {
    throw new Error(errorMessage);
  }
  return stat;
}

async function readHandleChecked(
  filePath: string,
  before: Stats,
  options: ReadOnlyFileOptions,
): Promise<{ bytes: Buffer; stat: Stats }> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(filePath, flags);
  try {
    const opened = await handle.stat();
    if (!isOwnedPrivateFileStat(opened) || !isSameFileIdentity(before, opened)) {
      throw new Error(options.changedMessage);
    }
    if (opened.size > options.maxBytes) {
      throw new Error(options.tooLargeMessage);
    }
    const bytes = await handle.readFile();
    if (bytes.length > options.maxBytes) {
      throw new Error(options.tooLargeMessage);
    }
    return { bytes, stat: opened };
  } finally {
    await handle.close();
  }
}

export async function readOwnedPrivateFile(
  filePath: string,
  options: ReadOnlyFileOptions,
): Promise<{ bytes: Buffer; stat: Stats } | null> {
  let before: Stats;
  try {
    before = await lstat(filePath);
  } catch (error) {
    if (isMissingFsError(error)) return null;
    throw error;
  }
  if (!isOwnedPrivateFileStat(before)) {
    throw new Error(options.unsafeMessage);
  }
  if (before.size > options.maxBytes) {
    throw new Error(options.tooLargeMessage);
  }
  const result = await readHandleChecked(filePath, before, options);
  const after = await lstat(filePath);
  if (!isOwnedPrivateFileStat(after) || !isUnchangedFileStat(result.stat, after)) {
    throw new Error(options.changedMessage);
  }
  return result;
}

function readJournalBytesSync(journalPath: string, maxBytes: number): Buffer | null {
  let before: Stats;
  try {
    before = lstatSync(journalPath);
  } catch (error) {
    if (isMissingFsError(error)) return null;
    throw error;
  }
  if (!isOwnedPrivateFileStat(before) || before.size > maxBytes) {
    throw new Error('READONLY_JOURNAL_UNSAFE');
  }
  const fd = openSync(journalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!isOwnedPrivateFileStat(opened) || !isSameFileIdentity(before, opened)) {
      throw new Error('READONLY_JOURNAL_CHANGED');
    }
    if (opened.size > maxBytes) {
      throw new Error('READONLY_JOURNAL_TOO_LARGE');
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function inspectJournalTailSync(
  rootDir: string,
  fileName: string,
  options: JournalTailInspectOptions,
): readonly string[] {
  try {
    const rootStat = lstatSync(rootDir);
    if (!isOwnedPrivateDirectoryStat(rootStat)) {
      return Object.freeze([options.unsafeDiagnostic]);
    }
    const bytes = readJournalBytesSync(path.join(rootDir, fileName), options.maxBytes);
    if (!bytes || bytes.length === 0) return Object.freeze([]);
    if (bytes.at(-1) !== 0x0a) {
      return Object.freeze([options.tornTailDiagnostic]);
    }
    return Object.freeze([]);
  } catch (error) {
    if (isMissingFsError(error)) return Object.freeze([]);
    return Object.freeze([options.unsafeDiagnostic]);
  }
}
