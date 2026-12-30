import type { Stats } from 'node:fs';
import {
  streamHashPrivateFileWithIdentity,
  type BackupPayloadFileEntry,
} from '../../backup-verifier.ts';
import { ownedByCurrentUser } from '../backup-fs.ts';

export function parseJsonManifest<T>(
  bytes: Buffer,
  schema: { parse: (value: unknown) => T },
  errorMessage: string,
): T {
  try {
    return schema.parse(JSON.parse(bytes.toString('utf8')));
  } catch {
    throw new Error(errorMessage);
  }
}

export function hasExactSortedEntries(actual: readonly string[], expected: readonly string[]): boolean {
  const sortedActual = [...actual].sort().join('\0');
  const sortedExpected = [...expected].sort().join('\0');
  return sortedActual === sortedExpected;
}

export function measureUniqueManifestPaths(
  files: readonly { path: string; sizeBytes: number }[],
  validatePath: (filePath: string) => void,
  duplicateError: string,
): { seen: Set<string>; totalBytes: number } {
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const file of files) {
    validatePath(file.path);
    if (seen.has(file.path)) {
      throw new Error(duplicateError);
    }
    seen.add(file.path);
    totalBytes += file.sizeBytes;
  }
  return { seen, totalBytes };
}

export function isSafePayloadEntryStat(metadata: Stats): boolean {
  if (metadata.isSymbolicLink() || !ownedByCurrentUser(metadata.uid) || (metadata.mode & 0o077) !== 0) {
    return false;
  }
  if (metadata.isDirectory()) return true;
  return metadata.isFile() && metadata.nlink === 1;
}

export interface VerifyPersistedPayloadParams {
  expectedFiles: readonly BackupPayloadFileEntry[];
  expectedIdentities: ReadonlyMap<string, { dev: number; ino: number }>;
  expectedTotalBytes: number;
  maxBytes: number;
  errorPrefix: string;
  resolveFilePath: (relPath: string) => string;
}

async function verifySinglePayloadEntry(
  entry: BackupPayloadFileEntry,
  params: VerifyPersistedPayloadParams,
): Promise<number> {
  const filePath = params.resolveFilePath(entry.path);
  let actual: Awaited<ReturnType<typeof streamHashPrivateFileWithIdentity>>;
  try {
    actual = await streamHashPrivateFileWithIdentity(filePath, params.maxBytes, entry.path);
  } catch {
    throw new Error(`${params.errorPrefix} final pre-publication integrity check failed: ${entry.path}`);
  }
  const expectedIdentity = params.expectedIdentities.get(entry.path);
  const contentMatches =
    actual.sizeBytes === entry.sizeBytes && actual.sha256 === entry.sha256;
  const inodeMatches =
    Boolean(expectedIdentity) &&
    actual.dev === expectedIdentity?.dev &&
    actual.ino === expectedIdentity?.ino;
  if (!contentMatches || !inodeMatches) {
    throw new Error(`${params.errorPrefix} final pre-publication integrity check failed: ${entry.path}`);
  }
  return actual.sizeBytes;
}

export async function verifyPersistedPayloadEntries(
  params: VerifyPersistedPayloadParams,
): Promise<void> {
  let verifiedTotalBytes = 0;
  for (const entry of params.expectedFiles) {
    verifiedTotalBytes += await verifySinglePayloadEntry(entry, params);
    if (verifiedTotalBytes > params.maxBytes) {
      throw new Error(`${params.errorPrefix} final pre-publication integrity check failed: ${entry.path}`);
    }
  }
  if (verifiedTotalBytes !== params.expectedTotalBytes) {
    throw new Error(
      `${params.errorPrefix} final pre-publication integrity check failed: total byte count mismatch`,
    );
  }
}
