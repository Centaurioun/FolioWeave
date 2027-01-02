import { existsSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { ApprovalClaimState } from '../../../packages/contracts/src/index.ts';
import { inspectAuthorityStorage } from '../execution-authority-files.ts';
import { decodeAndVerifyClaimJournalLine } from '../r02/claim-journal-codec.ts';
import {
  CLAIM_JOURNAL_FILENAME,
  CLAIM_WRITER_LOCK_FILENAME,
  isMissingFileError,
  readPrivateClaimJournalFile,
} from '../r02/claim-journal-io.ts';
import { ClaimJournalProjection } from '../r02/claim-transitions.ts';
import { ownedByCurrentUser, requirePrivateDirectory } from './backup-fs.ts';

const TERMINAL_CLAIM_STATES: ReadonlySet<ApprovalClaimState> = new Set([
  'reconciled_completed',
  'reconciled_aborted',
  'rejected_before_consume',
]);

const RECEIPT_ENTRY_PATTERN = /^([a-f0-9]{64})\.(in-progress|prepared|released|pre-intent-released)$/;

function readCountRow(db: DatabaseSync, sql: string): number {
  const row = db.prepare(sql).get() as { count?: unknown } | undefined;
  if (!row || typeof row.count !== 'number' || !Number.isSafeInteger(row.count)) {
    throw new Error('Application backup refused: execution authority store returned invalid quiescence count');
  }
  return row.count;
}

type QuiescentReceiptKind = 'prepared' | 'released' | 'pre-intent-released';

async function assertSafeRecoveryReceiptFile(entryPath: string, name: string): Promise<void> {
  const stat = await lstat(entryPath);
  const isSafeRegularFile =
    !stat.isSymbolicLink() &&
    stat.isFile() &&
    stat.nlink === 1 &&
    (stat.mode & 0o077) === 0 &&
    ownedByCurrentUser(stat.uid);
  if (!isSafeRegularFile) {
    throw new Error(`Application backup refused: unsafe recovery-receipts entry (${name})`);
  }
}

function parseRecoveryReceiptEntry(name: string): { digest: string; kind: QuiescentReceiptKind } {
  const match = RECEIPT_ENTRY_PATTERN.exec(name);
  if (!match) {
    throw new Error(`Application backup refused: unrecognized recovery-receipts entry (${name})`);
  }
  const [, digest, kind] = match;
  if (kind === 'in-progress') {
    throw new Error('Application backup refused: pending coordinated recovery receipt is in progress');
  }
  return { digest, kind: kind as QuiescentReceiptKind };
}

function assertPreparedReceiptsReleased(
  preparedDigests: ReadonlySet<string>,
  releasedDigests: ReadonlySet<string>,
): void {
  const hasUnreleased = Array.from(preparedDigests).some((digest) => !releasedDigests.has(digest));
  if (hasUnreleased) {
    throw new Error('Application backup refused: prepared coordinated recovery receipt has not been released');
  }
}

async function assertRecoveryReceiptsQuiescent(receiptsDir: string): Promise<void> {
  await requirePrivateDirectory(receiptsDir, 'execution authority recovery-receipts directory');
  const entries = (await readdir(receiptsDir)).sort();
  const digestsByKind: Record<QuiescentReceiptKind, Set<string>> = {
    prepared: new Set<string>(),
    released: new Set<string>(),
    'pre-intent-released': new Set<string>(),
  };

  for (const name of entries) {
    await assertSafeRecoveryReceiptFile(join(receiptsDir, name), name);
    const { digest, kind } = parseRecoveryReceiptEntry(name);
    digestsByKind[kind].add(digest);
  }

  assertPreparedReceiptsReleased(digestsByKind.prepared, digestsByKind.released);
}

async function assertExecutionAuthorityQuiescent(sourceRoot: string): Promise<void> {
  const authorityRoot = join(sourceRoot, 'execution-authority-v1');
  try {
    await lstat(authorityRoot);
  } catch (error) {
    if (isMissingFileError(error)) return;
    throw error;
  }

  const storageState = inspectAuthorityStorage(authorityRoot);
  if (storageState !== 'present') {
    throw new Error('Application backup refused: execution-authority-v1 is unsafe or incomplete');
  }

  await assertRecoveryReceiptsQuiescent(join(authorityRoot, 'recovery-receipts'));

  const dbPath = join(authorityRoot, 'execution-authority-v1.sqlite');
  let db: DatabaseSync | undefined;
  try {
    const useImmutable = !existsSync(`${dbPath}-wal`) && !existsSync(`${dbPath}-shm`);
    db = useImmutable
      ? new DatabaseSync(`${pathToFileURL(dbPath).href}?mode=ro&immutable=1`, { readOnly: true })
      : new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA query_only=ON;');
    const nonTerminalRuns = readCountRow(
      db,
      "SELECT COUNT(*) AS count FROM runs WHERE state NOT IN ('succeeded', 'failed', 'retired')",
    );
    if (nonTerminalRuns > 0) {
      throw new Error(
        `Application backup refused: execution-authority-v1 has ${nonTerminalRuns} non-terminal run(s); reconcile or retire before backup`,
      );
    }
    const activeReservations = readCountRow(
      db,
      "SELECT COUNT(*) AS count FROM reservations WHERE host_slot IS NOT NULL OR state NOT IN ('succeeded', 'failed', 'retired')",
    );
    if (activeReservations > 0) {
      throw new Error(
        `Application backup refused: execution-authority-v1 has ${activeReservations} active reservation(s); reconcile before backup`,
      );
    }
    const pendingReceipts = readCountRow(
      db,
      'SELECT COUNT(*) AS count FROM recovery_receipts WHERE release_json IS NULL',
    );
    if (pendingReceipts > 0) {
      throw new Error(
        `Application backup refused: execution-authority-v1 has ${pendingReceipts} pending recovery receipt(s); reconcile before backup`,
      );
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Application backup refused:')) {
      throw error;
    }
    throw new Error('Application backup refused: unable to verify execution-authority-v1 quiescence', {
      cause: error,
    });
  } finally {
    db?.close();
  }
}

async function assertApprovalClaimsQuiescent(sourceRoot: string): Promise<void> {
  const claimsRoot = join(sourceRoot, 'approval-claims-v1');
  try {
    await lstat(claimsRoot);
  } catch (error) {
    if (isMissingFileError(error)) return;
    throw error;
  }

  await requirePrivateDirectory(claimsRoot, 'approval-claims-v1 store');

  const writerLockPath = join(claimsRoot, CLAIM_WRITER_LOCK_FILENAME);
  let lockExists = false;
  try {
    await lstat(writerLockPath);
    lockExists = true;
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw new Error('Application backup refused: unable to inspect approval-claims-v1 writer lock', {
        cause: error,
      });
    }
  }
  if (lockExists) {
    throw new Error('Application backup refused: approval-claims-v1 writer lock is present');
  }

  const journalPath = join(claimsRoot, CLAIM_JOURNAL_FILENAME);
  let bytes: Buffer;
  try {
    bytes = await readPrivateClaimJournalFile(journalPath);
  } catch (error) {
    if (isMissingFileError(error)) return;
    throw new Error('Application backup refused: approval-claims-v1 journal is unsafe or unreadable', {
      cause: error,
    });
  }

  if (bytes.length === 0) return;
  if (bytes[bytes.length - 1] !== 0x0a) {
    throw new Error('Application backup refused: approval-claims-v1 journal has an unterminated torn tail');
  }

  const projection = new ClaimJournalProjection();
  const lines = bytes.toString('utf8').split('\n').filter(Boolean);
  for (const line of lines) {
    const event = decodeAndVerifyClaimJournalLine(
      line,
      projection.getSequence() + 1,
      projection.getLastDigest(),
      (reason) => new Error(`Application backup refused: approval-claims-v1 journal is corrupt (${reason})`),
    );
    projection.applyEvent(
      event,
      (reason) => new Error(`Application backup refused: approval-claims-v1 journal is corrupt (${reason})`),
    );
  }

  const unreconciled = projection.snapshotClaims().filter((claim) => !TERMINAL_CLAIM_STATES.has(claim.state));
  if (unreconciled.length > 0) {
    throw new Error(
      `Application backup refused: approval-claims-v1 has ${unreconciled.length} unreconciled claim(s); reconcile before backup`,
    );
  }
}

/**
 * Strictly read-only preflight quiescence gate for cold application backups.
 * Never mutates stores, creates directories/WAL files, or breaks locks.
 */
export async function assertApplicationBackupQuiescent(sourceRoot: string): Promise<void> {
  await assertExecutionAuthorityQuiescent(sourceRoot);
  await assertApprovalClaimsQuiescent(sourceRoot);
}
