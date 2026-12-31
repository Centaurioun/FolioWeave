import { privateDirectory, privateDatabase } from './execution-authority-files.js';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { types as nodeTypes } from 'node:util';
import { CanonicalizationError, canonicalizeUtf8NfcJson } from '../../packages/contracts/src/index.js';
import { COORDINATED_HOST_LOCK_PATH, validateDispatchHostBinding, validateRecoveryProof, validateLockRelease,
  preIntentBindingDigest, type PreIntentBinding, type TrustedPreIntentVerifier,
  type DispatchHostBinding, type RecoveryBinding, type TrustedRecoveryVerifier } from './execution-authority-reconciliation.js';
import { fencedSqliteTransaction } from './fenced-persistence.ts';
import { assertWriterFenceToken, type WriterFenceToken } from './writer-authority.ts';

type Outcome = 'succeeded' | 'failed' | 'unknown';
type Row = Record<string, string | number | null>;
type RunState = 'created' | 'approved' | 'queued' | 'reserved' | 'retiring' | 'dispatching' | 'succeeded' | 'failed' | 'unknown' | 'retired';
const fail = (code: string): never => { throw new Error('EXECUTION_AUTHORITY_' + code); };
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
export const executionAdmissionRequestDigest = (runId: string, scopeDigest: string, approvalId: string, idempotencyKey: string) =>
  sha(JSON.stringify([runId, scopeDigest, approvalId, idempotencyKey]));
const id = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,199}$/.test(value)) return fail('INVALID_ID');
  return value;
};
const digest = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) return fail('INVALID_DIGEST');
  return value;
};
const timestamp = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return fail('INVALID_TIME');
  return value;
};
function keys(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail('INVALID_INPUT');
  const obj = value as Record<string, unknown>;
  if (required.some(k => !Object.hasOwn(obj, k)) ||
      Object.keys(obj).some(k => !required.includes(k) && !optional.includes(k))) fail('INVALID_INPUT');
}
function assertMaxDepth(value: unknown, seen = new Set<object>(), depth = 0): void {
  if (depth > 64) fail('INVALID_SCOPE');
  if (!value || typeof value !== 'object') return;
  if (nodeTypes.isProxy(value) || seen.has(value)) fail('INVALID_SCOPE');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        assertMaxDepth(value[i], seen, depth + 1);
      }
    } else {
      for (const v of Object.values(value as Record<string, unknown>)) {
        assertMaxDepth(v, seen, depth + 1);
      }
    }
  } finally {
    seen.delete(value);
  }
}

function canonical(value: unknown): string {
  try {
    assertMaxDepth(value);
    return canonicalizeUtf8NfcJson(value, { isProxy: nodeTypes.isProxy });
  } catch (error) {
    if (error instanceof CanonicalizationError) {
      return fail('INVALID_SCOPE');
    }
    throw error;
  }
}

const SCHEMA = `
CREATE TABLE identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL, root TEXT NOT NULL, root_dev TEXT NOT NULL, root_ino TEXT NOT NULL, db_dev TEXT NOT NULL, db_ino TEXT NOT NULL, generation TEXT NOT NULL);
CREATE TABLE runs (run_id TEXT PRIMARY KEY, production_run_id TEXT NOT NULL UNIQUE, actor_id TEXT NOT NULL, scope_json TEXT NOT NULL, scope_digest TEXT NOT NULL, state TEXT NOT NULL, retirement_digest TEXT);
CREATE TABLE approvals (approval_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(run_id), actor_id TEXT NOT NULL, scope_digest TEXT NOT NULL, issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, retirement_digest TEXT, used INTEGER NOT NULL DEFAULT 0 CHECK(used IN (0,1)));
CREATE TABLE admissions (admission_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(run_id), approval_id TEXT NOT NULL UNIQUE REFERENCES approvals(approval_id), job_id TEXT NOT NULL UNIQUE, idempotency_key TEXT NOT NULL, request_digest TEXT NOT NULL, state TEXT NOT NULL, UNIQUE(run_id,idempotency_key));
CREATE TABLE reservations (reservation_id TEXT PRIMARY KEY, admission_id TEXT NOT NULL UNIQUE REFERENCES admissions(admission_id), run_id TEXT NOT NULL REFERENCES runs(run_id), state TEXT NOT NULL, host_slot INTEGER UNIQUE CHECK(host_slot IS NULL OR host_slot=1));
CREATE TABLE dispatch_bindings (reservation_id TEXT PRIMARY KEY REFERENCES reservations(reservation_id), binding_json TEXT NOT NULL);
CREATE TABLE pre_intent_bindings (reservation_id TEXT PRIMARY KEY REFERENCES reservations(reservation_id), binding_json TEXT NOT NULL);
CREATE TRIGGER immutable_pre_intent_binding_update BEFORE UPDATE ON pre_intent_bindings BEGIN SELECT RAISE(ABORT,'IMMUTABLE_BINDING'); END;
CREATE TRIGGER immutable_pre_intent_binding_delete BEFORE DELETE ON pre_intent_bindings BEGIN SELECT RAISE(ABORT,'IMMUTABLE_BINDING'); END;
CREATE TABLE recovery_receipts (reservation_id TEXT PRIMARY KEY REFERENCES reservations(reservation_id), proof_json TEXT NOT NULL, release_json TEXT);
CREATE TRIGGER immutable_dispatch_binding_update BEFORE UPDATE ON dispatch_bindings BEGIN SELECT RAISE(ABORT,'IMMUTABLE_BINDING'); END;
CREATE TRIGGER immutable_dispatch_binding_delete BEFORE DELETE ON dispatch_bindings BEGIN SELECT RAISE(ABORT,'IMMUTABLE_BINDING'); END;
CREATE TABLE retirements (retirement_digest TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(run_id), approval_id TEXT NOT NULL UNIQUE REFERENCES approvals(approval_id), admission_id TEXT UNIQUE REFERENCES admissions(admission_id), reservation_id TEXT UNIQUE REFERENCES reservations(reservation_id), record_json TEXT NOT NULL);
CREATE TABLE audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, event TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(run_id), detail TEXT NOT NULL);
CREATE TRIGGER immutable_scope BEFORE UPDATE OF run_id,production_run_id,actor_id,scope_json,scope_digest ON runs BEGIN SELECT RAISE(ABORT,'IMMUTABLE_SCOPE'); END;
CREATE TRIGGER immutable_audit_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT,'IMMUTABLE_AUDIT'); END;
CREATE TRIGGER immutable_audit_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT,'IMMUTABLE_AUDIT'); END;
CREATE TRIGGER immutable_retirement_update BEFORE UPDATE ON retirements BEGIN SELECT RAISE(ABORT,'IMMUTABLE_RETIREMENT'); END;
CREATE TRIGGER immutable_retirement_delete BEFORE DELETE ON retirements BEGIN SELECT RAISE(ABORT,'IMMUTABLE_RETIREMENT'); END;
`;

function validateOpenOptions(options: {
  dataRoot: string;
  initialize?: boolean;
  now?: () => number;
  recoveryVerifier?: TrustedRecoveryVerifier;
  preIntentVerifier?: TrustedPreIntentVerifier;
  fenceToken?: WriterFenceToken;
  beforeCommitHook?: () => void;
}): void {
  keys(options, ['dataRoot'], ['initialize', 'now', 'recoveryVerifier', 'preIntentVerifier', 'fenceToken', 'beforeCommitHook']);
  if (typeof options.dataRoot !== 'string' || !isAbsolute(options.dataRoot) ||
      resolve(options.dataRoot) !== options.dataRoot ||
      (options.initialize !== undefined && typeof options.initialize !== 'boolean') ||
      (options.now !== undefined && typeof options.now !== 'function') ||
      (options.beforeCommitHook !== undefined && typeof options.beforeCommitHook !== 'function')) {
    fail('INVALID_OPTIONS');
  }
}

export function openExecutionAuthority(options: {
  dataRoot: string;
  initialize?: boolean;
  now?: () => number;
  recoveryVerifier?: TrustedRecoveryVerifier;
  preIntentVerifier?: TrustedPreIntentVerifier;
  fenceToken?: WriterFenceToken;
  beforeCommitHook?: () => void;
}) {
  validateOpenOptions(options);
  const root = options.dataRoot;
  if (!existsSync(root)) {
    if (!options.initialize) fail('NOT_INITIALIZED');
    assertWriterFenceToken(options.fenceToken);
    mkdirSync(root, { recursive: true, mode: 0o700 });
  }
  const rootStat = privateDirectory(root);
  const path = join(root, 'execution-authority-v1.sqlite');
  let created = false;
  if (!existsSync(path)) {
    if (!options.initialize) fail('NOT_INITIALIZED');
    assertWriterFenceToken(options.fenceToken);
    // Exclusive creation prevents a second initializer from overwriting a database.
    const fd = openSync(path, 'wx', 0o600);
    closeSync(fd);
    created = true;
  }
  const dbStat = privateDatabase(path);
  const db = new DatabaseSync(path);
  let closed = false;
  let poisoned = false;
  const now = () => timestamp((options.now ?? Date.now)());
  const get = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).get(...args) as Row | undefined;
  const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);
  const identity = [root, String(rootStat.dev), String(rootStat.ino), String(dbStat.dev), String(dbStat.ino)];
  function verifyIdentity() {
    const r = privateDirectory(root), d = privateDatabase(path);
    if (String(r.dev) !== identity[1] || String(r.ino) !== identity[2] ||
        String(d.dev) !== identity[3] || String(d.ino) !== identity[4]) fail('IDENTITY_MISMATCH');
    const row = get('SELECT * FROM identity WHERE singleton=1');
    if (!row || row.version !== 4 || row.root !== identity[0] || row.root_dev !== identity[1] ||
        row.root_ino !== identity[2] || row.db_dev !== identity[3] || row.db_ino !== identity[4] ||
        typeof row.generation !== 'string') fail('IDENTITY_MISMATCH');
  }
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
    if (created) {
      assertWriterFenceToken(options.fenceToken);
      db.exec('PRAGMA journal_mode=WAL; BEGIN IMMEDIATE;');
      try {
        db.exec(SCHEMA);
        run('INSERT INTO identity VALUES (1,4,?,?,?,?,?,?)', ...identity, randomUUID());
        assertWriterFenceToken(options.fenceToken);
        db.exec('COMMIT');
      } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
    } else {
      // Verify identity before changing persistent journal settings.
      verifyIdentity();
      const mode = get('PRAGMA journal_mode');
      if (!mode || mode.journal_mode !== 'wal') fail('JOURNAL_MODE');
    }
    verifyIdentity();
    if (get('PRAGMA synchronous')?.synchronous !== 2) fail('SYNC_MODE');
  } catch (e) { db.close(); throw e; }

  function transaction<T>(fn: () => T): T {
    if (closed || poisoned) fail('CLOSED_OR_UNCERTAIN');
    return fencedSqliteTransaction({
      db,
      fenceToken: options.fenceToken,
      verifyIdentity,
      onBeforeCommit: options.beforeCommitHook,
      onPoison: () => { poisoned = true; },
      fn,
    });
  }
  function audit(event: string, runId: string, detail: object, at: number) {
    run('INSERT INTO audit(at,event,run_id,detail) VALUES(?,?,?,?)', at, event, runId, canonical(detail));
  }
  function owned(runId: string, actorId: string) {
    const row = get('SELECT * FROM runs WHERE run_id=?', id(runId));
    if (!row || row.actor_id !== id(actorId)) return fail('RUN_NOT_FOUND');
    return row;
  }
  function admission(runId: string, admissionId: string) {
    const row = get('SELECT a.*, p.expires_at FROM admissions a JOIN approvals p ON a.approval_id=p.approval_id WHERE a.run_id=? AND a.admission_id=?', id(runId), id(admissionId));
    return row ?? fail('ADMISSION_NOT_FOUND');
  }
  function reservation(runId: string, reservationId: string) {
    const row = get('SELECT r.*, a.state AS admission_state, p.expires_at FROM reservations r JOIN admissions a ON r.admission_id=a.admission_id JOIN approvals p ON a.approval_id=p.approval_id WHERE r.run_id=? AND r.reservation_id=?', id(runId), id(reservationId));
    return row ?? fail('RESERVATION_NOT_FOUND');
  }
  function setRun(runId: string, state: RunState) { run('UPDATE runs SET state=? WHERE run_id=?', state, runId); }
  function currentGeneration(): string {
    return String(get('SELECT generation FROM identity WHERE singleton=1')!.generation);
  }

  function assertRetirableState(
    row: Row,
    runId: string,
    p: Row,
    a: Row | undefined,
    r: Row | undefined,
    completingPreIntent: boolean,
  ): void {
    if (!a) {
      if (row.state !== 'approved' || p.used !== 0 || r) fail('NOT_RETIRABLE');
      return;
    }
    if (p.used !== 1 || a.approval_id !== p.approval_id || a.run_id !== runId) fail('NOT_RETIRABLE');
    if (!r) {
      if (row.state !== 'queued' || a.state !== 'queued') fail('NOT_RETIRABLE');
      return;
    }
    if (!completingPreIntent && (row.state !== 'reserved' || r.state !== 'reserved' || a.state !== 'reserved')) {
      fail('NOT_RETIRABLE');
    }
    if (r.host_slot !== 1 || r.admission_id !== a.admission_id) fail('NOT_RETIRABLE');
  }

  function retireInternal(runId: string, actorId: string, p: Row, a: Row | undefined, r: Row | undefined,
    at: number, reason: 'revoked' | 'expired' | 'cancelled' | 'reservation-recovered', verifiedPreIntent = false) {
    const row = owned(runId, actorId);
    const prebound = r && get('SELECT reservation_id FROM pre_intent_bindings WHERE reservation_id=?', r.reservation_id);
    const completingPreIntent = Boolean(verifiedPreIntent && prebound && reason === 'reservation-recovered' &&
      row.state === 'retiring' && r?.state === 'retiring' && a?.state === 'retiring');
    if (prebound && r && !['reserved', 'retiring'].includes(String(r.state))) fail('NOT_RETIRABLE');
    if (prebound && !completingPreIntent) fail('PRE_INTENT_RECOVERY_REQUIRED');
    if (p.run_id !== runId || p.actor_id !== actorId || p.scope_digest !== row.scope_digest ||
        p.retirement_digest !== row.retirement_digest) fail('INVALID_APPROVAL');
    assertRetirableState(row, runId, p, a, r, completingPreIntent);
    const record = { generation: currentGeneration(), runId, actorId,
      approvalId: p.approval_id, predecessorRetirementDigest: p.retirement_digest, reason,
      admissionId: a?.admission_id ?? null, reservationId: r?.reservation_id ?? null,
      scopeDigest: row.scope_digest, at, nonce: randomUUID() };
    const recordJson = canonical(record), retirementDigest = sha(recordJson);
    run('INSERT INTO retirements VALUES(?,?,?,?,?,?)', retirementDigest, runId, p.approval_id, a?.admission_id ?? null, r?.reservation_id ?? null, recordJson);
    if (r) run("UPDATE reservations SET state='retired',host_slot=NULL WHERE reservation_id=? AND state IN ('reserved','retiring')", r.reservation_id);
    if (a) run("UPDATE admissions SET state='retired' WHERE admission_id=?", a.admission_id);
    run('UPDATE approvals SET used=1 WHERE approval_id=?', p.approval_id);
    run("UPDATE runs SET state='retired',retirement_digest=? WHERE run_id=?", retirementDigest, runId);
    audit('retired', runId, { approvalId: p.approval_id, admissionId: a?.admission_id ?? null,
      reservationId: r?.reservation_id ?? null, retirementDigest, actorId, reason }, at);
    return { retirementDigest };
  }

  function retireApproval(runId: string, actorId: string, approvalId: string, reason: 'revoked' | 'expired') {
    const at = now();
    owned(runId, actorId);
    const p = get('SELECT * FROM approvals WHERE approval_id=? AND run_id=? AND actor_id=?', approvalId, runId, actorId) ?? fail('INVALID_APPROVAL');
    if (reason === 'expired' && at < Number(p.expires_at)) fail('NOT_EXPIRED');
    const a = get('SELECT * FROM admissions WHERE approval_id=?', approvalId);
    const r = a ? get('SELECT * FROM reservations WHERE admission_id=?', a.admission_id) : undefined;
    return retireInternal(runId, actorId, p, a, r, at, reason);
  }

  function assertReservedHostSlotActive(r: Row): void {
    if (r.state !== 'reserved' || r.admission_state !== 'reserved' || r.host_slot !== 1) fail('STALE_RESERVATION');
  }

  function assertPreparedHostBindingMatches(
    prepared: PreIntentBinding,
    hostBinding: DispatchHostBinding,
    runId: string,
    reservationId: string,
  ): void {
    if (prepared.ownerPid !== process.pid ||
        prepared.jobId !== hostBinding.jobId ||
        prepared.hostLockId !== hostBinding.hostLockId ||
        prepared.runDir !== hostBinding.runDir ||
        prepared.runId !== runId ||
        prepared.reservationId !== reservationId) {
      fail('HOST_BINDING_MISMATCH');
    }
  }

  function assertRecoveryBindingMatches(
    binding: RecoveryBinding,
    expected: {
      generation: string;
      runId: string;
      actorId: string;
      reservationId: string;
      admissionId: string | number | null;
      jobId: string | number | null;
      scopeDigest: string | number | null;
    },
  ): void {
    if (binding.generation !== expected.generation ||
        binding.runId !== expected.runId ||
        binding.actorId !== expected.actorId ||
        binding.reservationId !== expected.reservationId ||
        binding.admissionId !== expected.admissionId ||
        binding.jobId !== expected.jobId ||
        binding.scopeDigest !== expected.scopeDigest ||
        binding.lockPath !== COORDINATED_HOST_LOCK_PATH) {
      fail('RECOVERY_BINDING_MISMATCH');
    }
  }

  function assertRecoveryStateMatches(row: Row, r: Row, terminal: boolean): void {
    if (terminal) {
      if (r.host_slot !== null || !['succeeded', 'failed'].includes(String(r.state)) ||
          row.state !== r.state || r.admission_state !== r.state) {
        fail('RECOVERY_STATE_MISMATCH');
      }
      return;
    }
    if (!['dispatching', 'unknown'].includes(String(r.state)) ||
        r.admission_state !== r.state || row.state !== r.state || r.host_slot !== 1) {
      fail('RECOVERY_STATE_MISMATCH');
    }
  }

  function assertPreIntentBindingMatches(
    binding: PreIntentBinding,
    expected: {
      runId: string;
      actorId: string;
      reservationId: string;
      admissionId: string | number | null;
      scopeDigest: string | number | null;
    },
  ): void {
    if (binding.runId !== expected.runId ||
        binding.actorId !== expected.actorId ||
        binding.reservationId !== expected.reservationId ||
        binding.admissionId !== expected.admissionId ||
        binding.scopeDigest !== expected.scopeDigest ||
        binding.lockPath !== COORDINATED_HOST_LOCK_PATH ||
        binding.generation !== currentGeneration()) {
      fail('RECOVERY_BINDING_MISMATCH');
    }
  }

  function recoverySnapshot(runId: string, actorId: string, reservationId: string) {
    const row = owned(runId, actorId), r = reservation(runId, reservationId);
    const stored = get('SELECT binding_json FROM dispatch_bindings WHERE reservation_id=?', reservationId) ?? fail('RECOVERY_BINDING_MISSING');
    const binding = JSON.parse(String(stored.binding_json)) as RecoveryBinding;
    const generation = currentGeneration();
    const a = admission(runId, String(r.admission_id));
    assertRecoveryBindingMatches(binding, {
      generation,
      runId,
      actorId,
      reservationId,
      admissionId: r.admission_id,
      jobId: a.job_id,
      scopeDigest: row.scope_digest,
    });
    const receipt = get('SELECT * FROM recovery_receipts WHERE reservation_id=?', reservationId);
    const terminal = receipt?.release_json !== null && receipt?.release_json !== undefined;
    assertRecoveryStateMatches(row, r, terminal);
    return { binding: Object.freeze(binding), receipt, terminal };
  }

  return {
    createRun(input: { actorId: string; scope: unknown }) {
      keys(input, ['actorId', 'scope']);
      const actorId = id(input.actorId);
      if (!input.scope || typeof input.scope !== 'object' || Array.isArray(input.scope)) fail('INVALID_SCOPE');
      const productionRunId = id((input.scope as Record<string, unknown>).productionRunId);
      const scopeJson = canonical(input.scope);
      if (Buffer.byteLength(scopeJson) > 1024 * 1024) fail('SCOPE_TOO_LARGE');
      const scopeDigest = sha(scopeJson), runId = randomUUID();
      return transaction(() => {
        const at = now();
        const existing = get('SELECT * FROM runs WHERE production_run_id=?', productionRunId);
        if (existing) {
          if (existing.actor_id !== actorId || existing.scope_digest !== scopeDigest) fail('PRODUCTION_RUN_CONFLICT');
          return { runId: String(existing.run_id), scopeDigest };
        }
        run('INSERT INTO runs VALUES(?,?,?,?,?,?,NULL)', runId, productionRunId, actorId, scopeJson, scopeDigest, 'created');
        audit('run-created', runId, { actorId, scopeDigest }, at);
        return { runId, scopeDigest };
      });
    },
    issueApproval(input: { runId: string; actorId: string; expiresAt: number; retirementDigest?: string }) {
      keys(input, ['runId', 'actorId', 'expiresAt'], ['retirementDigest']);
      const runId = id(input.runId), actorId = id(input.actorId), expiresAt = timestamp(input.expiresAt);
      const retirementDigest = input.retirementDigest === undefined ? null : digest(input.retirementDigest);
      return transaction(() => {
        const at = now(), row = owned(runId, actorId);
        if (expiresAt <= at) fail('EXPIRED');
        if (row.state !== 'created' && row.state !== 'retired') fail('INVALID_STATE');
        if ((row.retirement_digest ?? null) !== retirementDigest) fail('RETIREMENT_MISMATCH');
        const approvalId = randomUUID();
        run('INSERT INTO approvals VALUES(?,?,?,?,?,?,?,0)', approvalId, runId, actorId, row.scope_digest, at, expiresAt, retirementDigest);
        setRun(runId, 'approved');
        audit('approval-issued', runId, { approvalId, actorId, expiresAt, retirementDigest }, at);
        return { approvalId };
      });
    },
    admit(input: { runId: string; actorId: string; approvalId: string; idempotencyKey: string; requestDigest: string }) {
      keys(input, ['runId', 'actorId', 'approvalId', 'idempotencyKey', 'requestDigest']);
      const runId = id(input.runId), actorId = id(input.actorId), approvalId = id(input.approvalId);
      const key = id(input.idempotencyKey), requestDigest = digest(input.requestDigest);
      return transaction(() => {
        const at = now(), row = owned(runId, actorId);
        if (requestDigest !== executionAdmissionRequestDigest(runId, String(row.scope_digest), approvalId, key)) fail('REQUEST_MISMATCH');
        const previous = get('SELECT * FROM admissions WHERE run_id=? AND idempotency_key=?', runId, key);
        if (previous) {
          if (previous.approval_id !== approvalId || previous.request_digest !== requestDigest) fail('REPLAY_MISMATCH');
          // Returning the existing identity never changes its state or grants another dispatch.
          return { admissionId: String(previous.admission_id), jobId: String(previous.job_id) };
        }
        const p = get('SELECT * FROM approvals WHERE approval_id=? AND run_id=? AND actor_id=?', approvalId, runId, actorId) ?? fail('INVALID_APPROVAL');
        if (p.used !== 0 || row.state !== 'approved' || p.scope_digest !== row.scope_digest ||
            p.retirement_digest !== row.retirement_digest) fail('INVALID_APPROVAL');
        if (Number(p.expires_at) <= at) fail('EXPIRED');
        const admissionId = randomUUID(), jobId = randomUUID();
        run('INSERT INTO admissions VALUES(?,?,?,?,?,?,?)', admissionId, runId, approvalId, jobId, key, requestDigest, 'queued');
        run('UPDATE approvals SET used=1 WHERE approval_id=? AND used=0', approvalId);
        setRun(runId, 'queued');
        audit('admitted', runId, { admissionId, jobId, approvalId, requestDigest, actorId }, at);
        return { admissionId, jobId };
      });
    },
    reserve(input: { runId: string; actorId: string; admissionId: string }) {
      keys(input, ['runId', 'actorId', 'admissionId']);
      const runId = id(input.runId), actorId = id(input.actorId), admissionId = id(input.admissionId);
      return transaction(() => {
        const at = now(); owned(runId, actorId);
        const a = admission(runId, admissionId);
        if (a.state !== 'queued') fail('INVALID_STATE');
        if (Number(a.expires_at) <= at) fail('EXPIRED');
        if (get('SELECT reservation_id FROM reservations WHERE host_slot=1')) fail('HOST_BUSY');
        const reservationId = randomUUID();
        run('INSERT INTO reservations VALUES(?,?,?,?,1)', reservationId, admissionId, runId, 'reserved');
        run("UPDATE admissions SET state='reserved' WHERE admission_id=?", admissionId);
        setRun(runId, 'reserved');
        audit('reserved', runId, { reservationId, admissionId, actorId }, at);
        return { reservationId };
      });
    },
    /** Commit the intended lock identity before the worker can create it.
     * Recovery fences this reservation before checking the owner or lock. */
    prepareHostLock(input: { runId: string; reservationId: string; hostBinding: DispatchHostBinding }) {
      keys(input, ['runId', 'reservationId', 'hostBinding']);
      const runId = id(input.runId), reservationId = id(input.reservationId);
      const hostBinding = validateDispatchHostBinding(input.hostBinding);
      return transaction(() => {
        const r = reservation(runId, reservationId);
        assertReservedHostSlotActive(r);
        if (Number(r.expires_at) <= now()) fail('EXPIRED');
        const a = admission(runId, String(r.admission_id));
        const row = get('SELECT * FROM runs WHERE run_id=?', runId) ?? fail('RUN_NOT_FOUND');
        if (hostBinding.jobId !== a.job_id) fail('HOST_BINDING_MISMATCH');
        if (get('SELECT reservation_id FROM pre_intent_bindings WHERE reservation_id=?', reservationId)) fail('HOST_LOCK_ALREADY_PREPARED');
        const binding: PreIntentBinding = {
          ...hostBinding, generation: currentGeneration(),
          runId, actorId: String(row.actor_id), admissionId: String(r.admission_id), reservationId,
          scopeDigest: String(row.scope_digest), lockPath: COORDINATED_HOST_LOCK_PATH, ownerPid: process.pid,
        };
        run('INSERT INTO pre_intent_bindings VALUES(?,?)', reservationId, canonical(binding));
        audit('host-lock-prepared', runId, { reservationId, hostBinding, ownerPid: process.pid }, now());
      });
    },
    beginDispatch(input: { runId: string; reservationId: string; hostBinding: DispatchHostBinding }) {
      keys(input, ['runId', 'reservationId', 'hostBinding']);
      const runId = id(input.runId), reservationId = id(input.reservationId);
      const hostBinding = validateDispatchHostBinding(input.hostBinding);
      transaction(() => {
        const at = now(), r = reservation(runId, reservationId);
        assertReservedHostSlotActive(r);
        if (Number(r.expires_at) <= at) fail('EXPIRED');
        const row = get('SELECT * FROM runs WHERE run_id=?', runId) ?? fail('RUN_NOT_FOUND');
        const a = admission(runId, String(r.admission_id));
        if (hostBinding.jobId !== a.job_id) fail('HOST_BINDING_MISMATCH');
        const pre = get('SELECT binding_json FROM pre_intent_bindings WHERE reservation_id=?', reservationId) ?? fail('HOST_LOCK_NOT_PREPARED');
        const prepared = JSON.parse(String(pre.binding_json)) as PreIntentBinding;
        assertPreparedHostBindingMatches(prepared, hostBinding, runId, reservationId);
        const binding: RecoveryBinding = {
          ...hostBinding, generation: currentGeneration(),
          runId, actorId: String(row.actor_id), admissionId: String(r.admission_id), reservationId,
          scopeDigest: String(row.scope_digest), lockPath: COORDINATED_HOST_LOCK_PATH,
        };
        run('INSERT INTO dispatch_bindings VALUES(?,?)', reservationId, canonical(binding));
        run("UPDATE reservations SET state='dispatching' WHERE reservation_id=? AND state='reserved'", reservationId);
        run("UPDATE admissions SET state='dispatching' WHERE admission_id=?", r.admission_id);
        setRun(runId, 'dispatching');
        audit('dispatch-intent', runId, { reservationId, admissionId: r.admission_id, hostBinding }, at);
      });
    },
    getRecoveryBinding(input: { runId: string; actorId: string; reservationId: string }) {
      keys(input, ['runId', 'actorId', 'reservationId']);
      const runId = id(input.runId), actorId = id(input.actorId), reservationId = id(input.reservationId);
      return transaction(() => recoverySnapshot(runId, actorId, reservationId).binding);
    },
    // The verifier is installed by the server at open time. Requests cannot
    // supply a proof or choose the verifier or lock path.
    async prepareRecovery(input: { runId: string; actorId: string; reservationId: string }) {
      keys(input, ['runId', 'actorId', 'reservationId']);
      const runId = id(input.runId), actorId = id(input.actorId), reservationId = id(input.reservationId);
      const snapshot = transaction(() => recoverySnapshot(runId, actorId, reservationId));
      if (snapshot.receipt) return { binding: snapshot.binding, prepared: true as const, completed: snapshot.terminal };
      if (!options.recoveryVerifier) return fail('RECOVERY_VERIFIER_REQUIRED');
      const proof = await options.recoveryVerifier.verifyRecovery(snapshot.binding);
      return transaction(() => {
        const current = recoverySnapshot(runId, actorId, reservationId);
        if (canonical(current.binding) !== canonical(snapshot.binding)) fail('RECOVERY_BINDING_MISMATCH');
        if (!current.receipt) {
          const at = now(), verified = validateRecoveryProof(current.binding, proof, at);
          run('INSERT INTO recovery_receipts VALUES(?,?,NULL)', reservationId, canonical({ proof: verified, preparedAt: at }));
          audit('recovery-prepared', runId, { reservationId, proof: verified }, at);
        }
        return { binding: current.binding, prepared: true as const, completed: current.terminal };
      });
    },
    async completeRecovery(input: { runId: string; actorId: string; reservationId: string }) {
      keys(input, ['runId', 'actorId', 'reservationId']);
      const runId = id(input.runId), actorId = id(input.actorId), reservationId = id(input.reservationId);
      const snapshot = transaction(() => recoverySnapshot(runId, actorId, reservationId));
      if (!snapshot.receipt) return fail('RECOVERY_NOT_PREPARED');
      const saved = JSON.parse(String(snapshot.receipt.proof_json)) as { proof: import('./execution-authority-reconciliation.js').VerifiedRecoveryProof; preparedAt: number };
      const proof = validateRecoveryProof(snapshot.binding, saved.proof, saved.preparedAt);
      if (snapshot.terminal) return { outcome: proof.outcome, completed: true as const };
      if (!options.recoveryVerifier) return fail('RECOVERY_VERIFIER_REQUIRED');
      const release = await options.recoveryVerifier.verifyReleased(snapshot.binding, proof);
      return transaction(() => {
        const current = recoverySnapshot(runId, actorId, reservationId);
        if (canonical(current.binding) !== canonical(snapshot.binding) ||
            current.receipt?.proof_json !== snapshot.receipt?.proof_json) fail('RECOVERY_BINDING_MISMATCH');
        if (current.terminal) return { outcome: proof.outcome, completed: true as const };
        const at = now(), verified = validateLockRelease(current.binding, proof, release, at);
        run('UPDATE recovery_receipts SET release_json=? WHERE reservation_id=? AND release_json IS NULL', canonical(verified), reservationId);
        const r = reservation(runId, reservationId);
        run("UPDATE reservations SET state=?,host_slot=NULL WHERE reservation_id=? AND host_slot=1 AND state IN ('dispatching','unknown')", proof.outcome, reservationId);
        run('UPDATE admissions SET state=? WHERE admission_id=?', proof.outcome, r.admission_id);
        setRun(runId, proof.outcome);
        audit('recovery-completed', runId, { reservationId, outcome: proof.outcome, release: verified }, at);
        return { outcome: proof.outcome, completed: true as const };
      });
    },
    finish(input: { runId: string; reservationId: string; outcome: Outcome }) {
      keys(input, ['runId', 'reservationId', 'outcome']);
      const runId = id(input.runId), reservationId = id(input.reservationId), outcome = input.outcome;
      if (!['succeeded', 'failed', 'unknown'].includes(outcome)) fail('INVALID_OUTCOME');
      transaction(() => {
        const at = now(), r = reservation(runId, reservationId);
        if (get('SELECT reservation_id FROM recovery_receipts WHERE reservation_id=?', reservationId)) fail('RECOVERY_IN_PROGRESS');
        if (r.state !== 'dispatching' || r.admission_state !== 'dispatching') fail('INVALID_STATE');
        // Unknown retains the host slot. A crash after intent also retains it.
        run('UPDATE reservations SET state=?,host_slot=? WHERE reservation_id=?', outcome, outcome === 'unknown' ? 1 : null, reservationId);
        run('UPDATE admissions SET state=? WHERE admission_id=?', outcome, r.admission_id);
        setRun(runId, outcome);
        audit('finished', runId, { reservationId, outcome }, at);
      });
    },
    revokeApproval(input: { runId: string; actorId: string; approvalId: string }) {
      keys(input, ['runId', 'actorId', 'approvalId']);
      const runId = id(input.runId), actorId = id(input.actorId), approvalId = id(input.approvalId);
      return transaction(() => retireApproval(runId, actorId, approvalId, 'revoked'));
    },
    expireApproval(input: { runId: string; actorId: string; approvalId: string }) {
      keys(input, ['runId', 'actorId', 'approvalId']);
      const runId = id(input.runId), actorId = id(input.actorId), approvalId = id(input.approvalId);
      return transaction(() => retireApproval(runId, actorId, approvalId, 'expired'));
    },
    retire(input: { runId: string; actorId: string; admissionId: string }) {
      keys(input, ['runId', 'actorId', 'admissionId']);
      const runId = id(input.runId), actorId = id(input.actorId), admissionId = id(input.admissionId);
      return transaction(() => {
        const at = now(); owned(runId, actorId);
        const a = admission(runId, admissionId);
        if (a.state !== 'queued') fail('NOT_RETIRABLE');
        const p = get('SELECT * FROM approvals WHERE approval_id=?', a.approval_id) ?? fail('INVALID_APPROVAL');
        return retireInternal(runId, actorId, p, a, undefined, at, 'cancelled');
      });
    },
    recoverReservation(input: { runId: string; actorId: string; reservationId: string }) {
      keys(input, ['runId', 'actorId', 'reservationId']);
      const runId = id(input.runId), actorId = id(input.actorId), reservationId = id(input.reservationId);
      return transaction(() => {
        const at = now(); owned(runId, actorId);
        const r = reservation(runId, reservationId);
        const a = admission(runId, String(r.admission_id));
        const p = get('SELECT * FROM approvals WHERE approval_id=?', a.approval_id) ?? fail('INVALID_APPROVAL');
        return retireInternal(runId, actorId, p, a, r, at, 'reservation-recovered');
      });
    },
    beginPreIntentRecovery(input: { runId: string; actorId: string; reservationId: string }) {
      keys(input, ['runId', 'actorId', 'reservationId']);
      const runId = id(input.runId), actorId = id(input.actorId), reservationId = id(input.reservationId);
      return transaction(() => {
        const row = owned(runId, actorId), r = reservation(runId, reservationId);
        const pre = get('SELECT binding_json FROM pre_intent_bindings WHERE reservation_id=?', reservationId) ?? fail('HOST_LOCK_NOT_PREPARED');
        if (!['reserved', 'retiring'].includes(String(r.state)) || row.state !== r.state ||
            r.admission_state !== r.state || r.host_slot !== 1) fail('NOT_RETIRABLE');
        const binding = JSON.parse(String(pre.binding_json)) as PreIntentBinding;
        assertPreIntentBindingMatches(binding, {
          runId,
          actorId,
          reservationId,
          admissionId: r.admission_id,
          scopeDigest: row.scope_digest,
        });
        if (r.state === 'reserved') {
          run("UPDATE reservations SET state='retiring' WHERE reservation_id=?", reservationId);
          run("UPDATE admissions SET state='retiring' WHERE admission_id=?", r.admission_id);
          setRun(runId, 'retiring');
          audit('pre-intent-recovery-fenced', runId, { reservationId, bindingDigest: preIntentBindingDigest(binding) }, now());
        }
        return Object.freeze(binding);
      });
    },
    async completePreIntentRecovery(input: { runId: string; actorId: string; reservationId: string }) {
      keys(input, ['runId', 'actorId', 'reservationId']);
      const runId = id(input.runId), actorId = id(input.actorId), reservationId = id(input.reservationId);
      const snapshot = transaction(() => {
        const row = owned(runId, actorId), r = reservation(runId, reservationId);
        const pre = get('SELECT binding_json FROM pre_intent_bindings WHERE reservation_id=?', reservationId) ?? fail('HOST_LOCK_NOT_PREPARED');
        if (row.state !== 'retiring' || r.state !== 'retiring' || r.admission_state !== 'retiring' || r.host_slot !== 1) fail('NOT_RETIRABLE');
        return { binding: Object.freeze(JSON.parse(String(pre.binding_json)) as PreIntentBinding),
          bindingJson: String(pre.binding_json) };
      });
      if (!options.preIntentVerifier) return fail('PRE_INTENT_VERIFIER_REQUIRED');
      const release = await options.preIntentVerifier.verifyPreIntentReleased(snapshot.binding);
      if (!release || release.bindingDigest !== preIntentBindingDigest(snapshot.binding) ||
          typeof release.releaseReceiptDigest !== 'string' || !/^[a-f0-9]{64}$/.test(release.releaseReceiptDigest)) fail('PRE_INTENT_RELEASE_INVALID');
      return transaction(() => {
        const r = reservation(runId, reservationId);
        if (get('SELECT binding_json FROM pre_intent_bindings WHERE reservation_id=?', reservationId)?.binding_json !== snapshot.bindingJson ||
            r.state !== 'retiring') fail('RECOVERY_BINDING_MISMATCH');
        const a = get('SELECT * FROM admissions WHERE admission_id=?', r.admission_id) ?? fail('ADMISSION_NOT_FOUND');
        const p = get('SELECT * FROM approvals WHERE approval_id=?', a.approval_id) ?? fail('INVALID_APPROVAL');
        audit('pre-intent-release-verified', runId, { reservationId, ...release }, now());
        return retireInternal(runId, actorId, p, a, r, now(), 'reservation-recovered', true);
      });
    },
    getRun(runId: string, actorId: string) {
      return transaction(() => {
        const row = owned(runId, actorId);
        return { runId: String(row.run_id), actorId: String(row.actor_id), scope: JSON.parse(String(row.scope_json)) as unknown,
          scopeDigest: String(row.scope_digest), state: String(row.state) as RunState,
          retirementDigest: row.retirement_digest === null ? null : String(row.retirement_digest) };
      });
    },
    /** Discover durable identities after a lost execute response. The owner
     * can inspect the latest admission and reservation without guessing IDs.
     * This projection is read in the same transaction as the run state. */
    getRunStatus(runId: string, actorId: string) {
      return transaction(() => {
        const row = owned(runId, actorId);
        const pending = row.state === 'approved' ? get(
          'SELECT approval_id,expires_at FROM approvals WHERE run_id=? AND actor_id=? AND used=0 ORDER BY rowid DESC LIMIT 1',
          runId, actorId) : undefined;
        const a = get('SELECT admission_id,job_id,state FROM admissions WHERE run_id=? ORDER BY rowid DESC LIMIT 1', runId);
        const r = a ? get('SELECT reservation_id,state FROM reservations WHERE admission_id=?', a.admission_id) : undefined;
        return {
          runId: String(row.run_id), actorId: String(row.actor_id), scope: JSON.parse(String(row.scope_json)) as unknown,
          scopeDigest: String(row.scope_digest), state: String(row.state) as RunState,
          retirementDigest: row.retirement_digest === null ? null : String(row.retirement_digest),
          ...(pending ? { pendingApprovalId: String(pending.approval_id), approvalExpiresAt: Number(pending.expires_at) } : {}),
          admissionId: a ? String(a.admission_id) : null, jobId: a ? String(a.job_id) : null,
          admissionState: a ? String(a.state) : null,
          reservationId: r ? String(r.reservation_id) : null, reservationState: r ? String(r.state) : null,
        };
      });
    },
    getAdmission(runId: string, actorId: string, admissionId: string) {
      return transaction(() => {
        owned(runId, actorId);
        const a = admission(runId, admissionId);
        const p = get('SELECT * FROM approvals WHERE approval_id=?', a.approval_id!) ?? fail('INVALID_APPROVAL');
        return { admissionId: String(a.admission_id), jobId: String(a.job_id), approvalId: String(a.approval_id),
          requestDigest: String(a.request_digest), issuedAt: Number(p.issued_at), expiresAt: Number(p.expires_at), state: String(a.state) };
      });
    },
    close() { if (!closed) { db.close(); closed = true; } }
  };
}

const NON_QUIESCENT_RUN_STATES = ['reserved', 'retiring', 'dispatching', 'unknown'] as const;

function assertCanonicalAbsolutePath(value: string): string {
  if (typeof value !== 'string' || !isAbsolute(value) || resolve(value) !== value) {
    fail('INVALID_OPTIONS');
  }
  return value;
}

function assertIntegrityAndQuiescence(db: DatabaseSync): void {
  const integrityRows = db.prepare('PRAGMA integrity_check').all() as Row[];
  if (integrityRows.length !== 1 || integrityRows[0]?.integrity_check !== 'ok') {
    fail('INTEGRITY_CHECK_FAILED');
  }
  const idRow = db.prepare('SELECT * FROM identity WHERE singleton=1').get() as Row | undefined;
  if (!idRow || idRow.version !== 4 || typeof idRow.generation !== 'string') {
    fail('IDENTITY_MISMATCH');
  }
  const activeRun = db.prepare(
    `SELECT run_id, state FROM runs WHERE state IN (${NON_QUIESCENT_RUN_STATES.map(() => '?').join(',')}) LIMIT 1`,
  ).get(...NON_QUIESCENT_RUN_STATES) as Row | undefined;
  if (activeRun) {
    throw new Error(
      `EXECUTION_AUTHORITY_NOT_QUIESCENT: run ${String(activeRun.run_id)} is in non-terminal state '${String(activeRun.state)}'`,
    );
  }
  const activeReservation = db.prepare(
    `SELECT reservation_id, state, host_slot FROM reservations WHERE host_slot IS NOT NULL OR state IN (${NON_QUIESCENT_RUN_STATES.map(() => '?').join(',')}) LIMIT 1`,
  ).get(...NON_QUIESCENT_RUN_STATES) as Row | undefined;
  if (activeReservation) {
    throw new Error(
      `EXECUTION_AUTHORITY_NOT_QUIESCENT: reservation ${String(activeReservation.reservation_id)} is still active (state='${String(activeReservation.state)}')`,
    );
  }
  const incompleteReceipt = db.prepare(
    'SELECT reservation_id FROM recovery_receipts WHERE release_json IS NULL LIMIT 1',
  ).get() as Row | undefined;
  if (incompleteReceipt) {
    throw new Error(
      `EXECUTION_AUTHORITY_NOT_QUIESCENT: recovery receipt for reservation ${String(incompleteReceipt.reservation_id)} is incomplete`,
    );
  }
}

function openVerifiedAuthorityDbForOfflineInspection(sourceRoot: string): { db: DatabaseSync; dbPath: string } {
  const root = assertCanonicalAbsolutePath(sourceRoot);
  if (!existsSync(root)) fail('NOT_INITIALIZED');
  const rootStat = privateDirectory(root);
  const dbPath = join(root, 'execution-authority-v1.sqlite');
  if (!existsSync(dbPath)) fail('NOT_INITIALIZED');
  const dbStat = privateDatabase(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
    const row = db.prepare('SELECT * FROM identity WHERE singleton=1').get() as Row | undefined;
    if (!row || row.version !== 4 || row.root !== root ||
        row.root_dev !== String(rootStat.dev) || row.root_ino !== String(rootStat.ino) ||
        row.db_dev !== String(dbStat.dev) || row.db_ino !== String(dbStat.ino) ||
        typeof row.generation !== 'string') {
      fail('IDENTITY_MISMATCH');
    }
    const mode = db.prepare('PRAGMA journal_mode').get() as Row | undefined;
    if (!mode || mode.journal_mode !== 'wal') fail('JOURNAL_MODE');
    assertIntegrityAndQuiescence(db);
    return { db, dbPath };
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Verifies offline that execution-authority-v1 passes integrity checks and has no
 * non-quiescent runs, active host reservations, or incomplete recovery receipts.
 */
export function assertExecutionAuthorityQuiescentForBackup(sourceRoot: string): void {
  const { db } = openVerifiedAuthorityDbForOfflineInspection(sourceRoot);
  db.close();
}

/**
 * Produces a self-contained SQLite snapshot via VACUUM INTO so WAL frames are
 * committed into a single verified file without copying WAL/SHM sidecars.
 */
export function snapshotExecutionAuthorityForBackup(sourceRoot: string, destinationDbPath: string): void {
  const dest = assertCanonicalAbsolutePath(destinationDbPath);
  if (existsSync(dest)) {
    throw new Error('EXECUTION_AUTHORITY_SNAPSHOT_DESTINATION_EXISTS');
  }
  const { db } = openVerifiedAuthorityDbForOfflineInspection(sourceRoot);
  try {
    const escaped = dest.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    db.close();
  }
  chmodSync(dest, 0o600);
}

/**
 * Validates a staged execution-authority SQLite file before atomic restore publish.
 */
export function validateStagedExecutionAuthority(dbPath: string): void {
  const target = assertCanonicalAbsolutePath(dbPath);
  privateDatabase(target);
  const db = new DatabaseSync(target);
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
    assertIntegrityAndQuiescence(db);
  } finally {
    db.close();
  }
}

/**
 * Restore-only offline helper: after staging publishes to the target dataRoot under
 * the exclusive data lease, verifies integrity, re-binds the singleton identity row
 * to the restored directory and database inodes with a fresh generation, and retires
 * any remaining non-terminal authorizations while preserving immutable audit and
 * retirement rows.
 */
export function rebindRestoredExecutionAuthority(authorityRoot: string, nowFn: () => number = Date.now): void {
  const root = assertCanonicalAbsolutePath(authorityRoot);
  const rootStat = privateDirectory(root);
  const dbPath = join(root, 'execution-authority-v1.sqlite');
  const dbStat = privateDatabase(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
    assertIntegrityAndQuiescence(db);
    db.exec('PRAGMA journal_mode=WAL;');
    const mode = db.prepare('PRAGMA journal_mode').get() as Row | undefined;
    if (!mode || mode.journal_mode !== 'wal') fail('JOURNAL_MODE');
    if ((db.prepare('PRAGMA synchronous').get() as Row | undefined)?.synchronous !== 2) fail('SYNC_MODE');

    const freshGeneration = randomUUID();
    const at = timestamp(nowFn());
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        'UPDATE identity SET root=?, root_dev=?, root_ino=?, db_dev=?, db_ino=?, generation=? WHERE singleton=1',
      ).run(root, String(rootStat.dev), String(rootStat.ino), String(dbStat.dev), String(dbStat.ino), freshGeneration);

      // Retire any remaining pre-restore approved/queued runs so no pre-restore
      // authorization can be replayed after restore.
      const pendingRuns = db.prepare(
        "SELECT * FROM runs WHERE state IN ('approved', 'queued')",
      ).all() as Row[];
      for (const runRow of pendingRuns) {
        const runId = String(runRow.run_id);
        const actorId = String(runRow.actor_id);
        const queuedAdmission = db.prepare(
          "SELECT * FROM admissions WHERE run_id=? AND state='queued' ORDER BY rowid DESC LIMIT 1",
        ).get(runId) as Row | undefined;
        const approvalRow = queuedAdmission
          ? (db.prepare('SELECT * FROM approvals WHERE approval_id=?').get(queuedAdmission.approval_id) as Row | undefined)
          : (db.prepare('SELECT * FROM approvals WHERE run_id=? AND used=0 ORDER BY rowid DESC LIMIT 1').get(runId) as Row | undefined);
        if (approvalRow) {
          const record = {
            generation: freshGeneration,
            runId,
            actorId,
            approvalId: approvalRow.approval_id,
            predecessorRetirementDigest: approvalRow.retirement_digest,
            reason: 'restore-fenced',
            admissionId: queuedAdmission?.admission_id ?? null,
            reservationId: null,
            scopeDigest: runRow.scope_digest,
            at,
            nonce: randomUUID(),
          };
          const recordJson = canonical(record);
          const retirementDigest = sha(recordJson);
          db.prepare('INSERT INTO retirements VALUES(?,?,?,?,?,?)').run(
            retirementDigest,
            runId,
            approvalRow.approval_id,
            queuedAdmission?.admission_id ?? null,
            null,
            recordJson,
          );
          if (queuedAdmission) {
            db.prepare("UPDATE admissions SET state='retired' WHERE admission_id=?").run(queuedAdmission.admission_id);
          }
          db.prepare('UPDATE approvals SET used=1 WHERE approval_id=?').run(approvalRow.approval_id);
          db.prepare("UPDATE runs SET state='retired', retirement_digest=? WHERE run_id=?").run(retirementDigest, runId);
          db.prepare('INSERT INTO audit(at,event,run_id,detail) VALUES(?,?,?,?)').run(
            at,
            'retired',
            runId,
            canonical({
              approvalId: approvalRow.approval_id,
              admissionId: queuedAdmission?.admission_id ?? null,
              reservationId: null,
              retirementDigest,
              actorId,
              reason: 'restore-fenced',
            }),
          );
        }
      }
      db.prepare('UPDATE approvals SET used=1 WHERE used=0').run();
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore rollback error */ }
      throw error;
    }
  } finally {
    db.close();
  }
  chmodSync(dbPath, 0o600);
  // Confirm the restored authority opens cleanly under normal runtime identity verification.
  const verified = openExecutionAuthority({ dataRoot: root, now: nowFn });
  verified.close();
}
