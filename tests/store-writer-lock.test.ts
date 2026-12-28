import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, link, lstat, mkdtemp, readdir, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LocalApprovalStore, type ApprovalScope } from '../src/server/approval-store.ts';
import { ApprovalClaimJournal } from '../src/server/approval-claim-journal.ts';
import { bindNativeJobStoreWriterFence, NativeJobStore } from '../src/server/native-job-store.ts';
import {
  inspectPidLockFile,
  publishPidLockFile,
  releaseWriterLock,
  unlinkLockIfSameInode,
} from '../src/server/store-writer-lock.ts';
import { acquireProjectWriterLease, getLeaseWriterFenceToken } from '../src/server/writer-authority.ts';

const DEAD_PID = 2147483647;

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

function makeJobInput(idempotencyKey = `job-${randomUUID()}`) {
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
    approvalId: 'apr-lock-1',
  };
}

async function assertNoLockTempFiles(dir: string): Promise<void> {
  const entries = await readdir(dir);
  const stray = entries.filter((name) => name.includes('.writer-lock.tmp.'));
  assert.deepEqual(stray, [], `expected no stray writer-lock temp files in ${dir}, found: ${stray.join(', ')}`);
}

function lockPathForDataRoot(root: string): string {
  return path.join(path.dirname(root), `.${path.basename(root)}.folioweave-active.lock`);
}

test('publishPidLockFile publishes non-empty synced PID via atomic link(2) and always cleans up tempPath on success and EEXIST', async (t) => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-lock-pub-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'test.writer-lock');

  const lock = await publishPidLockFile(lockPath);
  try {
    const stat = await lstat(lockPath);
    assert.equal(stat.isFile(), true);
    assert.equal(stat.isSymbolicLink(), false);
    assert.equal(stat.nlink, 1);
    assert.equal(stat.mode & 0o077, 0);
    assert.equal(stat.dev, lock.dev);
    assert.equal(stat.ino, lock.ino);
    assert.equal(await readFile(lockPath, 'utf8'), `${process.pid}\n`);
    await assertNoLockTempFiles(dir);

    await assert.rejects(
      publishPidLockFile(lockPath),
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'EEXIST',
    );
    await assertNoLockTempFiles(dir);
  } finally {
    const released = await releaseWriterLock(lockPath, lock);
    assert.equal(released, true);
  }
  await assertNoLockTempFiles(dir);
});

test('inspectPidLockFile tolerates brief nlink===2 micro-window and rejects symlinks, unsafe modes, and nlink>2', async (t) => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-lock-inspect-')));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // nlink === 2 micro-window (between link(tempPath, lockPath) and unlink(tempPath))
  const lockPath = path.join(dir, 'jobs.writer-lock');
  const tempAlias = path.join(dir, '.jobs.writer-lock.alias1');
  await writeFile(lockPath, `${process.pid}\n`, { mode: 0o600 });
  await link(lockPath, tempAlias);

  const inspectedTwo = await inspectPidLockFile(lockPath);
  assert.equal(inspectedTwo.status, 'present');
  if (inspectedTwo.status === 'present') {
    assert.equal(inspectedTwo.rawText, `${process.pid}\n`);
    const stat = await lstat(lockPath);
    assert.equal(stat.nlink, 2);
    assert.equal(inspectedTwo.dev, stat.dev);
    assert.equal(inspectedTwo.ino, stat.ino);
  }

  // NativeJobStore must treat nlink === 2 with live PID as held, not unreadable/unsafe
  const jobStore = new NativeJobStore(dir);
  await assert.rejects(jobStore.load(), /writer lock is held by a live process/i);
  await assertNoLockTempFiles(dir);

  // nlink === 3 must be rejected as unsafe
  const extraAlias = path.join(dir, '.jobs.writer-lock.alias2');
  await link(lockPath, extraAlias);
  const inspectedThree = await inspectPidLockFile(lockPath);
  assert.equal(inspectedThree.status, 'unsafe');
  await unlink(extraAlias);
  await unlink(tempAlias);

  // Group/world-readable mode must be rejected as unsafe
  await chmod(lockPath, 0o644);
  assert.equal((await inspectPidLockFile(lockPath)).status, 'unsafe');
  await unlink(lockPath);

  // Symlink must be rejected as unsafe via O_NOFOLLOW (ELOOP)
  const target = path.join(dir, 'outside-target');
  await writeFile(target, `${process.pid}\n`, { mode: 0o600 });
  await symlink(target, lockPath);
  assert.equal((await inspectPidLockFile(lockPath)).status, 'unsafe');
  assert.equal(await unlinkLockIfSameInode(lockPath, { dev: 0, ino: 0 }), false);
  assert.equal(await readFile(target, 'utf8'), `${process.pid}\n`);
});

test('LocalApprovalStore, ApprovalClaimJournal, and NativeJobStore leave zero stray temp files on success and EEXIST contention and never expose an empty lock', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-lock-clean-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. LocalApprovalStore
  const approvalDir = path.join(root, 'approvals');
  const approvalStore = new LocalApprovalStore(path.join(approvalDir, 'approval-records-v1.json'), { lockTimeoutMs: 45 });
  await approvalStore.create(makeApprovalScope(), 'operator-1', new Date(Date.now() + 600_000).toISOString());
  await assertNoLockTempFiles(approvalDir);

  const approvalLockPath = path.join(approvalDir, 'approval-records-v1.json.writer-lock');
  await writeFile(approvalLockPath, `${process.pid}\n`, { mode: 0o600 });
  await assert.rejects(
    approvalStore.create(makeApprovalScope(), 'operator-1', new Date(Date.now() + 600_000).toISOString()),
    /APPROVAL_WRITER_LOCK_HELD/,
  );
  await assertNoLockTempFiles(approvalDir);
  await unlink(approvalLockPath);

  // 2. ApprovalClaimJournal
  const claimDir = path.join(root, 'claims');
  const jobDir = path.join(root, 'jobs');
  const jobStore = new NativeJobStore(jobDir);
  const claimJournal = new ApprovalClaimJournal(claimDir, {
    approvalStorePath: approvalStore.getStoragePath(),
    lockTimeoutMs: 45,
  });
  await Promise.all([jobStore.load(), claimJournal.load()]);
  await assertNoLockTempFiles(jobDir);
  await assertNoLockTempFiles(claimDir);

  const claimLockPath = path.join(claimDir, 'claims.writer-lock');
  await writeFile(claimLockPath, `${process.pid}\n`, { mode: 0o600 });
  const approval = await approvalStore.create(
    makeApprovalScope({ sourceArtifactId: `art_${randomUUID()}`, resolvedTargetDigest: 'f'.repeat(64) }),
    'operator-1',
    new Date(Date.now() + 600_000).toISOString(),
  );
  await assert.rejects(
    claimJournal.executeFencedAdmission({
      approvalStore,
      jobStore,
      projectId: approval.scope.projectId,
      idempotencyKey: 'claim-eexist-1',
      approvalId: approval.approvalId,
      actorId: 'operator-1',
      mode: 'mutate',
      documentId: approval.scope.documentId,
      sourceArtifactId: approval.scope.sourceArtifactId!,
      sourceSha256: approval.scope.sourceSha256,
      documentFingerprint: approval.scope.documentFingerprint,
      planId: approval.scope.planId,
      planVersion: approval.scope.planVersion,
      capabilities: approval.scope.capabilities,
      operationDigest: approval.scope.operationDigest,
      resolvedTargetDigest: approval.scope.resolvedTargetDigest!,
      requestDigest: '9'.repeat(64),
    }),
    /CLAIM_WRITER_LOCK_HELD/,
  );
  await assertNoLockTempFiles(claimDir);
  await unlink(claimLockPath);

  // 3. NativeJobStore: lock is already populated with PID before assertJournalHeadMatchesMemory / append body runs
  let observedPidDuringAppend = '';
  const inspectingJobStore = new NativeJobStore(jobDir, {
    fault: async (point) => {
      if (point === 'journal-before-write') {
        observedPidDuringAppend = await readFile(path.join(jobDir, 'jobs.writer-lock'), 'utf8');
      }
    },
  });
  await inspectingJobStore.load();
  await inspectingJobStore.create(makeJobInput('non-empty-lock-check'));
  assert.equal(observedPidDuringAppend, `${process.pid}\n`);
  await assertNoLockTempFiles(jobDir);

  const jobLockPath = path.join(jobDir, 'jobs.writer-lock');
  await writeFile(jobLockPath, `${process.pid}\n`, { mode: 0o600 });
  await assert.rejects(inspectingJobStore.reload(), /writer lock is held by a live process/i);
  await assertNoLockTempFiles(jobDir);
  await unlink(jobLockPath);
});

test('(dev, ino) mismatch blocks unlinking during finally release in LocalApprovalStore, ApprovalClaimJournal, and NativeJobStore', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-lock-finally-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. LocalApprovalStore
  const approvalDir = path.join(root, 'approvals');
  const approvalLockPath = path.join(approvalDir, 'approval-records-v1.json.writer-lock');
  let replacementApprovalIno = -1;
  const approvalStore = new LocalApprovalStore(path.join(approvalDir, 'approval-records-v1.json'), {
    afterRenameHook: async () => {
      await unlink(approvalLockPath);
      await writeFile(approvalLockPath, 'replacement-approval\n', { mode: 0o600 });
      replacementApprovalIno = (await lstat(approvalLockPath)).ino;
    },
  });
  await approvalStore.create(makeApprovalScope(), 'operator-1', new Date(Date.now() + 600_000).toISOString());
  assert.ok(replacementApprovalIno > 0);
  assert.equal((await lstat(approvalLockPath)).ino, replacementApprovalIno);
  assert.equal(await readFile(approvalLockPath, 'utf8'), 'replacement-approval\n');
  await unlink(approvalLockPath);

  // 2. NativeJobStore (append + reload)
  const jobDir = path.join(root, 'jobs');
  const jobLockPath = path.join(jobDir, 'jobs.writer-lock');
  let replacementJobIno = -1;
  const jobStore = new NativeJobStore(jobDir, {
    fault: async (point) => {
      if (point === 'journal-before-write') {
        await unlink(jobLockPath);
        await writeFile(jobLockPath, 'replacement-job\n', { mode: 0o600 });
        replacementJobIno = (await lstat(jobLockPath)).ino;
      }
    },
  });
  await jobStore.load();
  await jobStore.create(makeJobInput('finally-ino-job'));
  assert.ok(replacementJobIno > 0);
  assert.equal((await lstat(jobLockPath)).ino, replacementJobIno);
  assert.equal(await readFile(jobLockPath, 'utf8'), 'replacement-job\n');
  await unlink(jobLockPath);

  // 3. ApprovalClaimJournal
  const claimDir = path.join(root, 'claims');
  const claimLockPath = path.join(claimDir, 'claims.writer-lock');
  let replacementClaimIno = -1;
  const plainApprovalStore = new LocalApprovalStore(path.join(root, 'approvals-plain', 'approval-records-v1.json'));
  const plainJobStore = new NativeJobStore(path.join(root, 'jobs-plain'));
  const claimJournal = new ApprovalClaimJournal(claimDir, {
    approvalStorePath: plainApprovalStore.getStoragePath(),
    fault: async (point) => {
      if (point === 'claim-journal-before-write' && replacementClaimIno === -1) {
        await unlink(claimLockPath);
        await writeFile(claimLockPath, 'replacement-claim\n', { mode: 0o600 });
        replacementClaimIno = (await lstat(claimLockPath)).ino;
      }
    },
  });
  await Promise.all([plainApprovalStore.load(), plainJobStore.load(), claimJournal.load()]);
  const sourceSha256 = createHash('sha256').update('claim-finally-test').digest('hex');
  const sourceArtifactId = `art_${randomUUID()}`;
  const approval = await plainApprovalStore.create(
    makeApprovalScope({
      sourceSha256,
      sourceArtifactId,
      resolvedTargetDigest: 'f'.repeat(64),
    }),
    'operator-1',
    new Date(Date.now() + 600_000).toISOString(),
  );
  await claimJournal.executeFencedAdmission({
    approvalStore: plainApprovalStore,
    jobStore: plainJobStore,
    projectId: approval.scope.projectId,
    idempotencyKey: 'finally-ino-claim',
    approvalId: approval.approvalId,
    actorId: 'operator-1',
    mode: 'mutate',
    documentId: approval.scope.documentId,
    sourceArtifactId,
    sourceSha256,
    documentFingerprint: approval.scope.documentFingerprint,
    planId: approval.scope.planId,
    planVersion: approval.scope.planVersion,
    capabilities: approval.scope.capabilities,
    operationDigest: approval.scope.operationDigest,
    resolvedTargetDigest: approval.scope.resolvedTargetDigest!,
    requestDigest: '8'.repeat(64),
  });
  assert.ok(replacementClaimIno > 0);
  assert.equal((await lstat(claimLockPath)).ino, replacementClaimIno);
  assert.equal(await readFile(claimLockPath, 'utf8'), 'replacement-claim\n');
  await unlink(claimLockPath);
});

test('(dev, ino) mismatch blocks unlinking during ESRCH stale-lock cleanup in all three stores', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-lock-esrch-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const originalKill = process.kill;
  let onDeadPidProbe: (() => void) | undefined;
  process.kill = ((pid: number, signal?: string | number) => {
    if (pid === DEAD_PID && signal === 0) {
      onDeadPidProbe?.();
      const err = new Error('ESRCH') as NodeJS.ErrnoException;
      err.code = 'ESRCH';
      throw err;
    }
    return originalKill.call(process, pid, signal as never);
  }) as typeof process.kill;
  t.after(() => {
    process.kill = originalKill;
  });

  const { renameSync, writeFileSync, lstatSync } = await import('node:fs');
  const replaceStaleLock = (lockPath: string): { ino: number } => {
    const beforeIno = lstatSync(lockPath).ino;
    const replacementPath = `${lockPath}.replacement.${randomUUID()}`;
    writeFileSync(replacementPath, `${process.pid}\n`, { mode: 0o600 });
    renameSync(replacementPath, lockPath);
    const afterIno = lstatSync(lockPath).ino;
    assert.notEqual(afterIno, beforeIno, 'replacement lock must have a distinct inode');
    return { ino: afterIno };
  };

  // 1. LocalApprovalStore
  const approvalDir = path.join(root, 'approvals');
  const approvalStore = new LocalApprovalStore(path.join(approvalDir, 'approval-records-v1.json'), { lockTimeoutMs: 45 });
  await approvalStore.load();
  await rm(approvalDir, { recursive: true, force: true });
  await import('node:fs/promises').then(({ mkdir }) => mkdir(approvalDir, { recursive: true, mode: 0o700 }));
  const approvalLockPath = path.join(approvalDir, 'approval-records-v1.json.writer-lock');
  await writeFile(approvalLockPath, `${DEAD_PID}\n`, { mode: 0o600 });
  let approvalReplacementIno = -1;
  onDeadPidProbe = () => {
    approvalReplacementIno = replaceStaleLock(approvalLockPath).ino;
    onDeadPidProbe = undefined;
  };
  await assert.rejects(
    approvalStore.create(makeApprovalScope(), 'operator-1', new Date(Date.now() + 600_000).toISOString()),
    /APPROVAL_WRITER_LOCK_HELD/,
  );
  assert.ok(approvalReplacementIno > 0);
  assert.equal((await lstat(approvalLockPath)).ino, approvalReplacementIno);
  assert.equal(await readFile(approvalLockPath, 'utf8'), `${process.pid}\n`);
  await unlink(approvalLockPath);

  // 2. NativeJobStore
  const jobDir = path.join(root, 'jobs');
  const jobStore = new NativeJobStore(jobDir);
  await jobStore.load();
  const jobLockPath = path.join(jobDir, 'jobs.writer-lock');
  await writeFile(jobLockPath, `${DEAD_PID}\n`, { mode: 0o600 });
  let jobReplacementIno = -1;
  onDeadPidProbe = () => {
    jobReplacementIno = replaceStaleLock(jobLockPath).ino;
    onDeadPidProbe = undefined;
  };
  await assert.rejects(jobStore.reload(), /writer lock is held/i);
  assert.ok(jobReplacementIno > 0);
  assert.equal((await lstat(jobLockPath)).ino, jobReplacementIno);
  assert.equal(await readFile(jobLockPath, 'utf8'), `${process.pid}\n`);
  await unlink(jobLockPath);

  // 3. ApprovalClaimJournal
  const claimDir = path.join(root, 'claims');
  const claimJournal = new ApprovalClaimJournal(claimDir, {
    approvalStorePath: approvalStore.getStoragePath(),
    lockTimeoutMs: 45,
  });
  await claimJournal.load();
  const approval = await approvalStore.create(
    makeApprovalScope({ sourceArtifactId: `art_${randomUUID()}`, resolvedTargetDigest: 'f'.repeat(64) }),
    'operator-1',
    new Date(Date.now() + 600_000).toISOString(),
  );
  const claimLockPath = path.join(claimDir, 'claims.writer-lock');
  await writeFile(claimLockPath, `${DEAD_PID}\n`, { mode: 0o600 });
  let claimReplacementIno = -1;
  onDeadPidProbe = () => {
    claimReplacementIno = replaceStaleLock(claimLockPath).ino;
    onDeadPidProbe = undefined;
  };
  await assert.rejects(
    claimJournal.executeFencedAdmission({
      approvalStore,
      jobStore,
      projectId: approval.scope.projectId,
      idempotencyKey: 'esrch-ino-claim',
      approvalId: approval.approvalId,
      actorId: 'operator-1',
      mode: 'mutate',
      documentId: approval.scope.documentId,
      sourceArtifactId: approval.scope.sourceArtifactId!,
      sourceSha256: approval.scope.sourceSha256,
      documentFingerprint: approval.scope.documentFingerprint,
      planId: approval.scope.planId,
      planVersion: approval.scope.planVersion,
      capabilities: approval.scope.capabilities,
      operationDigest: approval.scope.operationDigest,
      resolvedTargetDigest: approval.scope.resolvedTargetDigest!,
      requestDigest: '7'.repeat(64),
    }),
    /CLAIM_WRITER_LOCK_HELD/,
  );
  assert.ok(claimReplacementIno > 0);
  assert.equal((await lstat(claimLockPath)).ino, claimReplacementIno);
  assert.equal(await readFile(claimLockPath, 'utf8'), `${process.pid}\n`);
  await unlink(claimLockPath);
});

test('NativeJobStore.load() and reload() fail closed when a bound WriterFenceToken is released or invalidated', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-job-fence-load-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Case 1: released lease blocks load() before creating jobs.writer-lock
  const dataRoot1 = path.join(root, 'data-1');
  const lease1 = await acquireProjectWriterLease(dataRoot1, { createRoot: true, adjustRootPermissions: false });
  const token1 = getLeaseWriterFenceToken(lease1);
  const store1 = new NativeJobStore(path.join(dataRoot1, 'native-jobs-v1'));
  bindNativeJobStoreWriterFence(store1, token1);
  await lease1.release();

  await assert.rejects(store1.load(), /PROJECT_WRITER_AUTHORITY_RELEASED/);
  await assert.rejects(lstat(path.join(dataRoot1, 'native-jobs-v1', 'jobs.writer-lock')));

  // Case 2: released lease blocks reload() on an already-loaded store
  const dataRoot2 = path.join(root, 'data-2');
  const lease2 = await acquireProjectWriterLease(dataRoot2, { createRoot: true, adjustRootPermissions: false });
  const token2 = getLeaseWriterFenceToken(lease2);
  const jobDir2 = path.join(dataRoot2, 'native-jobs-v1');
  const store2 = new NativeJobStore(jobDir2, { fenceToken: token2 });
  await store2.load();
  await store2.create(makeJobInput('fence-reload-released'));
  await lease2.release();

  await assert.rejects(store2.reload(), /PROJECT_WRITER_AUTHORITY_RELEASED/);
  await assert.rejects(lstat(path.join(jobDir2, 'jobs.writer-lock')));
  await assertNoLockTempFiles(jobDir2);

  // Case 3: invalidated lease (.folioweave-active.lock replaced) blocks both load() and reload()
  const dataRoot3 = path.join(root, 'data-3');
  const lease3 = await acquireProjectWriterLease(dataRoot3, { createRoot: true, adjustRootPermissions: false });
  t.after(() => lease3.releaseSync());
  const token3 = getLeaseWriterFenceToken(lease3);
  const jobDir3 = path.join(dataRoot3, 'native-jobs-v1');
  const loadedStore3 = new NativeJobStore(jobDir3, { fenceToken: token3 });
  await loadedStore3.load();
  const unloadedStore3 = new NativeJobStore(jobDir3, { fenceToken: token3 });

  const activeLock = lockPathForDataRoot(dataRoot3);
  await unlink(activeLock);
  await writeFile(activeLock, JSON.stringify({ pid: 999999, hostname: 'replacement', acquiredAt: new Date().toISOString() }), { mode: 0o600 });

  await assert.rejects(unloadedStore3.load(), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  await assert.rejects(loadedStore3.reload(), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  await assert.rejects(lstat(path.join(jobDir3, 'jobs.writer-lock')));
  await assertNoLockTempFiles(jobDir3);
});
