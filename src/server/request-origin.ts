import { isLoopbackHostAndOrigin } from './strict-json-object.ts';

export type HeaderValue = string | string[] | null | undefined;

export interface MutationRequestOrigin {
  method: string;
  host?: HeaderValue;
  origin?: HeaderValue;
  referer?: HeaderValue;
  fetchSite?: HeaderValue;
  headers?: Record<string, string | string[] | undefined>;
  rawHeaders?: readonly string[];
  expectedHost?: string;
}

const MAX_HEADER_LENGTH = 2048;
const CONTROL_OR_WHITESPACE = /[\x00-\x1f\x7f\s]/;
const CANONICAL_LOOPBACK_HOST = /^127\.0\.0\.1:([1-9]\d{0,4})$/;
const CANONICAL_LOOPBACK_ORIGIN = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/i;
const CANONICAL_LOOPBACK_REFERER_PREFIX = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})(?:[/?#]|$)/i;

type ParsedHeader =
  | { present: false }
  | { present: true; invalid: true }
  | { present: true; invalid: false; value: string };

function hasDuplicateRawHeader(rawHeaders: readonly string[] | undefined, name: string): boolean {
  if (!Array.isArray(rawHeaders)) return false;
  const target = name.toLowerCase();
  let count = 0;
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index]?.toLowerCase() === target) {
      count += 1;
      if (count > 1) return true;
    }
  }
  return false;
}

function lookupHeader(headers: Record<string, string | string[] | undefined>, name: string): HeaderValue {
  const target = name.toLowerCase();
  let matchedCount = 0;
  let matchedValue: HeaderValue = undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target && value !== undefined) {
      matchedCount += 1;
      matchedValue = value;
      if (matchedCount > 1) return [String(matchedValue), String(value)];
    }
  }
  return matchedValue;
}

function parseSingleHeader(raw: HeaderValue, options: { allowComma?: boolean; maxLength?: number } = {}): ParsedHeader {
  if (raw === undefined || raw === null) return { present: false };
  if (Array.isArray(raw) || typeof raw !== 'string') return { present: true, invalid: true };
  const maxLength = options.maxLength ?? MAX_HEADER_LENGTH;
  if (raw.length === 0 || raw.length > maxLength) return { present: true, invalid: true };
  if (CONTROL_OR_WHITESPACE.test(raw)) return { present: true, invalid: true };
  if (!options.allowComma && raw.includes(',')) return { present: true, invalid: true };
  return { present: true, invalid: false, value: raw };
}

function parseLoopbackPort(portText: string): number | null {
  const port = Number(portText);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : null;
}

/** Local API requests (reads and mutations) must use a canonical loopback Host and same-origin headers. */
export function isSafeLocalMutationRequest(request: MutationRequestOrigin): boolean {
  if (!request || typeof request !== 'object' || typeof request.method !== 'string') return false;
  const method = request.method.trim().toUpperCase();
  if (!method) return false;

  if (
    hasDuplicateRawHeader(request.rawHeaders, 'host') ||
    hasDuplicateRawHeader(request.rawHeaders, 'origin') ||
    hasDuplicateRawHeader(request.rawHeaders, 'referer') ||
    hasDuplicateRawHeader(request.rawHeaders, 'sec-fetch-site')
  ) {
    return false;
  }

  const hasHeaders = Boolean(request.headers && typeof request.headers === 'object' && !Array.isArray(request.headers));
  const rawHost = hasHeaders ? lookupHeader(request.headers!, 'host') : request.host;
  const rawOrigin = hasHeaders ? lookupHeader(request.headers!, 'origin') : request.origin;
  const rawReferer = hasHeaders ? lookupHeader(request.headers!, 'referer') : request.referer;
  const rawFetchSite = hasHeaders ? lookupHeader(request.headers!, 'sec-fetch-site') : request.fetchSite;

  const fetchSite = parseSingleHeader(rawFetchSite, { maxLength: 64 });
  if (fetchSite.present) {
    if (fetchSite.invalid) return false;
    const normalizedSite = fetchSite.value.toLowerCase();
    if (normalizedSite !== 'same-origin' && normalizedSite !== 'none') return false;
  }

  const host = parseSingleHeader(rawHost, { maxLength: 256 });
  let hostPort: number | null = null;
  if (request.expectedHost !== undefined) {
    if (!host.present || host.invalid) return false;
  }
  if (host.present) {
    if (host.invalid) return false;
    const hostMatch = CANONICAL_LOOPBACK_HOST.exec(host.value);
    if (!hostMatch) return false;
    hostPort = parseLoopbackPort(hostMatch[1]!);
    if (hostPort === null) return false;
    if (!isLoopbackHostAndOrigin(host.value, undefined)) return false;
    if (request.expectedHost !== undefined && host.value !== request.expectedHost) return false;
  }

  const origin = parseSingleHeader(rawOrigin, { maxLength: 512 });
  let originPort: number | null = null;
  if (origin.present) {
    if (origin.invalid || !host.present || hostPort === null) return false;
    const originMatch = CANONICAL_LOOPBACK_ORIGIN.exec(origin.value);
    if (!originMatch) return false;
    originPort = parseLoopbackPort(originMatch[1]!);
    if (originPort === null || originPort !== hostPort) return false;
    if (!isLoopbackHostAndOrigin((host as { value: string }).value, origin.value)) return false;
  }

  const referer = parseSingleHeader(rawReferer, { allowComma: true, maxLength: MAX_HEADER_LENGTH });
  if (referer.present) {
    if (referer.invalid || !host.present || hostPort === null) return false;
    const refererMatch = CANONICAL_LOOPBACK_REFERER_PREFIX.exec(referer.value);
    if (!refererMatch) return false;
    const refererPort = parseLoopbackPort(refererMatch[1]!);
    if (refererPort === null || refererPort !== hostPort) return false;
    let refererUrl: URL;
    try {
      refererUrl = new URL(referer.value);
    } catch {
      return false;
    }
    if (
      refererUrl.protocol !== 'http:' ||
      refererUrl.hostname !== '127.0.0.1' ||
      refererUrl.username !== '' ||
      refererUrl.password !== ''
    ) {
      return false;
    }
    if (originPort !== null && refererPort !== originPort) return false;
  }

  return true;
}
