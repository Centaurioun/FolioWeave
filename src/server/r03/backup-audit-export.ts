import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { types as nodeTypes } from 'node:util';
import { canonicalizeUtf8NfcJson } from '../../../packages/contracts/src/index.ts';
import { inspectAuthorityStorage } from '../execution-authority-files.ts';
import {
  ZERO_DIGEST,
  decodeAndVerifyClaimJournalLine,
  type ApprovalClaimRecord,
} from '../r02/claim-journal-codec.ts';
import {
  CLAIM_JOURNAL_FILENAME,
  CLAIM_WRITER_LOCK_FILENAME,
} from '../r02/claim-journal-io.ts';
import { ClaimJournalProjection } from '../r02/claim-transitions.ts';
import {
  APPROVAL_CLAIMS_AUDIT_FILE,
  AUDIT_ARCHIVE_DIR,
  ApprovalClaimsAuditSnapshotSchema,
  EXECUTION_AUTHORITY_AUDIT_FILE,
  ExecutionAuthorityAuditSnapshotSchema,
  MAX_MANIFEST_BYTES,
  type ApplicationTransferState,
  type LocalBackupOptions,
} from './backup-contracts.ts';
import {
  exists,
  readPrivateFile,
  requirePrivateDirectory,
} from './backup-fs.ts';
import { writePrivateFileWithIdentity } from './restore-sealer.ts';

type SqliteRow = Record<string, string | number | null>;

const TERMINAL_CLAIM_STATES = new Set([
  'reconciled_completed',
  'reconciled_aborted',
  'rejected_before_consume',
]);

const AUTHORITY_SIDECAR_FILES = new Set([
  'execution-authority-v1.sqlite-wal',
  'execution-authority-v1.sqlite-shm',
  'execution-authority-v1.sqlite-journal',
]);

export interface PreparedAuditSnapshotFile {
  readonly fileName: typeof EXECUTION_AUTHORITY_AUDIT_FILE | typeof APPROVAL_CLAIMS_AUDIT_FILE;
  readonly bytes: Buffer;
}

function canonicalAuditJsonBuffer(payload: unknown): Buffer {
  const canonical = canonicalizeUtf8NfcJson(payload, { isProxy: nodeTypes.isProxy });
  return Buffer.from(canonical, 'utf8');
}

function queryCount(db: DatabaseSync, sql: string): number {
  const row = db.prepare(sql).get() as SqliteRow | undefined;
  return Number(row?.count ?? 0);
}

function assertQuiescentAuthorityDatabase(db: DatabaseSync): void {
  const identityCount = queryCount(db, 'SELECT COUNT(*) AS count FROM identity WHERE singleton=1');
  if (identityCount !== 1) {
    throw new Error('Execution authority store identity table is invalid; refusing application backup');
  }
  const activeRuns = queryCount(
    db,
    "SELECT COUNT(*) AS count FROM runs WHERE state NOT IN ('succeeded', 'failed', 'retired')",
  );
  if (activeRuns > 0) {
    throw new Error('Execution authority store has active or unresolved runs; refusing application backup');
  }
  const activeReservations = queryCount(
    db,
    "SELECT COUNT(*) AS count FROM reservations WHERE host_slot IS NOT NULL OR state NOT IN ('succeeded', 'failed', 'retired')",
  );
  if (activeReservations > 0) {
    throw new Error('Execution authority store has active reservations; refusing application backup');
  }
}

function readAuthorityAuditRows(db: DatabaseSync) {
  const runRows = db.prepare(
    'SELECT run_id, production_run_id, actor_id, scope_digest, state, retirement_digest FROM runs ORDER BY run_id ASC',
  ).all() as SqliteRow[];
  const retirementRows = db.prepare(
    'SELECT retirement_digest, run_id, approval_id, admission_id, reservation_id, record_json FROM retirements ORDER BY retirement_digest ASC',
  ).all() as SqliteRow[];
  const auditRows = db.prepare(
    'SELECT seq, at, event, run_id, detail FROM audit ORDER BY seq ASC',
  ).all() as SqliteRow[];

  return ExecutionAuthorityAuditSnapshotSchema.parse({
    schemaVersion: 1,
    format: 'folioweave-execution-authority-audit-v1',
    readOnlyForensicArchive: true,
    runs: runRows.map((row) => ({
      runId: String(row.run_id),
      productionRunId: String(row.production_run_id),
      actorId: String(row.actor_id),
      scopeDigest: String(row.scope_digest),
      state: String(row.state),
      retirementDigest: row.retirement_digest === null ? null : String(row.retirement_digest),
    })),
    retirements: retirementRows.map((row) => ({
      retirementDigest: String(row.retirement_digest),
      runId: String(row.run_id),
      approvalId: String(row.approval_id),
      admissionId: row.admission_id === null ? null : String(row.admission_id),
      reservationId: row.reservation_id === null ? null : String(row.reservation_id),
      recordJson: String(row.record_json),
    })),
    audit: auditRows.map((row) => ({
      seq: Number(row.seq),
      at: Number(row.at),
      event: String(row.event),
      runId: String(row.run_id),
      detail: String(row.detail),
    })),
  });
}

async function assertQuiescentAuthorityDirectory(authorityRoot: string): Promise<void> {
  if (inspectAuthorityStorage(authorityRoot) !== 'present') {
    throw new Error('Execution authority store is unsafe or incomplete; refusing application backup');
  }
  const rootEntries = await readdir(authorityRoot);
  if (rootEntries.some((name) => AUTHORITY_SIDECAR_FILES.has(name))) {
    throw new Error('Execution authority store has active SQLite journal files; refusing application backup');
  }
  const receiptEntries = await readdir(join(authorityRoot, 'recovery-receipts'));
  if (receiptEntries.length > 0) {
    throw new Error('Execution authority store has active recovery receipts; refusing application backup');
  }
}

function toImmutableReadOnlySqliteUri(dbPath: string): string {
  const encoded = encodeURI(dbPath).replace(/\?/g, '%3F').replace(/#/g, '%23');
  return `file:${encoded}?mode=ro&immutable=1`;
}

async function prepareExecutionAuthorityAuditSnapshot(
  dataRoot: string,
): Promise<PreparedAuditSnapshotFile | null> {
  const authorityRoot = join(dataRoot, 'execution-authority-v1');
  if (!(await exists(authorityRoot))) return null;
  await assertQuiescentAuthorityDirectory(authorityRoot);
  const dbPath = join(authorityRoot, 'execution-authority-v1.sqlite');
  const db = new DatabaseSync(toImmutableReadOnlySqliteUri(dbPath), { readOnly: true });
  try {
    assertQuiescentAuthorityDatabase(db);
    const snapshot = readAuthorityAuditRows(db);
    return {
      fileName: EXECUTION_AUTHORITY_AUDIT_FILE,
      bytes: canonicalAuditJsonBuffer(snapshot),
    };
  } finally {
    db.close();
  }
}

function replayClaimsJournalReadOnly(bytes: Buffer): ApprovalClaimRecord[] {
  if (bytes.length === 0) return [];
  if (bytes[bytes.length - 1] !== 0x0a) {
    throw new Error('Approval claims journal has an unterminated tail; reconciliation required before backup');
  }
  const lines = bytes.toString('utf8').split('\n').filter(Boolean);
  const projection = new ClaimJournalProjection();
  let expectedSequence = 1;
  let previousDigest = ZERO_DIGEST;
  for (const line of lines) {
    const event = decodeAndVerifyClaimJournalLine(
      line,
      expectedSequence,
      previousDigest,
      (message) => new Error(`Approval claims store is corrupt: ${message}`),
    );
    projection.applyEvent(event, (message) => new Error(`Approval claims store is corrupt: ${message}`));
    expectedSequence = event.sequence + 1;
    previousDigest = event.digest;
  }
  return projection.listClaims();
}

function toSanitizedAuditClaim(claim: ApprovalClaimRecord) {
  return {
    claimId: claim.claimId,
    approvalId: claim.approvalId,
    actorId: claim.actorId,
    projectId: claim.projectId,
    idempotencyKey: claim.idempotencyKey,
    requestDigest: claim.requestDigest,
    ...(claim.mode !== undefined ? { mode: claim.mode } : {}),
    ...(claim.nativeAuthorityVersion !== undefined ? { nativeAuthorityVersion: claim.nativeAuthorityVersion } : {}),
    bindingDigest: claim.bindingDigest,
    operationDigest: claim.operationDigest,
    resolvedTargetDigest: claim.resolvedTargetDigest,
    sourceArtifactId: claim.sourceArtifactId,
    expiresAt: claim.expiresAt,
    state: claim.state,
    sequence: claim.sequence,
    lastDigest: claim.lastDigest,
    updatedAt: claim.updatedAt,
    ...(claim.jobId !== undefined ? { jobId: claim.jobId } : {}),
    ...(claim.reason !== undefined ? { reason: claim.reason } : {}),
  };
}

function sortClaimsDeterministically(claims: readonly ApprovalClaimRecord[]): ApprovalClaimRecord[] {
  return [...claims].sort((a, b) => (
    a.sequence !== b.sequence ? a.sequence - b.sequence : a.claimId.localeCompare(b.claimId)
  ));
}

async function assertQuiescentClaimsDirectory(claimsRoot: string): Promise<boolean> {
  await requirePrivateDirectory(claimsRoot, 'approval claims store');
  const entries = await readdir(claimsRoot);
  if (entries.includes(CLAIM_WRITER_LOCK_FILENAME)) {
    throw new Error('Approval claims store has an active writer lock; refusing application backup');
  }
  const hasUnexpected = entries.some((name) => name !== CLAIM_JOURNAL_FILENAME);
  if (hasUnexpected) {
    throw new Error('Approval claims store contains unexpected or recovery-tail files; refusing application backup');
  }
  return entries.includes(CLAIM_JOURNAL_FILENAME);
}

async function prepareApprovalClaimsAuditSnapshot(
  dataRoot: string,
  maxBytes: number,
): Promise<PreparedAuditSnapshotFile | null> {
  const claimsRoot = join(dataRoot, 'approval-claims-v1');
  if (!(await exists(claimsRoot))) return null;
  const hasJournal = await assertQuiescentClaimsDirectory(claimsRoot);
  const claims = hasJournal
    ? replayClaimsJournalReadOnly(
      await readPrivateFile(
        join(claimsRoot, CLAIM_JOURNAL_FILENAME),
        Math.min(maxBytes, MAX_MANIFEST_BYTES),
        'approval claims journal',
      ),
    )
    : [];
  if (claims.some((claim) => !TERMINAL_CLAIM_STATES.has(claim.state))) {
    throw new Error('Approval claims store has unreconciled or active claims; refusing application backup');
  }
  const snapshot = ApprovalClaimsAuditSnapshotSchema.parse({
    schemaVersion: 1,
    format: 'folioweave-approval-claims-audit-v1',
    readOnlyForensicArchive: true,
    claims: sortClaimsDeterministically(claims).map(toSanitizedAuditClaim),
  });
  return {
    fileName: APPROVAL_CLAIMS_AUDIT_FILE,
    bytes: canonicalAuditJsonBuffer(snapshot),
  };
}

export async function prepareQuiescentAuditSnapshots(
  dataRoot: string,
  maxBytes: number,
): Promise<PreparedAuditSnapshotFile[]> {
  const snapshots: PreparedAuditSnapshotFile[] = [];
  const authoritySnapshot = await prepareExecutionAuthorityAuditSnapshot(dataRoot);
  if (authoritySnapshot) snapshots.push(authoritySnapshot);
  const claimsSnapshot = await prepareApprovalClaimsAuditSnapshot(dataRoot, maxBytes);
  if (claimsSnapshot) snapshots.push(claimsSnapshot);
  return snapshots;
}

export async function writePreparedAuditSnapshots(params: {
  payload: string;
  snapshots: readonly PreparedAuditSnapshotFile[];
  state: ApplicationTransferState;
  maxBytes: number;
  maxFiles: number;
  onFileHashed?: LocalBackupOptions['onFileHashed'];
}): Promise<void> {
  const { payload, snapshots, state, maxBytes, maxFiles, onFileHashed } = params;
  if (snapshots.length === 0) return;
  const auditDir = join(payload, AUDIT_ARCHIVE_DIR);
  await mkdir(auditDir, { mode: 0o700 });
  for (const snapshot of snapshots) {
    const relPath = `${AUDIT_ARCHIVE_DIR}/${snapshot.fileName}`;
    if (state.fileMap.size + 1 > maxFiles || snapshot.bytes.length > maxBytes - state.totalBytes) {
      throw new Error('Application backup exceeds configured file or byte limit');
    }
    const written = await writePrivateFileWithIdentity(join(auditDir, snapshot.fileName), snapshot.bytes);
    onFileHashed?.({ path: relPath, phase: 'transfer' });
    state.totalBytes += written.sizeBytes;
    state.fileMap.set(relPath, { path: relPath, sizeBytes: written.sizeBytes, sha256: written.sha256 });
    state.identityMap.set(relPath, { dev: written.dev, ino: written.ino });
  }
}
