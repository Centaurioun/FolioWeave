import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { types as nodeTypes } from 'node:util';
import { z } from 'zod';
import {
  canonicalizeUtf8NfcJson,
  NativeJobEventSchema,
  NativeJobRecordSchema,
  type ApprovalClaimState,
} from '../../packages/contracts/src/index.ts';
import type { ApprovalRecord, ApprovalScope } from './approval-store.ts';
import type { ApprovalClaimEvent, ApprovalClaimRecord } from './approval-claim-journal.ts';
import { assertWriterFenceToken, type WriterFenceToken } from './writer-authority.ts';
import { LegacyClaimEventSchema } from './sqlite-ledger-import.ts';

export const LEDGER_FILENAME = 'ledger-v1.sqlite';
export const ZERO_DIGEST = '0'.repeat(64);

export const DiskJobEventSchema = NativeJobEventSchema.extend({ job: NativeJobRecordSchema }).strict();

export type DiskJobEvent = z.infer<typeof DiskJobEventSchema>;

export type LedgerRow = Record<string, string | number | null>;

export interface LedgerStorageTarget {
  readonly dbPath: string;
  readonly fenceToken?: WriterFenceToken;
}

export interface ChainHead {
  readonly sequence: number;
  readonly lastDigest: string;
}

export interface ClaimEventBuildContext {
  readonly input: Omit<ApprovalClaimEvent, 'schemaVersion' | 'sequence' | 'eventId' | 'occurredAt' | 'previousDigest' | 'digest'>;
  readonly occurredAt: string;
  readonly head: ChainHead;
}

export interface EventChainSpec<T extends { sequence: number; previousDigest: string; digest: string }> {
  readonly label: 'JOB' | 'CLAIM';
  readonly selectSql: string;
  readonly parseEvent: (raw: unknown) => T;
  readonly hashBody: (body: Omit<T, 'digest'>) => string;
}

export interface EventRowCheckContext<T extends { sequence: number; previousDigest: string; digest: string }> {
  readonly row: LedgerRow;
  readonly expectedSeq: number;
  readonly expectedPrev: string;
  readonly spec: EventChainSpec<T>;
}

interface EventColumnCheckContext {
  readonly label: 'JOB' | 'CLAIM';
  readonly parsed: { sequence: number; previousDigest: string; digest: string };
  readonly row: LedgerRow;
  readonly seq: number;
  readonly prev: string;
}

export const UNIFIED_LEDGER_SCHEMA = `
CREATE TABLE IF NOT EXISTS ledger_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS approvals (
  approval_id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  consumed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_approvals_project_doc ON approvals(project_id, document_id);

CREATE TABLE IF NOT EXISTS approval_claims (
  claim_id TEXT PRIMARY KEY,
  approval_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  mode TEXT,
  native_authority_version INTEGER,
  binding_digest TEXT NOT NULL,
  operation_digest TEXT NOT NULL,
  resolved_target_digest TEXT NOT NULL,
  source_artifact_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  state TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  last_digest TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  job_id TEXT,
  reason TEXT,
  approval_store_path TEXT,
  UNIQUE(project_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_claims_approval_id ON approval_claims(approval_id);
CREATE INDEX IF NOT EXISTS idx_claims_state ON approval_claims(state);
CREATE INDEX IF NOT EXISTS idx_claims_job_id ON approval_claims(job_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_claims_consumed_approval
  ON approval_claims(approval_id)
  WHERE state IN ('approval_consumed', 'job_admitted', 'dispatched', 'unknown_outcome', 'reconciliation_required', 'reconciled_completed', 'reconciled_aborted');

CREATE TABLE IF NOT EXISTS claim_events (
  sequence INTEGER PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  claim_id TEXT NOT NULL,
  approval_id TEXT NOT NULL,
  state TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  previous_digest TEXT NOT NULL,
  digest TEXT NOT NULL UNIQUE,
  event_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_claim_events_claim_id ON claim_events(claim_id, sequence);
CREATE TRIGGER IF NOT EXISTS immutable_claim_events_update BEFORE UPDATE ON claim_events BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_CLAIM_EVENTS'); END;
CREATE TRIGGER IF NOT EXISTS immutable_claim_events_delete BEFORE DELETE ON claim_events BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_CLAIM_EVENTS'); END;

CREATE TABLE IF NOT EXISTS native_jobs (
  job_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  state TEXT NOT NULL,
  job_version INTEGER NOT NULL,
  approval_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  job_json TEXT NOT NULL,
  UNIQUE(project_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_native_jobs_state ON native_jobs(state);
CREATE INDEX IF NOT EXISTS idx_native_jobs_approval_id ON native_jobs(approval_id);

CREATE TABLE IF NOT EXISTS job_events (
  sequence INTEGER PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  job_id TEXT NOT NULL,
  job_version INTEGER NOT NULL,
  state TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  previous_digest TEXT NOT NULL,
  digest TEXT NOT NULL UNIQUE,
  event_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_job_events_job_id ON job_events(job_id, sequence);
CREATE TRIGGER IF NOT EXISTS immutable_job_events_update BEFORE UPDATE ON job_events BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_JOB_EVENTS'); END;
CREATE TRIGGER IF NOT EXISTS immutable_job_events_delete BEFORE DELETE ON job_events BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_JOB_EVENTS'); END;
`;

export const INSERT_NATIVE_JOB_SQL = `INSERT INTO native_jobs(
  job_id, project_id, idempotency_key, request_digest, state,
  job_version, approval_id, created_at, updated_at, job_json
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export const INSERT_JOB_EVENT_SQL = `INSERT INTO job_events(
  sequence, event_id, event_type, job_id, job_version,
  state, occurred_at, previous_digest, digest, event_json
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export const INSERT_APPROVAL_CLAIM_SQL = `INSERT INTO approval_claims(
  claim_id, approval_id, actor_id, project_id, idempotency_key, request_digest,
  mode, native_authority_version, binding_digest, operation_digest, resolved_target_digest,
  source_artifact_id, expires_at, state, sequence, last_digest, updated_at, job_id, reason, approval_store_path
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export const INSERT_CLAIM_EVENT_SQL = `INSERT INTO claim_events(
  sequence, event_id, claim_id, approval_id, state,
  occurred_at, previous_digest, digest, event_json
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function sha256Utf8Nfc(value: unknown): string {
  const canonical = canonicalizeUtf8NfcJson(value, { isProxy: nodeTypes.isProxy, allowNegativeZero: false });
  return createHash('sha256').update(Buffer.from(canonical, 'utf8')).digest('hex');
}

function isForeignOwner(stat: { readonly uid: number }): boolean {
  return typeof process.getuid === 'function' && stat.uid !== process.getuid();
}

function assertPrivateDirectorySync(target: { readonly dirPath: string }): void {
  const { dirPath } = target;
  const stat = lstatSync(dirPath);
  if (!stat.isDirectory()) throw new Error(`SQLITE_LEDGER_UNSAFE_DIRECTORY: ${dirPath}`);
  if (stat.isSymbolicLink()) throw new Error(`SQLITE_LEDGER_UNSAFE_DIRECTORY: ${dirPath}`);
  if ((stat.mode & 0o077) !== 0) throw new Error(`SQLITE_LEDGER_UNSAFE_DIRECTORY: ${dirPath}`);
  if (isForeignOwner(stat)) throw new Error(`SQLITE_LEDGER_UNSAFE_DIRECTORY: ${dirPath}`);
  if (realpathSync(dirPath) !== dirPath) throw new Error(`SQLITE_LEDGER_UNSAFE_DIRECTORY: ${dirPath}`);
}

function assertPrivateDatabaseFileSync(target: { readonly filePath: string }): void {
  const { filePath } = target;
  const stat = lstatSync(filePath);
  if (!stat.isFile()) throw new Error(`SQLITE_LEDGER_UNSAFE_DATABASE: ${filePath}`);
  if (stat.isSymbolicLink()) throw new Error(`SQLITE_LEDGER_UNSAFE_DATABASE: ${filePath}`);
  if (stat.nlink !== 1) throw new Error(`SQLITE_LEDGER_UNSAFE_DATABASE: ${filePath}`);
  if ((stat.mode & 0o077) !== 0) throw new Error(`SQLITE_LEDGER_UNSAFE_DATABASE: ${filePath}`);
  if (isForeignOwner(stat)) throw new Error(`SQLITE_LEDGER_UNSAFE_DATABASE: ${filePath}`);
}

export function resolveCanonicalLedgerPath(target: { readonly dbPath: string }): string {
  if (!path.isAbsolute(target.dbPath)) {
    throw new Error('SQLITE_LEDGER_PATH_MUST_BE_ABSOLUTE');
  }
  const resolvedPath = path.resolve(target.dbPath);
  if (resolvedPath !== target.dbPath) {
    throw new Error('SQLITE_LEDGER_PATH_MUST_BE_CANONICAL');
  }
  return resolvedPath;
}

export function ensureLedgerStorageReady(target: LedgerStorageTarget): boolean {
  const dirPath = path.dirname(target.dbPath);
  if (!existsSync(dirPath)) {
    assertWriterFenceToken(target.fenceToken);
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  assertPrivateDirectorySync({ dirPath });

  let created = false;
  if (!existsSync(target.dbPath)) {
    assertWriterFenceToken(target.fenceToken);
    const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
    const fd = openSync(target.dbPath, flags, 0o600);
    closeSync(fd);
    chmodSync(target.dbPath, 0o600);
    created = true;
  }
  assertPrivateDatabaseFileSync({ filePath: target.dbPath });
  return created;
}

export function rowToApproval(row: LedgerRow): ApprovalRecord {
  const scope = JSON.parse(String(row.scope_json)) as ApprovalScope;
  return {
    approvalId: String(row.approval_id),
    actorId: String(row.actor_id),
    scope: { ...scope, capabilities: [...scope.capabilities] },
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
    revokedAt: row.revoked_at === null ? null : String(row.revoked_at),
    consumedAt: row.consumed_at === null ? null : String(row.consumed_at),
  };
}

export function rowToClaim(row: LedgerRow): ApprovalClaimRecord {
  return {
    claimId: String(row.claim_id),
    approvalId: String(row.approval_id),
    actorId: String(row.actor_id),
    projectId: String(row.project_id),
    idempotencyKey: String(row.idempotency_key),
    requestDigest: String(row.request_digest),
    ...(row.mode !== null ? { mode: String(row.mode) as 'mutate' | 'inspect' | 'compose-idml' } : {}),
    ...(row.native_authority_version !== null ? { nativeAuthorityVersion: Number(row.native_authority_version) as 1 | 2 } : {}),
    bindingDigest: String(row.binding_digest),
    operationDigest: String(row.operation_digest),
    resolvedTargetDigest: String(row.resolved_target_digest),
    sourceArtifactId: String(row.source_artifact_id),
    expiresAt: String(row.expires_at),
    state: String(row.state) as ApprovalClaimState,
    sequence: Number(row.sequence),
    lastDigest: String(row.last_digest),
    updatedAt: String(row.updated_at),
    ...(row.job_id !== null ? { jobId: String(row.job_id) } : {}),
    ...(row.reason !== null ? { reason: String(row.reason) } : {}),
    ...(row.approval_store_path !== null ? { approvalStorePath: String(row.approval_store_path) } : {}),
  };
}

export function buildClaimEvent(ctx: ClaimEventBuildContext): ApprovalClaimEvent {
  const { input, occurredAt, head } = ctx;
  const base = {
    schemaVersion: 1 as const,
    sequence: head.sequence + 1,
    eventId: randomUUID(),
    claimId: input.claimId,
    approvalId: input.approvalId,
    actorId: input.actorId,
    projectId: input.projectId,
    idempotencyKey: input.idempotencyKey,
    requestDigest: input.requestDigest,
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
    ...(input.nativeAuthorityVersion !== undefined ? { nativeAuthorityVersion: input.nativeAuthorityVersion } : {}),
    bindingDigest: input.bindingDigest,
    operationDigest: input.operationDigest,
    resolvedTargetDigest: input.resolvedTargetDigest,
    sourceArtifactId: input.sourceArtifactId,
    expiresAt: input.expiresAt,
    state: input.state,
    occurredAt,
    previousDigest: head.lastDigest,
    ...(input.jobId !== undefined ? { jobId: input.jobId } : {}),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    ...(input.approvalStorePath !== undefined ? { approvalStorePath: input.approvalStorePath } : {}),
  };
  return LegacyClaimEventSchema.parse({ ...base, digest: sha256Utf8Nfc(base) });
}

function assertEventColumnsMatch(ctx: EventColumnCheckContext): void {
  const { label, parsed, row, seq, prev } = ctx;
  if (parsed.sequence !== seq) {
    throw new Error(`${label}_EVENT_CHAIN_COLUMN_MISMATCH at sequence ${seq}`);
  }
  if (parsed.previousDigest !== prev) {
    throw new Error(`${label}_EVENT_CHAIN_COLUMN_MISMATCH at sequence ${seq}`);
  }
  if (parsed.digest !== String(row.digest)) {
    throw new Error(`${label}_EVENT_CHAIN_COLUMN_MISMATCH at sequence ${seq}`);
  }
}

export function verifySingleEventRow<T extends { sequence: number; previousDigest: string; digest: string }>(
  ctx: EventRowCheckContext<T>,
): string {
  const { row, expectedSeq, expectedPrev, spec } = ctx;
  const seq = Number(row.sequence);
  if (seq !== expectedSeq) {
    throw new Error(`${spec.label}_EVENT_CHAIN_SEQUENCE_GAP: expected ${expectedSeq}, got ${seq}`);
  }
  const prev = String(row.previous_digest);
  if (prev !== expectedPrev) {
    throw new Error(`${spec.label}_EVENT_CHAIN_PREDECESSOR_MISMATCH at sequence ${seq}`);
  }
  let parsed: T;
  try {
    parsed = spec.parseEvent(JSON.parse(String(row.event_json)));
  } catch {
    throw new Error(`${spec.label}_EVENT_CHAIN_SCHEMA_INVALID at sequence ${seq}`);
  }
  assertEventColumnsMatch({ label: spec.label, parsed, row, seq, prev });
  const { digest, ...body } = parsed;
  if (spec.hashBody(body) !== digest) {
    throw new Error(`${spec.label}_EVENT_CHAIN_DIGEST_MISMATCH at sequence ${seq}`);
  }
  return digest;
}

export const JOB_EVENT_CHAIN_SPEC: EventChainSpec<DiskJobEvent> = {
  label: 'JOB',
  selectSql: 'SELECT sequence, event_id, event_type, job_id, job_version, state, occurred_at, previous_digest, digest, event_json FROM job_events ORDER BY sequence ASC',
  parseEvent: (raw) => DiskJobEventSchema.parse(raw),
  hashBody: (body) => sha256Hex(canonicalJson(body)),
};

export const CLAIM_EVENT_CHAIN_SPEC: EventChainSpec<ApprovalClaimEvent> = {
  label: 'CLAIM',
  selectSql: 'SELECT sequence, event_id, claim_id, approval_id, state, occurred_at, previous_digest, digest, event_json FROM claim_events ORDER BY sequence ASC',
  parseEvent: (raw) => LegacyClaimEventSchema.parse(raw),
  hashBody: (body) => sha256Utf8Nfc(body),
};
