import type { Stats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  decodeAndVerifyClaimJournalLine,
  type ApprovalClaimEvent,
} from '../r02/claim-journal-codec.ts';
import {
  CLAIM_JOURNAL_FILENAME,
  CLAIM_WRITER_LOCK_FILENAME,
  isMissingFileError,
  readPrivateClaimJournalFile,
} from '../r02/claim-journal-io.ts';
import { ClaimJournalProjection } from '../r02/claim-transitions.ts';
import { ownedByCurrentUser } from './backup-fs.ts';

const EXECUTION_AUTHORITY_DIR = 'execution-authority-v1';
const EXECUTION_AUTHORITY_DB = 'execution-authority-v1.sqlite';
const RECOVERY_RECEIPTS_DIR = 'recovery-receipts';
const APPROVAL_CLAIMS_DIR = 'approval-claims-v1';

const TERMINAL_CLAIM_STATES: ReadonlySet<string> = new Set([
  'reconciled_completed',
  'reconciled_aborted',
  'rejected_before_consume',
]);

async function lstatOrNull(targetPath: string): Promise<Stats | null> {
  try {
    return await lstat(targetPath);
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

function assertPrivateOwnedDirectoryStat(stat: Stats, label: string): void {
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Application backup refused: ${label} must be a private non-symlink directory`);
  }
  if ((stat.mode & 0o077) !== 0 || !ownedByCurrentUser(stat.uid)) {
    throw new Error(`Application backup refused: ${label} has unsafe permissions or ownership`);
  }
}

function assertPrivateOwnedFileStat(stat: Stats, label: string): void {
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Application backup refused: ${label} must be a private regular file`);
  }
  if (stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
    throw new Error(`Application backup refused: ${label} has unsafe link count or permissions`);
  }
  if (!ownedByCurrentUser(stat.uid)) {
    throw new Error(`Application backup refused: ${label} is not owned by the current user`);
  }
}

async function assertNoPendingRecoveryReceipts(authorityRoot: string): Promise<void> {
  const receiptsDir = join(authorityRoot, RECOVERY_RECEIPTS_DIR);
  const stat = await lstatOrNull(receiptsDir);
  if (!stat) return;
  assertPrivateOwnedDirectoryStat(stat, `${EXECUTION_AUTHORITY_DIR}/${RECOVERY_RECEIPTS_DIR}`);
  const entries = await readdir(receiptsDir);
  if (entries.length > 0) {
    throw new Error(
      'Application backup refused: execution-authority-v1 has pending recovery receipts; ' +
      'reconcile recovery barriers before creating a backup',
    );
  }
}

function readCountQuery(db: DatabaseSync, sql: string): number {
  const row = db.prepare(sql).get() as { count?: unknown } | undefined;
  const count = Number(row?.count ?? 0);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error('Unexpected SQLite count result');
  }
  return count;
}

function assertExecutionAuthorityDatabaseQuiesced(dbPath: string): void {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (error) {
    throw new Error(
      'Application backup refused: execution-authority-v1 database could not be opened read-only for quiescence check',
      { cause: error },
    );
  }
  try {
    const unresolvedRuns = readCountQuery(
      db,
      "SELECT COUNT(*) AS count FROM runs WHERE state NOT IN ('succeeded', 'failed', 'retired')",
    );
    if (unresolvedRuns > 0) {
      throw new Error(
        `Application backup refused: execution-authority-v1 has ${unresolvedRuns} unresolved run(s); ` +
        'reconcile or retire active runs before creating a backup',
      );
    }
    const activeReservations = readCountQuery(
      db,
      'SELECT COUNT(*) AS count FROM reservations WHERE host_slot IS NOT NULL',
    );
    if (activeReservations > 0) {
      throw new Error(
        `Application backup refused: execution-authority-v1 has ${activeReservations} active host_slot reservation(s); ` +
        'release active reservations before creating a backup',
      );
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Application backup refused:')) {
      throw error;
    }
    throw new Error(
      'Application backup refused: execution-authority-v1 database quiescence query failed',
      { cause: error },
    );
  } finally {
    db.close();
  }
}

async function assertExecutionAuthorityQuiesced(dataRoot: string): Promise<void> {
  const authorityRoot = join(dataRoot, EXECUTION_AUTHORITY_DIR);
  const rootStat = await lstatOrNull(authorityRoot);
  if (!rootStat) return;
  assertPrivateOwnedDirectoryStat(rootStat, EXECUTION_AUTHORITY_DIR);
  await assertNoPendingRecoveryReceipts(authorityRoot);

  const dbPath = join(authorityRoot, EXECUTION_AUTHORITY_DB);
  const dbStat = await lstatOrNull(dbPath);
  if (!dbStat) return;
  assertPrivateOwnedFileStat(dbStat, `${EXECUTION_AUTHORITY_DIR}/${EXECUTION_AUTHORITY_DB}`);
  assertExecutionAuthorityDatabaseQuiesced(dbPath);
}

function replayClaimJournalReadOnly(bytes: Buffer): ClaimJournalProjection {
  if (bytes.length === 0) return new ClaimJournalProjection();
  if (bytes[bytes.length - 1] !== 0x0a) {
    throw new Error(
      'Application backup refused: approval-claims-v1 journal has an unterminated torn tail; ' +
      'start and reconcile claims before creating a backup',
    );
  }
  const projection = new ClaimJournalProjection();
  const onCorrupt = (detail: string) =>
    new Error(`Application backup refused: approval-claims-v1 journal is corrupt (${detail})`);
  const lines = bytes.toString('utf8').split('\n').filter(Boolean);
  for (const line of lines) {
    const event: ApprovalClaimEvent = decodeAndVerifyClaimJournalLine(
      line,
      projection.getSequence() + 1,
      projection.getLastDigest(),
      onCorrupt,
    );
    projection.applyEvent(event, onCorrupt);
  }
  return projection;
}

async function assertApprovalClaimsQuiesced(dataRoot: string): Promise<void> {
  const claimsRoot = join(dataRoot, APPROVAL_CLAIMS_DIR);
  const rootStat = await lstatOrNull(claimsRoot);
  if (!rootStat) return;
  assertPrivateOwnedDirectoryStat(rootStat, APPROVAL_CLAIMS_DIR);

  const lockPath = join(claimsRoot, CLAIM_WRITER_LOCK_FILENAME);
  const lockStat = await lstatOrNull(lockPath);
  if (lockStat) {
    throw new Error(
      'Application backup refused: approval-claims-v1 has an active writer lock (claims.writer-lock); ' +
      'stop writers and reconcile before creating a backup',
    );
  }

  const journalPath = join(claimsRoot, CLAIM_JOURNAL_FILENAME);
  let bytes: Buffer;
  try {
    bytes = await readPrivateClaimJournalFile(journalPath);
  } catch (error) {
    if (isMissingFileError(error)) return;
    throw new Error(
      'Application backup refused: approval-claims-v1 journal is unsafe or unreadable',
      { cause: error },
    );
  }

  const projection = replayClaimJournalReadOnly(bytes);
  const unreconciled = projection.listClaims().filter((claim) => !TERMINAL_CLAIM_STATES.has(claim.state));
  if (unreconciled.length > 0) {
    throw new Error(
      `Application backup refused: approval-claims-v1 has ${unreconciled.length} unreconciled approval claim(s); ` +
      'reconcile approval claims before creating a backup',
    );
  }
}

/**
 * Strictly read-only preflight verifying that `execution-authority-v1` and
 * `approval-claims-v1` have no active recovery barriers, locks, or unreconciled
 * state before taking an offline cold application backup.
 */
export async function assertApplicationBackupQuiesced(dataRoot: string): Promise<void> {
  await assertExecutionAuthorityQuiesced(dataRoot);
  await assertApprovalClaimsQuiesced(dataRoot);
}
