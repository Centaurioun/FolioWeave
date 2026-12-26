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
}

export type LoopbackRequestPolicy =
  | 'standard-api'
  | 'same-origin-browser'
  | 'source-download'
  | 'discovery-mutation'
  | 'discovery-status-read';

export interface LoopbackPolicyOptions {
  policy?: LoopbackRequestPolicy;
  expectedOrigin?: string;
  requireHost?: boolean;
}

export interface CanonicalLoopbackOrigin {
  origin: string;
  host: string;
  port: number;
}

const MAX_HEADER_LENGTH = 2048;
const CONTROL_OR_WHITESPACE = /[\x00-\x1f\x7f\s]/;
const CANONICAL_LOOPBACK_HOST = /^127\.0\.0\.1:([1-9]\d{0,4})$/;
const CANONICAL_LOOPBACK_ORIGIN = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/i;
const CANONICAL_EXACT_LOOPBACK_ORIGIN = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/i;
const CANONICAL_LOOPBACK_REFERER_PREFIX = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})(?:[/?#]|$)/i;
const GUARDED_RAW_HEADERS = new Set(['host', 'origin', 'referer', 'sec-fetch-site']);

type ParsedHeader =
  | { present: false }
  | { present: true; invalid: true }
  | { present: true; invalid: false; value: string };

function hasDuplicateGuardedRawHeaders(rawHeaders: readonly string[] | undefined): boolean {
  if (!Array.isArray(rawHeaders)) return false;
  const seen = new Set<string>();
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const rawName = rawHeaders[index];
    if (typeof rawName !== 'string') continue;
    const lower = rawName.toLowerCase();
    if (!GUARDED_RAW_HEADERS.has(lower)) continue;
    if (seen.has(lower)) return true;
    seen.add(lower);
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

export function parseCanonicalLoopbackOrigin(origin: string): CanonicalLoopbackOrigin | null {
  if (typeof origin !== 'string' || origin.length === 0 || origin.length > 512) return null;
  if (CONTROL_OR_WHITESPACE.test(origin)) return null;
  const match = CANONICAL_EXACT_LOOPBACK_ORIGIN.exec(origin);
  if (!match) return null;
  const port = parseLoopbackPort(match[1]!);
  if (port === null) return null;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.port !== String(port)
  ) {
    return null;
  }
  const host = `127.0.0.1:${port}`;
  return { origin: `http://${host}`, host, port };
}

/**
 * Unified loopback HTTP request guard across all API methods (`GET`, `HEAD`, `OPTIONS`, and mutations).
 * Policy modes:
 * - `standard-api`: canonical `127.0.0.1:<port>` Host, optional Origin/Referer/Sec-Fetch-Site (`same-origin` or `none`).
 * - `same-origin-browser`: requires canonical Host and matching Origin; validates Referer and Sec-Fetch-Site when present.
 * - `source-download`: requires canonical Host and either matching Origin (with Sec-Fetch-Site absent or `same-origin`) or `Sec-Fetch-Site: same-origin`; validates Referer when present.
 * - `discovery-mutation`: requires Host and Origin matching `expectedOrigin` and `Sec-Fetch-Site: same-origin`.
 * - `discovery-status-read`: requires Host matching `expectedOrigin`, `Sec-Fetch-Site: same-origin`, and optional Origin matching `expectedOrigin`.
 */
export function isSafeLocalLoopbackRequest(
  request: MutationRequestOrigin,
  options: LoopbackPolicyOptions = {},
): boolean {
  if (!request || typeof request !== 'object' || typeof request.method !== 'string') return false;
  const method = request.method.trim().toUpperCase();
  if (!method) return false;

  const policy: LoopbackRequestPolicy = options.policy ?? 'standard-api';
  const expected = options.expectedOrigin !== undefined
    ? parseCanonicalLoopbackOrigin(options.expectedOrigin)
    : null;
  if (options.expectedOrigin !== undefined && expected === null) return false;

  const requireHost = options.requireHost ?? (policy !== 'standard-api' || expected !== null);
  const requireOrigin = policy === 'same-origin-browser' || policy === 'discovery-mutation';
  const requireSameOriginFetchSite = policy === 'discovery-mutation' || policy === 'discovery-status-read';

  if (hasDuplicateGuardedRawHeaders(request.rawHeaders)) return false;

  const hasHeaders = Boolean(request.headers && typeof request.headers === 'object' && !Array.isArray(request.headers));
  const rawHost = hasHeaders ? lookupHeader(request.headers!, 'host') : request.host;
  const rawOrigin = hasHeaders ? lookupHeader(request.headers!, 'origin') : request.origin;
  const rawReferer = hasHeaders ? lookupHeader(request.headers!, 'referer') : request.referer;
  const rawFetchSite = hasHeaders ? lookupHeader(request.headers!, 'sec-fetch-site') : request.fetchSite;

  const fetchSite = parseSingleHeader(rawFetchSite, { maxLength: 64 });
  if (requireSameOriginFetchSite) {
    if (!fetchSite.present || fetchSite.invalid || fetchSite.value.toLowerCase() !== 'same-origin') {
      return false;
    }
  } else if (fetchSite.present) {
    if (fetchSite.invalid) return false;
    const normalizedSite = fetchSite.value.toLowerCase();
    if (policy === 'source-download') {
      if (normalizedSite !== 'same-origin') return false;
    } else if (normalizedSite !== 'same-origin' && normalizedSite !== 'none') {
      return false;
    }
  }

  const host = parseSingleHeader(rawHost, { maxLength: 256 });
  let hostPort: number | null = null;
  if (!host.present) {
    if (requireHost) return false;
  } else {
    if (host.invalid) return false;
    const hostMatch = CANONICAL_LOOPBACK_HOST.exec(host.value);
    if (!hostMatch) return false;
    hostPort = parseLoopbackPort(hostMatch[1]!);
    if (hostPort === null) return false;
    if (!isLoopbackHostAndOrigin(host.value, undefined)) return false;
    if (expected && host.value !== expected.host) return false;
  }

  const origin = parseSingleHeader(rawOrigin, { maxLength: 512 });
  let originPort: number | null = null;
  if (!origin.present) {
    if (requireOrigin) return false;
    if (policy === 'source-download' && (!fetchSite.present || fetchSite.invalid || fetchSite.value.toLowerCase() !== 'same-origin')) {
      return false;
    }
  } else {
    if (origin.invalid || !host.present || hostPort === null) return false;
    const originMatch = CANONICAL_LOOPBACK_ORIGIN.exec(origin.value);
    if (!originMatch) return false;
    originPort = parseLoopbackPort(originMatch[1]!);
    if (originPort === null || originPort !== hostPort) return false;
    if (!isLoopbackHostAndOrigin((host as { value: string }).value, origin.value)) return false;
    if (expected && origin.value.toLowerCase() !== expected.origin) return false;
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
    if (expected && refererPort !== expected.port) return false;
  }

  return true;
}

/** Browser and local API requests must satisfy canonical loopback Host/Origin/Referer/Sec-Fetch-Site validation. */
export function isSafeLocalMutationRequest(
  request: MutationRequestOrigin,
  options: LoopbackPolicyOptions = {},
): boolean {
  return isSafeLocalLoopbackRequest(request, options);
}
