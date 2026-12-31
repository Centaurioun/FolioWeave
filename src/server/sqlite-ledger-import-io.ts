import { constants, type Stats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import type { ApprovalRecord } from './approval-store.ts';

export interface LegacyFileRef {
  readonly filePath: string;
}

interface LegacyStatAssertion {
  readonly stat: Stats;
  readonly errorMessage: string;
}

interface LegacyFileChangeCheck {
  readonly before: Stats;
  readonly after: Stats;
  readonly filePath: string;
}

interface ApprovalValidationInput {
  readonly raw: unknown;
  readonly seenIds: Set<string>;
}

interface ApprovalIdCheckInput {
  readonly rec: ApprovalRecord;
  readonly seenIds: Set<string>;
}

export interface LegacyApprovalSource {
  readonly approvalStorePath?: string;
}

const UNSAFE_STAT_CHECKS: ReadonlyArray<(stat: Stats) => boolean> = [
  (stat) => !stat.isFile(),
  (stat) => stat.isSymbolicLink(),
  (stat) => stat.nlink !== 1,
  (stat) => (stat.mode & 0o077) !== 0,
];

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value) return false;
  if (typeof value !== 'object') return false;
  return !Array.isArray(value);
}

function assertSafeLegacyStat(check: LegacyStatAssertion): void {
  if (UNSAFE_STAT_CHECKS.some((isUnsafe) => isUnsafe(check.stat))) {
    throw new Error(check.errorMessage);
  }
}

function assertLegacyFileUnchanged(check: LegacyFileChangeCheck): void {
  const errorMessage = `LEGACY_IMPORT_FILE_CHANGED: ${path.basename(check.filePath)}`;
  assertSafeLegacyStat({ stat: check.after, errorMessage });
  if (check.before.dev !== check.after.dev) throw new Error(errorMessage);
  if (check.before.ino !== check.after.ino) throw new Error(errorMessage);
}

async function lstatOptional(ref: LegacyFileRef): Promise<Stats | null> {
  try {
    return await lstat(ref.filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function readPrivateLegacyFileOptional(ref: LegacyFileRef): Promise<Buffer | null> {
  const before = await lstatOptional(ref);
  if (!before) return null;
  assertSafeLegacyStat({
    stat: before,
    errorMessage: `LEGACY_IMPORT_UNSAFE_FILE: ${path.basename(ref.filePath)}`,
  });
  const handle = await open(ref.filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await handle.stat();
    assertLegacyFileUnchanged({ before, after, filePath: ref.filePath });
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export function splitCompleteJournalLines(journalBytes: Buffer): string[] {
  const completeLength = journalBytes.lastIndexOf(0x0a) + 1;
  return journalBytes.subarray(0, completeLength).toString('utf8').split('\n').filter(Boolean);
}

function parseRawJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('LEGACY_IMPORT_APPROVALS_CORRUPT_JSON');
  }
}

function parseLegacyApprovalsJson(bytes: Buffer): unknown[] {
  const parsed = parseRawJson(bytes);
  if (!isPlainObject(parsed)) {
    throw new Error('LEGACY_IMPORT_APPROVALS_INVALID_SCHEMA');
  }
  if (parsed.schemaVersion !== 1) {
    throw new Error('LEGACY_IMPORT_APPROVALS_UNSUPPORTED_SCHEMA');
  }
  if (!Array.isArray(parsed.records)) {
    throw new Error('LEGACY_IMPORT_APPROVALS_UNSUPPORTED_SCHEMA');
  }
  return parsed.records;
}

function isNonEmptyApprovalId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return value.trim().length > 0;
}

function assertUniqueApprovalId(input: ApprovalIdCheckInput): void {
  const { approvalId } = input.rec;
  if (!isNonEmptyApprovalId(approvalId)) {
    throw new Error('LEGACY_IMPORT_APPROVAL_DUPLICATE_OR_INVALID_ID');
  }
  if (input.seenIds.has(approvalId)) {
    throw new Error('LEGACY_IMPORT_APPROVAL_DUPLICATE_OR_INVALID_ID');
  }
  input.seenIds.add(approvalId);
}

function validateLegacyApprovalRecord(input: ApprovalValidationInput): ApprovalRecord {
  if (!isPlainObject(input.raw)) {
    throw new Error('LEGACY_IMPORT_APPROVAL_RECORD_INVALID');
  }
  const rec = input.raw as unknown as ApprovalRecord;
  assertUniqueApprovalId({ rec, seenIds: input.seenIds });
  return rec;
}

export async function readLegacyApprovals(source: LegacyApprovalSource): Promise<ApprovalRecord[]> {
  if (!source.approvalStorePath) return [];
  const bytes = await readPrivateLegacyFileOptional({ filePath: source.approvalStorePath });
  if (!bytes) return [];
  const records = parseLegacyApprovalsJson(bytes);
  const seenIds = new Set<string>();
  return records.map((raw) => validateLegacyApprovalRecord({ raw, seenIds }));
}
