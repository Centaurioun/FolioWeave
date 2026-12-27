import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { types as nodeTypes } from 'node:util';
import { z } from 'zod';
import {
  ApprovalClaimStateSchema,
  assertNoDuplicateRawJsonKeys,
  canonicalizeUtf8NfcJson,
  isAllowedApprovalClaimTransition,
  isAllowedNativeJobTransition,
  NativeJobEventSchema,
  NativeJobRecordSchema,
  type ApprovalClaimState,
  type NativeJobRecord,
} from '../../packages/contracts/src/index.ts';
import type { ApprovalRecord, ApprovalScope } from './approval-store.ts';
import type { ApprovalClaimEvent, ApprovalClaimRecord } from './approval-claim-journal.ts';
import { assertWriterFenceToken, type WriterFenceToken } from './writer-authority.ts';

export const LEDGER_FILENAME = 'ledger-v1.sqlite';
const ZERO_DIGEST = '0'.repeat(64);
const SHA256_HEX = /^[a-f0-9]{64}$/;

const DiskJobEventSchema = NativeJobEventSchema.extend({ job: NativeJobRecordSchema }).strict();
const LegacyJobSnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  sequence: z.number().int().nonnegative(),
  lastDigest: z.string().regex(SHA256_HEX),
  jobs: z.array(NativeJobRecordSchema),
}).strict();

const LegacyClaimEventSchema = z.object({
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

export type DiskJobEvent = z.infer<typeof DiskJobEventSchema>;

type Row = Record<string, string | number | null>;

const UNIFIED_LEDGER_SCHEMA = `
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

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sha256Utf8Nfc(value: unknown): string {
  const canonical = canonicalizeUtf8NfcJson(value, { isProxy: nodeTypes.isProxy, allowNegativeZero: false });
  return createHash('sha256').update(Buffer.from(canonical, 'utf8')).digest('hex');
}

function assertPrivateDirectorySync(dirPath: string): void {
  const stat = lstatSync(dirPath);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o077) !== 0 ||
    (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
    realpathSync(dirPath) !== dirPath
  ) {
    throw new Error(`SQLITE_LEDGER_UNSAFE_DIRECTORY: ${dirPath}`);
  }
}

function assertPrivateDatabaseFileSync(filePath: string): void {
  const stat = lstatSync(filePath);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    (stat.mode & 0o077) !== 0 ||
    (typeof process.getuid === 'function' && stat.uid !== process.getuid())
  ) {
    throw new Error(`SQLITE_LEDGER_UNSAFE_DATABASE: ${filePath}`);
  }
}

function rowToApproval(row: Row): ApprovalRecord {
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

function rowToClaim(row: Row): ApprovalClaimRecord {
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

export interface ChainAuditSummary {
  ok: true;
  count: number;
  lastSequence: number;
  lastDigest: string;
}

export interface LedgerIntegritySummary {
  sqliteIntegrityOk: boolean;
  jobEvents: ChainAuditSummary;
  claimEvents: ChainAuditSummary;
}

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

export interface UnifiedSqliteLedgerOptions {
  fenceToken?: WriterFenceToken;
}

/**
 * Unified transactional SQLite WAL ledger consolidating approvals, approval claims,
 * claim hash-chain events, native jobs, and job hash-chain events under `0600`
 * permissions with cached prepared statements.
 */
export class UnifiedSqliteLedger {
  private readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly fenceToken?: WriterFenceToken;
  private readonly stmtCache = new Map<string, StatementSync>();
  private closed = false;
  private poisoned = false;
  private txDepth = 0;

  constructor(dbPath: string, options: UnifiedSqliteLedgerOptions = {}) {
    if (!path.isAbsolute(dbPath)) {
      throw new Error('SQLITE_LEDGER_PATH_MUST_BE_ABSOLUTE');
    }
    const resolvedPath = path.resolve(dbPath);
    if (resolvedPath !== dbPath) {
      throw new Error('SQLITE_LEDGER_PATH_MUST_BE_CANONICAL');
    }
    this.dbPath = resolvedPath;
    this.fenceToken = options.fenceToken;

    const dir = path.dirname(resolvedPath);
    if (!existsSync(dir)) {
      assertWriterFenceToken(this.fenceToken);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    assertPrivateDirectorySync(dir);

    let created = false;
    if (!existsSync(resolvedPath)) {
      assertWriterFenceToken(this.fenceToken);
      const fd = openSync(resolvedPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
      closeSync(fd);
      chmodSync(resolvedPath, 0o600);
      created = true;
    }
    assertPrivateDatabaseFileSync(resolvedPath);

    this.db = new DatabaseSync(resolvedPath);
    try {
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
      const modeRow = this.get('PRAGMA journal_mode=WAL');
      if (!modeRow || String(modeRow.journal_mode).toLowerCase() !== 'wal') {
        throw new Error('SQLITE_LEDGER_WAL_MODE_REQUIRED');
      }
      const syncRow = this.get('PRAGMA synchronous');
      if (!syncRow || Number(syncRow.synchronous) !== 2) {
        throw new Error('SQLITE_LEDGER_FULL_SYNC_REQUIRED');
      }
      if (created || !this.hasMetaKey('schema_version')) {
        this.transaction(() => {
          this.db.exec(UNIFIED_LEDGER_SCHEMA);
          this.run("INSERT OR IGNORE INTO ledger_meta(key, value) VALUES ('schema_version', '1')");
        });
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  getPath(): string {
    return this.dbPath;
  }

  isClosed(): boolean {
    return this.closed;
  }

  isPoisoned(): boolean {
    return this.poisoned;
  }

  getCachedStatementCount(): number {
    return this.stmtCache.size;
  }

  private assertOpen(): void {
    if (this.closed || this.poisoned) {
      throw new Error('SQLITE_LEDGER_CLOSED_OR_UNCERTAIN');
    }
  }

  private stmt(sql: string): StatementSync {
    this.assertOpen();
    let cached = this.stmtCache.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      this.stmtCache.set(sql, cached);
    }
    return cached;
  }

  private get(sql: string, ...args: SQLInputValue[]): Row | undefined {
    return this.stmt(sql).get(...args) as Row | undefined;
  }

  private all(sql: string, ...args: SQLInputValue[]): Row[] {
    return this.stmt(sql).all(...args) as Row[];
  }

  private run(sql: string, ...args: SQLInputValue[]): { changes: number | bigint; lastInsertRowid: number | bigint } {
    return this.stmt(sql).run(...args);
  }

  private hasMetaKey(key: string): boolean {
    const existsRow = this.get("SELECT name FROM sqlite_master WHERE type='table' AND name='ledger_meta'");
    if (!existsRow) return false;
    return Boolean(this.get('SELECT key FROM ledger_meta WHERE key = ?', key));
  }

  getMeta(key: string): string | null {
    const row = this.get('SELECT value FROM ledger_meta WHERE key = ?', key);
    return row ? String(row.value) : null;
  }

  setMeta(key: string, value: string): void {
    this.run('INSERT OR REPLACE INTO ledger_meta(key, value) VALUES (?, ?)', key, value);
  }

  /** Executes a write transaction (`BEGIN IMMEDIATE`). Supports re-entrant nesting via savepoints. */
  transaction<T>(fn: () => T): T {
    this.assertOpen();
    assertWriterFenceToken(this.fenceToken);
    if (this.txDepth > 0) {
      const savepoint = `sp_${this.txDepth}_${randomUUID().replace(/-/g, '')}`;
      this.db.exec(`SAVEPOINT ${savepoint}`);
      this.txDepth += 1;
      try {
        const result = fn();
        assertWriterFenceToken(this.fenceToken);
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        return result;
      } catch (error) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        } catch {
          this.poisoned = true;
        }
        throw error;
      } finally {
        this.txDepth -= 1;
      }
    }

    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    let result: T;
    try {
      result = fn();
      assertWriterFenceToken(this.fenceToken);
    } catch (error) {
      this.txDepth = 0;
      try {
        this.db.exec('ROLLBACK');
      } catch {
        this.poisoned = true;
      }
      throw error;
    }
    try {
      this.db.exec('COMMIT');
      this.txDepth = 0;
    } catch (error) {
      this.txDepth = 0;
      this.poisoned = true;
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error after failed commit
      }
      throw error;
    }
    return result;
  }

  /** Executes a read-only snapshot query without acquiring a write lock. */
  readTransaction<T>(fn: () => T): T {
    this.assertOpen();
    if (this.txDepth > 0) {
      return fn();
    }
    this.db.exec('BEGIN DEFERRED');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        this.poisoned = true;
      }
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Approvals
  // ---------------------------------------------------------------------------

  listApprovals(): ApprovalRecord[] {
    return this.all('SELECT * FROM approvals ORDER BY rowid ASC').map(rowToApproval);
  }

  getApproval(approvalId: string): ApprovalRecord | null {
    const row = this.get('SELECT * FROM approvals WHERE approval_id = ?', approvalId);
    return row ? rowToApproval(row) : null;
  }

  insertApproval(record: ApprovalRecord): void {
    this.run(
      `INSERT INTO approvals(approval_id, actor_id, project_id, document_id, scope_json, created_at, expires_at, revoked_at, consumed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.approvalId,
      record.actorId,
      record.scope.projectId,
      record.scope.documentId,
      JSON.stringify(record.scope),
      record.createdAt,
      record.expiresAt,
      record.revokedAt,
      record.consumedAt,
    );
  }

  markApprovalRevoked(approvalId: string, revokedAt: string): boolean {
    const result = this.run(
      'UPDATE approvals SET revoked_at = ? WHERE approval_id = ? AND revoked_at IS NULL AND consumed_at IS NULL',
      revokedAt,
      approvalId,
    );
    return Number(result.changes) === 1;
  }

  markApprovalConsumed(approvalId: string, consumedAt: string): boolean {
    const result = this.run(
      'UPDATE approvals SET consumed_at = ? WHERE approval_id = ? AND consumed_at IS NULL AND revoked_at IS NULL',
      consumedAt,
      approvalId,
    );
    return Number(result.changes) === 1;
  }

  /** Removes all approval rows in backup/restore payloads to enforce `excluded-reauthorize`. */
  clearApprovalsForBackup(): void {
    this.transaction(() => {
      this.run('DELETE FROM approvals');
    });
  }

  // ---------------------------------------------------------------------------
  // Native Jobs & Hash-Chained Job Events
  // ---------------------------------------------------------------------------

  getJob(jobId: string): NativeJobRecord | null {
    const row = this.get('SELECT job_json FROM native_jobs WHERE job_id = ?', jobId);
    return row ? (JSON.parse(String(row.job_json)) as NativeJobRecord) : null;
  }

  findJobByIdempotency(projectId: string, idempotencyKey: string): NativeJobRecord | null {
    const row = this.get(
      'SELECT job_json FROM native_jobs WHERE project_id = ? AND idempotency_key = ?',
      projectId,
      idempotencyKey,
    );
    return row ? (JSON.parse(String(row.job_json)) as NativeJobRecord) : null;
  }

  listJobs(): NativeJobRecord[] {
    return this.all('SELECT job_json FROM native_jobs ORDER BY rowid ASC').map(
      (row) => JSON.parse(String(row.job_json)) as NativeJobRecord,
    );
  }

  getJobEventHead(): { sequence: number; lastDigest: string } {
    const row = this.get('SELECT sequence, digest FROM job_events ORDER BY sequence DESC LIMIT 1');
    if (!row) return { sequence: 0, lastDigest: ZERO_DIGEST };
    return { sequence: Number(row.sequence), lastDigest: String(row.digest) };
  }

  appendJobEventInTx(eventType: DiskJobEvent['eventType'], job: NativeJobRecord): DiskJobEvent {
    const head = this.getJobEventHead();
    const sequence = head.sequence + 1;
    const base = {
      schemaVersion: 1 as const,
      sequence,
      eventId: randomUUID(),
      eventType,
      jobId: job.jobId,
      jobVersion: job.jobVersion,
      state: job.state,
      occurredAt: job.updatedAt,
      previousDigest: head.lastDigest,
      job,
    };
    const event = DiskJobEventSchema.parse({ ...base, digest: sha256Hex(canonicalJson(base)) });
    const jobJson = JSON.stringify(job);
    const eventJson = JSON.stringify(event);

    if (eventType === 'job-created') {
      this.run(
        `INSERT INTO native_jobs(job_id, project_id, idempotency_key, request_digest, state, job_version, approval_id, created_at, updated_at, job_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        job.jobId,
        job.projectId,
        job.idempotencyKey,
        job.requestDigest,
        job.state,
        job.jobVersion,
        job.approvalId ?? null,
        job.createdAt,
        job.updatedAt,
        jobJson,
      );
    } else {
      const updated = this.run(
        `UPDATE native_jobs
         SET state = ?, job_version = ?, updated_at = ?, job_json = ?
         WHERE job_id = ? AND job_version = ?`,
        job.state,
        job.jobVersion,
        job.updatedAt,
        jobJson,
        job.jobId,
        job.jobVersion - 1,
      );
      if (Number(updated.changes) !== 1) {
        throw new Error('NATIVE_JOB_CONCURRENT_VERSION_CONFLICT');
      }
    }

    this.run(
      `INSERT INTO job_events(sequence, event_id, event_type, job_id, job_version, state, occurred_at, previous_digest, digest, event_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      event.sequence,
      event.eventId,
      event.eventType,
      event.jobId,
      event.jobVersion,
      event.state,
      event.occurredAt,
      event.previousDigest,
      event.digest,
      eventJson,
    );
    return event;
  }

  // ---------------------------------------------------------------------------
  // Approval Claims & Hash-Chained Claim Events
  // ---------------------------------------------------------------------------

  getClaim(claimId: string): ApprovalClaimRecord | null {
    const row = this.get('SELECT * FROM approval_claims WHERE claim_id = ?', claimId);
    return row ? rowToClaim(row) : null;
  }

  findClaimByIdempotency(projectId: string, idempotencyKey: string): ApprovalClaimRecord | null {
    const row = this.get(
      'SELECT * FROM approval_claims WHERE project_id = ? AND idempotency_key = ?',
      projectId,
      idempotencyKey,
    );
    return row ? rowToClaim(row) : null;
  }

  findConsumedClaimByApproval(approvalId: string): ApprovalClaimRecord | null {
    const row = this.get(
      `SELECT * FROM approval_claims
       WHERE approval_id = ?
         AND state IN ('approval_consumed', 'job_admitted', 'dispatched', 'unknown_outcome', 'reconciliation_required', 'reconciled_completed', 'reconciled_aborted')
       LIMIT 1`,
      approvalId,
    );
    return row ? rowToClaim(row) : null;
  }

  listClaims(): ApprovalClaimRecord[] {
    return this.all('SELECT * FROM approval_claims ORDER BY rowid ASC').map(rowToClaim);
  }

  getClaimHistory(claimId: string): ApprovalClaimEvent[] {
    return this.all(
      'SELECT event_json FROM claim_events WHERE claim_id = ? ORDER BY sequence ASC',
      claimId,
    ).map((row) => JSON.parse(String(row.event_json)) as ApprovalClaimEvent);
  }

  getClaimEventHead(): { sequence: number; lastDigest: string } {
    const row = this.get('SELECT sequence, digest FROM claim_events ORDER BY sequence DESC LIMIT 1');
    if (!row) return { sequence: 0, lastDigest: ZERO_DIGEST };
    return { sequence: Number(row.sequence), lastDigest: String(row.digest) };
  }

  appendClaimEventInTx(
    input: Omit<ApprovalClaimEvent, 'schemaVersion' | 'sequence' | 'eventId' | 'occurredAt' | 'previousDigest' | 'digest'>,
    occurredAt: string,
  ): ApprovalClaimRecord {
    const head = this.getClaimEventHead();
    const sequence = head.sequence + 1;
    const base = {
      schemaVersion: 1 as const,
      sequence,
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
    const digest = sha256Utf8Nfc(base);
    const event = LegacyClaimEventSchema.parse({ ...base, digest });
    const prior = this.getClaim(event.claimId);

    if (!prior) {
      if (event.state !== 'claim_pending') {
        throw new Error('CLAIM_LEDGER_INVALID_INITIAL_STATE');
      }
      this.run(
        `INSERT INTO approval_claims(
           claim_id, approval_id, actor_id, project_id, idempotency_key, request_digest,
           mode, native_authority_version, binding_digest, operation_digest, resolved_target_digest,
           source_artifact_id, expires_at, state, sequence, last_digest, updated_at, job_id, reason, approval_store_path
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        event.claimId,
        event.approvalId,
        event.actorId,
        event.projectId,
        event.idempotencyKey,
        event.requestDigest,
        event.mode ?? null,
        event.nativeAuthorityVersion ?? null,
        event.bindingDigest,
        event.operationDigest,
        event.resolvedTargetDigest,
        event.sourceArtifactId,
        event.expiresAt,
        event.state,
        event.sequence,
        event.digest,
        event.occurredAt,
        event.jobId ?? null,
        event.reason ?? null,
        event.approvalStorePath ?? null,
      );
    } else {
      if (!isAllowedApprovalClaimTransition(prior.state, event.state)) {
        throw new Error(`CLAIM_LEDGER_ILLEGAL_TRANSITION: ${prior.state} -> ${event.state}`);
      }
      const nextJobId = event.jobId ?? prior.jobId ?? null;
      const nextReason = event.reason ?? prior.reason ?? null;
      const nextApprovalStorePath = event.approvalStorePath ?? prior.approvalStorePath ?? null;
      this.run(
        `UPDATE approval_claims
         SET state = ?, sequence = ?, last_digest = ?, updated_at = ?, job_id = ?, reason = ?, approval_store_path = ?
         WHERE claim_id = ?`,
        event.state,
        event.sequence,
        event.digest,
        event.occurredAt,
        nextJobId,
        nextReason,
        nextApprovalStorePath,
        event.claimId,
      );
    }

    this.run(
      `INSERT INTO claim_events(sequence, event_id, claim_id, approval_id, state, occurred_at, previous_digest, digest, event_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      event.sequence,
      event.eventId,
      event.claimId,
      event.approvalId,
      event.state,
      event.occurredAt,
      event.previousDigest,
      event.digest,
      JSON.stringify(event),
    );

    return this.getClaim(event.claimId)!;
  }

  // ---------------------------------------------------------------------------
  // Audit & Integrity Verification
  // ---------------------------------------------------------------------------

  verifyJobEventChain(): ChainAuditSummary {
    return this.readTransaction(() => {
      const rows = this.all('SELECT sequence, event_id, event_type, job_id, job_version, state, occurred_at, previous_digest, digest, event_json FROM job_events ORDER BY sequence ASC');
      let expectedSeq = 0;
      let expectedPrev = ZERO_DIGEST;
      for (const row of rows) {
        expectedSeq += 1;
        const seq = Number(row.sequence);
        if (seq !== expectedSeq) {
          throw new Error(`JOB_EVENT_CHAIN_SEQUENCE_GAP: expected ${expectedSeq}, got ${seq}`);
        }
        const prev = String(row.previous_digest);
        if (prev !== expectedPrev) {
          throw new Error(`JOB_EVENT_CHAIN_PREDECESSOR_MISMATCH at sequence ${seq}`);
        }
        let parsed: DiskJobEvent;
        try {
          parsed = DiskJobEventSchema.parse(JSON.parse(String(row.event_json)));
        } catch {
          throw new Error(`JOB_EVENT_CHAIN_SCHEMA_INVALID at sequence ${seq}`);
        }
        const { digest, ...body } = parsed;
        if (parsed.sequence !== seq || parsed.previousDigest !== prev || parsed.digest !== String(row.digest)) {
          throw new Error(`JOB_EVENT_CHAIN_COLUMN_MISMATCH at sequence ${seq}`);
        }
        if (sha256Hex(canonicalJson(body)) !== digest) {
          throw new Error(`JOB_EVENT_CHAIN_DIGEST_MISMATCH at sequence ${seq}`);
        }
        expectedPrev = digest;
      }
      return { ok: true, count: rows.length, lastSequence: expectedSeq, lastDigest: expectedPrev };
    });
  }

  verifyClaimEventChain(): ChainAuditSummary {
    return this.readTransaction(() => {
      const rows = this.all('SELECT sequence, event_id, claim_id, approval_id, state, occurred_at, previous_digest, digest, event_json FROM claim_events ORDER BY sequence ASC');
      let expectedSeq = 0;
      let expectedPrev = ZERO_DIGEST;
      for (const row of rows) {
        expectedSeq += 1;
        const seq = Number(row.sequence);
        if (seq !== expectedSeq) {
          throw new Error(`CLAIM_EVENT_CHAIN_SEQUENCE_GAP: expected ${expectedSeq}, got ${seq}`);
        }
        const prev = String(row.previous_digest);
        if (prev !== expectedPrev) {
          throw new Error(`CLAIM_EVENT_CHAIN_PREDECESSOR_MISMATCH at sequence ${seq}`);
        }
        let parsed: ApprovalClaimEvent;
        try {
          parsed = LegacyClaimEventSchema.parse(JSON.parse(String(row.event_json)));
        } catch {
          throw new Error(`CLAIM_EVENT_CHAIN_SCHEMA_INVALID at sequence ${seq}`);
        }
        const { digest, ...body } = parsed;
        if (parsed.sequence !== seq || parsed.previousDigest !== prev || parsed.digest !== String(row.digest)) {
          throw new Error(`CLAIM_EVENT_CHAIN_COLUMN_MISMATCH at sequence ${seq}`);
        }
        if (sha256Utf8Nfc(body) !== digest) {
          throw new Error(`CLAIM_EVENT_CHAIN_DIGEST_MISMATCH at sequence ${seq}`);
        }
        expectedPrev = digest;
      }
      return { ok: true, count: rows.length, lastSequence: expectedSeq, lastDigest: expectedPrev };
    });
  }

  verifyIntegrity(): LedgerIntegritySummary {
    const check = this.get('PRAGMA integrity_check');
    const sqliteIntegrityOk = Boolean(check && String(check.integrity_check) === 'ok');
    if (!sqliteIntegrityOk) {
      throw new Error(`SQLITE_LEDGER_INTEGRITY_CHECK_FAILED: ${String(check?.integrity_check ?? 'unknown')}`);
    }
    const jobEvents = this.verifyJobEventChain();
    const claimEvents = this.verifyClaimEventChain();
    return { sqliteIntegrityOk, jobEvents, claimEvents };
  }

  /** Checkpoints WAL into the main database file and closes cleanly for cold backup/restore. */
  checkpointAndClose(): void {
    if (this.closed) return;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      this.db.exec('PRAGMA journal_mode=DELETE;');
    } finally {
      this.close();
    }
    chmodSync(this.dbPath, 0o600);
  }

  close(): void {
    if (!this.closed) {
      this.stmtCache.clear();
      this.db.close();
      this.closed = true;
    }
  }
}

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

/**
 * Deterministic one-time importer from legacy `jobs.journal`, `approval-claims.journal`,
 * and `approval-records-v1.json` into a `UnifiedSqliteLedger`.
 * Verifies every schema and SHA-256 hash chain before committing atomically to SQLite.
 */
export async function importLegacyLedgersIntoSqlite(options: LegacyImportOptions): Promise<LegacyImportResult> {
  const { ledger, jobsRoot, claimsRoot, approvalStorePath } = options;

  if (ledger.getMeta('legacy_import_completed')) {
    return {
      imported: false,
      approvalsImported: 0,
      jobEventsImported: 0,
      jobsImported: 0,
      claimEventsImported: 0,
      claimsImported: 0,
    };
  }

  // If the SQLite ledger already contains live data, do not overwrite it.
  const existingCounts = ledger.readTransaction(() => ({
    approvals: ledger.listApprovals().length,
    jobs: ledger.listJobs().length,
    claims: ledger.listClaims().length,
  }));
  if (existingCounts.approvals > 0 || existingCounts.jobs > 0 || existingCounts.claims > 0) {
    ledger.transaction(() => {
      ledger.setMeta('legacy_import_completed', JSON.stringify({ skipped: 'non-empty-ledger' }));
    });
    return {
      imported: false,
      approvalsImported: 0,
      jobEventsImported: 0,
      jobsImported: 0,
      claimEventsImported: 0,
      claimsImported: 0,
    };
  }

  // 1. Parse and validate legacy approvals JSON
  const approvals: ApprovalRecord[] = [];
  if (approvalStorePath) {
    const bytes = await readPrivateLegacyFileOptional(approvalStorePath);
    if (bytes) {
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
    }
  }

  // 2. Parse and hash-chain verify legacy jobs.journal (+ optional jobs.snapshot check)
  const jobEvents: DiskJobEvent[] = [];
  const jobsMap = new Map<string, NativeJobRecord>();
  if (jobsRoot) {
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
    } else {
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
    }
  }

  // 3. Parse and hash-chain verify legacy approval-claims.journal
  const claimEvents: ApprovalClaimEvent[] = [];
  const claimsMap = new Map<string, ApprovalClaimRecord>();
  if (claimsRoot) {
    const journalBytes = await readPrivateLegacyFileOptional(path.join(claimsRoot, 'approval-claims.journal'));
    if (journalBytes) {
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
    }
  }

  const hasAnyLegacy = approvals.length > 0 || jobEvents.length > 0 || claimEvents.length > 0;
  ledger.transaction(() => {
    for (const approval of approvals) {
      ledger.insertApproval(approval);
    }
    const insertJob = ledger['stmt'](
      `INSERT INTO native_jobs(job_id, project_id, idempotency_key, request_digest, state, job_version, approval_id, created_at, updated_at, job_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const job of jobsMap.values()) {
      insertJob.run(
        job.jobId,
        job.projectId,
        job.idempotencyKey,
        job.requestDigest,
        job.state,
        job.jobVersion,
        job.approvalId ?? null,
        job.createdAt,
        job.updatedAt,
        JSON.stringify(job),
      );
    }
    const insertJobEvent = ledger['stmt'](
      `INSERT INTO job_events(sequence, event_id, event_type, job_id, job_version, state, occurred_at, previous_digest, digest, event_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const event of jobEvents) {
      insertJobEvent.run(
        event.sequence,
        event.eventId,
        event.eventType,
        event.jobId,
        event.jobVersion,
        event.state,
        event.occurredAt,
        event.previousDigest,
        event.digest,
        JSON.stringify(event),
      );
    }
    const insertClaim = ledger['stmt'](
      `INSERT INTO approval_claims(
         claim_id, approval_id, actor_id, project_id, idempotency_key, request_digest,
         mode, native_authority_version, binding_digest, operation_digest, resolved_target_digest,
         source_artifact_id, expires_at, state, sequence, last_digest, updated_at, job_id, reason, approval_store_path
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const claim of claimsMap.values()) {
      insertClaim.run(
        claim.claimId,
        claim.approvalId,
        claim.actorId,
        claim.projectId,
        claim.idempotencyKey,
        claim.requestDigest,
        claim.mode ?? null,
        claim.nativeAuthorityVersion ?? null,
        claim.bindingDigest,
        claim.operationDigest,
        claim.resolvedTargetDigest,
        claim.sourceArtifactId,
        claim.expiresAt,
        claim.state,
        claim.sequence,
        claim.lastDigest,
        claim.updatedAt,
        claim.jobId ?? null,
        claim.reason ?? null,
        claim.approvalStorePath ?? null,
      );
    }
    const insertClaimEvent = ledger['stmt'](
      `INSERT INTO claim_events(sequence, event_id, claim_id, approval_id, state, occurred_at, previous_digest, digest, event_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const event of claimEvents) {
      insertClaimEvent.run(
        event.sequence,
        event.eventId,
        event.claimId,
        event.approvalId,
        event.state,
        event.occurredAt,
        event.previousDigest,
        event.digest,
        JSON.stringify(event),
      );
    }
    ledger.setMeta(
      'legacy_import_completed',
      JSON.stringify({
        approvals: approvals.length,
        jobs: jobsMap.size,
        jobEvents: jobEvents.length,
        claims: claimsMap.size,
        claimEvents: claimEvents.length,
      }),
    );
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
