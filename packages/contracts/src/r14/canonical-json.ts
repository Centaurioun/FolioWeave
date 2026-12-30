// ---------------------------------------------------------------------------
// CANONICAL JSON & DUPLICATE-KEY GUARD (FW-CANON-JSON-v1)
// ---------------------------------------------------------------------------

export type CanonicalizationErrorCode =
  | 'ERR_CANONICALIZATION_NEGATIVE_ZERO'
  | 'ERR_CANONICALIZATION_NON_NFC_STRING'
  | 'ERR_CANONICALIZATION_UNSUPPORTED_TYPE'
  | 'ERR_CANONICALIZATION_FORBIDDEN_KEY'
  | 'ERR_CANONICALIZATION_DUPLICATE_RAW_KEY'
  | 'ERR_CANONICALIZATION_CYCLIC_VALUE';

export class CanonicalizationError extends Error {
  constructor(
    readonly code: CanonicalizationErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'CanonicalizationError';
  }
}

export type NegativePredicateErrorCode =
  | 'ERR_CONTRACT_IDENTITY_UNSUPPORTED'
  | 'ERR_SCHEMA_FINGERPRINT_MISMATCH'
  | 'ERR_SCHEMA_FIELD_VIOLATION'
  | 'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED'
  | 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE'
  | 'ERR_STALE_SOURCE_OR_PLAN_IDENTITY'
  | 'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED'
  | 'ERR_APPROVAL_NOT_ACTIVE'
  | 'ERR_IDEMPOTENCY_CONFLICT'
  | 'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED';

export interface CanonicalizeOptions {
  isProxy?: (value: object) => boolean;
  allowNegativeZero?: boolean;
}

function isWellFormedUtf16(input: string): boolean {
  const maybeWellFormed = (input as unknown as { isWellFormed?: () => boolean }).isWellFormed;
  if (typeof maybeWellFormed === 'function') {
    return maybeWellFormed.call(input);
  }
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function validateCanonicalString(value: string, label: string): void {
  if (!isWellFormedUtf16(value)) {
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Lone UTF-16 surrogate at ${label}`);
  }
  if (value.includes('\u0000')) {
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `NUL byte rejected at ${label}`);
  }
  if (value !== value.normalize('NFC')) {
    throw new CanonicalizationError('ERR_CANONICALIZATION_NON_NFC_STRING', `Non-NFC string rejected at ${label}`);
  }
}

/**
 * Deterministic UTF-8 NFC recursive key-sorted canonical JSON (`folioweave-canonical-json-utf8-nfc-v1`).
 * Browser- and server-safe (no Node-only dependencies; pass `options.isProxy` from `node:util` on server).
 */
export function canonicalizeUtf8NfcJson(value: unknown, options: CanonicalizeOptions = {}): string {
  const seen = new Set<object>();

  const encode = (current: unknown, trail: string): string => {
    if (current === null) return 'null';
    if (typeof current === 'boolean') return current ? 'true' : 'false';
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) {
        throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Non-finite number at ${trail}`);
      }
      if (Object.is(current, -0)) {
        if (options.allowNegativeZero) return '0';
        throw new CanonicalizationError('ERR_CANONICALIZATION_NEGATIVE_ZERO', `Negative zero rejected at ${trail}`);
      }
      return JSON.stringify(current);
    }
    if (typeof current === 'string') {
      validateCanonicalString(current, trail);
      return JSON.stringify(current);
    }
    if (typeof current !== 'object') {
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Unsupported type ${typeof current} at ${trail}`);
    }
    if (options.isProxy?.(current)) {
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Proxy rejected at ${trail}`);
    }
    if (seen.has(current)) {
      throw new CanonicalizationError('ERR_CANONICALIZATION_CYCLIC_VALUE', `Cyclic reference at ${trail}`);
    }
    if (Object.getOwnPropertySymbols(current).length > 0) {
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Symbol property rejected at ${trail}`);
    }

    seen.add(current);
    try {
      if (Array.isArray(current)) {
        const items: string[] = [];
        for (let i = 0; i < current.length; i += 1) {
          if (!Object.prototype.hasOwnProperty.call(current, i)) {
            throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Sparse array hole at ${trail}[${i}]`);
          }
          items.push(encode(current[i], `${trail}[${i}]`));
        }
        return `[${items.join(',')}]`;
      }

      const proto = Object.getPrototypeOf(current);
      if (proto !== Object.prototype && proto !== null) {
        throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Non-plain object rejected at ${trail}`);
      }

      const record = current as Record<string, unknown>;
      const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const parts: string[] = [];
      for (const key of keys) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
          throw new CanonicalizationError('ERR_CANONICALIZATION_FORBIDDEN_KEY', `Forbidden key ${key} at ${trail}`);
        }
        validateCanonicalString(key, `${trail}<key:${key}>`);
        const val = record[key];
        if (val === undefined) {
          throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Undefined field ${trail}.${key}`);
        }
        parts.push(`${JSON.stringify(key)}:${encode(val, `${trail}.${key}`)}`);
      }
      return `{${parts.join(',')}}`;
    } finally {
      seen.delete(current);
    }
  };

  return encode(value, '$');
}

interface RawJsonScanCursor {
  readonly raw: string;
  readonly len: number;
  index: number;
}

function skipJsonWhitespace(cursor: RawJsonScanCursor): void {
  while (cursor.index < cursor.len) {
    const code = cursor.raw.charCodeAt(cursor.index);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) cursor.index += 1;
    else break;
  }
}

function decodeJsonEscape(cursor: RawJsonScanCursor): string {
  if (cursor.index >= cursor.len) {
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Unterminated escape');
  }
  const esc = cursor.raw[cursor.index++]!;
  switch (esc) {
    case '"': return '"';
    case '\\': return '\\';
    case '/': return '/';
    case 'b': return '\b';
    case 'f': return '\f';
    case 'n': return '\n';
    case 'r': return '\r';
    case 't': return '\t';
    case 'u': {
      const hex = cursor.raw.slice(cursor.index, cursor.index + 4);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
        throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Invalid unicode escape');
      }
      cursor.index += 4;
      return String.fromCharCode(Number.parseInt(hex, 16));
    }
    default:
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Invalid JSON escape \\${esc}`);
  }
}

function readRawJsonString(cursor: RawJsonScanCursor): string {
  if (cursor.raw[cursor.index] !== '"') {
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Expected JSON string');
  }
  cursor.index += 1;
  let out = '';
  while (cursor.index < cursor.len) {
    const ch = cursor.raw[cursor.index]!;
    if (ch === '"') {
      cursor.index += 1;
      return out;
    }
    if (ch === '\\') {
      cursor.index += 1;
      out += decodeJsonEscape(cursor);
    } else {
      out += ch;
      cursor.index += 1;
    }
  }
  throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Unterminated JSON string');
}

function readRawJsonObject(cursor: RawJsonScanCursor, depth: number): void {
  cursor.index += 1;
  skipJsonWhitespace(cursor);
  if (cursor.raw[cursor.index] === '}') {
    cursor.index += 1;
    return;
  }
  const seen = new Set<string>();
  while (cursor.index < cursor.len) {
    skipJsonWhitespace(cursor);
    const key = readRawJsonString(cursor);
    if (seen.has(key)) {
      throw new CanonicalizationError('ERR_CANONICALIZATION_DUPLICATE_RAW_KEY', `Duplicate raw JSON key: ${key}`);
    }
    seen.add(key);
    skipJsonWhitespace(cursor);
    if (cursor.raw[cursor.index] !== ':') {
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Expected colon after JSON key');
    }
    cursor.index += 1;
    readRawJsonValue(cursor, depth + 1);
    skipJsonWhitespace(cursor);
    if (cursor.raw[cursor.index] === ',') {
      cursor.index += 1;
      continue;
    }
    if (cursor.raw[cursor.index] === '}') {
      cursor.index += 1;
      return;
    }
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Expected comma or closing brace');
  }
  throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Unterminated JSON object');
}

function readRawJsonArray(cursor: RawJsonScanCursor, depth: number): void {
  cursor.index += 1;
  skipJsonWhitespace(cursor);
  if (cursor.raw[cursor.index] === ']') {
    cursor.index += 1;
    return;
  }
  while (cursor.index < cursor.len) {
    readRawJsonValue(cursor, depth + 1);
    skipJsonWhitespace(cursor);
    if (cursor.raw[cursor.index] === ',') {
      cursor.index += 1;
      continue;
    }
    if (cursor.raw[cursor.index] === ']') {
      cursor.index += 1;
      return;
    }
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Expected comma or closing bracket');
  }
  throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Unterminated JSON array');
}

function readRawJsonValue(cursor: RawJsonScanCursor, depth: number): void {
  if (depth > 128) {
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'JSON nesting depth exceeded');
  }
  skipJsonWhitespace(cursor);
  if (cursor.index >= cursor.len) {
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Unexpected end of JSON');
  }
  const ch = cursor.raw[cursor.index]!;
  if (ch === '{') {
    readRawJsonObject(cursor, depth);
    return;
  }
  if (ch === '[') {
    readRawJsonArray(cursor, depth);
    return;
  }
  if (ch === '"') {
    readRawJsonString(cursor);
    return;
  }
  const start = cursor.index;
  while (cursor.index < cursor.len && !',]} \t\n\r'.includes(cursor.raw[cursor.index]!)) {
    cursor.index += 1;
  }
  if (cursor.index === start) {
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Unexpected JSON token');
  }
}

/** Rejects duplicate keys in raw JSON text before `JSON.parse` collapses them. */
export function assertNoDuplicateRawJsonKeys(rawJson: string): void {
  if (typeof rawJson !== 'string' || rawJson.length === 0) {
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'JSON payload must be a non-empty string');
  }
  const cursor: RawJsonScanCursor = { raw: rawJson, len: rawJson.length, index: 0 };
  readRawJsonValue(cursor, 0);
  skipJsonWhitespace(cursor);
  if (cursor.index !== cursor.len) {
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Trailing bytes after JSON value');
  }
}

export async function sha256Utf8NfcJson(value: unknown, options: CanonicalizeOptions = {}): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalizeUtf8NfcJson(value, options));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function parseAndValidateCanonicalJson(rawJson: string, options: CanonicalizeOptions = {}): unknown {
  assertNoDuplicateRawJsonKeys(rawJson);
  const parsed: unknown = JSON.parse(rawJson);
  canonicalizeUtf8NfcJson(parsed, options);
  return parsed;
}
