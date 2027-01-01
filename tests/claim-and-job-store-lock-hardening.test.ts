import assert from 'node:assert/strict';
import { chmod, lstat, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import {
  CLAIM_WRITER_LOCK_FILENAME,
  withClaimWriterLock,
} from '../src/server/r02/claim-journal-io.ts';
import {
  reconcileStaleStoreWriterLock,
  StoreWriterLockConflictError,
  StoreWriterLockReconciliationError,
  StoreWriterLockReleaseError,
  type StoreWriterLockPayload,
} from '../src/server/store-writer-lock.ts';

function makeJobInput(idempotencyKey = 'lock-hardening-req-1') {
  return {
    projectId: 'project-lock-1',
    idempotencyKey,
    requestDigest: 'a'.repeat(64),
    mode: 'inspect' as const,
    documentId: 'document-lock-1',
    sourceArtifactId: 'source-lock-1',
    sourceSha256: 'b'.repeat(64),
    issuePlanId: 'plan-lock-1',
    issuePlanVersion: 1,
  };
}

async function createTempRoot(t: test.TestContext, prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function replaceLockWithNewInode(lockPath: string, content: string): Promise<{ dev: number; ino: number }> {
  const replacementPath = `${lockPath}.replacement`;
  await writeFile(replacementPath, content, { mode: 0o600 });
  await rename(replacementPath, lockPath);
  const stat = await lstat(lockPath);
  return { dev: stat.dev, ino: stat.ino };
}

test('claim writer lock publishes structured JSON atomically with 0600 mode and cleans up temp files', async (t) => {
  const root = await createTempRoot(t, 'folioweave-claim-lock-');
  const lockPath = path.join(root, CLAIM_WRITER_LOCK_FILENAME);

  await withClaimWriterLock({ root, lockTimeoutMs: 250 }, async () => {
    const stat = await lstat(lockPath);
    assert.equal(stat.isFile(), true);
    assert.equal(stat.mode & 0o777, 0o600);
    const payload = JSON.parse(await readFile(lockPath, 'utf8')) as StoreWriterLockPayload;
    assert.equal(payload.schemaVersion, 1);
    assert.equal(payload.pid, process.pid);
    assert.equal(payload.lockPath, lockPath);
    assert.equal(typeof payload.lockId, 'string');
    assert.ok(payload.lockId.length > 0);
    const entries = await readdir(root);
    const tempEntries = entries.filter((name) => name.includes('.tmp.'));
    assert.deepEqual(tempEntries, []);
  });

  await assert.rejects(lstat(lockPath), { code: 'ENOENT' });
});

test('claim writer lock fails closed on dead-PID stale lock, requires explicit reconciliation, and rejects live-PID and symlink locks', async (t) => {
  const root = await createTempRoot(t, 'folioweave-claim-stale-');
  const lockPath = path.join(root, CLAIM_WRITER_LOCK_FILENAME);

  await writeFile(lockPath, '2147483647\n', { mode: 0o600 });
  let staleConflict: StoreWriterLockConflictError | null = null;
  await assert.rejects(
    withClaimWriterLock({ root, lockTimeoutMs: 40 }, async () => undefined),
    (error: unknown) => {
      assert.ok(error instanceof StoreWriterLockConflictError);
      assert.equal(error.diagnostics.stale, true);
      assert.equal(error.diagnostics.reconciliationRequired, true);
      assert.equal(error.diagnostics.liveness, 'dead');
      assert.equal(error.diagnostics.pid, 2147483647);
      staleConflict = error;
      return true;
    },
  );
  assert.ok(staleConflict);
  const conflictDiagnostics = (staleConflict as StoreWriterLockConflictError).diagnostics;
  assert.equal(typeof conflictDiagnostics.dev, 'number');
  assert.equal(typeof conflictDiagnostics.ino, 'number');

  const reconciled = await reconcileStaleStoreWriterLock({
    lockPath,
    expectedIdentity: { dev: conflictDiagnostics.dev!, ino: conflictDiagnostics.ino! },
    expectedLockId: conflictDiagnostics.lockId,
    expectedPid: 2147483647,
    storeName: 'ApprovalClaimJournal',
  });
  assert.equal(reconciled.status, 'removed');

  let entered = false;
  await withClaimWriterLock({ root, lockTimeoutMs: 250 }, async () => {
    entered = true;
    const payload = JSON.parse(await readFile(lockPath, 'utf8')) as StoreWriterLockPayload;
    assert.equal(payload.pid, process.pid);
  });
  assert.equal(entered, true);

  await writeFile(lockPath, `${process.pid}\n`, { mode: 0o600 });
  await assert.rejects(
    withClaimWriterLock({ root, lockTimeoutMs: 40 }, async () => undefined),
    (error: unknown) => {
      assert.ok(error instanceof StoreWriterLockConflictError);
      assert.equal(error.diagnostics.liveness, 'alive');
      assert.equal(error.diagnostics.stale, false);
      return true;
    },
  );
  await rm(lockPath);

  const target = path.join(root, 'symlink-target');
  await writeFile(target, '2147483647\n', { mode: 0o600 });
  await symlink(target, lockPath);
  await assert.rejects(
    withClaimWriterLock({ root, lockTimeoutMs: 40 }, async () => undefined),
    (error: unknown) => {
      assert.ok(error instanceof StoreWriterLockConflictError);
      assert.equal(error.diagnostics.format, 'symlink-or-nonregular');
      return true;
    },
  );
  assert.equal(await readFile(target, 'utf8'), '2147483647\n');
});

test('claim writer lock refuses to unlink when stale or release inode no longer matches', async (t) => {
  const root = await createTempRoot(t, 'folioweave-claim-inode-');
  const lockPath = path.join(root, CLAIM_WRITER_LOCK_FILENAME);

  // Stale-PID inode mismatch: inspected inode replaced by a concurrent winner before reconciliation runs
  await writeFile(lockPath, '2147483647\n', { mode: 0o600 });
  const staleStat = await lstat(lockPath);
  const winnerStat = await replaceLockWithNewInode(lockPath, `${process.pid}\n`);
  assert.notEqual(winnerStat.ino, staleStat.ino);

  await assert.rejects(
    reconcileStaleStoreWriterLock({
      lockPath,
      expectedIdentity: { dev: staleStat.dev, ino: staleStat.ino },
      expectedPid: 2147483647,
      storeName: 'ApprovalClaimJournal',
    }),
    (error: unknown) => {
      assert.ok(error instanceof StoreWriterLockReconciliationError);
      assert.equal(error.reason, 'identity-mismatch');
      return true;
    },
  );
  assert.equal((await lstat(lockPath)).ino, winnerStat.ino);
  assert.equal(await readFile(lockPath, 'utf8'), `${process.pid}\n`);
  await rm(lockPath);

  // Release inode mismatch: lock path swapped to a new inode while action holds the lock
  let swappedIno = -1;
  await assert.rejects(
    withClaimWriterLock({ root, lockTimeoutMs: 250 }, async () => {
      const swapped = await replaceLockWithNewInode(lockPath, '999999\n');
      swappedIno = swapped.ino;
    }),
    (error: unknown) => {
      assert.ok(error instanceof StoreWriterLockReleaseError);
      assert.equal(error.verification, 'mismatch');
      return true;
    },
  );
  const surviving = await lstat(lockPath);
  assert.equal(surviving.ino, swappedIno);
  assert.equal(await readFile(lockPath, 'utf8'), '999999\n');
});

test('native job store publishes structured JSON atomically before journal append and cleans temp files', async (t) => {
  const root = await createTempRoot(t, 'folioweave-job-lock-');
  const lockPath = path.join(root, 'jobs.writer-lock');
  let observedPayload: StoreWriterLockPayload | null = null;
  let observedMode = 0;
  let observedTempFiles: string[] = [];

  const store = new NativeJobStore(root, {
    fault: async (point) => {
      if (point !== 'journal-before-write') return;
      const stat = await lstat(lockPath);
      observedMode = stat.mode & 0o777;
      observedPayload = JSON.parse(await readFile(lockPath, 'utf8')) as StoreWriterLockPayload;
      observedTempFiles = (await readdir(root)).filter((name) => name.includes('.tmp.'));
      const concurrent = new NativeJobStore(root, { lockTimeoutMs: 40 });
      await assert.rejects(concurrent.load(), (error: unknown) => {
        assert.ok(error instanceof StoreWriterLockConflictError);
        assert.equal(error.diagnostics.liveness, 'alive');
        assert.match(error.message, /writer lock is held by a live process/i);
        return true;
      });
    },
  });
  await store.load();
  await store.create(makeJobInput());

  assert.equal(observedMode, 0o600);
  assert.ok(observedPayload);
  assert.equal((observedPayload as StoreWriterLockPayload).schemaVersion, 1);
  assert.equal((observedPayload as StoreWriterLockPayload).pid, process.pid);
  assert.equal((observedPayload as StoreWriterLockPayload).lockPath, lockPath);
  assert.deepEqual(observedTempFiles, []);
  await assert.rejects(lstat(lockPath), { code: 'ENOENT' });
});

test('native job store refuses to unlink stale or released lock when inode no longer matches', async (t) => {
  const root = await createTempRoot(t, 'folioweave-job-inode-');
  const lockPath = path.join(root, 'jobs.writer-lock');

  // Stale-PID inode mismatch: inspected stale lock replaced before reconciliation runs
  await writeFile(lockPath, '2147483647\n', { mode: 0o600 });
  const staleStat = await lstat(lockPath);
  const winnerStat = await replaceLockWithNewInode(lockPath, `${process.pid}\n`);
  assert.notEqual(winnerStat.ino, staleStat.ino);

  await assert.rejects(
    reconcileStaleStoreWriterLock({
      lockPath,
      expectedIdentity: { dev: staleStat.dev, ino: staleStat.ino },
      expectedPid: 2147483647,
      storeName: 'NativeJobStore',
    }),
    (error: unknown) => {
      assert.ok(error instanceof StoreWriterLockReconciliationError);
      assert.equal(error.reason, 'identity-mismatch');
      return true;
    },
  );
  assert.equal((await lstat(lockPath)).ino, winnerStat.ino);
  assert.equal(await readFile(lockPath, 'utf8'), `${process.pid}\n`);
  await rm(lockPath);

  // Release inode mismatch: lock path swapped during append must not be unlinked on release
  let swappedIno = -1;
  const store = new NativeJobStore(root, {
    fault: async (point) => {
      if (point !== 'journal-before-write') return;
      const swapped = await replaceLockWithNewInode(lockPath, '888888\n');
      swappedIno = swapped.ino;
    },
  });
  await store.load();
  await assert.rejects(
    store.create(makeJobInput('lock-hardening-req-2')),
    (error: unknown) => {
      assert.ok(error instanceof StoreWriterLockReleaseError);
      assert.equal(error.verification, 'mismatch');
      return true;
    },
  );

  const surviving = await lstat(lockPath);
  assert.equal(surviving.ino, swappedIno);
  assert.equal(await readFile(lockPath, 'utf8'), '888888\n');
});
