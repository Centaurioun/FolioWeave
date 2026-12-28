import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ApprovalClaimJournal } from '../src/server/approval-claim-journal.ts';
import { LocalApprovalStore, type ApprovalScope } from '../src/server/approval-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import {
  acquireStoreWriterLock,
  inspectStoreWriterLockFile,
  reconcileStaleStoreWriterLock,
  StoreWriterLockConflictError,
  StoreWriterLockReconciliationError,
  StoreWriterLockReleaseError,
  type StoreWriterLockPayload,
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

function makeJobInput(overrides: Record<string, unknown> = {}) {
  return {
    projectId: 'proj-lock',
    idempotencyKey: `idem-${randomUUID()}`,
    requestDigest: 'c'.repeat(64),
    mode: 'inspect' as const,
    documentId: 'doc-lock',
    sourceArtifactId: `art_${randomUUID()}`,
    sourceSha256: 'd'.repeat(64),
    issuePlanId: 'plan-lock',
    issuePlanVersion: 1,
    ...overrides,
  };
}

function activeLeaseLockPath(root: string): string {
  return path.join(path.dirname(root), `.${path.basename(root)}.folioweave-active.lock`);
}

async function writeStructuredStaleLock(lockPath: string, overrides: Partial<StoreWriterLockPayload> = {}): Promise<StoreWriterLockPayload> {
  const payload: StoreWriterLockPayload = {
    schemaVersion: 1,
    lockId: randomUUID(),
    pid: DEAD_PID,
    leaseEpoch: 42,
    acquiredAt: '2026-12-27T00:00:00.000Z',
    lockPath,
    ...overrides,
  };
  await writeFile(lockPath, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
  return payload;
}

test('all three stores write structured JSON locks with lockId and leaseEpoch immediately on acquisition', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-store-lock-json-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });
  const fenceToken = getLeaseWriterFenceToken(lease);

  // 1. LocalApprovalStore
  const approvalPath = path.join(root, 'approval-records-v1.json');
  const approvalLockPath = `${approvalPath}.writer-lock`;
  let observedApprovalLock: StoreWriterLockPayload | null = null;
  const approvalStore = new LocalApprovalStore(approvalPath, {
    fenceToken,
    beforeRenameHook: async () => {
      observedApprovalLock = JSON.parse(await readFile(approvalLockPath, 'utf8')) as StoreWriterLockPayload;
    },
  });
  await approvalStore.load();
  const approval = await approvalStore.create(
    makeApprovalScope({
      sourceArtifactId: `art_${randomUUID()}`,
      resolvedTargetDigest: 'e'.repeat(64),
    }),
    'operator-1',
    new Date(Date.now() + 600_000).toISOString(),
  );
  assert.ok(observedApprovalLock);
  assert.equal((observedApprovalLock as StoreWriterLockPayload).schemaVersion, 1);
  assert.equal((observedApprovalLock as StoreWriterLockPayload).pid, process.pid);
  assert.equal((observedApprovalLock as StoreWriterLockPayload).leaseEpoch, fenceToken.leaseEpoch);
  assert.equal((observedApprovalLock as StoreWriterLockPayload).lockPath, approvalLockPath);
  assert.ok((observedApprovalLock as StoreWriterLockPayload).lockId.length > 0);
  await assert.rejects(access(approvalLockPath));

  // 2. NativeJobStore (must have non-empty structured JSON already synced before journal write)
  const jobsRoot = path.join(root, 'native-jobs-v1');
  const jobsLockPath = path.join(jobsRoot, 'jobs.writer-lock');
  let observedJobsLock: StoreWriterLockPayload | null = null;
  const jobStore = new NativeJobStore(jobsRoot, {
    fenceToken,
    fault: async (point) => {
      if (point === 'journal-before-write') {
        observedJobsLock = JSON.parse(await readFile(jobsLockPath, 'utf8')) as StoreWriterLockPayload;
      }
    },
  });
  await jobStore.load();
  await jobStore.create(makeJobInput());
  assert.ok(observedJobsLock);
  assert.equal((observedJobsLock as StoreWriterLockPayload).schemaVersion, 1);
  assert.equal((observedJobsLock as StoreWriterLockPayload).pid, process.pid);
  assert.equal((observedJobsLock as StoreWriterLockPayload).leaseEpoch, fenceToken.leaseEpoch);
  assert.equal((observedJobsLock as StoreWriterLockPayload).lockPath, jobsLockPath);
  assert.ok((observedJobsLock as StoreWriterLockPayload).lockId.length > 0);
  await assert.rejects(access(jobsLockPath));

  // 3. ApprovalClaimJournal
  const claimsRoot = path.join(root, 'approval-claims-v1');
  const claimsLockPath = path.join(claimsRoot, 'claims.writer-lock');
  let observedClaimsLock: StoreWriterLockPayload | null = null;
  const claimJournal = new ApprovalClaimJournal(claimsRoot, {
    approvalStorePath: approvalPath,
    fenceToken,
    fault: async (point) => {
      if (point === 'claim-journal-before-write') {
        observedClaimsLock = JSON.parse(await readFile(claimsLockPath, 'utf8')) as StoreWriterLockPayload;
      }
    },
  });
  await claimJournal.load();
  await claimJournal.executeFencedAdmission({
    approvalStore,
    jobStore,
    projectId: approval.scope.projectId,
    idempotencyKey: 'claim-lock-test-1',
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
    requestDigest: createHash('sha256').update('claim-lock-test-1').digest('hex'),
  });
  assert.ok(observedClaimsLock);
  assert.equal((observedClaimsLock as StoreWriterLockPayload).schemaVersion, 1);
  assert.equal((observedClaimsLock as StoreWriterLockPayload).pid, process.pid);
  assert.equal((observedClaimsLock as StoreWriterLockPayload).leaseEpoch, fenceToken.leaseEpoch);
  assert.equal((observedClaimsLock as StoreWriterLockPayload).lockPath, claimsLockPath);
  assert.ok((observedClaimsLock as StoreWriterLockPayload).lockId.length > 0);
  await assert.rejects(access(claimsLockPath));
});

test('lock release refuses to unlink when (dev, ino), lockId, or file type mismatches', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-lock-release-guard-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Case 1: Replaced by a different inode (new writer lock)
  const lockPath1 = path.join(root, 'replaced-inode.writer-lock');
  const handle1 = await acquireStoreWriterLock({ lockPath: lockPath1, storeName: 'TestStore' });
  await unlink(lockPath1);
  const replacementPayload = await writeStructuredStaleLock(lockPath1, { pid: process.pid });
  await assert.rejects(handle1.release(), (err) => {
    assert.ok(err instanceof StoreWriterLockReleaseError);
    assert.equal(err.verification, 'mismatch');
    return true;
  });
  const surviving1 = JSON.parse(await readFile(lockPath1, 'utf8')) as StoreWriterLockPayload;
  assert.equal(surviving1.lockId, replacementPayload.lockId, 'replacement lock must not be unlinked');

  // Case 2: Overwritten in place (same inode, different lockId)
  const lockPath2 = path.join(root, 'mutated-lockid.writer-lock');
  const handle2 = await acquireStoreWriterLock({ lockPath: lockPath2, storeName: 'TestStore' });
  const tamperedPayload: StoreWriterLockPayload = {
    ...handle2.payload,
    lockId: randomUUID(),
  };
  await writeFile(lockPath2, `${JSON.stringify(tamperedPayload)}\n`, { mode: 0o600 });
  await assert.rejects(handle2.release(), (err) => {
    assert.ok(err instanceof StoreWriterLockReleaseError);
    assert.equal(err.verification, 'mismatch');
    return true;
  });
  const surviving2 = JSON.parse(await readFile(lockPath2, 'utf8')) as StoreWriterLockPayload;
  assert.equal(surviving2.lockId, tamperedPayload.lockId, 'in-place tampered lock with mismatched lockId must not be unlinked');

  // Case 3: Replaced with a symlink
  const lockPath3 = path.join(root, 'symlinked.writer-lock');
  const targetPath = path.join(root, 'protected-target.txt');
  await writeFile(targetPath, 'do-not-delete', { mode: 0o600 });
  const handle3 = await acquireStoreWriterLock({ lockPath: lockPath3, storeName: 'TestStore' });
  await unlink(lockPath3);
  await symlink(targetPath, lockPath3);
  await assert.rejects(handle3.release(), (err) => {
    assert.ok(err instanceof StoreWriterLockReleaseError);
    assert.equal(err.verification, 'unsafe');
    return true;
  });
  assert.equal(await readFile(targetPath, 'utf8'), 'do-not-delete');
  assert.equal((await lstat(lockPath3)).isSymbolicLink(), true);
});

test('all three stores fail closed with structured diagnostics on stale locks and never auto-unlink', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-stale-fail-closed-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. LocalApprovalStore
  const approvalPath = path.join(root, 'approval-records-v1.json');
  const approvalLockPath = `${approvalPath}.writer-lock`;
  const staleApproval = await writeStructuredStaleLock(approvalLockPath);
  const approvalStore = new LocalApprovalStore(approvalPath, { lockTimeoutMs: 100 });
  await assert.rejects(
    approvalStore.create(makeApprovalScope(), 'operator-1', new Date(Date.now() + 600_000).toISOString()),
    (err) => {
      assert.ok(err instanceof StoreWriterLockConflictError);
      assert.equal(err.diagnostics.storeName, 'LocalApprovalStore');
      assert.equal(err.diagnostics.format, 'structured-json');
      assert.equal(err.diagnostics.liveness, 'dead');
      assert.equal(err.diagnostics.stale, true);
      assert.equal(err.diagnostics.reconciliationRequired, true);
      assert.equal(err.diagnostics.lockId, staleApproval.lockId);
      assert.equal(err.diagnostics.pid, DEAD_PID);
      assert.equal(err.diagnostics.leaseEpoch, 42);
      return true;
    },
  );
  await access(approvalLockPath);

  // 2. NativeJobStore (load, reload, and write)
  const jobsRoot = path.join(root, 'native-jobs-v1');
  await mkdir(jobsRoot, { recursive: true, mode: 0o700 });
  const jobsLockPath = path.join(jobsRoot, 'jobs.writer-lock');
  const staleJobs = await writeStructuredStaleLock(jobsLockPath);
  const jobStore = new NativeJobStore(jobsRoot, { lockTimeoutMs: 100 });
  await assert.rejects(jobStore.load(), (err) => {
    assert.ok(err instanceof StoreWriterLockConflictError);
    assert.equal(err.diagnostics.storeName, 'NativeJobStore');
    assert.equal(err.diagnostics.lockId, staleJobs.lockId);
    assert.equal(err.diagnostics.liveness, 'dead');
    assert.equal(err.diagnostics.stale, true);
    return true;
  });
  await access(jobsLockPath);

  // 3. ApprovalClaimJournal
  const claimsRoot = path.join(root, 'approval-claims-v1');
  const claimJournal = new ApprovalClaimJournal(claimsRoot, { approvalStorePath: approvalPath, lockTimeoutMs: 100 });
  await claimJournal.load();
  const claimsLockPath = path.join(claimsRoot, 'claims.writer-lock');
  const staleClaims = await writeStructuredStaleLock(claimsLockPath);
  await assert.rejects(
    claimJournal.executeFencedAdmission({
      approvalStore,
      jobStore,
      projectId: 'proj-lock',
      idempotencyKey: 'stale-claim-1',
      approvalId: 'apr-1',
      actorId: 'operator-1',
      mode: 'mutate',
      documentId: 'doc-lock',
      sourceArtifactId: `art_${randomUUID()}`,
      sourceSha256: 'a'.repeat(64),
      documentFingerprint: 'fp-lock-1',
      planId: 'plan-lock',
      planVersion: 1,
      capabilities: ['replace-story-content'],
      operationDigest: 'b'.repeat(64),
      resolvedTargetDigest: 'e'.repeat(64),
      requestDigest: 'f'.repeat(64),
    }),
    (err) => {
      assert.ok(err instanceof StoreWriterLockConflictError);
      assert.equal(err.diagnostics.storeName, 'ApprovalClaimJournal');
      assert.equal(err.diagnostics.lockId, staleClaims.lockId);
      assert.equal(err.diagnostics.liveness, 'dead');
      assert.equal(err.diagnostics.stale, true);
      return true;
    },
  );
  await access(claimsLockPath);
});

test('explicit stale-lock reconciliation verifies (dev, ino), lockId/legacy PID, ESRCH, symlink safety, and fence token', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-reconcile-lock-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. Structured JSON stale lock: rejects wrong lockId, wrong identity, alive PID; succeeds on exact match
  const structuredLockPath = path.join(root, 'structured.writer-lock');
  const payload = await writeStructuredStaleLock(structuredLockPath);
  const inspected = await inspectStoreWriterLockFile(structuredLockPath, 'TestStore');
  assert.ok(inspected && inspected.dev !== null && inspected.ino !== null);

  await assert.rejects(
    reconcileStaleStoreWriterLock({
      lockPath: structuredLockPath,
      expectedIdentity: { dev: inspected.dev, ino: inspected.ino },
      expectedLockId: randomUUID(),
    }),
    (err) => err instanceof StoreWriterLockReconciliationError && err.reason === 'lock-id-mismatch',
  );
  await access(structuredLockPath);

  await assert.rejects(
    reconcileStaleStoreWriterLock({
      lockPath: structuredLockPath,
      expectedIdentity: { dev: inspected.dev, ino: inspected.ino + 1 },
      expectedLockId: payload.lockId,
    }),
    (err) => err instanceof StoreWriterLockReconciliationError && err.reason === 'identity-mismatch',
  );
  await access(structuredLockPath);

  const removedStructured = await reconcileStaleStoreWriterLock({
    lockPath: structuredLockPath,
    expectedIdentity: { dev: inspected.dev, ino: inspected.ino },
    expectedLockId: payload.lockId,
  });
  assert.equal(removedStructured.status, 'removed');
  assert.equal(removedStructured.removedDiagnostics?.lockId, payload.lockId);
  await assert.rejects(access(structuredLockPath));

  // Idempotent when already missing
  const missingResult = await reconcileStaleStoreWriterLock({
    lockPath: structuredLockPath,
    expectedIdentity: { dev: inspected.dev, ino: inspected.ino },
    expectedLockId: payload.lockId,
  });
  assert.equal(missingResult.status, 'already-missing');

  // 2. Alive PID refuses reconciliation
  const liveLockPath = path.join(root, 'live.writer-lock');
  const livePayload = await writeStructuredStaleLock(liveLockPath, { pid: process.pid });
  const liveInspected = await inspectStoreWriterLockFile(liveLockPath, 'TestStore');
  assert.ok(liveInspected && liveInspected.dev !== null && liveInspected.ino !== null);
  await assert.rejects(
    reconcileStaleStoreWriterLock({
      lockPath: liveLockPath,
      expectedIdentity: { dev: liveInspected.dev, ino: liveInspected.ino },
      expectedLockId: livePayload.lockId,
    }),
    (err) => err instanceof StoreWriterLockReconciliationError && err.reason === 'owner-not-dead',
  );
  await access(liveLockPath);

  // 3. Symlink refuses reconciliation and leaves target untouched
  const symlinkLockPath = path.join(root, 'symlink.writer-lock');
  const symlinkTarget = path.join(root, 'symlink-target.txt');
  await writeFile(symlinkTarget, `${DEAD_PID}\n`, { mode: 0o600 });
  await symlink(symlinkTarget, symlinkLockPath);
  const targetStat = await lstat(symlinkTarget);
  await assert.rejects(
    reconcileStaleStoreWriterLock({
      lockPath: symlinkLockPath,
      expectedIdentity: { dev: Number(targetStat.dev), ino: Number(targetStat.ino) },
      expectedLockId: null,
    }),
    (err) => err instanceof StoreWriterLockReconciliationError && err.reason === 'unsafe-lock-file',
  );
  assert.equal(await readFile(symlinkTarget, 'utf8'), `${DEAD_PID}\n`);

  // 4. Legacy PID stale lock succeeds when identity and ESRCH match
  const legacyLockPath = path.join(root, 'legacy.writer-lock');
  await writeFile(legacyLockPath, `${DEAD_PID}\n`, { mode: 0o600 });
  const legacyInspected = await inspectStoreWriterLockFile(legacyLockPath, 'TestStore');
  assert.ok(legacyInspected && legacyInspected.dev !== null && legacyInspected.ino !== null);
  const removedLegacy = await reconcileStaleStoreWriterLock({
    lockPath: legacyLockPath,
    expectedIdentity: { dev: legacyInspected.dev, ino: legacyInspected.ino },
    expectedLockId: null,
    expectedPid: DEAD_PID,
  });
  assert.equal(removedLegacy.status, 'removed');
  await assert.rejects(access(legacyLockPath));

  // 5. Released WriterFenceToken blocks reconciliation
  const leaseRoot = path.join(root, 'lease-root');
  await mkdir(leaseRoot, { recursive: true, mode: 0o700 });
  const lease = await acquireProjectWriterLease(leaseRoot, { adjustRootPermissions: false });
  const fenceToken = getLeaseWriterFenceToken(lease);
  await lease.release();
  const fencedLockPath = path.join(root, 'fenced-stale.writer-lock');
  const fencedPayload = await writeStructuredStaleLock(fencedLockPath);
  const fencedInspected = await inspectStoreWriterLockFile(fencedLockPath, 'TestStore');
  assert.ok(fencedInspected && fencedInspected.dev !== null && fencedInspected.ino !== null);
  await assert.rejects(
    reconcileStaleStoreWriterLock({
      lockPath: fencedLockPath,
      expectedIdentity: { dev: fencedInspected.dev, ino: fencedInspected.ino },
      expectedLockId: fencedPayload.lockId,
      fenceToken,
    }),
    /PROJECT_WRITER_AUTHORITY_RELEASED/,
  );
  await access(fencedLockPath);
});

test('NativeJobStore.load() and reload() reject lock acquisition when WriterFenceToken is released or invalidated', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-native-jobs-fence-load-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Case 1: Released lease blocks load() and reload()
  const lease1 = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const token1 = getLeaseWriterFenceToken(lease1);
  const jobsRoot1 = path.join(root, 'native-jobs-released');
  const loadedStore = new NativeJobStore(jobsRoot1, { fenceToken: token1 });
  await loadedStore.load();
  await loadedStore.create(makeJobInput());

  await lease1.release();

  const unloadedStore = new NativeJobStore(path.join(root, 'native-jobs-never-created'), { fenceToken: token1 });
  await assert.rejects(unloadedStore.load(), /PROJECT_WRITER_AUTHORITY_RELEASED/);
  await assert.rejects(access(path.join(root, 'native-jobs-never-created', 'jobs.writer-lock')));

  await assert.rejects(loadedStore.reload(), /PROJECT_WRITER_AUTHORITY_RELEASED/);
  await assert.rejects(access(path.join(jobsRoot1, 'jobs.writer-lock')));

  // Case 2: Invalidated lease (data-root lock replaced) blocks load() and reload()
  const lease2 = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(() => lease2.releaseSync());
  const token2 = getLeaseWriterFenceToken(lease2);
  const jobsRoot2 = path.join(root, 'native-jobs-invalidated');
  const store2 = new NativeJobStore(jobsRoot2, { fenceToken: token2 });
  await store2.load();

  const dataLock = activeLeaseLockPath(root);
  await unlink(dataLock);
  await writeFile(dataLock, JSON.stringify({ pid: 999999, hostname: 'other', acquiredAt: new Date().toISOString() }), { mode: 0o600 });

  const freshStore2 = new NativeJobStore(jobsRoot2, { fenceToken: token2 });
  await assert.rejects(freshStore2.load(), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  await assert.rejects(access(path.join(jobsRoot2, 'jobs.writer-lock')));

  await assert.rejects(store2.reload(), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  await assert.rejects(access(path.join(jobsRoot2, 'jobs.writer-lock')));
});
