export const MAX_INBOX_TREE_DEPTH = 8;
export const MAX_INBOX_TREE_ENTRIES = 2000;

// Matches the inventory allowlist in src/server/mcp/inbox.ts.
export const ALLOWED_INBOX_EXTENSIONS: ReadonlySet<string> = new Set([
  'docx',
  'idml',
  'indd',
  'pdf',
  'png',
  'jpg',
  'jpeg',
  'tiff',
  'tif',
  'psd',
  'ai', 'eps',
]);

export type InboxTreeEntryKind = 'file' | 'directory' | 'symlink' | 'other';

export interface InboxTreeEntry {
  readonly id: string;
  readonly segments: readonly string[];
  readonly kind: InboxTreeEntryKind;
  readonly size: number;
}

export interface InboxTreeLimits {
  readonly maxDepth: number;
  readonly maxEntries: number;
}

export type InboxTreeFailureCode =
  'INVALID_LIMITS' | 'MAX_ENTRIES_EXCEEDED' | 'DUPLICATE_ID' | 'MISSING_PARENT_DIRECTORY';

export type InboxTreeRejectionReason =
  | 'EMPTY_SEGMENT'
  | 'DOT_SEGMENT'
  | 'DOT_DOT_SEGMENT'
  | 'CONTROL_CHARACTER'
  | 'SLASH_IN_SEGMENT'
  | 'BACKSLASH_IN_SEGMENT'
  | 'SURROUNDING_WHITESPACE'
  | 'HIDDEN_SEGMENT'
  | 'LOCKFILE_SEGMENT'
  | 'MAX_DEPTH_EXCEEDED'
  | 'SYMLINK'
  | 'UNSUPPORTED_KIND'
  | 'INVALID_SIZE'
  | 'UNKNOWN_FILE_EXTENSION'
  | 'NFC_COLLISION'
  | 'CASE_COLLISION'
  | 'REJECTED_PARENT';

export interface AcceptedInboxTreeFile {
  readonly id: string;
  readonly segments: readonly string[];
  readonly size: number;
}

export interface RejectedInboxTreeEntry {
  readonly id: string;
  readonly reason: InboxTreeRejectionReason;
}

export type InboxTreePlanResult =
  | {
      readonly ok: true;
      readonly acceptedFileIds: readonly string[];
      readonly acceptedFiles: readonly AcceptedInboxTreeFile[];
      readonly rejected: readonly RejectedInboxTreeEntry[];
    }
  | {
      readonly ok: false;
      readonly error: InboxTreeFailureCode;
    };

interface NormalizedRecord {
  readonly id: string;
  readonly segments: readonly string[];
  readonly kind: InboxTreeEntryKind;
  readonly size: number;
  readonly exactKey: string;
  readonly parentKey: string | null;
}

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F-\u009F]/;

function isPositiveBoundedSafeInt(value: number, max: number): boolean {
  return Number.isSafeInteger(value) && value >= 1 && value <= max;
}

function isValidLimits(limits: InboxTreeLimits): boolean {
  if (limits === null || typeof limits !== 'object') return false;
  return (
    isPositiveBoundedSafeInt(limits.maxDepth, MAX_INBOX_TREE_DEPTH) &&
    isPositiveBoundedSafeInt(limits.maxEntries, MAX_INBOX_TREE_ENTRIES)
  );
}

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareRecords(a: NormalizedRecord, b: NormalizedRecord): number {
  const minLen = Math.min(a.segments.length, b.segments.length);
  for (let i = 0; i < minLen; i++) {
    const segA = a.segments[i] ?? '';
    const segB = b.segments[i] ?? '';
    const cmp = compareCodeUnits(segA, segB);
    if (cmp !== 0) return cmp;
  }
  if (a.segments.length !== b.segments.length) {
    return a.segments.length - b.segments.length;
  }
  return compareCodeUnits(a.id, b.id);
}

function toAsciiLowerCase(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : value.charAt(i);
  }
  return out;
}

function hasAllowedExtension(basename: string): boolean {
  const dotIndex = basename.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex === basename.length - 1) return false;
  const ext = toAsciiLowerCase(basename.slice(dotIndex + 1));
  return ALLOWED_INBOX_EXTENSIONS.has(ext);
}

function validateSegment(segment: string): InboxTreeRejectionReason | null {
  if (typeof segment !== 'string' || segment.length === 0) return 'EMPTY_SEGMENT';
  if (segment === '.') return 'DOT_SEGMENT';
  if (segment === '..') return 'DOT_DOT_SEGMENT';
  if (CONTROL_CHAR_PATTERN.test(segment)) return 'CONTROL_CHARACTER';
  if (segment.includes('/')) return 'SLASH_IN_SEGMENT';
  if (segment.includes('\\')) return 'BACKSLASH_IN_SEGMENT';
  if (segment.trim() !== segment) return 'SURROUNDING_WHITESPACE';
  if (segment.startsWith('.')) return 'HIDDEN_SEGMENT';
  if (segment.startsWith('~$')) return 'LOCKFILE_SEGMENT';
  return null;
}

function validateSegments(segments: readonly string[]): InboxTreeRejectionReason | null {
  if (segments.length === 0) return 'EMPTY_SEGMENT';
  for (const segment of segments) {
    const reason = validateSegment(segment);
    if (reason !== null) return reason;
  }
  return null;
}

function evaluateIntrinsicReason(record: NormalizedRecord, maxDepth: number): InboxTreeRejectionReason | null {
  const segmentReason = validateSegments(record.segments);
  if (segmentReason !== null) return segmentReason;
  if (record.segments.length > maxDepth) return 'MAX_DEPTH_EXCEEDED';
  if (record.kind === 'symlink') return 'SYMLINK';
  if (record.kind !== 'file' && record.kind !== 'directory') return 'UNSUPPORTED_KIND';
  if (!Number.isSafeInteger(record.size) || record.size < 0) return 'INVALID_SIZE';
  if (record.kind === 'file' && !hasAllowedExtension(record.segments.at(-1)!)) return 'UNKNOWN_FILE_EXTENSION';
  return null;
}

function markSiblingCollisions(
  records: readonly NormalizedRecord[],
  reasons: Map<string, InboxTreeRejectionReason>,
) {
  const exact = new Set<string>(),
    folded = new Set<string>();
  const keys = records.map((record) => {
    const name = record.segments.at(-1)?.normalize('NFC') ?? '';
    return {
      id: record.id,
      nfc: JSON.stringify([record.parentKey, name]),
      lower: JSON.stringify([record.parentKey, name.toLowerCase().normalize('NFC')]),
    };
  });
  const duplicates = (values: string[], seen: Set<string>) =>
    new Set(
      values.filter((value) => {
        if (seen.has(value)) return true;
        seen.add(value);
        return false;
      }),
    );
  const nfc = duplicates(
    keys.map((k) => k.nfc),
    exact,
  );
  const lower = duplicates(
    keys.map((k) => k.lower),
    folded,
  );
  for (const key of keys) {
    if (reasons.has(key.id)) continue;
    if (nfc.has(key.nfc)) reasons.set(key.id, 'NFC_COLLISION');
    else if (lower.has(key.lower)) reasons.set(key.id, 'CASE_COLLISION');
  }
}

function propagateRejectedParents(
  records: readonly NormalizedRecord[],
  reasons: Map<string, InboxTreeRejectionReason>,
): void {
  const byDepth = [...records].sort((a, b) => a.segments.length - b.segments.length);
  const rejectedContainers = new Set<string>();

  for (const record of byDepth) {
    if (record.parentKey !== null && rejectedContainers.has(record.parentKey)) {
      if (!reasons.has(record.id)) {
        reasons.set(record.id, 'REJECTED_PARENT');
      }
    }
    if (reasons.has(record.id) && (record.kind === 'directory' || record.kind === 'symlink')) {
      rejectedContainers.add(record.exactKey);
    }
  }
}

export function planInboxTree(
  entries: readonly InboxTreeEntry[],
  limits: InboxTreeLimits,
): InboxTreePlanResult {
  if (!isValidLimits(limits)) {
    return { ok: false, error: 'INVALID_LIMITS' };
  }
  if (!Array.isArray(entries)) {
    return { ok: false, error: 'INVALID_LIMITS' };
  }
  if (entries.length > limits.maxEntries) {
    return { ok: false, error: 'MAX_ENTRIES_EXCEEDED' };
  }

  const records: NormalizedRecord[] = entries.map(normalizeRecord);
  if (new Set(records.map((r) => r.id)).size !== records.length) return { ok: false, error: 'DUPLICATE_ID' };
  const containerKeys = new Set(
    records.filter((r) => r.kind === 'directory' || r.kind === 'symlink').map((r) => r.exactKey),
  );

  if (records.some((r) => r.parentKey !== null && !containerKeys.has(r.parentKey)))
    return { ok: false, error: 'MISSING_PARENT_DIRECTORY' };
  const reasons = new Map<string, InboxTreeRejectionReason>();
  for (const record of records) {
    const reason = evaluateIntrinsicReason(record, limits.maxDepth);
    if (reason !== null) {
      reasons.set(record.id, reason);
    }
  }

  markSiblingCollisions(records, reasons);
  propagateRejectedParents(records, reasons);

  return partitionRecords(records, reasons);
}
function normalizeRecord(entry: InboxTreeEntry): NormalizedRecord {
  const segments = [...entry.segments];
  return {
    ...entry,
    segments,
    size: entry.size === 0 ? 0 : entry.size,
    exactKey: JSON.stringify(segments),
    parentKey: segments.length > 1 ? JSON.stringify(segments.slice(0, -1)) : null,
  };
}
function partitionRecords(
  records: NormalizedRecord[],
  reasons: Map<string, InboxTreeRejectionReason>,
): InboxTreePlanResult {
  const sorted = [...records].sort(compareRecords);
  const acceptedFiles: AcceptedInboxTreeFile[] = [];
  const acceptedFileIds: string[] = [];
  const rejected: RejectedInboxTreeEntry[] = [];

  for (const record of sorted) {
    const reason = reasons.get(record.id);
    if (reason !== undefined) {
      rejected.push({ id: record.id, reason });
    } else if (record.kind === 'file') {
      acceptedFiles.push({
        id: record.id,
        segments: [...record.segments],
        size: record.size,
      });
      acceptedFileIds.push(record.id);
    }
  }

  return {
    ok: true,
    acceptedFileIds,
    acceptedFiles,
    rejected,
  };
}
