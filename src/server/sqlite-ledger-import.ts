import { constants } from 'node:fs';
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

const LegacyJobSnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  sequence: z.number().int().nonnegative(),
  lastDigest: z.string().regex(SHA256_HEX),
  jobs: z.array(NativeJobRecordSchema),
}).strict();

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

const EMPTY_IMPORT_RESULT: LegacyImportResult = {
  imported: false,
  approvalsImported: 0,
  jobEventsImported: 0,
  jobsImported: 0,
  claimEventsImported: 0,
  claimsImported: 0,
};

async function readPrivateLegacyFileOptional(filePath: string): Promise<Buffer | null> {
  let before;
  try {
    before = await lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0) {
    throw new Error(`LEGACY_IMPORT_UNSAFE_FILE: ${path.basename(filePath)}`);
  }
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await handle.stat();
    if (
      !after.isFile() ||
      after.nlink !== 1 ||
      (after.mode & 0o077) !== 0 ||
      before.dev !== after.dev ||
      before.ino !== after.ino
    ) {
      throw new Error(`LEGACY_IMPORT_FILE_CHANGED: ${path.basename(filePath)}`);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function readLegacyApprovals(approvalStorePath?: string): Promise<ApprovalRecord[]> {
  const approvals: ApprovalRecord[] = [];
  if (!approvalStorePath) return approvals;
  const bytes = await readPrivateLegacyFileOptional(approvalStorePath);
  if (!bytes) return approvals;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('LEGACY_IMPORT_APPROVALS_CORRUPT_JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('LEGACY_IMPORT_APPROVALS_INVALID_SCHEMA');
  }
  const doc = parsed as { schemaVersion?: unknown; records?: unknown };
  if (doc.schemaVersion !== 1 || !Array.isArray(doc.records)) {
    throw new Error('LEGACY_IMPORT_APPROVALS_UNSUPPORTED_SCHEMA');
  }
  const seenIds = new Set<string>();
  for (const raw of doc.records) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('LEGACY_IMPORT_APPROVAL_RECORD_INVALID');
    }
    const rec = raw as ApprovalRecord;
    if (typeof rec.approvalId !== 'string' || !rec.approvalId.trim() || seenIds.has(rec.approvalId)) {
      throw new Error('LEGACY_IMPORT_APPROVAL_DUPLICATE_OR_INVALID_ID');
    }
    seenIds.add(rec.approvalId);
    approvals.push(rec);
  }
  return approvals;
}

async function readLegacyJobs(jobsRoot?: string): Promise<{
  jobEvents: DiskJobEvent[];
  jobsMap: Map<string, NativeJobRecord>;
}> {
  const jobEvents: DiskJobEvent[] = [];
  const jobsMap = new Map<string, NativeJobRecord>();
  if (!jobsRoot) return { jobEvents, jobsMap };

  const snapshotBytes = await readPrivateLegacyFileOptional(path.join(jobsRoot, 'jobs.snapshot'));
  let checkpoint: z.infer<typeof LegacyJobSnapshotSchema> | undefined;
  if (snapshotBytes) {
    try {
      checkpoint = LegacyJobSnapshotSchema.parse(JSON.parse(snapshotBytes.toString('utf8')));
    } catch {
      throw new Error('LEGACY_IMPORT_JOB_SNAPSHOT_CORRUPT');
    }
  }
  const journalBytes = await readPrivateLegacyFileOptional(path.join(jobsRoot, 'jobs.journal'));
  if (!journalBytes) {
    if (checkpoint && checkpoint.sequence > 0) {
      throw new Error('LEGACY_IMPORT_JOB_SNAPSHOT_WITHOUT_JOURNAL');
    }
    return { jobEvents, jobsMap };
  }

  const completeLength = journalBytes.lastIndexOf(0x0a) + 1;
  const completeBytes = journalBytes.subarray(0, completeLength);
  let seq = 0;
  let prevDigest = ZERO_DIGEST;
  let checkpointMatched = checkpoint?.sequence === 0;
  if (checkpointMatched && checkpoint?.lastDigest !== ZERO_DIGEST) {
    throw new Error('LEGACY_IMPORT_JOB_SNAPSHOT_GENESIS_MISMATCH');
  }
  for (const line of completeBytes.toString('utf8').split('\n').filter(Boolean)) {
    let event: DiskJobEvent;
    try {
      event = DiskJobEventSchema.parse(JSON.parse(line));
    } catch {
      throw new Error('LEGACY_IMPORT_JOB_EVENT_INVALID');
    }
    if (event.sequence !== seq + 1) throw new Error('LEGACY_IMPORT_JOB_SEQUENCE_GAP');
    if (event.previousDigest !== prevDigest) throw new Error('LEGACY_IMPORT_JOB_PREDECESSOR_MISMATCH');
    const { digest, ...body } = event;
    if (sha256Hex(canonicalJson(body)) !== digest) throw new Error('LEGACY_IMPORT_JOB_DIGEST_MISMATCH');
    const prior = jobsMap.get(event.jobId);
    if (event.eventType === 'job-created') {
      if (prior || event.job.jobVersion !== 1) throw new Error('LEGACY_IMPORT_JOB_INVALID_CREATE');
    } else {
      if (!prior || event.job.jobVersion !== prior.jobVersion + 1) throw new Error('LEGACY_IMPORT_JOB_INVALID_TRANSITION');
      if (
        event.eventType !== 'worker-lifecycle' &&
        event.eventType !== 'host-channel-session' &&
        event.eventType !== 'idml-indd-lineage' &&
        !isAllowedNativeJobTransition(prior.state, event.job.state)
      ) {
        throw new Error('LEGACY_IMPORT_JOB_ILLEGAL_TRANSITION');
      }
    }
    jobsMap.set(event.jobId, event.job);
    jobEvents.push(event);
    seq = event.sequence;
    prevDigest = event.digest;
    if (checkpoint?.sequence === seq) {
      if (checkpoint.lastDigest !== prevDigest) {
        throw new Error('LEGACY_IMPORT_JOB_SNAPSHOT_MISMATCH');
      }
      checkpointMatched = true;
    }
  }
  if (checkpoint && !checkpointMatched) {
    throw new Error('LEGACY_IMPORT_JOB_SNAPSHOT_BEYOND_JOURNAL');
  }
  return { jobEvents, jobsMap };
}

async function readLegacyClaims(claimsRoot?: string): Promise<{
  claimEvents: ApprovalClaimEvent[];
  claimsMap: Map<string, ApprovalClaimRecord>;
}> {
  const claimEvents: ApprovalClaimEvent[] = [];
  const claimsMap = new Map<string, ApprovalClaimRecord>();
  if (!claimsRoot) return { claimEvents, claimsMap };

  const journalBytes = await readPrivateLegacyFileOptional(path.join(claimsRoot, 'approval-claims.journal'));
  if (!journalBytes) return { claimEvents, claimsMap };

  const completeLength = journalBytes.lastIndexOf(0x0a) + 1;
  const completeBytes = journalBytes.subarray(0, completeLength);
  let seq = 0;
  let prevDigest = ZERO_DIGEST;
  for (const line of completeBytes.toString('utf8').split('\n').filter(Boolean)) {
    let parsedRaw: unknown;
    try {
      assertNoDuplicateRawJsonKeys(line);
      parsedRaw = JSON.parse(line);
    } catch {
      throw new Error('LEGACY_IMPORT_CLAIM_INVALID_JSON');
    }
    let event: ApprovalClaimEvent;
    try {
      event = LegacyClaimEventSchema.parse(parsedRaw);
    } catch {
      throw new Error('LEGACY_IMPORT_CLAIM_INVALID_SCHEMA');
    }
    if (event.sequence !== seq + 1) throw new Error('LEGACY_IMPORT_CLAIM_SEQUENCE_GAP');
    if (event.previousDigest !== prevDigest) throw new Error('LEGACY_IMPORT_CLAIM_PREDECESSOR_MISMATCH');
    const { digest, ...body } = event;
    if (sha256Utf8Nfc(body) !== digest) throw new Error('LEGACY_IMPORT_CLAIM_DIGEST_MISMATCH');
    const prior = claimsMap.get(event.claimId);
    if (!prior) {
      if (event.state !== 'claim_pending') throw new Error('LEGACY_IMPORT_CLAIM_INVALID_INITIAL_STATE');
    } else if (!isAllowedApprovalClaimTransition(prior.state, event.state)) {
      throw new Error('LEGACY_IMPORT_CLAIM_ILLEGAL_TRANSITION');
    }
    claimsMap.set(event.claimId, {
      claimId: event.claimId,
      approvalId: event.approvalId,
      actorId: event.actorId,
      projectId: event.projectId,
      idempotencyKey: event.idempotencyKey,
      requestDigest: event.requestDigest,
      ...(event.mode !== undefined ? { mode: event.mode } : {}),
      ...(event.nativeAuthorityVersion !== undefined ? { nativeAuthorityVersion: event.nativeAuthorityVersion } : {}),
      bindingDigest: event.bindingDigest,
      operationDigest: event.operationDigest,
      resolvedTargetDigest: event.resolvedTargetDigest,
      sourceArtifactId: event.sourceArtifactId,
      expiresAt: event.expiresAt,
      state: event.state,
      sequence: event.sequence,
      lastDigest: event.digest,
      updatedAt: event.occurredAt,
      ...(event.jobId !== undefined ? { jobId: event.jobId } : prior?.jobId !== undefined ? { jobId: prior.jobId } : {}),
      ...(event.reason !== undefined ? { reason: event.reason } : prior?.reason !== undefined ? { reason: prior.reason } : {}),
      ...(event.approvalStorePath !== undefined
        ? { approvalStorePath: event.approvalStorePath }
        : prior?.approvalStorePath !== undefined
          ? { approvalStorePath: prior.approvalStorePath }
          : {}),
    });
    claimEvents.push(event);
    seq = event.sequence;
    prevDigest = event.digest;
  }
  return { claimEvents, claimsMap };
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
  const existingCounts = ledger.readTransaction(() => ({
    approvals: ledger.listApprovals().length,
    jobs: ledger.listJobs().length,
    claims: ledger.listClaims().length,
  }));
  if (existingCounts.approvals > 0 || existingCounts.jobs > 0 || existingCounts.claims > 0) {
    ledger.transaction(() => {
      ledger.setMeta({ key: 'legacy_import_completed', value: JSON.stringify({ skipped: 'non-empty-ledger' }) });
    });
    return { ...EMPTY_IMPORT_RESULT };
  }

  const approvals = await readLegacyApprovals(approvalStorePath);
  const { jobEvents, jobsMap } = await readLegacyJobs(jobsRoot);
  const { claimEvents, claimsMap } = await readLegacyClaims(claimsRoot);

  const hasAnyLegacy = approvals.length > 0 || jobEvents.length > 0 || claimEvents.length > 0;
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
