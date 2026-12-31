import crypto from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { fencedAtomicReplaceFile } from './fenced-persistence.ts';
import { assertWriterFenceToken, type WriterFenceToken } from './writer-authority.ts';

export const LOCAL_API_TOKEN_HEADER = 'X-FolioWeave-Local-Token';
export const LOCAL_API_TOKEN_HEADER_LOWER = 'x-folioweave-local-token';
export const LOCAL_API_TOKEN_COOKIE = 'folio_local_api_token';
export const LOCAL_API_TOKEN_META_NAME = 'folioweave-local-token';

const VALID_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

/** Generates a 256-bit cryptographically random per-boot capability token. */
export function generateLocalApiToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function isWellFormedLocalApiToken(value: unknown): value is string {
  return typeof value === 'string' && VALID_TOKEN_PATTERN.test(value);
}

/** Validates a candidate capability token in constant time using SHA-256 digests. */
export function isValidLocalApiToken(candidate: unknown, expected: string): boolean {
  if (!isWellFormedLocalApiToken(expected)) return false;
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 256) return false;
  const candidateDigest = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(candidateDigest, expectedDigest);
}

/** Counts occurrences of a header name in Node's rawHeaders array (case-insensitive). */
export function countRawHeaderOccurrences(rawHeaders: readonly string[] | undefined, headerNameLower: string): number {
  if (!Array.isArray(rawHeaders)) return 0;
  let count = 0;
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index]?.toLowerCase() === headerNameLower) count += 1;
  }
  return count;
}

/** Injects the per-boot capability token into the served SPA HTML document. */
export function injectLocalApiTokenIntoHtml(html: string, token: string): string {
  if (!isWellFormedLocalApiToken(token)) {
    throw new Error('INVALID_LOCAL_API_TOKEN');
  }
  const metaTag = `<meta name="${LOCAL_API_TOKEN_META_NAME}" content="${token}" />`;
  const existingPattern = new RegExp(`<meta\\s+name=["']${LOCAL_API_TOKEN_META_NAME}["'][^>]*>`, 'i');
  if (existingPattern.test(html)) {
    return html.replace(existingPattern, metaTag);
  }
  const headCloseIndex = html.search(/<\/head>/i);
  if (headCloseIndex !== -1) {
    return `${html.slice(0, headCloseIndex)}    ${metaTag}\n  ${html.slice(headCloseIndex)}`;
  }
  return `${metaTag}\n${html}`;
}

export function buildLocalApiTokenCookieHeader(token: string): string {
  if (!isWellFormedLocalApiToken(token)) {
    throw new Error('INVALID_LOCAL_API_TOKEN');
  }
  return `${LOCAL_API_TOKEN_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/api`;
}

export interface LocalApiTokenFileHandle {
  readonly tokenPath: string;
  readonly dev: number;
  readonly ino: number;
  cleanup(): Promise<void>;
  cleanupSync(): void;
}

export interface WriteLocalApiTokenFileOptions {
  dataRoot: string;
  token: string;
  fenceToken?: WriterFenceToken;
  onBeforeRename?: () => void | Promise<void>;
}

/**
 * Publishes `local-api-token` atomically under WriterFenceToken and returns an
 * inode-verified cleanup handle that only unlinks the exact `(dev, ino)` written
 * by this server instance.
 */
export async function writeLocalApiTokenFile(options: WriteLocalApiTokenFileOptions): Promise<LocalApiTokenFileHandle> {
  assertWriterFenceToken(options.fenceToken);
  if (!isWellFormedLocalApiToken(options.token)) {
    throw new Error('INVALID_LOCAL_API_TOKEN');
  }
  const tokenPath = path.join(options.dataRoot, 'local-api-token');
  const tempPath = path.join(options.dataRoot, `.local-api-token.${crypto.randomUUID()}.tmp`);
  let publishedIdentity: { dev: number; ino: number } | undefined;

  await fencedAtomicReplaceFile({
    targetPath: tokenPath,
    tempPath,
    content: `${options.token}\n`,
    directoryPath: options.dataRoot,
    fenceToken: options.fenceToken,
    mode: 0o600,
    onAfterSync: async () => {
      const stat = await lstat(tempPath);
      publishedIdentity = { dev: Number(stat.dev), ino: Number(stat.ino) };
    },
    onBeforeRename: options.onBeforeRename,
  });

  if (!publishedIdentity) {
    throw new Error('LOCAL_API_TOKEN_IDENTITY_UNAVAILABLE');
  }
  const { dev, ino } = publishedIdentity;
  let cleaned = false;

  const cleanupSync = (): void => {
    if (cleaned) return;
    try {
      const current = lstatSync(tokenPath);
      if (
        !current.isFile() ||
        current.isSymbolicLink() ||
        Number(current.dev) !== dev ||
        Number(current.ino) !== ino
      ) {
        cleaned = true;
        return;
      }
      unlinkSync(tokenPath);
      cleaned = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        cleaned = true;
      }
    }
  };

  return {
    tokenPath,
    dev,
    ino,
    cleanupSync,
    async cleanup(): Promise<void> {
      cleanupSync();
    },
  };
}

export interface LocalApiTokenFileIdentity {
  readonly dev: number;
  readonly ino: number;
  readonly token: string;
}

/** Publishes local-api-token via fencedAtomicReplaceFile and returns its (dev, ino, token) identity. */
export async function publishLocalApiTokenFile(
  tokenFilePath: string,
  token: string,
  fenceToken?: WriterFenceToken,
): Promise<LocalApiTokenFileIdentity | undefined> {
  const tempPath = path.join(path.dirname(tokenFilePath), `.${path.basename(tokenFilePath)}.${crypto.randomUUID()}.tmp`);
  await fencedAtomicReplaceFile({
    targetPath: tokenFilePath,
    tempPath,
    content: `${token}\n`,
    fenceToken,
    mode: 0o600,
    ignoreUnsupportedDirSync: true,
  });
  const stat = await lstat(tokenFilePath);
  if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
  return { dev: stat.dev, ino: stat.ino, token };
}

function matchesOwnedTokenFd(fd: number, identity: LocalApiTokenFileIdentity): boolean {
  const fdStat = fstatSync(fd);
  if (!fdStat.isFile() || fdStat.dev !== identity.dev || fdStat.ino !== identity.ino || fdStat.size > 256) {
    return false;
  }
  return isValidLocalApiToken(readFileSync(fd, 'utf8').trim(), identity.token);
}

/** Removes local-api-token only if its current (dev, ino) and token content match the recorded identity. */
export function cleanupOwnedLocalApiTokenFileSync(
  tokenFilePath: string,
  identity: LocalApiTokenFileIdentity | undefined,
): boolean {
  if (!identity) return false;
  try {
    const current = lstatSync(tokenFilePath);
    const sameFile = current.isFile() && !current.isSymbolicLink() &&
      current.dev === identity.dev && current.ino === identity.ino;
    if (!sameFile) return false;
    const fd = openSync(tokenFilePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (!matchesOwnedTokenFd(fd, identity)) return false;
    } finally {
      closeSync(fd);
    }
    unlinkSync(tokenFilePath);
    return true;
  } catch {
    return false;
  }
}
