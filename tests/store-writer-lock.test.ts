import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { access, chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LocalApprovalStore, type ApprovalScope } from '../src/server/approval-store.ts';
import { ApprovalClaimJournal } from '../src/server/approval-claim-journal.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { withStoreWriterLock, type StoreWriterLockErrorMessages } from '../src/server/store-writer-lock.ts';
import { acquireProjectWriterLease, getLeaseWriterFenceToken } from '../src/server/writer-authority.ts';

const TEST_LOCK_ERRORS: StoreWriterLockErrorMessages = {
  unsafe: 'TEST_WRITER_LOCK_UNSAFE',
  unavailable: 'TEST_WRITER_LOCK_UNAVAILABLE',
  unreadable: 'TEST_WRITER_LOCK_UNREADABLE',
  invalid: 'TEST_WRITER_LOCK_INVALID',
  unverifiable: 'TEST_WRITER_LOCK_UNVERIFIABLE',
  held: 'TEST_WRITER_LOCK_HELD',
  emptyTimeout: 'TEST_WRITER_LOCK_EMPTY_TIMEOUT',
};

function projectLeaseLockPath(root: string): string {
  return path.join(path.dirname(root), `.${path.basename(root)}.folioweave-active.lock`);
}

async function replaceProjectLeaseLock(root: string): Promise<void> {
  const lockPath = projectLeaseLockPath(root);
  await unlink(lockPath);
  await writeFile(
    lockPath,
    JSON.stringify({ pid: 999999, hostname: 'replacement', acquiredAt: new Date().toISOString() }),
    { mode: 0o600 },
  );
}

function makeApprovalScope(overrides: Partial<ApprovalScope> = {}): ApprovalScope {
  return {
    projectId: 'proj-lock',
    documentId: 'doc-lock',
    sourceSha256: 'a'.repeat(64),
    documentFingerprint: 'fp-lock-1',
    operationDigest: 'b'.repeat(64),
    planId: 'plan-lock',
    planVersion: 1,
    capabilities: ['replace-story-content'],
    ...overrides,
  };
}

function makeJobInput(idempotencyKey = `idem-${randomUUID()}`) {
  return {
    projectId: 'proj-lock',
    idempotencyKey,
    requestDigest: '1'.repeat(64),
    mode: 'inspect' as const,
    documentId: 'doc-lock',
    sourceArtifactId: `art_${randomUUID()}`,
    sourceSha256: '2'.repeat(64),
    issuePlanId: 'plan-lock',
    issuePlanVersion: 1,
    operationDigest: '3'.repeat(64),
    approvalId: 'apr-lock',
  };
}

test('withStoreWriterLock preserves replacement lock inode on finally release', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-lock-release-ino-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const lockPath = path.join(root, 'test.writer-lock');
  let replacementIno = -1;

  await withStoreWriterLock(
    {
      lockPath,
      ensureParentDir: true,
      waitWhileHeld: false,
      errors: TEST_LOCK_ERRORS,
    },
    async () => {
      assert.equal(await readFile(lockPath, 'utf8'), `${process.pid}\n`);
      await unlink(lockPath);
      await writeFile(lockPath, '424242\n', { mode: 0o600 });
      replacementIno = (await lstat(lockPath)).ino;
    },
  );

  const afterStat = await lstat(lockPath);
  assert.equal(afterStat.ino, replacementIno, 'finally release must not unlink a replacement inode');
  assert.equal(await readFile(lockPath, 'utf8'), '424242\n');
});

test('withStoreWriterLock preserves replacement lock inode on ESRCH stale-lock cleanup', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-lock-esrch-ino-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const lockPath = path.join(root, 'test.writer-lock');
  await writeFile(lockPath, '2147483647\n', { mode: 0o600 });

  let replacementIno = -1;
  let hookCalled = false;

  await assert.rejects(
    withStoreWriterLock(
      {
        lockPath,
        waitWhileHeld: false,
        lockTimeoutMs: 100,
        errors: TEST_LOCK_ERRORS,
        onBeforeStaleUnlink: async () => {
          hookCalled = true;
          await unlink(lockPath);
          await writeFile(lockPath, `${process.pid}\n`, { mode: 0o600 });
          replacementIno = (await lstat(lockPath)).ino;
        },
      },
      async () => 'should-not-run',
    ),
    /TEST_WRITER_LOCK_HELD/,
  );

  assert.equal(hookCalled, true);
  const afterStat = await lstat(lockPath);
  assert.equal(afterStat.ino, replacementIno, 'ESRCH cleanup must not unlink a replacement inode');
  assert.equal(await readFile(lockPath, 'utf8'), `${process.pid}\n`);
});

test('withStoreWriterLock rejects symlinked and non-private lock files via O_NOFOLLOW without unlinking target', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-lock-nofollow-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const targetPath = path.join(root, 'outside-target');
  await writeFile(targetPath, '2147483647\n', { mode: 0o600 });
  const symlinkLockPath = path.join(root, 'symlink.writer-lock');
  await symlink(targetPath, symlinkLockPath);

  await assert.rejects(
    withStoreWriterLock(
      { lockPath: symlinkLockPath, waitWhileHeld: false, errors: TEST_LOCK_ERRORS },
      async () => 'nope',
    ),
    /TEST_WRITER_LOCK_UNSAFE/,
  );
  assert.equal(await readFile(targetPath, 'utf8'), '2147483647\n');

  const danglingLockPath = path.join(root, 'dangling.writer-lock');
  await symlink(path.join(root, 'does-not-exist'), danglingLockPath);
  await assert.rejects(
    withStoreWriterLock(
      { lockPath: danglingLockPath, waitWhileHeld: false, errors: TEST_LOCK_ERRORS },
      async () => 'nope',
    ),
    /TEST_WRITER_LOCK_UNSAFE/,
  );

  const worldReadableLock = path.join(root, 'open.writer-lock');
  await writeFile(worldReadableLock, '2147483647\n', { mode: 0o644 });
  await chmod(worldReadableLock, 0o644);
  await assert.rejects(
    withStoreWriterLock(
      { lockPath: worldReadableLock, waitWhileHeld: false, errors: TEST_LOCK_ERRORS },
      async () => 'nope',
    ),
    /TEST_WRITER_LOCK_UNSAFE/,
  );
});

test('all three stores preserve replacement lock inodes on finally release and reject symlinked locks', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-three-stores-ino-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. LocalApprovalStore
  const approvalPath = path.join(root, 'approval-records-v1.json');
  const approvalLockPath = `${approvalPath}.writer-lock`;
  let approvalReplacementIno = -1;
  const approvalStore = new LocalApprovalStore(approvalPath, {
    beforeRenameHook: async () => {
      await unlink(approvalLockPath);
      await writeFile(approvalLockPath, '515151\n', { mode: 0o600 });
      approvalReplacementIno = (await lstat(approvalLockPath)).ino;
    },
  });
  await approvalStore.load();
  await approvalStore.create(makeApprovalScope(), 'operator-1', new Date(Date.now() + 600_000).toISOString());
  assert.equal((await lstat(approvalLockPath)).ino, approvalReplacementIno);
  await unlink(approvalLockPath);

  const approvalTarget = path.join(root, 'approval-symlink-target');
  await writeFile(approvalTarget, '2147483647\n', { mode: 0o600 });
  await symlink(approvalTarget, approvalLockPath);
  await assert.rejects(
    approvalStore.create(makeApprovalScope({ documentId: 'doc-2' }), 'operator-1', new Date(Date.now() + 600_000).toISOString()),
    /APPROVAL_WRITER_LOCK_UNSAFE/,
  );
  assert.equal(await readFile(approvalTarget, 'utf8'), '2147483647\n');
  await unlink(approvalLockPath);

  // 2. NativeJobStore
  const jobsRoot = path.join(root, 'native-jobs-v1');
  const jobsLockPath = path.join(jobsRoot, 'jobs.writer-lock');
  let jobsReplacementIno = -1;
  const jobStore = new NativeJobStore(jobsRoot, {
    fault: async (point) => {
      if (point === 'journal-before-write') {
        await unlink(jobsLockPath);
        await writeFile(jobsLockPath, '626262\n', { mode: 0o600 });
        jobsReplacementIno = (await lstat(jobsLockPath)).ino;
      }
    },
  });
  await jobStore.load();
  await jobStore.create(makeJobInput('job-ino-1'));
  assert.equal((await lstat(jobsLockPath)).ino, jobsReplacementIno);
  await unlink(jobsLockPath);

  // 3. ApprovalClaimJournal
  const claimsRoot = path.join(root, 'approval-claims-v1');
  const claimsLockPath = path.join(claimsRoot, 'claims.writer-lock');
  let claimsReplacementIno = -1;
  const claimJournal = new ApprovalClaimJournal(claimsRoot, {
    approvalStorePath: approvalPath,
    fault: async (point) => {
      if (point === 'claim-journal-before-write') {
        await unlink(claimsLockPath);
        await writeFile(claimsLockPath, '737373\n', { mode: 0o600 });
        claimsReplacementIno = (await lstat(claimsLockPath)).ino;
      }
    },
  });
  await claimJournal.load();
  const approval2 = await approvalStore.create(
    makeApprovalScope({
      sourceArtifactId: 'art_claim_ino',
      resolvedTargetDigest: 'f'.repeat(64),
      sourceSha256: createHash('sha256').update('claim-ino').digest('hex'),
    }),
    'operator-1',
    new Date(Date.now() + 600_000).toISOString(),
  );
  await claimJournal.executeFencedAdmission({
    approvalStore,
    jobStore: new NativeJobStore(jobsRoot),
    projectId: 'proj-lock',
    idempotencyKey: 'claim-ino-1',
    approvalId: approval2.approvalId,
    actorId: 'operator-1',
    mode: 'mutate',
    documentId: 'doc-lock',
    sourceArtifactId: 'art_claim_ino',
    sourceSha256: approval2.scope.sourceSha256,
    documentFingerprint: 'fp-lock-1',
    planId: 'plan-lock',
    planVersion: 1,
    capabilities: ['replace-story-content'],
    operationDigest: 'b'.repeat(64),
    resolvedTargetDigest: 'f'.repeat(64),
    requestDigest: '9'.repeat(64),
  });
  assert.equal((await lstat(claimsLockPath)).ino, claimsReplacementIno);
  await unlink(claimsLockPath);

  const claimTarget = path.join(root, 'claim-symlink-target');
  await writeFile(claimTarget, '2147483647\n', { mode: 0o600 });
  await symlink(claimTarget, claimsLockPath);
  await assert.rejects(
    claimJournal.executeFencedAdmission({
      approvalStore,
      jobStore: new NativeJobStore(jobsRoot),
      projectId: 'proj-lock',
      idempotencyKey: 'claim-ino-symlink',
      approvalId: approval2.approvalId,
      actorId: 'operator-1',
      mode: 'mutate',
      documentId: 'doc-lock',
      sourceArtifactId: 'art_claim_ino',
      sourceSha256: approval2.scope.sourceSha256,
      documentFingerprint: 'fp-lock-1',
      planId: 'plan-lock',
      planVersion: 1,
      capabilities: ['replace-story-content'],
      operationDigest: 'b'.repeat(64),
      resolvedTargetDigest: 'f'.repeat(64),
      requestDigest: '8'.repeat(64),
    }),
    /CLAIM_WRITER_LOCK_UNSAFE/,
  );
  assert.equal(await readFile(claimTarget, 'utf8'), '2147483647\n');
});

test('NativeJobStore.load() and reload() enforce WriterFenceToken when released or invalidated', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-njs-fence-load-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Released lease blocks load() before creating root or jobs.writer-lock
  const lease1 = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const token1 = getLeaseWriterFenceToken(lease1);
  await lease1.release();

  const jobsRoot1 = path.join(root, 'native-jobs-released');
  const store1 = new NativeJobStore(jobsRoot1, { fenceToken: token1 });
  await assert.rejects(store1.load(), /PROJECT_WRITER_AUTHORITY_RELEASED/);
  await assert.rejects(access(path.join(jobsRoot1, 'jobs.writer-lock')));

  // Invalidated lease blocks load() and reload() without mutating jobs.writer-lock
  const lease2 = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(() => lease2.releaseSync());
  const token2 = getLeaseWriterFenceToken(lease2);

  const jobsRoot2 = path.join(root, 'native-jobs-invalidated');
  const store2 = new NativeJobStore(jobsRoot2, { fenceToken: token2 });
  await store2.load();
  await store2.create(makeJobInput('before-invalidation'));

  await replaceProjectLeaseLock(root);

  await assert.rejects(store2.reload(), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  await assert.rejects(access(path.join(jobsRoot2, 'jobs.writer-lock')));

  const unloadedStore2 = new NativeJobStore(jobsRoot2, { fenceToken: token2 });
  await assert.rejects(unloadedStore2.load(), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  await assert.rejects(access(path.join(jobsRoot2, 'jobs.writer-lock')));
});

test('withStoreWriterLock fails closed on release if WriterFenceToken is invalidated mid-action', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-fence-mid-action-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  const fenceToken = getLeaseWriterFenceToken(lease);
  const lockPath = path.join(root, 'store.writer-lock');
  let replacementIno = -1;

  await assert.rejects(
    withStoreWriterLock(
      {
        lockPath,
        fenceToken,
        waitWhileHeld: false,
        errors: TEST_LOCK_ERRORS,
      },
      async () => {
        await replaceProjectLeaseLock(root);
        await unlink(lockPath);
        await writeFile(lockPath, '848484\n', { mode: 0o600 });
        replacementIno = (await lstat(lockPath)).ino;
        return 'ok';
      },
    ),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );

  assert.equal((await lstat(lockPath)).ino, replacementIno, 'must not unlink replacement lock on fenced release failure');
});

test('NativeJobStore writes and syncs its PID before assertJournalHeadMatchesMemory() and retries transient empty locks', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-njs-empty-window-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const jobsRoot = path.join(root, 'native-jobs-v1');
  const lockPath = path.join(jobsRoot, 'jobs.writer-lock');
  let observedPidBeforeHeadCheck = '';

  const store = new NativeJobStore(jobsRoot, {
    lockTimeoutMs: 300,
    fault: async (point) => {
      if (point === 'writer-lock-acquired') {
        observedPidBeforeHeadCheck = await readFile(lockPath, 'utf8');
      }
    },
  });
  await store.load();
  await store.create(makeJobInput('pid-check-1'));
  assert.equal(observedPidBeforeHeadCheck, `${process.pid}\n`, 'PID must be written and synced before assertJournalHeadMatchesMemory()');

  // Verify transient empty lock file is retried rather than failing immediately
  await mkdir(jobsRoot, { recursive: true, mode: 0o700 });
  await writeFile(lockPath, '', { mode: 0o600 });
  const timer = setTimeout(() => {
    void unlink(lockPath).catch(() => undefined);
  }, 30);
  t.after(() => clearTimeout(timer));

  await store.reload();
  await assert.rejects(access(lockPath));

  // Permanently empty lock file fails closed after timeout
  const fastStore = new NativeJobStore(jobsRoot, { lockTimeoutMs: 40 });
  await fastStore.load();
  await writeFile(lockPath, '', { mode: 0o600 });
  await assert.rejects(fastStore.reload(), /Native job store writer lock has invalid owner/i);
  await unlink(lockPath);
});
