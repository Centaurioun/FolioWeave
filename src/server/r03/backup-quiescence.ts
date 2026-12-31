import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { z } from 'zod';
import { ApprovalClaimEventSchema, type ApprovalClaimEvent } from '../r02/claim-journal-codec.ts';
import {
  AUDIT_ARCHIVE_FILE,
  AUDIT_ARCHIVE_ROOT,
  AuditArchiveSchema,
  MAX_MANIFEST_BYTES,
} from './backup-contracts.ts';
import {
  exists,
  ownedByCurrentUser,
  readPrivateFile,
  requirePrivateDirectory,
} from './backup-fs.ts';

const TERMINAL_EXECUTION_RUN_STATES = new Set(['succeeded', 'failed', 'retired']);
const TERMINAL_APPROVAL_CLAIM_STATES = new Set([
  'reconciled_completed',
  'reconciled_aborted',
  'rejected_before_consume',
]);
const TERMINAL_DURABLE_RECOVERY_STATES = new Set(['COMPLETED', 'RECONCILED', 'FAILED']);
const ZERO_DIGEST = '0'.repeat(64);

export async function validateAuditArchivePayload(payload: string): Promise<void> {
  await requirePrivateDirectory(join(payload, AUDIT_ARCHIVE_ROOT), `restored ${AUDIT_ARCHIVE_ROOT} store`);
  const auditArchiveBytes = await readPrivateFile(
    join(payload, AUDIT_ARCHIVE_ROOT, AUDIT_ARCHIVE_FILE),
    MAX_MANIFEST_BYTES,
    'audit archive',
  );
  try {
    AuditArchiveSchema.parse(JSON.parse(auditArchiveBytes.toString('utf8')));
  } catch {
    throw new Error('Audit archive payload is invalid');
  }
}

async function inspectDurableRecoveryBarriers(rootDir: string, maxBytes: number): Promise<void> {
  const recoveryDir = join(rootDir, '.local', 'artifacts', 'recovery');
  if (!(await exists(recoveryDir))) return;
  await requirePrivateDirectory(recoveryDir, 'durable recovery store');
  const entries = (await readdir(recoveryDir)).sort();
  for (const name of entries) {
    if (!name.startsWith('job-') || !name.endsWith('.json')) continue;
    const bytes = await readPrivateFile(join(recoveryDir, name), maxBytes, `durable recovery record ${name}`);
    let record: { jobId?: unknown; state?: unknown; barrierActive?: unknown };
    try {
      const parsed = JSON.parse(bytes.toString('utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      record = parsed as { jobId?: unknown; state?: unknown; barrierActive?: unknown };
    } catch {
      throw new Error(`Application backup refused: corrupt DurableRecoveryStore record (${name})`);
    }
    const state = typeof record.state === 'string' ? record.state : '';
    if (record.barrierActive === true || state === 'UNKNOWN_RECOVERY_BARRIER' || !TERMINAL_DURABLE_RECOVERY_STATES.has(state)) {
      throw new Error(
        `Application backup refused: active DurableRecoveryStore barrier or unresolved recovery job (${String(record.jobId ?? name)}, state=${state || 'unknown'})`,
      );
    }
  }
}

export async function inspectQuiescenceAndBuildAuditArchive(source: string, exportedAt: string): Promise<Buffer> {
  await inspectDurableRecoveryBarriers(source, MAX_MANIFEST_BYTES);

  const authorityRoot = join(source, 'execution-authority-v1');
  let authorityPresent = false;
  let generation: string | null = null;
  const runs: z.infer<typeof AuditArchiveSchema>['executionAuthority']['runs'] = [];
  const retirements: z.infer<typeof AuditArchiveSchema>['executionAuthority']['retirements'] = [];
  const auditRows: z.infer<typeof AuditArchiveSchema>['executionAuthority']['audit'] = [];

  if (await exists(authorityRoot)) {
    const canonicalAuthorityRoot = await requirePrivateDirectory(authorityRoot, 'execution-authority-v1 store');
    if (await exists(join(canonicalAuthorityRoot, '.execution-authority-provisioning.lock'))) {
      throw new Error('Application backup refused: execution-authority-v1 provisioning lock is active');
    }
    await inspectDurableRecoveryBarriers(canonicalAuthorityRoot, MAX_MANIFEST_BYTES);

    const dbPath = join(canonicalAuthorityRoot, 'execution-authority-v1.sqlite');
    if (await exists(dbPath)) {
      const dbStat = await lstat(dbPath);
      if (
        !dbStat.isFile() ||
        dbStat.isSymbolicLink() ||
        dbStat.nlink !== 1 ||
        (dbStat.mode & 0o077) !== 0 ||
        !ownedByCurrentUser(dbStat.uid)
      ) {
        throw new Error('Application backup refused: execution-authority-v1.sqlite is unsafe');
      }
      authorityPresent = true;
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const idRow = db.prepare('SELECT generation FROM identity WHERE singleton=1').get() as Record<string, unknown> | undefined;
        if (!idRow || typeof idRow.generation !== 'string' || idRow.generation.length === 0) {
          throw new Error('Application backup refused: execution-authority-v1 identity metadata is invalid');
        }
        generation = idRow.generation;

        const unresolvedRun = db.prepare(
          "SELECT run_id, state FROM runs WHERE state NOT IN ('succeeded', 'failed', 'retired') ORDER BY run_id ASC LIMIT 1",
        ).get() as Record<string, unknown> | undefined;
        if (unresolvedRun) {
          throw new Error(
            `Application backup refused: unresolved execution-authority run exists (runId=${String(unresolvedRun.run_id)}, state=${String(unresolvedRun.state)})`,
          );
        }

        const activeReservation = db.prepare(
          "SELECT reservation_id, state, host_slot FROM reservations WHERE host_slot IS NOT NULL OR state NOT IN ('succeeded', 'failed', 'retired') ORDER BY reservation_id ASC LIMIT 1",
        ).get() as Record<string, unknown> | undefined;
        if (activeReservation) {
          throw new Error(
            `Application backup refused: active execution-authority reservation exists (reservationId=${String(activeReservation.reservation_id)}, state=${String(activeReservation.state)})`,
          );
        }

        const unresolvedAdmission = db.prepare(
          "SELECT admission_id, state FROM admissions WHERE state NOT IN ('succeeded', 'failed', 'retired') ORDER BY admission_id ASC LIMIT 1",
        ).get() as Record<string, unknown> | undefined;
        if (unresolvedAdmission) {
          throw new Error(
            `Application backup refused: unresolved execution-authority admission exists (admissionId=${String(unresolvedAdmission.admission_id)}, state=${String(unresolvedAdmission.state)})`,
          );
        }

        const runRows = db.prepare(
          'SELECT run_id, production_run_id, actor_id, scope_json, scope_digest, state, retirement_digest FROM runs ORDER BY run_id ASC',
        ).all() as Array<Record<string, unknown>>;
        for (const row of runRows) {
          const state = String(row.state);
          if (!TERMINAL_EXECUTION_RUN_STATES.has(state)) {
            throw new Error(`Application backup refused: non-terminal execution-authority run (${String(row.run_id)})`);
          }
          runs.push({
            runId: String(row.run_id),
            productionRunId: String(row.production_run_id),
            actorId: String(row.actor_id),
            scopeJson: String(row.scope_json),
            scopeDigest: String(row.scope_digest),
            state: state as 'succeeded' | 'failed' | 'retired',
            retirementDigest: row.retirement_digest === null ? null : String(row.retirement_digest),
          });
        }

        const retirementRows = db.prepare(
          'SELECT retirement_digest, run_id, approval_id, admission_id, reservation_id, record_json FROM retirements ORDER BY retirement_digest ASC',
        ).all() as Array<Record<string, unknown>>;
        for (const row of retirementRows) {
          retirements.push({
            retirementDigest: String(row.retirement_digest),
            runId: String(row.run_id),
            approvalId: String(row.approval_id),
            admissionId: row.admission_id === null ? null : String(row.admission_id),
            reservationId: row.reservation_id === null ? null : String(row.reservation_id),
            recordJson: String(row.record_json),
          });
        }

        const exportedAuditRows = db.prepare(
          'SELECT seq, at, event, run_id, detail FROM audit ORDER BY seq ASC',
        ).all() as Array<Record<string, unknown>>;
        for (const row of exportedAuditRows) {
          auditRows.push({
            seq: Number(row.seq),
            at: Number(row.at),
            event: String(row.event),
            runId: String(row.run_id),
            detail: String(row.detail),
          });
        }
      } finally {
        db.close();
      }
    }
  }

  const claimsRoot = join(source, 'approval-claims-v1');
  let claimsPresent = false;
  const claimEvents: ApprovalClaimEvent[] = [];

  if (await exists(claimsRoot)) {
    const canonicalClaimsRoot = await requirePrivateDirectory(claimsRoot, 'approval-claims-v1 store');
    if (await exists(join(canonicalClaimsRoot, 'claims.writer-lock'))) {
      throw new Error('Application backup refused: approval-claims-v1 writer lock is active');
    }
    const journalPath = join(canonicalClaimsRoot, 'approval-claims.journal');
    if (await exists(journalPath)) {
      claimsPresent = true;
      const bytes = await readPrivateFile(journalPath, MAX_MANIFEST_BYTES, 'approval-claims-v1 journal');
      if (bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a) {
        throw new Error('Application backup refused: approval-claims-v1 journal has an unrecovered torn tail');
      }
      const lines = bytes.toString('utf8').split('\n').filter(Boolean);
      let expectedSequence = 1;
      let expectedPreviousDigest = ZERO_DIGEST;
      const latestClaimState = new Map<string, string>();
      for (const line of lines) {
        let parsed: ApprovalClaimEvent;
        try {
          parsed = ApprovalClaimEventSchema.parse(JSON.parse(line));
        } catch {
          throw new Error('Application backup refused: approval-claims-v1 journal contains an invalid event');
        }
        if (parsed.sequence !== expectedSequence || parsed.previousDigest !== expectedPreviousDigest) {
          throw new Error('Application backup refused: approval-claims-v1 journal hash chain is inconsistent');
        }
        expectedSequence += 1;
        expectedPreviousDigest = parsed.digest;
        latestClaimState.set(parsed.claimId, parsed.state);
        claimEvents.push(parsed);
      }
      for (const [claimId, state] of latestClaimState.entries()) {
        if (!TERMINAL_APPROVAL_CLAIM_STATES.has(state)) {
          throw new Error(
            `Application backup refused: active approval claim requires reconciliation (claimId=${claimId}, state=${state})`,
          );
        }
      }
    }
  }

  const archive = AuditArchiveSchema.parse({
    schemaVersion: 1,
    format: 'folioweave-audit-archive-v1',
    exportedAt,
    readOnly: true,
    executionAuthority: {
      present: authorityPresent,
      generation,
      runs,
      retirements,
      audit: auditRows,
    },
    approvalClaims: {
      present: claimsPresent,
      events: claimEvents,
    },
  });
  const archiveBytes = Buffer.from(JSON.stringify(archive));
  if (archiveBytes.length > MAX_MANIFEST_BYTES) {
    throw new Error('Audit archive exceeds the supported size limit');
  }
  return archiveBytes;
}
