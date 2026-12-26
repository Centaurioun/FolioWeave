import crypto from 'node:crypto';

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
