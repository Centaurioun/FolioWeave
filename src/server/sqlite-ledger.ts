import { randomUUID } from 'node:crypto';
import { chmodSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import {
  isAllowedApprovalClaimTransition,
  type NativeJobRecord,
} from '../../packages/contracts/src/index.ts';
import type { ApprovalRecord } from './approval-store.ts';
import type { ApprovalClaimEvent, ApprovalClaimRecord } from './approval-claim-journal.ts';
import { assertWriterFenceToken, type WriterFenceToken } from './writer-authority.ts';
import {
  buildClaimEvent,
  canonicalJson,
  CLAIM_EVENT_CHAIN_SPEC,
  DiskJobEventSchema,
  ensureLedgerStorageReady,
  INSERT_APPROVAL_CLAIM_SQL,
  INSERT_CLAIM_EVENT_SQL,
  INSERT_JOB_EVENT_SQL,
  INSERT_NATIVE_JOB_SQL,
  JOB_EVENT_CHAIN_SPEC,
  resolveCanonicalLedgerPath,
  rowToApproval,
  rowToClaim,
  sha256Hex,
  UNIFIED_LEDGER_SCHEMA,
  verifySingleEventRow,
  ZERO_DIGEST,
  type ChainHead,
  type DiskJobEvent,
  type EventChainSpec,
  type LedgerRow,
} from './sqlite-ledger-helpers.ts';

export {
  canonicalJson,
  DiskJobEventSchema,
  LEDGER_FILENAME,
  sha256Hex,
  sha256Utf8Nfc,
  ZERO_DIGEST,
  type DiskJobEvent,
} from './sqlite-ledger-helpers.ts';

export {
  importLegacyLedgersIntoSqlite,
  type LegacyImportOptions,
  type LegacyImportResult,
} from './sqlite-ledger-import.ts';

interface SqlQuery {
  readonly sql: string;
  readonly params?: readonly SQLInputValue[];
}

interface ClaimUpdateContext {
  readonly prior: ApprovalClaimRecord;
  readonly event: ApprovalClaimEvent;
}

export interface LegacyRecordsBatch {
  readonly approvals: readonly ApprovalRecord[];
  readonly jobs: readonly NativeJobRecord[];
  readonly jobEvents: readonly DiskJobEvent[];
  readonly claims: readonly ApprovalClaimRecord[];
  readonly claimEvents: readonly ApprovalClaimEvent[];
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

export interface LedgerMetaEntry {
  readonly key: string;
  readonly value: string;
}

export interface ApprovalStateTimestamp {
  readonly approvalId: string;
  readonly at: string;
}

export interface IdempotencyLookup {
  readonly projectId: string;
  readonly idempotencyKey: string;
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
    this.dbPath = resolveCanonicalLedgerPath({ dbPath });
    this.fenceToken = options.fenceToken;
    const created = ensureLedgerStorageReady({ dbPath: this.dbPath, fenceToken: this.fenceToken });
    this.db = new DatabaseSync(this.dbPath);
    try {
      this.configureDatabasePragmas();
      this.ensureSchemaInitialized({ created });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private configureDatabasePragmas(): void {
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
    const modeRow = this.queryOne({ sql: 'PRAGMA journal_mode=WAL' });
    if (!modeRow || String(modeRow.journal_mode).toLowerCase() !== 'wal') {
      throw new Error('SQLITE_LEDGER_WAL_MODE_REQUIRED');
    }
    const syncRow = this.queryOne({ sql: 'PRAGMA synchronous' });
    if (!syncRow || Number(syncRow.synchronous) !== 2) {
      throw new Error('SQLITE_LEDGER_FULL_SYNC_REQUIRED');
    }
  }

  private ensureSchemaInitialized(state: { readonly created: boolean }): void {
    if (!state.created && this.hasMetaKey({ key: 'schema_version' })) {
      return;
    }
    this.transaction(() => {
      this.db.exec(UNIFIED_LEDGER_SCHEMA);
      this.executeQuery({ sql: "INSERT OR IGNORE INTO ledger_meta(key, value) VALUES ('schema_version', '1')" });
    });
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

  private prepareStatement(query: SqlQuery): StatementSync {
    this.assertOpen();
    let cached = this.stmtCache.get(query.sql);
    if (!cached) {
      cached = this.db.prepare(query.sql);
      this.stmtCache.set(query.sql, cached);
    }
    return cached;
  }

  private queryOne(query: SqlQuery): LedgerRow | undefined {
    const params = query.params ?? [];
    return this.prepareStatement(query).get(...params) as LedgerRow | undefined;
  }

  private queryAll(query: SqlQuery): LedgerRow[] {
    const params = query.params ?? [];
    return this.prepareStatement(query).all(...params) as LedgerRow[];
  }

  private executeQuery(query: SqlQuery): { changes: number | bigint; lastInsertRowid: number | bigint } {
    const params = query.params ?? [];
    return this.prepareStatement(query).run(...params);
  }

  private hasMetaKey(target: { readonly key: string }): boolean {
    const existsRow = this.queryOne({ sql: "SELECT name FROM sqlite_master WHERE type='table' AND name='ledger_meta'" });
    if (!existsRow) return false;
    return Boolean(this.queryOne({ sql: 'SELECT key FROM ledger_meta WHERE key = ?', params: [target.key] }));
  }

  getMeta(key: string): string | null {
    const row = this.queryOne({ sql: 'SELECT value FROM ledger_meta WHERE key = ?', params: [key] });
    return row ? String(row.value) : null;
  }

  setMeta(entry: LedgerMetaEntry): void {
    this.executeQuery({ sql: 'INSERT OR REPLACE INTO ledger_meta(key, value) VALUES (?, ?)', params: [entry.key, entry.value] });
  }

  private runSavepointTransaction<T>(fn: () => T): T {
    const savepoint = `sp_${this.txDepth}_${randomUUID().replace(/-/g, '')}`;
    this.db.exec(`SAVEPOINT ${savepoint}`);
    this.txDepth += 1;
    try {
      const result = fn();
      assertWriterFenceToken(this.fenceToken);
      this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      this.rollbackSavepoint({ savepoint });
      throw error;
    } finally {
      this.txDepth -= 1;
    }
  }

  private rollbackSavepoint(target: { readonly savepoint: string }): void {
    try {
      this.db.exec(`ROLLBACK TO SAVEPOINT ${target.savepoint}`);
      this.db.exec(`RELEASE SAVEPOINT ${target.savepoint}`);
    } catch {
      this.poisoned = true;
    }
  }

  private rollbackOuterTransaction(): void {
    try {
      this.db.exec('ROLLBACK');
    } catch {
      this.poisoned = true;
    }
  }

  private commitOuterTransaction(): void {
    try {
      this.db.exec('COMMIT');
      this.txDepth = 0;
    } catch (error) {
      this.txDepth = 0;
      this.poisoned = true;
      this.rollbackOuterTransaction();
      throw error;
    }
  }

  /** Executes a write transaction (`BEGIN IMMEDIATE`). Supports re-entrant nesting via savepoints. */
  transaction<T>(fn: () => T): T {
    this.assertOpen();
    assertWriterFenceToken(this.fenceToken);
    if (this.txDepth > 0) {
      return this.runSavepointTransaction(fn);
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    let result: T;
    try {
      result = fn();
      assertWriterFenceToken(this.fenceToken);
    } catch (error) {
      this.txDepth = 0;
      this.rollbackOuterTransaction();
      throw error;
    }
    this.commitOuterTransaction();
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
      this.rollbackOuterTransaction();
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Approvals
  // ---------------------------------------------------------------------------

  listApprovals(): ApprovalRecord[] {
    return this.queryAll({ sql: 'SELECT * FROM approvals ORDER BY rowid ASC' }).map(rowToApproval);
  }

  getApproval(approvalId: string): ApprovalRecord | null {
    const row = this.queryOne({ sql: 'SELECT * FROM approvals WHERE approval_id = ?', params: [approvalId] });
    return row ? rowToApproval(row) : null;
  }

  insertApproval(record: ApprovalRecord): void {
    this.executeQuery({
      sql: `INSERT INTO approvals(approval_id, actor_id, project_id, document_id, scope_json, created_at, expires_at, revoked_at, consumed_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        record.approvalId,
        record.actorId,
        record.scope.projectId,
        record.scope.documentId,
        JSON.stringify(record.scope),
        record.createdAt,
        record.expiresAt,
        record.revokedAt,
        record.consumedAt,
      ],
    });
  }

  markApprovalRevoked(target: ApprovalStateTimestamp): boolean {
    const result = this.executeQuery({
      sql: 'UPDATE approvals SET revoked_at = ? WHERE approval_id = ? AND revoked_at IS NULL AND consumed_at IS NULL',
      params: [target.at, target.approvalId],
    });
    return Number(result.changes) === 1;
  }

  markApprovalConsumed(target: ApprovalStateTimestamp): boolean {
    const result = this.executeQuery({
      sql: 'UPDATE approvals SET consumed_at = ? WHERE approval_id = ? AND consumed_at IS NULL AND revoked_at IS NULL',
      params: [target.at, target.approvalId],
    });
    return Number(result.changes) === 1;
  }

  /** Removes all approval rows in backup/restore payloads to enforce `excluded-reauthorize`. */
  clearApprovalsForBackup(): void {
    this.transaction(() => {
      this.executeQuery({ sql: 'DELETE FROM approvals' });
    });
  }

  // ---------------------------------------------------------------------------
  // Native Jobs & Hash-Chained Job Events
  // ---------------------------------------------------------------------------

  getJob(jobId: string): NativeJobRecord | null {
    const row = this.queryOne({ sql: 'SELECT job_json FROM native_jobs WHERE job_id = ?', params: [jobId] });
    return row ? (JSON.parse(String(row.job_json)) as NativeJobRecord) : null;
  }

  findJobByIdempotency(lookup: IdempotencyLookup): NativeJobRecord | null {
    const row = this.queryOne({
      sql: 'SELECT job_json FROM native_jobs WHERE project_id = ? AND idempotency_key = ?',
      params: [lookup.projectId, lookup.idempotencyKey],
    });
    return row ? (JSON.parse(String(row.job_json)) as NativeJobRecord) : null;
  }

  listJobs(): NativeJobRecord[] {
    return this.queryAll({ sql: 'SELECT job_json FROM native_jobs ORDER BY rowid ASC' }).map(
      (row) => JSON.parse(String(row.job_json)) as NativeJobRecord,
    );
  }

  getJobEventHead(): ChainHead {
    const row = this.queryOne({ sql: 'SELECT sequence, digest FROM job_events ORDER BY sequence DESC LIMIT 1' });
    if (!row) return { sequence: 0, lastDigest: ZERO_DIGEST };
    return { sequence: Number(row.sequence), lastDigest: String(row.digest) };
  }

  private insertJobRow(job: NativeJobRecord): void {
    this.executeQuery({
      sql: INSERT_NATIVE_JOB_SQL,
      params: [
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
      ],
    });
  }

  private updateJobRow(job: NativeJobRecord): void {
    const updated = this.executeQuery({
      sql: `UPDATE native_jobs
            SET state = ?, job_version = ?, updated_at = ?, job_json = ?
            WHERE job_id = ? AND job_version = ?`,
      params: [job.state, job.jobVersion, job.updatedAt, JSON.stringify(job), job.jobId, job.jobVersion - 1],
    });
    if (Number(updated.changes) !== 1) {
      throw new Error('NATIVE_JOB_CONCURRENT_VERSION_CONFLICT');
    }
  }

  private insertJobEventRow(event: DiskJobEvent): void {
    this.executeQuery({
      sql: INSERT_JOB_EVENT_SQL,
      params: [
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
      ],
    });
  }

  appendJobEventInTx(eventType: DiskJobEvent['eventType'], job: NativeJobRecord): DiskJobEvent {
    const head = this.getJobEventHead();
    const base = {
      schemaVersion: 1 as const,
      sequence: head.sequence + 1,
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
    if (eventType === 'job-created') {
      this.insertJobRow(job);
    } else {
      this.updateJobRow(job);
    }
    this.insertJobEventRow(event);
    return event;
  }

  // ---------------------------------------------------------------------------
  // Approval Claims & Hash-Chained Claim Events
  // ---------------------------------------------------------------------------

  getClaim(claimId: string): ApprovalClaimRecord | null {
    const row = this.queryOne({ sql: 'SELECT * FROM approval_claims WHERE claim_id = ?', params: [claimId] });
    return row ? rowToClaim(row) : null;
  }

  findClaimByIdempotency(lookup: IdempotencyLookup): ApprovalClaimRecord | null {
    const row = this.queryOne({
      sql: 'SELECT * FROM approval_claims WHERE project_id = ? AND idempotency_key = ?',
      params: [lookup.projectId, lookup.idempotencyKey],
    });
    return row ? rowToClaim(row) : null;
  }

  findConsumedClaimByApproval(approvalId: string): ApprovalClaimRecord | null {
    const row = this.queryOne({
      sql: `SELECT * FROM approval_claims
            WHERE approval_id = ?
              AND state IN ('approval_consumed', 'job_admitted', 'dispatched', 'unknown_outcome', 'reconciliation_required', 'reconciled_completed', 'reconciled_aborted')
            LIMIT 1`,
      params: [approvalId],
    });
    return row ? rowToClaim(row) : null;
  }

  listClaims(): ApprovalClaimRecord[] {
    return this.queryAll({ sql: 'SELECT * FROM approval_claims ORDER BY rowid ASC' }).map(rowToClaim);
  }

  getClaimHistory(claimId: string): ApprovalClaimEvent[] {
    return this.queryAll({
      sql: 'SELECT event_json FROM claim_events WHERE claim_id = ? ORDER BY sequence ASC',
      params: [claimId],
    }).map((row) => JSON.parse(String(row.event_json)) as ApprovalClaimEvent);
  }

  getClaimEventHead(): ChainHead {
    const row = this.queryOne({ sql: 'SELECT sequence, digest FROM claim_events ORDER BY sequence DESC LIMIT 1' });
    if (!row) return { sequence: 0, lastDigest: ZERO_DIGEST };
    return { sequence: Number(row.sequence), lastDigest: String(row.digest) };
  }

  private insertApprovalClaimRecordRow(claim: ApprovalClaimRecord): void {
    this.executeQuery({
      sql: INSERT_APPROVAL_CLAIM_SQL,
      params: [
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
      ],
    });
  }

  private insertInitialClaimRow(event: ApprovalClaimEvent): void {
    if (event.state !== 'claim_pending') {
      throw new Error('CLAIM_LEDGER_INVALID_INITIAL_STATE');
    }
    this.insertApprovalClaimRecordRow({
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
      ...(event.jobId !== undefined ? { jobId: event.jobId } : {}),
      ...(event.reason !== undefined ? { reason: event.reason } : {}),
      ...(event.approvalStorePath !== undefined ? { approvalStorePath: event.approvalStorePath } : {}),
    });
  }

  private updateExistingClaimRow(ctx: ClaimUpdateContext): void {
    const { prior, event } = ctx;
    if (!isAllowedApprovalClaimTransition(prior.state, event.state)) {
      throw new Error(`CLAIM_LEDGER_ILLEGAL_TRANSITION: ${prior.state} -> ${event.state}`);
    }
    this.executeQuery({
      sql: `UPDATE approval_claims
            SET state = ?, sequence = ?, last_digest = ?, updated_at = ?, job_id = ?, reason = ?, approval_store_path = ?
            WHERE claim_id = ?`,
      params: [
        event.state,
        event.sequence,
        event.digest,
        event.occurredAt,
        event.jobId ?? prior.jobId ?? null,
        event.reason ?? prior.reason ?? null,
        event.approvalStorePath ?? prior.approvalStorePath ?? null,
        event.claimId,
      ],
    });
  }

  private insertClaimEventRow(event: ApprovalClaimEvent): void {
    this.executeQuery({
      sql: INSERT_CLAIM_EVENT_SQL,
      params: [
        event.sequence,
        event.eventId,
        event.claimId,
        event.approvalId,
        event.state,
        event.occurredAt,
        event.previousDigest,
        event.digest,
        JSON.stringify(event),
      ],
    });
  }

  appendClaimEventInTx(
    input: Omit<ApprovalClaimEvent, 'schemaVersion' | 'sequence' | 'eventId' | 'occurredAt' | 'previousDigest' | 'digest'>,
    occurredAt: string,
  ): ApprovalClaimRecord {
    const event = buildClaimEvent({ input, occurredAt, head: this.getClaimEventHead() });
    const prior = this.getClaim(event.claimId);
    if (!prior) {
      this.insertInitialClaimRow(event);
    } else {
      this.updateExistingClaimRow({ prior, event });
    }
    this.insertClaimEventRow(event);
    return this.getClaim(event.claimId)!;
  }

  // ---------------------------------------------------------------------------
  // Audit & Integrity Verification
  // ---------------------------------------------------------------------------

  private verifyEventChain<T extends { sequence: number; previousDigest: string; digest: string }>(
    spec: EventChainSpec<T>,
  ): ChainAuditSummary {
    return this.readTransaction(() => {
      const rows = this.queryAll({ sql: spec.selectSql });
      let expectedSeq = 0;
      let expectedPrev = ZERO_DIGEST;
      for (const row of rows) {
        expectedSeq += 1;
        expectedPrev = verifySingleEventRow({ row, expectedSeq, expectedPrev, spec });
      }
      return { ok: true, count: rows.length, lastSequence: expectedSeq, lastDigest: expectedPrev };
    });
  }

  verifyJobEventChain(): ChainAuditSummary {
    return this.verifyEventChain(JOB_EVENT_CHAIN_SPEC);
  }

  verifyClaimEventChain(): ChainAuditSummary {
    return this.verifyEventChain(CLAIM_EVENT_CHAIN_SPEC);
  }

  verifyIntegrity(): LedgerIntegritySummary {
    const check = this.queryOne({ sql: 'PRAGMA integrity_check' });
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

  importLegacyRecordsInTx(records: LegacyRecordsBatch): void {
    this.transaction(() => {
      for (const approval of records.approvals) this.insertApproval(approval);
      for (const job of records.jobs) this.insertJobRow(job);
      for (const event of records.jobEvents) this.insertJobEventRow(event);
      for (const claim of records.claims) this.insertApprovalClaimRecordRow(claim);
      for (const event of records.claimEvents) this.insertClaimEventRow(event);
      this.setMeta({
        key: 'legacy_import_completed',
        value: JSON.stringify({
          approvals: records.approvals.length,
          jobs: records.jobs.length,
          jobEvents: records.jobEvents.length,
          claims: records.claims.length,
          claimEvents: records.claimEvents.length,
        }),
      });
    });
  }
}
