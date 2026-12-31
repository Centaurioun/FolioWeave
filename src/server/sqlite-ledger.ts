import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { types as nodeTypes } from 'node:util';
import { z } from 'zod';
import {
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

import { LegacyClaimEventSchema } from './sqlite-ledger-import.ts';
export {
  importLegacyLedgersIntoSqlite,
  type LegacyImportOptions,
  type LegacyImportResult,
} from './sqlite-ledger-import.ts';

export const LEDGER_FILENAME = 'ledger-v1.sqlite';
export const ZERO_DIGEST = '0'.repeat(64);

export const DiskJobEventSchema = NativeJobEventSchema.extend({ job: NativeJobRecordSchema }).strict();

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

  importLegacyRecordsInTx(records: {
    approvals: readonly ApprovalRecord[];
    jobs: readonly NativeJobRecord[];
    jobEvents: readonly DiskJobEvent[];
    claims: readonly ApprovalClaimRecord[];
    claimEvents: readonly ApprovalClaimEvent[];
  }): void {
    this.transaction(() => {
      for (const approval of records.approvals) {
        this.insertApproval(approval);
      }
      const insertJob = this.stmt(
        `INSERT INTO native_jobs(job_id, project_id, idempotency_key, request_digest, state, job_version, approval_id, created_at, updated_at, job_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const job of records.jobs) {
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
      const insertJobEvent = this.stmt(
        `INSERT INTO job_events(sequence, event_id, event_type, job_id, job_version, state, occurred_at, previous_digest, digest, event_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const event of records.jobEvents) {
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
      const insertClaim = this.stmt(
        `INSERT INTO approval_claims(
           claim_id, approval_id, actor_id, project_id, idempotency_key, request_digest,
           mode, native_authority_version, binding_digest, operation_digest, resolved_target_digest,
           source_artifact_id, expires_at, state, sequence, last_digest, updated_at, job_id, reason, approval_store_path
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const claim of records.claims) {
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
      const insertClaimEvent = this.stmt(
        `INSERT INTO claim_events(sequence, event_id, claim_id, approval_id, state, occurred_at, previous_digest, digest, event_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const event of records.claimEvents) {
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
      this.setMeta(
        'legacy_import_completed',
        JSON.stringify({
          approvals: records.approvals.length,
          jobs: records.jobs.length,
          jobEvents: records.jobEvents.length,
          claims: records.claims.length,
          claimEvents: records.claimEvents.length,
        }),
      );
    });
  }
}
