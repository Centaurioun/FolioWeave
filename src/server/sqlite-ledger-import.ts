import path from 'node:path';
import { z } from 'zod';
import {
  isAllowedNativeJobTransition,
  NativeJobRecordSchema,
  type NativeJobRecord,
} from '../../packages/contracts/src/index.ts';
import {
  canonicalJson,
  DiskJobEventSchema,
  sha256Hex,
  ZERO_DIGEST,
  type DiskJobEvent,
  type UnifiedSqliteLedger,
} from './sqlite-ledger.ts';
import {
  readLegacyApprovals,
  readPrivateLegacyFileOptional,
  splitCompleteJournalLines,
} from './sqlite-ledger-import-io.ts';
import { LegacyClaimEventSchema, readLegacyClaims } from './sqlite-ledger-import-claims.ts';

export { LegacyClaimEventSchema };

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

interface LegacyJobsData {
  readonly jobEvents: DiskJobEvent[];
  readonly jobsMap: Map<string, NativeJobRecord>;
}

interface JobReplayState {
  seq: number;
  prevDigest: string;
  checkpointMatched: boolean;
  readonly checkpoint?: LegacyJobSnapshot;
  readonly jobsMap: Map<string, NativeJobRecord>;
  readonly jobEvents: DiskJobEvent[];
}

interface RootDirectoryRef {
  readonly rootDir: string;
}

interface RawJournalLine {
  readonly line: string;
}

interface JobTransitionCheck {
  readonly event: DiskJobEvent;
  readonly prior: NativeJobRecord | undefined;
}

interface JobEventChainCheck {
  readonly event: DiskJobEvent;
  readonly state: JobReplayState;
}

interface JobLineApplyInput {
  readonly line: string;
  readonly state: JobReplayState;
}

interface JobReplayInput {
  readonly journalBytes: Buffer;
  readonly checkpoint: LegacyJobSnapshot | undefined;
}

const EMPTY_IMPORT_RESULT: LegacyImportResult = {
  imported: false,
  approvalsImported: 0,
  jobEventsImported: 0,
  jobsImported: 0,
  claimEventsImported: 0,
  claimsImported: 0,
};

async function readLegacyJobSnapshot(ref: RootDirectoryRef): Promise<LegacyJobSnapshot | undefined> {
  const snapshotBytes = await readPrivateLegacyFileOptional({
    filePath: path.join(ref.rootDir, 'jobs.snapshot'),
  });
  if (!snapshotBytes) return undefined;
  try {
    return LegacyJobSnapshotSchema.parse(JSON.parse(snapshotBytes.toString('utf8')));
  } catch {
    throw new Error('LEGACY_IMPORT_JOB_SNAPSHOT_CORRUPT');
  }
}

function parseLegacyJobEventLine(input: RawJournalLine): DiskJobEvent {
  try {
    return DiskJobEventSchema.parse(JSON.parse(input.line));
  } catch {
    throw new Error('LEGACY_IMPORT_JOB_EVENT_INVALID');
  }
}

function assertValidJobCreate(input: JobTransitionCheck): void {
  if (input.prior) throw new Error('LEGACY_IMPORT_JOB_INVALID_CREATE');
  if (input.event.job.jobVersion !== 1) throw new Error('LEGACY_IMPORT_JOB_INVALID_CREATE');
}

function assertSequentialJobVersion(input: JobTransitionCheck): NativeJobRecord {
  if (!input.prior) throw new Error('LEGACY_IMPORT_JOB_INVALID_TRANSITION');
  if (input.event.job.jobVersion !== input.prior.jobVersion + 1) {
    throw new Error('LEGACY_IMPORT_JOB_INVALID_TRANSITION');
  }
  return input.prior;
}

function assertValidJobUpdate(input: JobTransitionCheck): void {
  const prior = assertSequentialJobVersion(input);
  if (NON_TRANSITION_JOB_EVENTS.has(input.event.eventType)) return;
  if (!isAllowedNativeJobTransition(prior.state, input.event.job.state)) {
    throw new Error('LEGACY_IMPORT_JOB_ILLEGAL_TRANSITION');
  }
}

function assertValidJobEventTransition(input: JobTransitionCheck): void {
  if (input.event.eventType === 'job-created') {
    assertValidJobCreate(input);
    return;
  }
  assertValidJobUpdate(input);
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

function verifyJobEventChainLink(input: JobEventChainCheck): void {
  const { event, state } = input;
  if (event.sequence !== state.seq + 1) throw new Error('LEGACY_IMPORT_JOB_SEQUENCE_GAP');
  if (event.previousDigest !== state.prevDigest) throw new Error('LEGACY_IMPORT_JOB_PREDECESSOR_MISMATCH');
  const { digest, ...body } = event;
  if (sha256Hex(canonicalJson(body)) !== digest) throw new Error('LEGACY_IMPORT_JOB_DIGEST_MISMATCH');
}

function matchJobSnapshotCheckpoint(state: JobReplayState): void {
  if (state.checkpoint?.sequence !== state.seq) return;
  if (state.checkpoint.lastDigest !== state.prevDigest) {
    throw new Error('LEGACY_IMPORT_JOB_SNAPSHOT_MISMATCH');
  }
  state.checkpointMatched = true;
}

function applyLegacyJobEventLine(input: JobLineApplyInput): void {
  const event = parseLegacyJobEventLine({ line: input.line });
  verifyJobEventChainLink({ event, state: input.state });
  assertValidJobEventTransition({ event, prior: input.state.jobsMap.get(event.jobId) });
  input.state.jobsMap.set(event.jobId, event.job);
  input.state.jobEvents.push(event);
  input.state.seq = event.sequence;
  input.state.prevDigest = event.digest;
  matchJobSnapshotCheckpoint(input.state);
}

function assertNoMissingJournalForCheckpoint(checkpoint: LegacyJobSnapshot | undefined): void {
  if (!checkpoint) return;
  if (checkpoint.sequence > 0) {
    throw new Error('LEGACY_IMPORT_JOB_SNAPSHOT_WITHOUT_JOURNAL');
  }
}

function assertJobCheckpointMatched(state: JobReplayState): void {
  if (!state.checkpoint) return;
  if (!state.checkpointMatched) {
    throw new Error('LEGACY_IMPORT_JOB_SNAPSHOT_BEYOND_JOURNAL');
  }
}

function replayLegacyJobJournal(input: JobReplayInput): LegacyJobsData {
  const state = createJobReplayState(input.checkpoint);
  for (const line of splitCompleteJournalLines(input.journalBytes)) {
    applyLegacyJobEventLine({ line, state });
  }
  assertJobCheckpointMatched(state);
  return { jobEvents: state.jobEvents, jobsMap: state.jobsMap };
}

async function readLegacyJobs(options: LegacyImportOptions): Promise<LegacyJobsData> {
  if (!options.jobsRoot) return { jobEvents: [], jobsMap: new Map<string, NativeJobRecord>() };
  const checkpoint = await readLegacyJobSnapshot({ rootDir: options.jobsRoot });
  const journalBytes = await readPrivateLegacyFileOptional({
    filePath: path.join(options.jobsRoot, 'jobs.journal'),
  });
  if (!journalBytes) {
    assertNoMissingJournalForCheckpoint(checkpoint);
    return { jobEvents: [], jobsMap: new Map<string, NativeJobRecord>() };
  }
  return replayLegacyJobJournal({ journalBytes, checkpoint });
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
  const { ledger } = options;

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

  const approvals = await readLegacyApprovals(options);
  const { jobEvents, jobsMap } = await readLegacyJobs(options);
  const { claimEvents, claimsMap } = await readLegacyClaims(options);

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
