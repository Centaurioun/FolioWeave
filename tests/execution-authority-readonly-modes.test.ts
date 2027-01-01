import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import {
  executionAdmissionRequestDigest,
  inspectExecutionAuthority,
  openExecutionAuthority,
  type ExecutionAuthorityOpenMode,
} from '../src/server/execution-authority-store.ts';
import { registerExecutionAuthorityRoutes } from '../src/server/execution-authority-routes.ts';
import { captureRawBodyText } from '../src/server/strict-json-preflight.ts';
import { assertBackupReady } from '../src/server/r03/backup-readiness.ts';
import { assertApplicationBackupQuiescent } from '../src/server/r03/backup-quiescence.ts';

const ACTOR_ID = 'operator-ro-test';

function makeTempRoot(t: test.TestContext, prefix = 'fw-ro-mode-'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore cleanup chmod error
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function seedDispatchedRun(dataRoot: string) {
  const store = openExecutionAuthority({ dataRoot, initialize: true });
  try {
    const run = store.createRun({
      actorId: ACTOR_ID,
      scope: { productionRunId: `prod-${randomUUID()}`, issue: 'ro-test' },
    });
    const approval = store.issueApproval({
      runId: run.runId,
      actorId: ACTOR_ID,
      expiresAt: Date.now() + 600_000,
    });
    const requestDigest = executionAdmissionRequestDigest(
      run.runId,
      run.scopeDigest,
      approval.approvalId,
      'idem-1',
    );
    const admission = store.admit({
      runId: run.runId,
      actorId: ACTOR_ID,
      approvalId: approval.approvalId,
      idempotencyKey: 'idem-1',
      requestDigest,
    });
    const reservation = store.reserve({
      runId: run.runId,
      actorId: ACTOR_ID,
      admissionId: admission.admissionId,
    });
    const hostBinding = {
      jobId: admission.jobId,
      hostLockId: randomUUID(),
      runDir: join(dataRoot, 'run-dir'),
    };
    store.prepareHostLock({ runId: run.runId, reservationId: reservation.reservationId, hostBinding });
    store.beginDispatch({ runId: run.runId, reservationId: reservation.reservationId, hostBinding });
    return { ...run, ...approval, ...admission, ...reservation, hostBinding };
  } finally {
    store.close();
  }
}

function seedQuiescentAuthority(sourceRoot: string): { authorityRoot: string; dbPath: string; receiptsDir: string } {
  const authorityRoot = join(sourceRoot, 'execution-authority-v1');
  const store = openExecutionAuthority({ dataRoot: authorityRoot, initialize: true });
  try {
    const run = store.createRun({
      actorId: ACTOR_ID,
      scope: { productionRunId: `prod-${randomUUID()}`, issue: 'cold-backup' },
    });
    const approval = store.issueApproval({
      runId: run.runId,
      actorId: ACTOR_ID,
      expiresAt: Date.now() + 600_000,
    });
    store.revokeApproval({ runId: run.runId, actorId: ACTOR_ID, approvalId: approval.approvalId });
  } finally {
    store.close();
  }
  const receiptsDir = join(authorityRoot, 'recovery-receipts');
  mkdirSync(receiptsDir, { mode: 0o700 });
  return {
    authorityRoot,
    dbPath: join(authorityRoot, 'execution-authority-v1.sqlite'),
    receiptsDir,
  };
}

function assertNoSqliteSidecars(authorityRoot: string): void {
  const entries = readdirSync(authorityRoot);
  assert.equal(entries.includes('execution-authority-v1.sqlite-wal'), false, 'must not create -wal sidecar');
  assert.equal(entries.includes('execution-authority-v1.sqlite-shm'), false, 'must not create -shm sidecar');
}

function assertSyncMutatingMethodsRefused(
  store: ReturnType<typeof openExecutionAuthority>,
  seeded: ReturnType<typeof seedDispatchedRun>,
): void {
  const mutators: Array<() => unknown> = [
    () => store.createRun({ actorId: ACTOR_ID, scope: { productionRunId: `prod-${randomUUID()}` } }),
    () => store.issueApproval({ runId: seeded.runId, actorId: ACTOR_ID, expiresAt: Date.now() + 60_000 }),
    () => store.admit({
      runId: seeded.runId,
      actorId: ACTOR_ID,
      approvalId: seeded.approvalId,
      idempotencyKey: 'idem-2',
      requestDigest: 'a'.repeat(64),
    }),
    () => store.reserve({ runId: seeded.runId, actorId: ACTOR_ID, admissionId: seeded.admissionId }),
    () => store.prepareHostLock({ runId: seeded.runId, reservationId: seeded.reservationId, hostBinding: seeded.hostBinding }),
    () => store.beginDispatch({ runId: seeded.runId, reservationId: seeded.reservationId, hostBinding: seeded.hostBinding }),
    () => store.finish({ runId: seeded.runId, reservationId: seeded.reservationId, outcome: 'succeeded' }),
    () => store.retire({ runId: seeded.runId, actorId: ACTOR_ID, admissionId: seeded.admissionId }),
    () => store.revokeApproval({ runId: seeded.runId, actorId: ACTOR_ID, approvalId: seeded.approvalId }),
    () => store.expireApproval({ runId: seeded.runId, actorId: ACTOR_ID, approvalId: seeded.approvalId }),
    () => store.recoverReservation({ runId: seeded.runId, actorId: ACTOR_ID, reservationId: seeded.reservationId }),
    () => store.beginPreIntentRecovery({ runId: seeded.runId, actorId: ACTOR_ID, reservationId: seeded.reservationId }),
  ];
  for (const mutate of mutators) {
    assert.throws(mutate, /EXECUTION_AUTHORITY_READ_ONLY/);
  }
}

async function assertAllMutatingMethodsRefused(
  store: ReturnType<typeof openExecutionAuthority>,
  seeded: ReturnType<typeof seedDispatchedRun>,
): Promise<void> {
  assertSyncMutatingMethodsRefused(store, seeded);
  const recoveryInput = { runId: seeded.runId, actorId: ACTOR_ID, reservationId: seeded.reservationId };
  await assert.rejects(store.prepareRecovery(recoveryInput), /EXECUTION_AUTHORITY_READ_ONLY/);
  await assert.rejects(store.completeRecovery(recoveryInput), /EXECUTION_AUTHORITY_READ_ONLY/);
  await assert.rejects(store.completePreIntentRecovery(recoveryInput), /EXECUTION_AUTHORITY_READ_ONLY/);
}

test('openExecutionAuthority validates mode options and rejects initialize in read-only modes', (t) => {
  const dir = makeTempRoot(t);
  assert.throws(
    () => openExecutionAuthority({ dataRoot: dir, initialize: true, mode: 'read-only' }),
    /EXECUTION_AUTHORITY_INVALID_OPTIONS/,
  );
  assert.throws(
    () => openExecutionAuthority({ dataRoot: dir, initialize: true, mode: 'immutable-read-only' }),
    /EXECUTION_AUTHORITY_INVALID_OPTIONS/,
  );
  assert.throws(
    () => openExecutionAuthority({ dataRoot: dir, mode: 'invalid-mode' as ExecutionAuthorityOpenMode }),
    /EXECUTION_AUTHORITY_INVALID_OPTIONS/,
  );
});

test('read-only mode succeeds under an active BEGIN IMMEDIATE writer lock and observes committed WAL writes', async (t) => {
  const dir = makeTempRoot(t);
  const seeded = seedDispatchedRun(dir);
  const dbPath = join(dir, 'execution-authority-v1.sqlite');

  const writer = openExecutionAuthority({ dataRoot: dir });
  const locker = new DatabaseSync(dbPath);
  t.after(() => {
    try { locker.exec('ROLLBACK'); } catch { /* ignore */ }
    locker.close();
    writer.close();
  });

  // Commit a new run through the live writer so WAL frames exist on disk.
  const secondRun = writer.createRun({
    actorId: ACTOR_ID,
    scope: { productionRunId: `prod-${randomUUID()}`, phase: 'wal-visible' },
  });

  // Hold an active RESERVED/IMMEDIATE write lock on a separate connection.
  locker.exec('BEGIN IMMEDIATE');

  const reader = openExecutionAuthority({ dataRoot: dir, mode: 'read-only' });
  t.after(() => reader.close());

  assert.equal(reader.getRun(secondRun.runId, ACTOR_ID).state, 'created');
  assert.equal(reader.getRunStatus(seeded.runId, ACTOR_ID).state, 'dispatching');
  assert.equal(reader.getAdmission(seeded.runId, ACTOR_ID, seeded.admissionId).jobId, seeded.jobId);
  assert.equal(reader.getRecoveryBinding({
    runId: seeded.runId,
    actorId: ACTOR_ID,
    reservationId: seeded.reservationId,
  }).jobId, seeded.jobId);
  assert.equal(reader.recoveryState().pending, true);
  assert.ok(reader.inspectState().totalStateRows > 0);

  await assertAllMutatingMethodsRefused(reader, seeded);
});

test('immutable-read-only mode inspects 0500/0400 directory with special URI chars and zero sidecars', async (t) => {
  const base = makeTempRoot(t);
  const specialDir = join(base, 'dir?with#chars%20and space');
  mkdirSync(specialDir, { mode: 0o700 });
  const seeded = seedDispatchedRun(specialDir);
  const dbPath = join(specialDir, 'execution-authority-v1.sqlite');
  assertNoSqliteSidecars(specialDir);

  chmodSync(dbPath, 0o400);
  chmodSync(specialDir, 0o500);
  try {
    const store = openExecutionAuthority({ dataRoot: specialDir, mode: 'immutable-read-only' });
    try {
      assert.equal(store.getRun(seeded.runId, ACTOR_ID).state, 'dispatching');
      assert.equal(store.getRunStatus(seeded.runId, ACTOR_ID).reservationId, seeded.reservationId);
      assert.equal(store.recoveryState().pending, true);
      assert.ok(store.inspectState().totalStateRows > 0);
      await assertAllMutatingMethodsRefused(store, seeded);
    } finally {
      store.close();
    }
    assertNoSqliteSidecars(specialDir);
  } finally {
    chmodSync(specialDir, 0o700);
    chmodSync(dbPath, 0o600);
  }
});

test('immutable-read-only mode fails closed when an uncheckpointed -wal sidecar exists', (t) => {
  const dir = makeTempRoot(t);
  seedDispatchedRun(dir);
  const walPath = join(dir, 'execution-authority-v1.sqlite-wal');
  writeFileSync(walPath, Buffer.alloc(64, 1), { mode: 0o600 });

  assert.throws(
    () => openExecutionAuthority({ dataRoot: dir, mode: 'immutable-read-only' }),
    /EXECUTION_AUTHORITY_UNCHECKPOINTED_WAL/,
  );
  assert.throws(
    () => inspectExecutionAuthority(dir),
    /EXECUTION_AUTHORITY_UNCHECKPOINTED_WAL/,
  );
});

test('cold backup readiness and quiescence succeed on 0500/0400 storage with zero sidecars and refuse uncheckpointed WAL', async (t) => {
  const sourceRoot = makeTempRoot(t, 'fw-cold-ro-');
  const { authorityRoot, dbPath, receiptsDir } = seedQuiescentAuthority(sourceRoot);
  assertNoSqliteSidecars(authorityRoot);

  chmodSync(dbPath, 0o400);
  chmodSync(receiptsDir, 0o500);
  chmodSync(authorityRoot, 0o500);
  try {
    await assertApplicationBackupQuiescent(sourceRoot);
    await assertBackupReady(sourceRoot);
    const inspection = inspectExecutionAuthority(authorityRoot);
    assert.ok(inspection.generation.length > 0);
    assert.ok(inspection.totalStateRows > 0);
    assertNoSqliteSidecars(authorityRoot);
  } finally {
    chmodSync(authorityRoot, 0o700);
    chmodSync(receiptsDir, 0o700);
    chmodSync(dbPath, 0o600);
  }

  // Verify uncheckpointed -wal causes fail-closed refusal.
  writeFileSync(`${dbPath}-wal`, Buffer.alloc(64, 2), { mode: 0o600 });

  await assert.rejects(assertApplicationBackupQuiescent(sourceRoot), /quiescence|UNCHECKPOINTED_WAL/i);
  await assert.rejects(assertBackupReady(sourceRoot), /EXECUTION_AUTHORITY_UNCHECKPOINTED_WAL/);
});

test('live READ_ONLY_ACTIONS routes open in read-only mode and succeed under an active BEGIN IMMEDIATE lock', async (t) => {
  const dir = makeTempRoot(t, 'fw-routes-ro-');
  const seeded = seedDispatchedRun(dir);
  const dbPath = join(dir, 'execution-authority-v1.sqlite');
  const observedModes: Array<ExecutionAuthorityOpenMode | undefined> = [];

  const app = express();
  app.use(express.json({ verify: captureRawBodyText }));
  registerExecutionAuthorityRoutes(app, {
    authenticate: () => ACTOR_ID,
    resolveScope: async () => ({ productionRunId: `prod-${randomUUID()}` }),
    openAuthority: (openOptions) => {
      observedModes.push(openOptions?.mode);
      return openExecutionAuthority({ dataRoot: dir, mode: openOptions?.mode });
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

  const locker = new DatabaseSync(dbPath);
  t.after(() => {
    try { locker.exec('ROLLBACK'); } catch { /* ignore */ }
    locker.close();
  });
  locker.exec('BEGIN IMMEDIATE');

  const baseUrl = `http://127.0.0.1:${address.port}/api/operations/execution-authority`;
  const statusRes = await fetch(`${baseUrl}/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ runId: seeded.runId }),
  });
  assert.equal(statusRes.status, 200);
  const statusBody = (await statusRes.json()) as { runId: string; state: string };
  assert.equal(statusBody.runId, seeded.runId);
  assert.equal(statusBody.state, 'dispatching');

  const bindingRes = await fetch(`${baseUrl}/recovery-binding`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ runId: seeded.runId, reservationId: seeded.reservationId }),
  });
  assert.equal(bindingRes.status, 200);
  const bindingBody = (await bindingRes.json()) as { jobId: string };
  assert.equal(bindingBody.jobId, seeded.jobId);

  assert.deepEqual(observedModes, ['read-only', 'read-only']);

  locker.exec('ROLLBACK');
  const createRes = await fetch(`${baseUrl}/create-run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scopeRequest: { id: 'req-rw' } }),
  });
  assert.equal(createRes.status, 200);
  assert.deepEqual(observedModes, ['read-only', 'read-only', 'read-write']);
});
