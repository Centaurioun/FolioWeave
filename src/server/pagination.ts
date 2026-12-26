export const SUMMARY_MAX_RECORDS = 100;
export const SUMMARY_MAX_BYTES = 256 * 1024; // 256 KiB hard ceiling per summary page
export const ARTICLE_DETAIL_MAX_RECORDS = 100;
export const IDML_DETAIL_MAX_RECORDS = 200;
export const DETAIL_MAX_BYTES = 256 * 1024; // 256 KiB hard ceiling per detail page
export const SNAPSHOT_MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MiB aggregate cap for legacy snapshot

export type PaginationErrorCode =
  | 'INVALID_PAGINATION_CURSOR'
  | 'STALE_PAGINATION_CURSOR'
  | 'INVALID_PAGINATION_LIMIT'
  | 'SINGLE_RECORD_EXCEEDS_BYTE_CEILING'
  | 'SNAPSHOT_RESPONSE_LIMIT_EXCEEDED';

export class PaginationError extends Error {
  readonly code: PaginationErrorCode;
  readonly statusCode: 400 | 409 | 413;
  readonly details?: Record<string, unknown>;

  constructor(
    code: PaginationErrorCode,
    statusCode: 400 | 409 | 413,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'PaginationError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export interface PaginationCursorPayload {
  v: 1;
  projectId: string;
  revision: string;
  resource: string;
  offsets: Record<string, number>;
}

export function encodePaginationCursor(payload: PaginationCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeAndValidatePaginationCursor(
  rawCursor: string | undefined,
  expected: {
    projectId: string;
    currentRevision: string;
    resource: string;
    allowedKeys: readonly string[];
  }
): Record<string, number> {
  const initialOffsets: Record<string, number> = {};
  for (const key of expected.allowedKeys) {
    initialOffsets[key] = 0;
  }
  if (rawCursor === undefined || rawCursor === '') {
    return initialOffsets;
  }

  let parsed: unknown;
  try {
    const decoded = Buffer.from(rawCursor, 'base64url').toString('utf8');
    parsed = JSON.parse(decoded);
  } catch {
    throw new PaginationError(
      'INVALID_PAGINATION_CURSOR',
      400,
      'Sayfalama imleci (cursor) çözümlenemedi.'
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PaginationError(
      'INVALID_PAGINATION_CURSOR',
      400,
      'Sayfalama imleci geçerli bir nesne değil.'
    );
  }

  const candidate = parsed as Partial<PaginationCursorPayload>;
  if (
    candidate.v !== 1 ||
    typeof candidate.projectId !== 'string' ||
    typeof candidate.revision !== 'string' ||
    typeof candidate.resource !== 'string' ||
    !candidate.offsets ||
    typeof candidate.offsets !== 'object' ||
    Array.isArray(candidate.offsets)
  ) {
    throw new PaginationError(
      'INVALID_PAGINATION_CURSOR',
      400,
      'Sayfalama imleci eksik veya bozuk alanlar içeriyor.'
    );
  }

  if (candidate.projectId !== expected.projectId || candidate.resource !== expected.resource) {
    throw new PaginationError(
      'INVALID_PAGINATION_CURSOR',
      400,
      'Sayfalama imleci bu proje veya kaynakla eşleşmiyor.'
    );
  }

  if (candidate.revision !== expected.currentRevision) {
    throw new PaginationError(
      'STALE_PAGINATION_CURSOR',
      409,
      'Proje durumu değiştiği için sayfalama imleci geçersiz hale geldi; ilk sayfadan yeniden başlatın.',
      {
        cursorRevision: candidate.revision,
        currentRevision: expected.currentRevision,
      }
    );
  }

  const allowedSet = new Set(expected.allowedKeys);
  const offsets: Record<string, number> = { ...initialOffsets };
  for (const [key, value] of Object.entries(candidate.offsets)) {
    if (!allowedSet.has(key)) {
      throw new PaginationError(
        'INVALID_PAGINATION_CURSOR',
        400,
        `Sayfalama imlecinde tanınmayan koleksiyon anahtarı: ${key}`
      );
    }
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new PaginationError(
        'INVALID_PAGINATION_CURSOR',
        400,
        `Sayfalama imlecinde geçersiz ofset değeri: ${key}`
      );
    }
    offsets[key] = value;
  }

  return offsets;
}

export interface PaginationBounds {
  maxRecords: number;
  maxBytes: number;
}

export function resolvePaginationBounds(
  input: { limit?: string | number; maxBytes?: string | number },
  hardMaxRecords: number,
  hardMaxBytes: number
): PaginationBounds {
  let maxRecords = hardMaxRecords;
  if (input.limit !== undefined && input.limit !== '') {
    const raw = typeof input.limit === 'number' ? input.limit : Number(input.limit);
    if (!Number.isInteger(raw) || raw < 1) {
      throw new PaginationError(
        'INVALID_PAGINATION_LIMIT',
        400,
        'limit parametresi 1 veya daha büyük bir tamsayı olmalıdır.'
      );
    }
    maxRecords = Math.min(raw, hardMaxRecords);
  }

  let maxBytes = hardMaxBytes;
  if (input.maxBytes !== undefined && input.maxBytes !== '') {
    const raw = typeof input.maxBytes === 'number' ? input.maxBytes : Number(input.maxBytes);
    if (!Number.isInteger(raw) || raw < 1) {
      throw new PaginationError(
        'INVALID_PAGINATION_LIMIT',
        400,
        'maxBytes parametresi 1 veya daha büyük bir tamsayı olmalıdır.'
      );
    }
    maxBytes = Math.min(raw, hardMaxBytes);
  }

  return { maxRecords, maxBytes };
}

/**
 * RFC 9110 §12.4.2 strict qvalue grammar:
 *   qvalue = ( "0" [ "." 0*3DIGIT ] ) / ( "1" [ "." 0*3("0") ] )
 */
const RFC9110_QVALUE_RE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

export interface AcceptEncodingNegotiationResult {
  encoding: 'gzip' | 'identity' | null;
  notAcceptable: boolean;
}

/**
 * Standards-compliant RFC 9110 §12.5.3 Accept-Encoding negotiation for {gzip, identity}.
 * - Enforces qvalue in [0, 1] with at most 3 fractional digits (rejects out-of-range or malformed q).
 * - Supports x-gzip alias and wildcard (*).
 * - Explicit coding quality takes precedence over wildcard (*).
 * - Returns notAcceptable: true when both gzip and identity are explicitly excluded (e.g., *;q=0 or gzip;q=0, identity;q=0).
 */
export function negotiateAcceptEncoding(
  acceptEncoding: string | undefined
): AcceptEncodingNegotiationResult {
  if (!acceptEncoding || acceptEncoding.trim() === '') {
    return { encoding: 'identity', notAcceptable: false };
  }

  let gzipQ: number | null = null;
  let identityQ: number | null = null;
  let wildcardQ: number | null = null;

  for (const rawPart of acceptEncoding.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;

    const segments = part.split(';').map((s) => s.trim());
    const coding = segments[0]?.toLowerCase() ?? '';
    if (!coding) continue;

    let q = 1;
    let validDirective = true;
    let seenQ = false;

    for (let i = 1; i < segments.length; i++) {
      const param = segments[i]!;
      if (!param) continue;
      const eqIdx = param.indexOf('=');
      if (eqIdx === -1) {
        validDirective = false;
        break;
      }
      const key = param.slice(0, eqIdx).trim().toLowerCase();
      const val = param.slice(eqIdx + 1).trim();
      if (key === 'q') {
        if (seenQ || !RFC9110_QVALUE_RE.test(val)) {
          validDirective = false;
          break;
        }
        seenQ = true;
        q = Number(val);
      }
    }

    if (!validDirective) {
      continue;
    }

    if (coding === 'gzip' || coding === 'x-gzip') {
      // Conservative handling on duplicate directives: explicit q=0 takes precedence
      gzipQ = gzipQ === null ? q : Math.min(gzipQ, q);
    } else if (coding === 'identity') {
      identityQ = identityQ === null ? q : Math.min(identityQ, q);
    } else if (coding === '*') {
      wildcardQ = wildcardQ === null ? q : Math.min(wildcardQ, q);
    }
  }

  const effectiveGzipQ = gzipQ !== null ? gzipQ : (wildcardQ !== null ? wildcardQ : 0);
  // RFC 9110 §12.5.3: identity is acceptable unless explicitly excluded via identity;q=0 or *;q=0
  const effectiveIdentityQ =
    identityQ !== null ? identityQ : (wildcardQ !== null ? wildcardQ : 0.0001);

  if (effectiveGzipQ === 0 && effectiveIdentityQ === 0) {
    return { encoding: null, notAcceptable: true };
  }

  if (effectiveGzipQ > 0) {
    // If identity was explicitly assigned a strictly higher q than gzip, honor identity
    if (identityQ !== null && identityQ > effectiveGzipQ) {
      return { encoding: 'identity', notAcceptable: false };
    }
    return { encoding: 'gzip', notAcceptable: false };
  }

  return { encoding: 'identity', notAcceptable: false };
}
