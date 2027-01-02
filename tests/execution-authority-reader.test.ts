import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  executionAdmissionRequestDigest,
  inspectExecutionAuthority,
  openExecutionAuthority,
  openExecutionAuthorityReader,
  type ExecutionAuthorityReader,
} from '../src/server/execution-authority-store.ts';
import { registerExecutionAuthorityRoutes } from '../src/server/execution-authority-routes.ts';
import { captureRawBodyText } from '../src/server/strict-json-preflight.ts';
import { assertBackupReady } from '../src/server/r03/backup-readiness.ts';

function tempDir(t: test.TestContext, prefix = 'folioweave-ea-reader-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  t.after(() => {
    try { chmodSync(dir, 0o700); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function seedDispatchedRun(dataRoot: string) {
  const store = openExecutionAuthority({ dataRoot, initialize: true, now: () => 10_000 });
  try {
    const scope = { productionRunId: 'prod-reader-1', issue: '2027-01' };
    const { runId, scopeDigest } = store.createRun({ actorId: 'editor-1', scope });
    const { approvalId } = store.issueApproval({ runId, actorId: 'editor-1', expiresAt: 60_000 });
    const idempotencyKey = 'idem-reader-1';
    const requestDigest = executionAdmissionRequestDigest(runId, scopeDigest, approvalId, idempotencyKey);
    const { admissionId, jobId } = store.admit({
      runId,
      actorId: 'editor-1',
      approvalId,
      idempotencyKey,
      requestDigest,
    });
    const { reservationId } = store.reserve({ runId, actorId: 'editor-1', admissionId });
    const hostBinding = {
      jobId,
      hostLockId: 'lock-reader-1',
      runDir: join(dataRoot, 'run-dir-1'),
    };
    store.prepareHostLock({ runId, reservationId, hostBinding });
    store.beginDispatch({ runId, reservationId, hostBinding });
    return { runId, scopeDigest, approvalId, admissionId, jobId, reservationId, hostBinding };
  } finally {
    store.close();
  }
}

// Compile-time verification that ExecutionAuthorityReader exposes no mutating methods.
function _assertReaderTypeHasNoMutators(reader: ExecutionAuthorityReader): void {
  void reader.recoveryState;
  void reader.getRun;
  void reader.getRunStatus;
  void reader.getAdmission;
  void reader.getRecoveryBinding;
  void reader.inspectState;
  void reader.close;
  // @ts-expect-error ExecutionAuthorityReader must not expose createRun
  void reader.createRun;
  // @ts-expect-error ExecutionAuthorityReader must not expose issueApproval
  void reader.issueApproval;
  // @ts-expect-error ExecutionAuthorityReader must not expose admit
  void reader.admit;
  // @ts-expect-error ExecutionAuthorityReader must not expose reserve
  void reader.reserve;
  // @ts-expect-error ExecutionAuthorityReader must not expose beginDispatch
  void reader.beginDispatch;
  // @ts-expect-error ExecutionAuthorityReader must not expose finish
  void reader.finish;
}
void _assertReaderTypeHasNoMutators;

test('openExecutionAuthorityReader exposes only read-only methods and enforces identity/lifecycle invariants', (t) => {
  const dir = tempDir(t);
  const authorityRoot = join(dir, 'execution-authority-v1');
  assert.throws(() => openExecutionAuthorityReader({ dataRoot: authorityRoot }), /EXECUTION_AUTHORITY_NOT_INITIALIZED/);
  assert.throws(
    () => openExecutionAuthorityReader({ dataRoot: 'relative/path' }),
    /EXECUTION_AUTHORITY_INVALID_OPTIONS/,
  );
  assert.throws(
    () => openExecutionAuthorityReader({ dataRoot: authorityRoot, initialize: true } as unknown as { dataRoot: string }),
    /EXECUTION_AUTHORITY_INVALID_INPUT/,
  );

  seedDispatchedRun(authorityRoot);
  const reader = openExecutionAuthorityReader({ dataRoot: authorityRoot });
  try {
    assert.deepEqual(
      Object.keys(reader).sort(),
      ['close', 'getAdmission', 'getRecoveryBinding', 'getRun', 'getRunStatus', 'inspectState', 'recoveryState'],
    );
    for (const mutator of [
      'createRun',
      'issueApproval',
      'admit',
      'reserve',
      'prepareHostLock',
      'beginDispatch',
      'prepareRecovery',
      'completeRecovery',
      'finish',
      'revokeApproval',
      'expireApproval',
      'retire',
      'recoverReservation',
      'beginPreIntentRecovery',
      'completePreIntentRecovery',
    ]) {
      assert.equal(Object.hasOwn(reader, mutator), false, `reader must not expose ${mutator}`);
    }
  } finally {
    reader.close();
  }

  assert.throws(() => reader.recoveryState(), /EXECUTION_AUTHORITY_CLOSED_OR_UNCERTAIN/);

  // Copied database must still fail identity verification on the reader.
  const copyRoot = join(dir, 'copied-authority');
  cpSync(authorityRoot, copyRoot, { recursive: true });
  chmodSync(copyRoot, 0o700);
  chmodSync(join(copyRoot, 'execution-authority-v1.sqlite'), 0o600);
  assert.throws(() => openExecutionAuthorityReader({ dataRoot: copyRoot }), /EXECUTION_AUTHORITY_IDENTITY_MISMATCH/);
});

test('openExecutionAuthorityReader executes non-locking BEGIN DEFERRED reads during an active BEGIN IMMEDIATE writer lock', (t) => {
  const dir = tempDir(t);
  const authorityRoot = join(dir, 'execution-authority-v1');
  const seeded = seedDispatchedRun(authorityRoot);
  const dbPath = join(authorityRoot, 'execution-authority-v1.sqlite');

  const rawWriter = new DatabaseSync(dbPath);
  t.after(() => {
    try { rawWriter.exec('ROLLBACK'); } catch { /* ignore */ }
    try { rawWriter.close(); } catch { /* ignore */ }
  });

  rawWriter.exec('BEGIN IMMEDIATE');
  rawWriter.prepare(
    'INSERT INTO runs VALUES(?,?,?,?,?,?,NULL)',
  ).run('uncommitted-run', 'prod-uncommitted', 'editor-1', '{}', '0'.repeat(64), 'created');

  const reader = openExecutionAuthorityReader({ dataRoot: authorityRoot });
  try {
    assert.deepEqual(reader.recoveryState(), { pending: true, hasHistory: true });
    const run = reader.getRun(seeded.runId, 'editor-1');
    assert.equal(run.state, 'dispatching');
    const status = reader.getRunStatus(seeded.runId, 'editor-1');
    assert.equal(status.admissionId, seeded.admissionId);
    assert.equal(status.reservationId, seeded.reservationId);
    const admission = reader.getAdmission(seeded.runId, 'editor-1', seeded.admissionId);
    assert.equal(admission.jobId, seeded.jobId);
    const binding = reader.getRecoveryBinding({
      runId: seeded.runId,
      actorId: 'editor-1',
      reservationId: seeded.reservationId,
    });
    assert.equal(binding.hostLockId, 'lock-reader-1');
    const inspection = reader.inspectState();
    assert.equal(inspection.tableRowCounts.runs, 1);
    assert.throws(() => reader.getRun('uncommitted-run', 'editor-1'), /EXECUTION_AUTHORITY_RUN_NOT_FOUND/);
  } finally {
    reader.close();
  }

  rawWriter.exec('COMMIT');
  rawWriter.close();

  const afterCommit = openExecutionAuthorityReader({ dataRoot: authorityRoot });
  try {
    assert.equal(afterCommit.inspectState().tableRowCounts.runs, 2);
  } finally {
    afterCommit.close();
  }
});

test('openExecutionAuthorityReader succeeds on read-only file and directory permissions', (t) => {
  const dir = tempDir(t);
  const authorityRoot = join(dir, 'execution-authority-v1');
  const seeded = seedDispatchedRun(authorityRoot);
  const dbPath = join(authorityRoot, 'execution-authority-v1.sqlite');

  t.after(() => {
    try { chmodSync(authorityRoot, 0o700); } catch { /* ignore */ }
    try { chmodSync(dbPath, 0o600); } catch { /* ignore */ }
  });

  // Case 1: read-only SQLite file (0o400) inside read-only directory (0o500)
  chmodSync(dbPath, 0o400);
  chmodSync(authorityRoot, 0o500);
  const roDirReader = openExecutionAuthorityReader({ dataRoot: authorityRoot });
  try {
    assert.equal(roDirReader.getRunStatus(seeded.runId, 'editor-1').state, 'dispatching');
    assert.equal(roDirReader.recoveryState().pending, true);
    assert.equal(roDirReader.inspectState().tableRowCounts.runs, 1);
  } finally {
    roDirReader.close();
  }
  assert.deepEqual(readdirSync(authorityRoot).sort(), ['execution-authority-v1.sqlite']);

  // Case 2: read-only SQLite file (0o400) inside writable directory (0o700)
  chmodSync(authorityRoot, 0o700);
  const roFileReader = openExecutionAuthorityReader({ dataRoot: authorityRoot });
  try {
    assert.equal(roFileReader.getRun(seeded.runId, 'editor-1').runId, seeded.runId);
  } finally {
    roFileReader.close();
  }
});

test('assertBackupReady and inspectExecutionAuthority never create WAL/SHM sidecars on cold backup preflight', async (t) => {
  const sourceRoot = tempDir(t, 'folioweave-ea-backup-');
  const authorityRoot = join(sourceRoot, 'execution-authority-v1');
  const receiptsRoot = join(authorityRoot, 'recovery-receipts');

  const store = openExecutionAuthority({ dataRoot: authorityRoot, initialize: true, now: () => 10_000 });
  mkdirSync(receiptsRoot, { recursive: true, mode: 0o700 });
  const { runId, scopeDigest } = store.createRun({ actorId: 'editor-1', scope: { productionRunId: 'prod-backup-1' } });
  const { approvalId } = store.issueApproval({ runId, actorId: 'editor-1', expiresAt: 60_000 });
  const requestDigest = executionAdmissionRequestDigest(runId, scopeDigest, approvalId, 'idem-backup-1');
  const { admissionId, jobId } = store.admit({ runId, actorId: 'editor-1', approvalId, idempotencyKey: 'idem-backup-1', requestDigest });
  const { reservationId } = store.reserve({ runId, actorId: 'editor-1', admissionId });
  const hostBinding = { jobId, hostLockId: 'lock-backup-1', runDir: join(sourceRoot, 'run-1') };
  store.prepareHostLock({ runId, reservationId, hostBinding });
  store.beginDispatch({ runId, reservationId, hostBinding });
  store.finish({ runId, reservationId, outcome: 'succeeded' });
  store.close();

  const dbPath = join(authorityRoot, 'execution-authority-v1.sqlite');
  assert.equal(existsSync(`${dbPath}-wal`), false);
  assert.equal(existsSync(`${dbPath}-shm`), false);

  const inspection = inspectExecutionAuthority(authorityRoot);
  assert.equal(inspection.tableRowCounts.runs, 1);
  assert.equal(existsSync(`${dbPath}-wal`), false, 'inspectExecutionAuthority must not create -wal');
  assert.equal(existsSync(`${dbPath}-shm`), false, 'inspectExecutionAuthority must not create -shm');

  await assertBackupReady(sourceRoot);
  assert.equal(existsSync(`${dbPath}-wal`), false, 'assertBackupReady must not create -wal');
  assert.equal(existsSync(`${dbPath}-shm`), false, 'assertBackupReady must not create -shm');

  // Pending work must still be rejected cleanly without creating sidecars.
  const writer = openExecutionAuthority({ dataRoot: authorityRoot, now: () => 20_000 });
  const pendingRun = writer.createRun({ actorId: 'editor-1', scope: { productionRunId: 'prod-backup-2' } });
  const pendingApproval = writer.issueApproval({ runId: pendingRun.runId, actorId: 'editor-1', expiresAt: 90_000 });
  const pendingDigest = executionAdmissionRequestDigest(
    pendingRun.runId,
    pendingRun.scopeDigest,
    pendingApproval.approvalId,
    'idem-backup-2',
  );
  writer.admit({
    runId: pendingRun.runId,
    actorId: 'editor-1',
    approvalId: pendingApproval.approvalId,
    idempotencyKey: 'idem-backup-2',
    requestDigest: pendingDigest,
  });
  writer.close();

  assert.equal(existsSync(`${dbPath}-wal`), false);
  assert.equal(existsSync(`${dbPath}-shm`), false);
  await assert.rejects(assertBackupReady(sourceRoot), /BACKUP_NATIVE_WORK_PENDING/);
  assert.equal(existsSync(`${dbPath}-wal`), false, 'assertBackupReady rejection must not create -wal');
  assert.equal(existsSync(`${dbPath}-shm`), false, 'assertBackupReady rejection must not create -shm');
});

test('registerExecutionAuthorityRoutes routes READ_ONLY_ACTIONS through openReader without writer locks or runWriterOperation', async (t) => {
  const dir = tempDir(t, 'folioweave-ea-routes-');
  const authorityRoot = join(dir, 'execution-authority-v1');
  const seeded = seedDispatchedRun(authorityRoot);
  const dbPath = join(authorityRoot, 'execution-authority-v1.sqlite');

  let openReaderCalls = 0;
  let openAuthorityCalls = 0;
  let assertWritableCalls = 0;
  let runWriterOperationCalls = 0;

  const app = express();
  app.use(express.json({ verify: captureRawBodyText }));
  registerExecutionAuthorityRoutes(app, {
    authenticate: () => 'editor-1',
    resolveScope: async () => ({ productionRunId: 'unused' }),
    openReader: () => {
      openReaderCalls += 1;
      return openExecutionAuthorityReader({ dataRoot: authorityRoot });
    },
    openAuthority: () => {
      openAuthorityCalls += 1;
      throw new Error('UNEXPECTED_OPEN_AUTHORITY_FOR_READ_ONLY_ACTION');
    },
    assertWritable: () => {
      assertWritableCalls += 1;
      throw new Error('UNEXPECTED_ASSERT_WRITABLE_FOR_READ_ONLY_ACTION');
    },
    runWriterOperation: async (operation) => {
      runWriterOperationCalls += 1;
      return operation();
    },
    execute: async () => ({ ok: true }),
  });

  const listener = app.listen(0, '127.0.0.1');
  t.after(async () => {
    if (listener.listening) await new Promise<void>((resolve) => listener.close(() => resolve()));
  });
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');

  // Hold an active SQLite BEGIN IMMEDIATE write lock concurrently with read-only HTTP routes.
  const rawWriter = new DatabaseSync(dbPath);
  t.after(() => {
    try { rawWriter.exec('ROLLBACK'); } catch { /* ignore */ }
    try { rawWriter.close(); } catch { /* ignore */ }
  });
  rawWriter.exec('BEGIN IMMEDIATE');

  const statusResponse = await fetch(`http://127.0.0.1:${address.port}/api/operations/execution-authority/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ runId: seeded.runId }),
  });
  assert.equal(statusResponse.status, 200);
  const statusPayload = await statusResponse.json() as { runId: string; state: string; reservationId: string };
  assert.equal(statusPayload.runId, seeded.runId);
  assert.equal(statusPayload.state, 'dispatching');
  assert.equal(statusPayload.reservationId, seeded.reservationId);

  const bindingResponse = await fetch(`http://127.0.0.1:${address.port}/api/operations/execution-authority/recovery-binding`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ runId: seeded.runId, reservationId: seeded.reservationId }),
  });
  assert.equal(bindingResponse.status, 200);
  const bindingPayload = await bindingResponse.json() as { hostLockId: string; reservationId: string };
  assert.equal(bindingPayload.hostLockId, 'lock-reader-1');
  assert.equal(bindingPayload.reservationId, seeded.reservationId);

  assert.equal(openReaderCalls, 2);
  assert.equal(openAuthorityCalls, 0);
  assert.equal(assertWritableCalls, 0);
  assert.equal(runWriterOperationCalls, 0);
});
