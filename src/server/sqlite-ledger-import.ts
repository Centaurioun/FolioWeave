import { constants, type Stats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  ApprovalClaimStateSchema,
  assertNoDuplicateRawJsonKeys,
  isAllowedApprovalClaimTransition,
  isAllowedNativeJobTransition,
  NativeJobRecordSchema,
  type NativeJobRecord,
} from '../../packages/contracts/src/index.ts';
import type { ApprovalRecord } from './approval-store.ts';
import type { ApprovalClaimEvent, ApprovalClaimRecord } from './approval-claim-journal.ts';
import {
  canonicalJson,
  DiskJobEventSchema,
  sha256Hex,
  sha256Utf8Nfc,
  ZERO_DIGEST,
  type DiskJobEvent,
  type UnifiedSqliteLedger,
} from './sqlite-ledger.ts';

const SHA256_HEX = /^[a-f0-9]{64}$/;

const NON_TRANSITION_JOB_EVENTS = new Set<DiskJobEvent['eventType']>([
  'worker-lifecycle',
  'host-channel-session',
  'idml-indd-lineage',
]);

const LegacyJobSnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  sequence: z.number().int().nonnegative(),
  lastDigest: z.string().regex(SHA256_HEX),
  jobs: z.array(NativeJobRecordSchema),
}).strict();

type LegacyJobSnapshot = z.infer<typeof LegacyJobSnapshotSchema>;

export const LegacyClaimEventSchema = z.object({
  schemaVersion: z.literal(1),
  sequence: z.number().int().positive(),
  eventId: z.string().min(1).max(128),
  claimId: z.string().min(1).max(128),
  approvalId: z.string().min(1).max(128),
  actorId: z.string().min(1).max(128),
  projectId: z.string().min(1).max(128),
  idempotencyKey: z.string().min(1).max(256),
  requestDigest: z.string().regex(SHA256_HEX),
  mode: z.enum(['mutate', 'inspect', 'compose-idml']).optional(),
  nativeAuthorityVersion: z.union([z.literal(1), z.literal(2)]).optional(),
  bindingDigest: z.string().regex(SHA256_HEX),
  operationDigest: z.string().regex(SHA256_HEX),
  resolvedTargetDigest: z.string().regex(SHA256_HEX),
  sourceArtifactId: z.string().min(1).max(128),
  expiresAt: z.string().datetime(),
  state: ApprovalClaimStateSchema,
  occurredAt: z.string().datetime(),
  previousDigest: z.string().regex(SHA256_HEX),
  digest: z.string().regex(SHA256_HEX),
  jobId: z.string().min(1).max(128).optional(),
  reason: z.string().min(1).max(256).optional(),
  approvalStorePath: z.string().min(1).max(4096).optional(),
}).strict();

export interface LegacyImportOptions {
  ledger: UnifiedSqliteLedger;
  jobsRoot?: string;
  claimsRoot?: string;
  approvalStorePath?: string;
}

export interface LegacyImportResult {
  imported: boolean;
  approvalsImported: number;
  jobEventsImported: number;
  jobsImported: number;
  claimEventsImported: number;
  claimsImported: number;
}

interface JobReplayState {
  seq: number;
  prevDigest: string;
  checkpointMatched: boolean;
  readonly checkpoint?: LegacyJobSnapshot;
  readonly jobsMap: Map<string, NativeJobRecord>;
  readonly jobEvents: DiskJobEvent[];
}

interface ClaimReplayState {
  seq: number;
  prevDigest: string;
  readonly claimsMap: Map<string, ApprovalClaimRecord>;
  readonly claimEvents: ApprovalClaimEvent[];
}

const EMPTY_IMPORT_RESULT: LegacyImportResult = {
  imported: false,
  approvalsImported: 0,
  jobEventsImported: 0,
  jobsImported: 0,
  claimEventsImported: 0,
  claimsImported: 0,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value) return false;
  if (typeof value !== 'object') return false;
  return !Array.isArray(value);
}

function assertSafeLegacyStat(stat: Stats, errorMessage: string): void {
  if (!stat.isFile()) throw new Error(errorMessage);
  if (stat.isSymbolicLink()) throw new Error(errorMessage);
  if (stat.nlink !== 1) throw new Error(errorMessage);
  if ((stat.mode & 0o077) !== 0) throw new Error(errorMessage);
}

function assertLegacyFileUnchanged(before: Stats, after: Stats, filePath: string): void {
  const errorMessage = `LEGACY_IMPORT_FILE_CHANGED: ${path.basename(filePath)}`;
  assertSafeLegacyStat(after, errorMessage);
  if (before.dev !== after.dev) throw new Error(errorMessage);
  if (before.ino !== after.ino) throw new Error(errorMessage);
}

async function lstatOptional(filePath: string): Promise<Stats | null> {
  try {
    return await lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function readPrivateLegacyFileOptional(filePath: string): Promise<Buffer | null> {
  const before = await lstatOptional(filePath);
  if (!before) return null;
  assertSafeLegacyStat(before, `LEGACY_IMPORT_UNSAFE_FILE: ${path.basename(filePath)}`);
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await handle.stat();
    assertLegacyFileUnchanged(before, after, filePath);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

function splitCompleteJournalLines(journalBytes: Buffer): string[] {
  const completeLength = journalBytes.lastIndexOf(0x0a) + 1;
  return journalBytes.subarray(0, completeLength).toString('utf8').split('\n').filter(Boolean);
}

function parseLegacyApprovalsJson(bytes: Buffer): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('LEGACY_IMPORT_APPROVALS_CORRUPT_JSON');
  }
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

function validateLegacyApprovalRecord(raw: unknown, seenIds: Set<string>): ApprovalRecord {
  if (!isPlainObject(raw)) {
    throw new Error('LEGACY_IMPORT_APPROVAL_RECORD_INVALID');
  }
  const rec = raw as unknown as ApprovalRecord;
  if (typeof rec.approvalId !== 'string') {
    throw new Error('LEGACY_IMPORT_APPROVAL_DUPLICATE_OR_INVALID_ID');
  }
  if (!rec.approvalId.trim()) {
    throw new Error('LEGACY_IMPORT_APPROVAL_DUPLICATE_OR_INVALID_ID');
  }
  if (seenIds.has(rec.approvalId)) {
    throw new Error('LEGACY_IMPORT_APPROVAL_DUPLICATE_OR_INVALID_ID');
  }
  seenIds.add(rec.approvalId);
  return rec;
}

async function readLegacyApprovals(approvalStorePath?: string): Promise<ApprovalRecord[]> {
  if (!approvalStorePath) return [];
  const bytes = await readPrivateLegacyFileOptional(approvalStorePath);
  if (!bytes) return [];
  const records = parseLegacyApprovalsJson(bytes);
  const seenIds = new Set<string>();
  return records.map((raw) => validateLegacyApprovalRecord(raw, seenIds));
}

async function readLegacyJobSnapshot(jobsRoot: string): Promise<LegacyJobSnapshot | undefined> {
  const snapshotBytes = await readPrivateLegacyFileOptional(path.join(jobsRoot, 'jobs.snapshot'));
  if (!snapshotBytes) return undefined;
  try {
    return LegacyJobSnapshotSchema.parse(JSON.parse(snapshotBytes.toString('utf8')));
  } catch {
    throw new Error('LEGACY_IMPORT_JOB_SNAPSHOT_CORRUPT');
  }
}

function parseLegacyJobEventLine(line: string): DiskJobEvent {
  try {
    return DiskJobEventSchema.parse(JSON.parse(line));
  } catch {
    throw new Error('LEGACY_IMPORT_JOB_EVENT_INVALID');
  }
}

function assertValidJobEventTransition(event: DiskJobEvent, prior: NativeJobRecord | undefined): void {
  if (event.eventType === 'job-created') {
    if (prior) throw new Error('LEGACY_IMPORT_JOB_INVALID_CREATE');
    if (event.job.jobVersion !== 1) throw new Error('LEGACY_IMPORT_JOB_INVALID_CREATE');
    return;
  }
  if (!prior) throw new Error('LEGACY_IMPORT_JOB_INVALID_TRANSITION');
  if (event.job.jobVersion !== prior.jobVersion + 1) {
    throw new Error('LEGACY_IMPORT_JOB_INVALID_TRANSITION');
  }
  if (NON_TRANSITION_JOB_EVENTS.has(event.eventType)) return;
  if (!isAllowedNativeJobTransition(prior.state, event.job.state)) {
    throw new Error('LEGACY_IMPORT_JOB_ILLEGAL_TRANSITION');
  }
}

function createJobReplayState(checkpoint: LegacyJobSnapshot | undefined): JobReplayState {
  const checkpointMatched = checkpoint?.sequence === 0;
  if (checkpointMatched && checkpoint?.lastDigest !== ZERO_DIGEST) {
    throw new Error('LEGACY_IMPORT_JOB_SNAPSHOT_GENESIS_MISMATCH');
  }
  return {
    seq: 0,
    prevDigest: ZERO_DIGEST,
    checkpointMatched,
    checkpoint,
    jobsMap: new Map<string, NativeJobRecord>(),
    jobEvents: [],
  };
}

function applyLegacyJobEventLine(line: string, state: JobReplayState): void {
  const event = parseLegacyJobEventLine(line);
  if (event.sequence !== state.seq + 1) throw new Error('LEGACY_IMPORT_JOB_SEQUENCE_GAP');
  if (event.previousDigest !== state.prevDigest) throw new Error('LEGACY_IMPORT_JOB_PREDECESSOR_MISMATCH');
  const { digest, ...body } = event;
  if (sha256Hex(canonicalJson(body)) !== digest) throw new Error('LEGACY_IMPORT_JOB_DIGEST_MISMATCH');
  assertValidJobEventTransition(event, state.jobsMap.get(event.jobId));
  state.jobsMap.set(event.jobId, event.job);
  state.jobEvents.push(event);
  state.seq = event.sequence;
  state.prevDigest = event.digest;
  if (state.checkpoint?.sequence !== state.seq) return;
  if (state.checkpoint.lastDigest !== state.prevDigest) {
    throw new Error('LEGACY_IMPORT_JOB_SNAPSHOT_MISMATCH');
  }
  state.checkpointMatched = true;
}

async function readLegacyJobs(jobsRoot?: string): Promise<{
  jobEvents: DiskJobEvent[];
  jobsMap: Map<string, NativeJobRecord>;
}> {
  if (!jobsRoot) return { jobEvents: [], jobsMap: new Map<string, NativeJobRecord>() };
  const checkpoint = await readLegacyJobSnapshot(jobsRoot);
  const journalBytes = await readPrivateLegacyFileOptional(path.join(jobsRoot, 'jobs.journal'));
  if (!journalBytes) {
    if (checkpoint && checkpoint.sequence > 0) {
      throw new Error('LEGACY_IMPORT_JOB_SNAPSHOT_WITHOUT_JOURNAL');
    }
    return { jobEvents: [], jobsMap: new Map<string, NativeJobRecord>() };
  }
  const state = createJobReplayState(checkpoint);
  for (const line of splitCompleteJournalLines(journalBytes)) {
    applyLegacyJobEventLine(line, state);
  }
  if (checkpoint && !state.checkpointMatched) {
    throw new Error('LEGACY_IMPORT_JOB_SNAPSHOT_BEYOND_JOURNAL');
  }
  return { jobEvents: state.jobEvents, jobsMap: state.jobsMap };
}

function parseLegacyClaimEventLine(line: string): ApprovalClaimEvent {
  let parsedRaw: unknown;
  try {
    assertNoDuplicateRawJsonKeys(line);
    parsedRaw = JSON.parse(line);
  } catch {
    throw new Error('LEGACY_IMPORT_CLAIM_INVALID_JSON');
  }
  try {
    return LegacyClaimEventSchema.parse(parsedRaw);
  } catch {
    throw new Error('LEGACY_IMPORT_CLAIM_INVALID_SCHEMA');
  }
}

function assertValidClaimEventTransition(event: ApprovalClaimEvent, prior: ApprovalClaimRecord | undefined): void {
  if (!prior) {
    if (event.state !== 'claim_pending') {
      throw new Error('LEGACY_IMPORT_CLAIM_INVALID_INITIAL_STATE');
    }
    return;
  }
  if (!isAllowedApprovalClaimTransition(prior.state, event.state)) {
    throw new Error('LEGACY_IMPORT_CLAIM_ILLEGAL_TRANSITION');
  }
}

function copyOptionalClaimFields(
  target: Partial<ApprovalClaimRecord>,
  event: ApprovalClaimEvent,
  prior: ApprovalClaimRecord | undefined,
): void {
  const entries: Array<[keyof ApprovalClaimRecord, unknown]> = [
    ['mode', event.mode],
    ['nativeAuthorityVersion', event.nativeAuthorityVersion],
    ['jobId', event.jobId ?? prior?.jobId],
    ['reason', event.reason ?? prior?.reason],
    ['approvalStorePath', event.approvalStorePath ?? prior?.approvalStorePath],
  ];
  for (const [key, value] of entries) {
    if (value !== undefined) {
      (target as Record<string, unknown>)[key] = value;
    }
  }
}

function projectClaimRecord(event: ApprovalClaimEvent, prior: ApprovalClaimRecord | undefined): ApprovalClaimRecord {
  const record: ApprovalClaimRecord = {
    claimId: event.claimId,
    approvalId: event.approvalId,
    actorId: event.actorId,
    projectId: event.projectId,
    idempotencyKey: event.idempotencyKey,
    requestDigest: event.requestDigest,
    bindingDigest: event.bindingDigest,
    operationDigest: event.operationDigest,
    resolvedTargetDigest: event.resolvedTargetDigest,
    sourceArtifactId: event.sourceArtifactId,
    expiresAt: event.expiresAt,
    state: event.state,
    sequence: event.sequence,
    lastDigest: event.digest,
    updatedAt: event.occurredAt,
  };
  copyOptionalClaimFields(record, event, prior);
  return record;
}

function applyLegacyClaimEventLine(line: string, state: ClaimReplayState): void {
  const event = parseLegacyClaimEventLine(line);
  if (event.sequence !== state.seq + 1) throw new Error('LEGACY_IMPORT_CLAIM_SEQUENCE_GAP');
  if (event.previousDigest !== state.prevDigest) throw new Error('LEGACY_IMPORT_CLAIM_PREDECESSOR_MISMATCH');
  const { digest, ...body } = event;
  if (sha256Utf8Nfc(body) !== digest) throw new Error('LEGACY_IMPORT_CLAIM_DIGEST_MISMATCH');
  const prior = state.claimsMap.get(event.claimId);
  assertValidClaimEventTransition(event, prior);
  state.claimsMap.set(event.claimId, projectClaimRecord(event, prior));
  state.claimEvents.push(event);
  state.seq = event.sequence;
  state.prevDigest = event.digest;
}

async function readLegacyClaims(claimsRoot?: string): Promise<{
  claimEvents: ApprovalClaimEvent[];
  claimsMap: Map<string, ApprovalClaimRecord>;
}> {
  const claimsMap = new Map<string, ApprovalClaimRecord>();
  const claimEvents: ApprovalClaimEvent[] = [];
  if (!claimsRoot) return { claimEvents, claimsMap };
  const journalBytes = await readPrivateLegacyFileOptional(path.join(claimsRoot, 'approval-claims.journal'));
  if (!journalBytes) return { claimEvents, claimsMap };
  const state: ClaimReplayState = { seq: 0, prevDigest: ZERO_DIGEST, claimsMap, claimEvents };
  for (const line of splitCompleteJournalLines(journalBytes)) {
    applyLegacyClaimEventLine(line, state);
  }
  return { claimEvents, claimsMap };
}

function hasExistingLedgerData(ledger: UnifiedSqliteLedger): boolean {
  return ledger.readTransaction(() => {
    if (ledger.listApprovals().length > 0) return true;
    if (ledger.listJobs().length > 0) return true;
    return ledger.listClaims().length > 0;
  });
}

function hasAnyLegacyRecords(counts: { approvals: number; jobEvents: number; claimEvents: number }): boolean {
  return counts.approvals + counts.jobEvents + counts.claimEvents > 0;
}

/**
 * Deterministic one-time importer from legacy `jobs.journal`, `approval-claims.journal`,
 * and `approval-records-v1.json` into a `UnifiedSqliteLedger`.
 * Verifies every schema and SHA-256 hash chain before committing atomically to SQLite.
 */
export async function importLegacyLedgersIntoSqlite(options: LegacyImportOptions): Promise<LegacyImportResult> {
  const { ledger, jobsRoot, claimsRoot, approvalStorePath } = options;

  if (ledger.getMeta('legacy_import_completed')) {
    return { ...EMPTY_IMPORT_RESULT };
  }

  // If the SQLite ledger already contains live data, do not overwrite it.
  if (hasExistingLedgerData(ledger)) {
    ledger.transaction(() => {
      ledger.setMeta({ key: 'legacy_import_completed', value: JSON.stringify({ skipped: 'non-empty-ledger' }) });
    });
    return { ...EMPTY_IMPORT_RESULT };
  }

  const approvals = await readLegacyApprovals(approvalStorePath);
  const { jobEvents, jobsMap } = await readLegacyJobs(jobsRoot);
  const { claimEvents, claimsMap } = await readLegacyClaims(claimsRoot);

  const hasAnyLegacy = hasAnyLegacyRecords({
    approvals: approvals.length,
    jobEvents: jobEvents.length,
    claimEvents: claimEvents.length,
  });
  ledger.importLegacyRecordsInTx({
    approvals,
    jobs: [...jobsMap.values()],
    jobEvents,
    claims: [...claimsMap.values()],
    claimEvents,
  });

  // Verify post-migration integrity and hash chains before activating.
  ledger.verifyIntegrity();

  return {
    imported: hasAnyLegacy,
    approvalsImported: approvals.length,
    jobEventsImported: jobEvents.length,
    jobsImported: jobsMap.size,
    claimEventsImported: claimEvents.length,
    claimsImported: claimsMap.size,
  };
}
