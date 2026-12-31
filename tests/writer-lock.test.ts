import assert from 'node:assert/strict';
import { chmod, link, lstat, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { CLAIM_WRITER_LOCK_FILENAME, withClaimWriterLock } from '../src/server/r02/claim-journal-io.ts';
import {
  acquireAtomicPidWriterLock,
  inspectPidLockFile,
  releaseAtomicPidWriterLock,
  unlinkLockIfSameInode,
  withAtomicPidWriterLock,
  type AtomicPidWriterLockErrors,
} from '../src/server/writer-lock.ts';

const TEST_ERRORS: AtomicPidWriterLockErrors = {
  unsafe: 'TEST_WRITER_LOCK_UNSAFE',
  unavailable: 'TEST_WRITER_LOCK_UNAVAILABLE',
  invalid: 'TEST_WRITER_LOCK_INVALID',
  unverifiable: 'TEST_WRITER_LOCK_UNVERIFIABLE',
  held: 'TEST_WRITER_LOCK_HELD',
  heldByLiveProcess: 'TEST_WRITER_LOCK_LIVE',
};

async function makeTempRoot(t: test.TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-writer-lock-'));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('stale-PID cleanup race does not unlink a replacement inode owned by a live writer', async (t) => {
  const root = await makeTempRoot(t);
  const lockPath = path.join(root, 'race.writer-lock');
  await writeFile(lockPath, '2147483647\n', { mode: 0o600 });

  let replacementStat: { dev: number; ino: number } | undefined;
  const replaceWithLiveLock = async () => {
    const replacementPath = path.join(root, 'replacement.tmp');
    await writeFile(replacementPath, `${process.pid}\n`, { mode: 0o600 });
    await rename(replacementPath, lockPath);
    const stat = await lstat(lockPath);
    replacementStat = { dev: stat.dev, ino: stat.ino };
  };

  // Timeout-mode acquisition (ApprovalClaimJournal / LocalApprovalStore pattern)
  await assert.rejects(
    acquireAtomicPidWriterLock(lockPath, {
      errors: TEST_ERRORS,
      timeoutMs: 40,
      retryDelayMs: 10,
      onBeforeStaleUnlink: replaceWithLiveLock,
    }),
    /TEST_WRITER_LOCK_HELD/,
  );

  assert.ok(replacementStat);
  const afterTimeout = await lstat(lockPath);
  assert.equal(afterTimeout.dev, replacementStat.dev);
  assert.equal(afterTimeout.ino, replacementStat.ino);
  assert.equal(await readFile(lockPath, 'utf8'), `${process.pid}\n`);

  // Fail-fast acquisition (NativeJobStore pattern)
  await writeFile(path.join(root, 'stale2.tmp'), '2147483647\n', { mode: 0o600 });
  await rename(path.join(root, 'stale2.tmp'), lockPath);
  let failFastReplacementStat: { dev: number; ino: number } | undefined;

  await assert.rejects(
    acquireAtomicPidWriterLock(lockPath, {
      errors: TEST_ERRORS,
      maxAttempts: 2,
      rejectEmptyPid: true,
      onBeforeStaleUnlink: async () => {
        const replacementPath = path.join(root, 'replacement2.tmp');
        await writeFile(replacementPath, `${process.pid}\n`, { mode: 0o600 });
        await rename(replacementPath, lockPath);
        const stat = await lstat(lockPath);
        failFastReplacementStat = { dev: stat.dev, ino: stat.ino };
      },
    }),
    /TEST_WRITER_LOCK_HELD/,
  );

  assert.ok(failFastReplacementStat);
  const afterFailFast = await lstat(lockPath);
  assert.equal(afterFailFast.dev, failFastReplacementStat.dev);
  assert.equal(afterFailFast.ino, failFastReplacementStat.ino);
  assert.equal(await readFile(lockPath, 'utf8'), `${process.pid}\n`);
});

test('delayed lock release skips unlink when the lock path inode was externally replaced', async (t) => {
  const root = await makeTempRoot(t);
  const lockPath = path.join(root, CLAIM_WRITER_LOCK_FILENAME);
  let replacementInode: { dev: number; ino: number } | undefined;

  await withClaimWriterLock({ root, lockTimeoutMs: 100 }, async () => {
    const replacementTmp = path.join(root, 'external-replacement.tmp');
    await writeFile(replacementTmp, '424242\n', { mode: 0o600 });
    await rename(replacementTmp, lockPath);
    const stat = await lstat(lockPath);
    replacementInode = { dev: stat.dev, ino: stat.ino };
  });

  assert.ok(replacementInode);
  const surviving = await lstat(lockPath);
  assert.equal(surviving.dev, replacementInode.dev);
  assert.equal(surviving.ino, replacementInode.ino);
  assert.equal(await readFile(lockPath, 'utf8'), '424242\n');

  // Direct unlinkLockIfSameInode also returns false on mismatch
  const unlinked = await unlinkLockIfSameInode(lockPath, { dev: surviving.dev, ino: surviving.ino + 1 });
  assert.equal(unlinked, false);
  assert.equal(await readFile(lockPath, 'utf8'), '424242\n');
});

test('releaseAtomicPidWriterLock unlinks the verified inode before closing the held FileHandle', async (t) => {
  const root = await makeTempRoot(t);
  const lockPath = path.join(root, 'order.writer-lock');
  const lock = await acquireAtomicPidWriterLock(lockPath, { errors: TEST_ERRORS, maxAttempts: 2 });

  const originalClose = lock.handle.close.bind(lock.handle);
  let lockExistsDuringClose = true;
  lock.handle.close = async () => {
    try {
      await lstat(lockPath);
      lockExistsDuringClose = true;
    } catch (error) {
      lockExistsDuringClose = (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
    return originalClose();
  };

  const unlinked = await releaseAtomicPidWriterLock(lockPath, lock);
  assert.equal(unlinked, true);
  assert.equal(lockExistsDuringClose, false);
});

test('symlink, unsafe mode, and excessive hardlinks are rejected across all three stores', async (t) => {
  const root = await makeTempRoot(t);

  // 1. Excessive hardlink (nlink > 2) rejected by inspectPidLockFile
  const multiLinkLock = path.join(root, 'hardlink.writer-lock');
  await writeFile(multiLinkLock, `${process.pid}\n`, { mode: 0o600 });
  await link(multiLinkLock, path.join(root, 'hardlink.extra-1'));
  await link(multiLinkLock, path.join(root, 'hardlink.extra-2'));
  assert.deepEqual(await inspectPidLockFile(multiLinkLock), { status: 'unsafe' });

  // 2. ApprovalClaimJournal rejects symlink and unsafe 0o644 mode
  const claimLock = path.join(root, CLAIM_WRITER_LOCK_FILENAME);
  const decoyTarget = path.join(root, 'decoy-target');
  await writeFile(decoyTarget, '999999\n', { mode: 0o600 });
  await symlink(decoyTarget, claimLock);
  await assert.rejects(
    withClaimWriterLock({ root, lockTimeoutMs: 50 }, async () => undefined),
    /CLAIM_WRITER_LOCK_UNSAFE/,
  );
  assert.equal(await readFile(decoyTarget, 'utf8'), '999999\n');
  await rm(claimLock);

  await writeFile(claimLock, '2147483647\n', { mode: 0o644 });
  await chmod(claimLock, 0o644);
  await assert.rejects(
    withClaimWriterLock({ root, lockTimeoutMs: 50 }, async () => undefined),
    /CLAIM_WRITER_LOCK_UNSAFE/,
  );
  await rm(claimLock);

  // 3. LocalApprovalStore rejects unsafe 0o644 mode
  const approvalPath = path.join(root, 'approval-records-v1.json');
  const approvalLock = `${approvalPath}.writer-lock`;
  const approvalStore = new LocalApprovalStore(approvalPath, { lockTimeoutMs: 50 });
  await approvalStore.load();
  await writeFile(approvalLock, '2147483647\n', { mode: 0o644 });
  await chmod(approvalLock, 0o644);
  await assert.rejects(
    approvalStore.create(
      {
        projectId: 'proj-1',
        documentId: 'doc-1',
        sourceSha256: 'a'.repeat(64),
        documentFingerprint: 'fp-1',
        operationDigest: 'b'.repeat(64),
        planId: 'plan-1',
        planVersion: 1,
        capabilities: ['replace-story-content'],
      },
      'actor-1',
      new Date(Date.now() + 60_000).toISOString(),
    ),
    /APPROVAL_WRITER_LOCK_UNSAFE/,
  );
  await rm(approvalLock);

  // 4. NativeJobStore rejects unsafe 0o644 mode
  const jobRoot = await makeTempRoot(t);
  const jobStore = new NativeJobStore(jobRoot);
  await jobStore.load();
  const jobLock = path.join(jobRoot, 'jobs.writer-lock');
  await writeFile(jobLock, '2147483647\n', { mode: 0o644 });
  await chmod(jobLock, 0o644);
  await assert.rejects(jobStore.reload(), /Native job store writer lock is unsafe/i);
});

test('NativeJobStore and ApprovalClaimJournal publish PID atomically with zero empty-lock window', async (t) => {
  const jobRoot = await makeTempRoot(t);
  const jobLockPath = path.join(jobRoot, 'jobs.writer-lock');

  let observedLockPidDuringAppend = '';
  let contentionError: unknown;
  const competitor = new NativeJobStore(jobRoot);
  const writer = new NativeJobStore(jobRoot, {
    fault: async (point) => {
      if (point === 'journal-before-write') {
        observedLockPidDuringAppend = await readFile(jobLockPath, 'utf8');
        try {
          await competitor.reload();
        } catch (error) {
          contentionError = error;
        }
      }
    },
  });

  await writer.load();
  await competitor.load();
  await writer.create({
    projectId: 'proj-1',
    idempotencyKey: 'idem-atomic-1',
    requestDigest: 'a'.repeat(64),
    mode: 'inspect',
    documentId: 'document-1',
    sourceArtifactId: 'source-1',
    sourceSha256: 'b'.repeat(64),
    issuePlanId: 'plan-1',
    issuePlanVersion: 1,
  });

  assert.equal(observedLockPidDuringAppend, `${process.pid}\n`);
  assert.ok(contentionError instanceof Error);
  assert.match(contentionError.message, /writer lock is held by a live process/i);

  // ApprovalClaimJournal publishes PID atomically before entering callback
  const claimRoot = await makeTempRoot(t);
  const claimLockPath = path.join(claimRoot, CLAIM_WRITER_LOCK_FILENAME);
  await withClaimWriterLock({ root: claimRoot, lockTimeoutMs: 50 }, async () => {
    const stat = await lstat(claimLockPath);
    assert.equal(stat.mode & 0o077, 0);
    assert.equal(await readFile(claimLockPath, 'utf8'), `${process.pid}\n`);
    await assert.rejects(
      withClaimWriterLock({ root: claimRoot, lockTimeoutMs: 30 }, async () => undefined),
      /CLAIM_WRITER_LOCK_HELD/,
    );
  });
  await assert.rejects(lstat(claimLockPath));
});

test('withAtomicPidWriterLock reclaims stale dead-PID locks and cleans up temp files', async (t) => {
  const root = await makeTempRoot(t);
  const lockPath = path.join(root, 'stale-reclaim.writer-lock');
  await writeFile(lockPath, '2147483647\n', { mode: 0o600 });

  let innerPid = '';
  await withAtomicPidWriterLock(lockPath, { errors: TEST_ERRORS, maxAttempts: 2 }, async () => {
    innerPid = await readFile(lockPath, 'utf8');
  });

  assert.equal(innerPid, `${process.pid}\n`);
  await assert.rejects(lstat(lockPath));
});
