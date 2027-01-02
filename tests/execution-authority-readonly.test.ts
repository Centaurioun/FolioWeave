import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import {
  executionAdmissionRequestDigest,
  inspectExecutionAuthority,
  openExecutionAuthority,
} from '../src/server/execution-authority-store.ts';
import { registerExecutionAuthorityRoutes } from '../src/server/execution-authority-routes.ts';
import { captureRawBodyText } from '../src/server/strict-json-preflight.ts';
import { assertBackupReady } from '../src/server/r03/backup-readiness.ts';
import { createApplicationBackup } from '../src/server/r03/backup-archive.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';

const actorId = 'actor-readonly';
const dummyDigest = 'a'.repeat(64);

function makeTempRoot(t: test.TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fw-authority-ro-')));
  t.after(() => {
    try {
      chmodSync(dir, 0o700);
      for (const entry of readdirSync(dir)) {
        try {
          chmodSync(join(dir, entry), 0o700);
        } catch {
          // Best-effort cleanup for read-only subdirectories/files.
        }
      }
    } catch {
      // Ignore cleanup chmod errors.
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function seedDispatchedRun(dataRoot: string) {
  const store = openExecutionAuthority({ dataRoot, initialize: true });
  try {
    const scope = { productionRunId: randomUUID(), projectId: 'synthetic-ro' };
    const run = store.createRun({ actorId, scope });
    const approval = store.issueApproval({ runId: run.runId, actorId, expiresAt: Date.now() + 600_000 });
    const idempotencyKey = 'key-ro-1';
    const requestDigest = executionAdmissionRequestDigest(run.runId, run.scopeDigest, approval.approvalId, idempotencyKey);
    const admission = store.admit({
      runId: run.runId,
      actorId,
      approvalId: approval.approvalId,
      idempotencyKey,
      requestDigest,
    });
    const reservation = store.reserve({ runId: run.runId, actorId, admissionId: admission.admissionId });
    const hostBinding = {
      jobId: admission.jobId,
      hostLockId: 'synthetic-ro-lock',
      runDir: '/tmp/fw-synthetic-ro-run',
    };
    store.prepareHostLock({ runId: run.runId, reservationId: reservation.reservationId, hostBinding });
    store.beginDispatch({ runId: run.runId, reservationId: reservation.reservationId, hostBinding });
    return { ...run, ...approval, ...admission, ...reservation, hostBinding };
  } finally {
    store.close();
  }
}

test('openExecutionAuthority rejects invalid readOnly option combinations', (t) => {
  const dir = makeTempRoot(t);
  assert.throws(
    () => openExecutionAuthority({ dataRoot: dir, readOnly: true, initialize: true }),
    /EXECUTION_AUTHORITY_INVALID_OPTIONS/,
  );
  assert.throws(
    () => openExecutionAuthority({ dataRoot: dir, readOnly: 'yes' as unknown as boolean }),
    /EXECUTION_AUTHORITY_INVALID_OPTIONS/,
  );
});

test('openExecutionAuthority({ readOnly: true }) rejects all mutating methods closed', async (t) => {
  const dir = makeTempRoot(t);
  const seeded = seedDispatchedRun(dir);

  const ro = openExecutionAuthority({ dataRoot: dir, readOnly: true });
  try {
    assert.throws(
      () => ro.createRun({ actorId, scope: { productionRunId: randomUUID() } }),
      /EXECUTION_AUTHORITY_READ_ONLY/,
    );
    assert.throws(
      () => ro.issueApproval({ runId: seeded.runId, actorId, expiresAt: Date.now() + 60_000 }),
      /EXECUTION_AUTHORITY_READ_ONLY/,
    );
    assert.throws(
      () => ro.admit({
        runId: seeded.runId,
        actorId,
        approvalId: seeded.approvalId,
        idempotencyKey: 'key-2',
        requestDigest: dummyDigest,
      }),
      /EXECUTION_AUTHORITY_READ_ONLY/,
    );
    assert.throws(
      () => ro.reserve({ runId: seeded.runId, actorId, admissionId: seeded.admissionId }),
      /EXECUTION_AUTHORITY_READ_ONLY/,
    );
    assert.throws(
      () => ro.prepareHostLock({ runId: seeded.runId, reservationId: seeded.reservationId, hostBinding: seeded.hostBinding }),
      /EXECUTION_AUTHORITY_READ_ONLY/,
    );
    assert.throws(
      () => ro.beginDispatch({ runId: seeded.runId, reservationId: seeded.reservationId, hostBinding: seeded.hostBinding }),
      /EXECUTION_AUTHORITY_READ_ONLY/,
    );
    assert.throws(
      () => ro.finish({ runId: seeded.runId, reservationId: seeded.reservationId, outcome: 'succeeded' }),
      /EXECUTION_AUTHORITY_READ_ONLY/,
    );
    assert.throws(
      () => ro.revokeApproval({ runId: seeded.runId, actorId, approvalId: seeded.approvalId }),
      /EXECUTION_AUTHORITY_READ_ONLY/,
    );
    assert.throws(
      () => ro.expireApproval({ runId: seeded.runId, actorId, approvalId: seeded.approvalId }),
      /EXECUTION_AUTHORITY_READ_ONLY/,
    );
    assert.throws(
      () => ro.retire({ runId: seeded.runId, actorId, admissionId: seeded.admissionId }),
      /EXECUTION_AUTHORITY_READ_ONLY/,
    );
    assert.throws(
      () => ro.recoverReservation({ runId: seeded.runId, actorId, reservationId: seeded.reservationId }),
      /EXECUTION_AUTHORITY_READ_ONLY/,
    );
    assert.throws(
      () => ro.beginPreIntentRecovery({ runId: seeded.runId, actorId, reservationId: seeded.reservationId }),
      /EXECUTION_AUTHORITY_READ_ONLY/,
    );
    await assert.rejects(
      () => ro.prepareRecovery({ runId: seeded.runId, actorId, reservationId: seeded.reservationId }),
      /EXECUTION_AUTHORITY_READ_ONLY/,
    );
    await assert.rejects(
      () => ro.completeRecovery({ runId: seeded.runId, actorId, reservationId: seeded.reservationId }),
      /EXECUTION_AUTHORITY_READ_ONLY/,
    );
    await assert.rejects(
      () => ro.completePreIntentRecovery({ runId: seeded.runId, actorId, reservationId: seeded.reservationId }),
      /EXECUTION_AUTHORITY_READ_ONLY/,
    );
  } finally {
    ro.close();
  }
});

test('read-only authority reads succeed on 0400 file and 0500 directory permissions', (t) => {
  const dir = makeTempRoot(t);
  const seeded = seedDispatchedRun(dir);
  const dbPath = join(dir, 'execution-authority-v1.sqlite');

  assert.equal(existsSync(`${dbPath}-wal`), false);
  assert.equal(existsSync(`${dbPath}-shm`), false);

  chmodSync(dbPath, 0o400);
  chmodSync(dir, 0o500);
  try {
    const ro = openExecutionAuthority({ dataRoot: dir, readOnly: true });
    try {
      assert.deepEqual(ro.recoveryState(), { pending: true, hasHistory: true });
      assert.equal(ro.getRun(seeded.runId, actorId).state, 'dispatching');
      assert.equal(ro.getRunStatus(seeded.runId, actorId).reservationId, seeded.reservationId);
      assert.equal(ro.getAdmission(seeded.runId, actorId, seeded.admissionId).jobId, seeded.jobId);
      assert.equal(
        ro.getRecoveryBinding({ runId: seeded.runId, actorId, reservationId: seeded.reservationId }).reservationId,
        seeded.reservationId,
      );
      const inspected = ro.inspectState();
      assert.equal(inspected.tableRowCounts.runs, 1);
      assert.ok(inspected.totalStateRows >= 1);
      assert.throws(
        () => ro.createRun({ actorId, scope: { productionRunId: randomUUID() } }),
        /EXECUTION_AUTHORITY_READ_ONLY/,
      );
    } finally {
      ro.close();
    }

    const standaloneInspection = inspectExecutionAuthority(dir);
    assert.equal(standaloneInspection.tableRowCounts.runs, 1);
    assert.deepEqual(readdirSync(dir), ['execution-authority-v1.sqlite']);
  } finally {
    chmodSync(dir, 0o700);
    chmodSync(dbPath, 0o600);
  }
});

test('read-only open rejects non-WAL database without modifying pragmas', (t) => {
  const dir = makeTempRoot(t);
  seedDispatchedRun(dir);
  const dbPath = join(dir, 'execution-authority-v1.sqlite');

  const raw = new DatabaseSync(dbPath);
  raw.exec('PRAGMA journal_mode=DELETE;');
  raw.close();

  assert.throws(
    () => openExecutionAuthority({ dataRoot: dir, readOnly: true }),
    /EXECUTION_AUTHORITY_JOURNAL_MODE/,
  );
});

test('pure read methods succeed concurrently while another connection holds BEGIN IMMEDIATE', (t) => {
  const dir = makeTempRoot(t);
  const seeded = seedDispatchedRun(dir);
  const dbPath = join(dir, 'execution-authority-v1.sqlite');

  const writer = new DatabaseSync(dbPath);
  t.after(() => {
    try {
      writer.exec('ROLLBACK');
    } catch {
      // Ignore if already rolled back.
    }
    writer.close();
  });

  // Hold an active RESERVED write lock with an uncommitted update.
  writer.exec('BEGIN IMMEDIATE');
  writer.prepare("UPDATE runs SET state='succeeded' WHERE run_id=?").run(seeded.runId);

  const ro = openExecutionAuthority({ dataRoot: dir, readOnly: true });
  try {
    // All pure reads must succeed immediately against the committed WAL snapshot.
    assert.deepEqual(ro.recoveryState(), { pending: true, hasHistory: true });
    assert.equal(ro.getRun(seeded.runId, actorId).state, 'dispatching');
    assert.equal(ro.getRunStatus(seeded.runId, actorId).state, 'dispatching');
    assert.equal(ro.getAdmission(seeded.runId, actorId, seeded.admissionId).state, 'dispatching');
    assert.equal(
      ro.getRecoveryBinding({ runId: seeded.runId, actorId, reservationId: seeded.reservationId }).reservationId,
      seeded.reservationId,
    );
    assert.equal(ro.inspectState().tableRowCounts.runs, 1);
  } finally {
    ro.close();
  }

  // Pure reads on a standard handle also use BEGIN DEFERRED and must not block on BEGIN IMMEDIATE.
  const rwReader = openExecutionAuthority({ dataRoot: dir });
  try {
    assert.equal(rwReader.getRun(seeded.runId, actorId).state, 'dispatching');
    assert.equal(rwReader.getRunStatus(seeded.runId, actorId).state, 'dispatching');
    assert.equal(rwReader.recoveryState().pending, true);
  } finally {
    rwReader.close();
  }
});

test('assertBackupReady and createApplicationBackup do not create or modify -wal/-shm on checkpointed database', async (t) => {
  const base = makeTempRoot(t);
  const dataRoot = join(base, 'data');
  const backupDest = join(base, 'backup');
  mkdirSync(dataRoot, { mode: 0o700 });

  const repository = await createLeasedTestProjectRepository(dataRoot);
  try {
    await repository.ensureInitialized();
    const artifacts = new LocalArtifactStore(join(dataRoot, 'artifacts-v1'));
    await artifacts.load();
    const jobs = new NativeJobStore(join(dataRoot, 'native-jobs-v1'));
    await jobs.load();
  } finally {
    await releaseLeasedTestProjectRepository(repository);
  }

  const authorityRoot = join(dataRoot, 'execution-authority-v1');
  const store = openExecutionAuthority({ dataRoot: authorityRoot, initialize: true });
  store.close();
  mkdirSync(join(authorityRoot, 'recovery-receipts'), { mode: 0o700 });

  const dbPath = join(authorityRoot, 'execution-authority-v1.sqlite');
  assert.deepEqual(readdirSync(authorityRoot).sort(), ['execution-authority-v1.sqlite', 'recovery-receipts']);
  const beforeStat = statSync(dbPath);

  await assertBackupReady(dataRoot);
  assert.deepEqual(readdirSync(authorityRoot).sort(), ['execution-authority-v1.sqlite', 'recovery-receipts']);
  assert.equal(existsSync(`${dbPath}-wal`), false);
  assert.equal(existsSync(`${dbPath}-shm`), false);

  await createApplicationBackup(dataRoot, backupDest);
  assert.deepEqual(readdirSync(authorityRoot).sort(), ['execution-authority-v1.sqlite', 'recovery-receipts']);
  assert.equal(existsSync(`${dbPath}-wal`), false);
  assert.equal(existsSync(`${dbPath}-shm`), false);
  const afterStat = statSync(dbPath);
  assert.equal(afterStat.size, beforeStat.size);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
});

test('READ_ONLY_ACTIONS in registerExecutionAuthorityRoutes pass readOnly: true and succeed under BEGIN IMMEDIATE', async (t) => {
  const dir = makeTempRoot(t);
  const seeded = seedDispatchedRun(dir);
  const dbPath = join(dir, 'execution-authority-v1.sqlite');

  const openedModes: Array<boolean> = [];
  const app = express();
  app.use(express.json({ verify: captureRawBodyText }));
  registerExecutionAuthorityRoutes(app, {
    authenticate: () => actorId,
    resolveScope: async () => ({ productionRunId: randomUUID() }),
    openAuthority: (opts) => {
      openedModes.push(opts?.readOnly === true);
      return openExecutionAuthority({ dataRoot: dir, ...(opts?.readOnly ? { readOnly: true } : {}) });
    },
    execute: async () => ({ outcome: 'succeeded' }),
  });

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;

  const writer = new DatabaseSync(dbPath);
  t.after(() => {
    try {
      writer.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors on cleanup.
    }
    writer.close();
  });
  writer.exec('BEGIN IMMEDIATE');

  const statusRes = await fetch(`${base}/api/operations/execution-authority/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ runId: seeded.runId }),
  });
  assert.equal(statusRes.status, 200);
  const statusBody = await statusRes.json() as { state: string; reservationId: string };
  assert.equal(statusBody.state, 'dispatching');
  assert.equal(statusBody.reservationId, seeded.reservationId);

  const bindingRes = await fetch(`${base}/api/operations/execution-authority/recovery-binding`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ runId: seeded.runId, reservationId: seeded.reservationId }),
  });
  assert.equal(bindingRes.status, 200);
  const bindingBody = await bindingRes.json() as { reservationId: string };
  assert.equal(bindingBody.reservationId, seeded.reservationId);

  assert.deepEqual(openedModes, [true, true]);
});
