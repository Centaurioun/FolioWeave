import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import express from 'express';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import type { NativePublishingEngineReceipt } from '../packages/native-bridge/src/native-publishing-engine.ts';
import { createAppServer } from '../server.ts';
import {
  announceDraftWriter,
  claimProposal,
  enqueueProposal,
  finishProposal,
} from '../src/server/agent-proposal-store.ts';
import { LocalApprovalStore, type ApprovalScope } from '../src/server/approval-store.ts';
import { ApprovalClaimJournal } from '../src/server/approval-claim-journal.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { registerExecutionAuthorityRoutes } from '../src/server/execution-authority-routes.ts';
import { openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import { materializeExecutionInput } from '../src/server/execution-input-materializer.ts';
import { fencedLinkNewFile } from '../src/server/fenced-persistence.ts';
import { closeServerAndDrainWriter } from '../src/server/graceful-shutdown.ts';
import { NativeDerivativeMaterializer } from '../src/server/native-derivative-materializer.ts';
import { NativeDiscoverySessionStore } from '../src/server/native-discovery-session.ts';
import { recordNativeDelivery } from '../src/server/native-issue-delivery.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { replaceFileAtomically, writeRecipeAtomically } from '../src/server/production/neon106/run-storage.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { captureRawBodyText } from '../src/server/strict-json-preflight.ts';
import {
  acquireProjectWriterLease,
  assertWriterFencePolicy,
  assertWriterFenceToken,
  bindProjectRepository,
  getLeaseWriterFenceToken,
  getProjectWriterFenceToken,
  requireWriterFenceToken,
  withProjectWriterOperation,
  type WriterFencePolicy,
  type WriterFenceToken,
} from '../src/server/writer-authority.ts';

function lockPathFor(root: string): string {
  return path.join(path.dirname(root), `.${path.basename(root)}.folioweave-active.lock`);
}

async function replaceLockFile(root: string): Promise<string> {
  const lockPath = lockPathFor(root);
  await unlink(lockPath);
  await writeFile(lockPath, JSON.stringify({ pid: 999999, hostname: 'replacement', acquiredAt: new Date().toISOString() }), { mode: 0o600 });
  return lockPath;
}

function makeApprovalScope(overrides: Partial<ApprovalScope> = {}): ApprovalScope {
  const sha = 'a'.repeat(64);
  return {
    projectId: 'proj-fence',
    documentId: 'doc-fence',
    sourceSha256: sha,
    documentFingerprint: 'fp-fence-1',
    operationDigest: 'b'.repeat(64),
    planId: 'plan-fence',
    planVersion: 1,
    capabilities: ['replace-story-content'],
    ...overrides,
  };
}

test('WriterFenceToken is non-serializable, unforgeable, and tracks monotonic lease epochs', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-fence-token-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const lease1 = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const token1 = getLeaseWriterFenceToken(lease1);
  assert.throws(() => JSON.stringify(token1), /PROJECT_WRITER_FENCE_TOKEN_NOT_SERIALIZABLE/);
  assert.doesNotThrow(() => assertWriterFenceToken(token1));
  assert.throws(
    () => assertWriterFenceToken({ assertWritable() {}, leaseEpoch: token1.leaseEpoch } as unknown as WriterFenceToken),
    /PROJECT_WRITER_AUTHORITY_REQUIRED/,
  );

  await lease1.release();
  assert.throws(() => assertWriterFenceToken(token1), /PROJECT_WRITER_AUTHORITY_RELEASED/);

  const lease2 = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(() => lease2.releaseSync());
  const token2 = getLeaseWriterFenceToken(lease2);
  assert.ok(token2.leaseEpoch > token1.leaseEpoch, 'sequential leases must advance monotonic leaseEpoch');
  assert.doesNotThrow(() => assertWriterFenceToken(token2));
  assert.throws(() => assertWriterFenceToken(token1), /PROJECT_WRITER_AUTHORITY_RELEASED/);
});

test('disconnect during shutdown keeps .folioweave-active.lock held until async route handler finishes auxiliary store commits', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-disconnect-aux-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  const fenceToken = getProjectWriterFenceToken(repository);
  const artifactStore = new LocalArtifactStore(path.join(root, 'artifacts-v1'), { fenceToken });
  const jobStore = new NativeJobStore(path.join(root, 'native-jobs-v1'), { fenceToken });
  const approvalStore = new LocalApprovalStore(path.join(root, 'approval-records-v1.json'), { fenceToken });
  const claimJournal = new ApprovalClaimJournal(path.join(root, 'approval-claims-v1'), {
    approvalStorePath: approvalStore.getStoragePath(),
    fenceToken,
  });
  const authorityRoot = path.join(root, 'execution-authority-v1');
  openExecutionAuthority({ dataRoot: authorityRoot, initialize: true, fenceToken }).close();

  const app = await createAppServer({
    dataRoot: root,
    projectRepository: repository,
    artifactStore,
    jobStore,
    approvalStore,
    claimJournal,
    executionAuthorityRoot: authorityRoot,
  });

  let handlerEntered!: () => void;
  let continueCommits!: () => void;
  let handlerSettled!: () => void;
  let responseClosed!: () => void;
  const entered = new Promise<void>((resolve) => { handlerEntered = resolve; });
  const commitGate = new Promise<void>((resolve) => { continueCommits = resolve; });
  const settled = new Promise<void>((resolve) => { handlerSettled = resolve; });
  const closed = new Promise<void>((resolve) => { responseClosed = resolve; });

  let committedArtifactId = '';
  let committedJobId = '';
  let committedApprovalId = '';
  let committedRunId = '';

  app.post('/__writer-aux-disconnect', async (_req, res) => {
    res.once('close', responseClosed);
    try {
      handlerEntered();
      await commitGate;
      const art = await artifactStore.putSource({ projectId: 'proj-disconnect', bytes: Buffer.from('artifact-after-disconnect') });
      committedArtifactId = art.artifactId;
      const job = await jobStore.create({
        projectId: 'proj-disconnect',
        idempotencyKey: 'disconnect-job-1',
        requestDigest: 'c'.repeat(64),
        mode: 'inspect',
        documentId: 'doc-1',
        sourceArtifactId: art.artifactId,
        sourceSha256: art.sha256,
        issuePlanId: 'plan-1',
        issuePlanVersion: 1,
        operationDigest: 'd'.repeat(64),
        approvalId: 'apr-1',
      });
      committedJobId = job.jobId;
      const approval = await approvalStore.create(
        makeApprovalScope({ projectId: 'proj-disconnect', sourceSha256: art.sha256 }),
        'operator-1',
        new Date(Date.now() + 600_000).toISOString(),
      );
      committedApprovalId = approval.approvalId;
      const authority = openExecutionAuthority({ dataRoot: authorityRoot, fenceToken });
      try {
        committedRunId = authority.createRun({
          actorId: 'operator-1',
          scope: { productionRunId: `run-${randomUUID()}`, phase: 'disconnect-drain' },
        }).runId;
      } finally {
        authority.close();
      }
      if (!res.destroyed && !res.headersSent) res.status(204).end();
    } finally {
      handlerSettled();
    }
  });

  const listener = app.listen(0, '127.0.0.1');
  t.after(async () => {
    if (listener.listening) await new Promise<void>((resolve) => listener.close(() => resolve()));
  });
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');

  const controller = new AbortController();
  const request = fetch(`http://127.0.0.1:${address.port}/__writer-aux-disconnect`, {
    method: 'POST',
    signal: controller.signal,
  }).catch(() => undefined);

  await entered;
  controller.abort();
  await closed;

  let shutdownSettled = false;
  const shutdown = closeServerAndDrainWriter(listener, { close: async () => undefined }, lease).then((result) => {
    shutdownSettled = true;
    return result;
  });

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(shutdownSettled, false, 'shutdown must remain blocked while disconnected async handler is still running');
  await assert.rejects(acquireProjectWriterLease(root, { adjustRootPermissions: false }), /active or has a stale lease/);

  continueCommits();
  await settled;
  await request;
  await shutdown;
  assert.equal(shutdownSettled, true);

  // Verify all auxiliary store commits landed cleanly before the lock was released.
  assert.ok(committedArtifactId);
  assert.ok(committedJobId);
  assert.ok(committedApprovalId);
  assert.ok(committedRunId);
  assert.equal((await artifactStore.get(committedArtifactId))?.artifactId, committedArtifactId);
  assert.equal((await jobStore.get(committedJobId))?.jobId, committedJobId);
  assert.equal((await approvalStore.get(committedApprovalId))?.approvalId, committedApprovalId);
  const reopenedAuthority = openExecutionAuthority({ dataRoot: authorityRoot });
  try {
    assert.equal(reopenedAuthority.getRun(committedRunId, 'operator-1').runId, committedRunId);
  } finally {
    reopenedAuthority.close();
  }

  // Lock is now cleanly released.
  const nextLease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  nextLease.releaseSync();
});

test('execution-authority-routes runWriterOperation keeps writer lease held across disconnect until handler settles', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-ea-route-disconnect-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  const fenceToken = getProjectWriterFenceToken(repository);
  const authorityRoot = path.join(root, 'execution-authority-v1');
  openExecutionAuthority({ dataRoot: authorityRoot, initialize: true, fenceToken }).close();

  let scopeEntered!: () => void;
  let continueScope!: () => void;
  const entered = new Promise<void>((resolve) => { scopeEntered = resolve; });
  const gate = new Promise<void>((resolve) => { continueScope = resolve; });

  const app = express();
  app.use(express.json({ verify: captureRawBodyText }));
  registerExecutionAuthorityRoutes(app, {
    authenticate: () => 'operator-1',
    resolveScope: async () => {
      scopeEntered();
      await gate;
      return { productionRunId: `ea-${randomUUID()}`, source: 'disconnect-test' };
    },
    openAuthority: () => openExecutionAuthority({ dataRoot: authorityRoot, fenceToken }),
    execute: async () => ({ ok: true }),
    runWriterOperation: (op) => withProjectWriterOperation(repository, op),
  });

  const listener = app.listen(0, '127.0.0.1');
  t.after(async () => {
    if (listener.listening) await new Promise<void>((resolve) => listener.close(() => resolve()));
  });
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');

  const controller = new AbortController();
  const reqPromise = fetch(`http://127.0.0.1:${address.port}/api/operations/execution-authority/create-run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scopeRequest: { id: 'req-1' } }),
    signal: controller.signal,
  }).catch(() => undefined);

  await entered;
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 25));

  let drained = false;
  const releasePromise = lease.release().then(() => { drained = true; });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(drained, false, 'lease must remain held until execution authority route handler settles');
  await assert.rejects(acquireProjectWriterLease(root, { adjustRootPermissions: false }));

  continueScope();
  await reqPromise;
  await releasePromise;
  assert.equal(drained, true);
});

test('LocalArtifactStore aborts manifest commit before rename when .folioweave-active.lock is replaced', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-fence-artifact-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  const fenceToken = getLeaseWriterFenceToken(lease);
  let inject = false;
  const store = new LocalArtifactStore(path.join(root, 'artifacts-v1'), {
    fenceToken,
    fault: async (point) => {
      if (inject && point === 'manifest-before-rename') {
        await replaceLockFile(root);
      }
    },
  });
  await store.load();
  const first = await store.putSource({ projectId: 'proj-1', bytes: Buffer.from('first-valid') });
  const manifestPath = path.join(root, 'artifacts-v1', 'artifact-manifest-v1.json');
  const beforeManifest = await readFile(manifestPath);

  inject = true;
  await assert.rejects(
    store.putSource({ projectId: 'proj-1', bytes: Buffer.from('blocked-second') }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );

  assert.deepEqual(await readFile(manifestPath), beforeManifest, 'manifest must remain intact after fenced abort');
  assert.deepEqual((await store.list()).map((item) => item.artifactId), [first.artifactId], 'uncommitted artifact must not enter the manifest');
  assert.equal((await store.audit()).orphanFileIds.length, 1, 'blob published before manifest failure must remain explicitly detectable as an orphan');
  const entries = await readdir(path.join(root, 'artifacts-v1'));
  assert.equal(entries.some((name) => name.startsWith('.manifest-')), false, 'temp manifest must be cleaned up');
  await access(lockPathFor(root));

  const reopened = new LocalArtifactStore(path.join(root, 'artifacts-v1'));
  await reopened.load();
  const listed = await reopened.list();
  assert.deepEqual(listed.map((item) => item.artifactId), [first.artifactId]);
});

test('LocalApprovalStore aborts snapshot commit before rename when .folioweave-active.lock is replaced', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-fence-approval-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  const fenceToken = getLeaseWriterFenceToken(lease);
  const storagePath = path.join(root, 'approval-records-v1.json');
  let inject = false;
  const store = new LocalApprovalStore(storagePath, {
    fenceToken,
    beforeRenameHook: async () => {
      if (inject) {
        await replaceLockFile(root);
      }
    },
  });
  await store.load();
  const first = await store.create(makeApprovalScope(), 'operator-1', new Date(Date.now() + 600_000).toISOString());
  const beforeSnapshot = await readFile(storagePath);

  inject = true;
  await assert.rejects(
    store.create(makeApprovalScope({ documentId: 'doc-2' }), 'operator-1', new Date(Date.now() + 600_000).toISOString()),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );

  assert.deepEqual(await readFile(storagePath), beforeSnapshot, 'approval snapshot must remain intact');
  assert.equal(store.isPoisoned(), false);
  const entries = await readdir(root);
  assert.equal(entries.some((name) => name.endsWith('.tmp')), false, 'temp snapshot must be cleaned up');
  await access(lockPathFor(root));

  const reopened = new LocalApprovalStore(storagePath);
  const loaded = await reopened.load();
  assert.deepEqual(loaded.map((r) => r.approvalId), [first.approvalId]);
});

test('NativeJobStore aborts journal append before write when .folioweave-active.lock is replaced', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-fence-jobs-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  const fenceToken = getLeaseWriterFenceToken(lease);
  let inject = false;
  const store = new NativeJobStore(path.join(root, 'native-jobs-v1'), {
    fenceToken,
    fault: async (point) => {
      if (inject && point === 'journal-before-write') {
        await replaceLockFile(root);
      }
    },
  });
  await store.load();
  const first = await store.create({
    projectId: 'proj-1',
    idempotencyKey: 'job-1',
    requestDigest: '1'.repeat(64),
    mode: 'inspect',
    documentId: 'doc-1',
    sourceArtifactId: `art_${randomUUID()}`,
    sourceSha256: '2'.repeat(64),
    issuePlanId: 'plan-1',
    issuePlanVersion: 1,
    operationDigest: '3'.repeat(64),
    approvalId: 'apr-1',
  });
  const journalPath = path.join(root, 'native-jobs-v1', 'jobs.journal');
  const beforeJournal = await readFile(journalPath);

  inject = true;
  await assert.rejects(
    store.create({
      projectId: 'proj-1',
      idempotencyKey: 'job-2',
      requestDigest: '4'.repeat(64),
      mode: 'inspect',
      documentId: 'doc-1',
      sourceArtifactId: first.sourceArtifactId,
      sourceSha256: '2'.repeat(64),
      issuePlanId: 'plan-1',
      issuePlanVersion: 1,
      operationDigest: '5'.repeat(64),
      approvalId: 'apr-2',
    }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );

  assert.deepEqual(await readFile(journalPath), beforeJournal, 'native job journal must remain intact');
  assert.equal(store.isPoisoned(), false);
  await access(lockPathFor(root));

  const reopened = new NativeJobStore(path.join(root, 'native-jobs-v1'));
  await reopened.load();
  assert.deepEqual((await reopened.list()).map((j) => j.jobId), [first.jobId]);
});

test('ApprovalClaimJournal aborts journal append before write when .folioweave-active.lock is replaced', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-fence-claims-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  const fenceToken = getLeaseWriterFenceToken(lease);
  const approvalStore = new LocalApprovalStore(path.join(root, 'approval-records-v1.json'), { fenceToken });
  const jobStore = new NativeJobStore(path.join(root, 'native-jobs-v1'), { fenceToken });
  let inject = false;
  const claimJournal = new ApprovalClaimJournal(path.join(root, 'approval-claims-v1'), {
    approvalStorePath: approvalStore.getStoragePath(),
    fenceToken,
    fault: async (point) => {
      if (inject && point === 'claim-journal-before-write') {
        await replaceLockFile(root);
      }
    },
  });
  await Promise.all([approvalStore.load(), jobStore.load(), claimJournal.load()]);

  const sourceSha256 = createHash('sha256').update('source-idml-bytes').digest('hex');
  const sourceArtifactId = `art_${randomUUID()}`;
  const operationDigest = 'e'.repeat(64);
  const resolvedTargetDigest = 'f'.repeat(64);
  const requestDigest = '9'.repeat(64);
  const scope = makeApprovalScope({
    projectId: 'proj-claim',
    documentId: 'doc-claim',
    sourceSha256,
    documentFingerprint: 'fp-claim-1',
    operationDigest,
    planId: 'plan-claim',
    planVersion: 1,
    sourceArtifactId,
    resolvedTargetDigest,
  });
  const approval = await approvalStore.create(scope, 'operator-1', new Date(Date.now() + 600_000).toISOString());

  inject = true;
  await assert.rejects(
    claimJournal.executeFencedAdmission({
      approvalStore,
      jobStore,
      projectId: 'proj-claim',
      idempotencyKey: 'claim-idem-1',
      approvalId: approval.approvalId,
      actorId: 'operator-1',
      mode: 'mutate',
      documentId: 'doc-claim',
      sourceArtifactId,
      sourceSha256,
      documentFingerprint: 'fp-claim-1',
      planId: 'plan-claim',
      planVersion: 1,
      capabilities: ['replace-story-content'],
      operationDigest,
      resolvedTargetDigest,
      requestDigest,
    }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );

  // Journal file must have 0 bytes committed and approval must remain unconsumed.
  const journalPath = path.join(root, 'approval-claims-v1', 'approval-claims.journal');
  const journalBytes = await readFile(journalPath);
  assert.equal(journalBytes.length, 0, 'claim journal must have no bytes written after fenced abort');
  assert.equal(claimJournal.isPoisoned(), false);
  const reloadedApproval = await new LocalApprovalStore(path.join(root, 'approval-records-v1.json')).get(approval.approvalId);
  assert.equal(reloadedApproval?.consumedAt, null);
  await access(lockPathFor(root));

  const reopenedJournal = new ApprovalClaimJournal(path.join(root, 'approval-claims-v1'));
  await reopenedJournal.load();
  assert.equal((await reopenedJournal.listClaims()).length, 0);
});

test('openExecutionAuthority rolls back SQLite transaction before COMMIT when .folioweave-active.lock is replaced', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-fence-sqlite-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  const fenceToken = getLeaseWriterFenceToken(lease);
  const authorityRoot = path.join(root, 'execution-authority-v1');
  let inject = false;
  const store = openExecutionAuthority({
    dataRoot: authorityRoot,
    initialize: true,
    fenceToken,
    beforeCommitHook: () => {
      if (inject) {
        // Synchronous lock replacement inside BEGIN IMMEDIATE right before COMMIT.
        const lockPath = lockPathFor(root);
        unlinkSync(lockPath);
        writeFileSync(lockPath, JSON.stringify({ pid: 999999, hostname: 'replacement', acquiredAt: new Date().toISOString() }), { mode: 0o600 });
      }
    },
  });
  t.after(() => store.close());

  const first = store.createRun({ actorId: 'operator-1', scope: { productionRunId: `run-${randomUUID()}`, ok: true } });

  inject = true;
  assert.throws(
    () => store.issueApproval({ runId: first.runId, actorId: 'operator-1', expiresAt: Date.now() + 600_000 }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );

  await access(lockPathFor(root));

  const reopened = openExecutionAuthority({ dataRoot: authorityRoot });
  try {
    const status = reopened.getRunStatus(first.runId, 'operator-1');
    assert.equal(status.state, 'created', 'uncommitted approval transition must have been rolled back');
  } finally {
    reopened.close();
  }
  const db = new DatabaseSync(path.join(authorityRoot, 'execution-authority-v1.sqlite'));
  try {
    const approvals = db.prepare('SELECT * FROM approvals WHERE run_id=?').all(first.runId);
    assert.equal(approvals.length, 0, 'no approval row may survive rolled-back transaction');
  } finally {
    db.close();
  }
});

test('requireWriterFenceToken and assertWriterFencePolicy reject undefined, forged, invalid, released, and invalidated tokens', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-fence-policy-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const token = getLeaseWriterFenceToken(lease);

  assert.throws(() => requireWriterFenceToken(undefined as unknown as WriterFenceToken), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  assert.throws(
    () => requireWriterFenceToken({ assertWritable() {}, leaseEpoch: token.leaseEpoch } as unknown as WriterFenceToken),
    /PROJECT_WRITER_AUTHORITY_REQUIRED/,
  );
  assert.throws(() => assertWriterFencePolicy(undefined as unknown as WriterFencePolicy), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  assert.throws(
    () => assertWriterFencePolicy({ mode: 'explicit-unfenced', reason: 'unknown' } as unknown as WriterFencePolicy),
    /PROJECT_WRITER_AUTHORITY_REQUIRED/,
  );
  assert.throws(
    () => assertWriterFencePolicy({ mode: 'fenced', token: undefined as unknown as WriterFenceToken }),
    /PROJECT_WRITER_AUTHORITY_REQUIRED/,
  );

  assert.doesNotThrow(() => requireWriterFenceToken(token));
  assert.doesNotThrow(() => assertWriterFencePolicy({ mode: 'fenced', token }));
  assert.doesNotThrow(() => assertWriterFencePolicy({ mode: 'explicit-unfenced', reason: 'read-only-server' }));
  assert.doesNotThrow(() => assertWriterFencePolicy({ mode: 'explicit-unfenced', reason: 'external-mcp-caller' }));
  assert.doesNotThrow(() => assertWriterFencePolicy({ mode: 'explicit-unfenced', reason: 'unit-test' }));

  await lease.release();
  assert.throws(() => requireWriterFenceToken(token), /PROJECT_WRITER_AUTHORITY_RELEASED/);
  assert.throws(() => assertWriterFencePolicy({ mode: 'fenced', token }), /PROJECT_WRITER_AUTHORITY_RELEASED/);

  const lease2 = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(() => lease2.releaseSync());
  const token2 = getLeaseWriterFenceToken(lease2);
  await replaceLockFile(root);
  assert.throws(() => requireWriterFenceToken(token2), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  assert.throws(() => assertWriterFencePolicy({ mode: 'fenced', token: token2 }), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
});

test('fencedLinkNewFile aborts before link on mid-flight lock replacement and preserves EEXIST semantics', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-fenced-link-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  const fencePolicy: WriterFencePolicy = { mode: 'fenced', token: getLeaseWriterFenceToken(lease) };
  const dir = path.join(root, 'links');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, 'once.json');

  await fencedLinkNewFile({
    targetPath: target,
    tempPath: path.join(dir, '.once-1.tmp'),
    content: Buffer.from('first'),
    directoryPath: dir,
    fencePolicy,
  });
  await assert.rejects(
    fencedLinkNewFile({
      targetPath: target,
      tempPath: path.join(dir, '.once-2.tmp'),
      content: Buffer.from('second'),
      directoryPath: dir,
      fencePolicy,
    }),
    (err: NodeJS.ErrnoException) => err.code === 'EEXIST',
  );
  await fencedLinkNewFile({
    targetPath: target,
    tempPath: path.join(dir, '.once-3.tmp'),
    content: Buffer.from('third'),
    directoryPath: dir,
    fencePolicy,
    ignoreEexist: true,
  });
  assert.equal(await readFile(target, 'utf8'), 'first');

  const abortedTarget = path.join(dir, 'aborted.json');
  await assert.rejects(
    fencedLinkNewFile({
      targetPath: abortedTarget,
      tempPath: path.join(dir, '.aborted.tmp'),
      content: Buffer.from('must-not-publish'),
      directoryPath: dir,
      fencePolicy,
      onBeforeLink: async () => {
        await replaceLockFile(root);
      },
    }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  assert.deepEqual(await readdir(dir), ['once.json']);
});

test('all six auxiliary writers reject writes after lease release and lock replacement, and discovery reads never write', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-six-aux-')));
  const lease1 = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(async () => {
    lease1.releaseSync();
    await rm(root, { recursive: true, force: true });
  });
  const livePolicy1: WriterFencePolicy = { mode: 'fenced', token: getLeaseWriterFenceToken(lease1) };

  // 1. NativeDiscoverySessionStore: read-only status()/list() must not write to disk on expiry
  let now = Date.now();
  const discoveryPath = path.join(root, 'native-discovery-v1', 'journal.json');
  const discovery = new NativeDiscoverySessionStore(discoveryPath, {
    enabled: true,
    now: () => now,
    fencePolicy: livePolicy1,
  });
  await discovery.load();
  const ticket = await discovery.activate('21.0.0', '8.0.0');
  const beforeReadStat = await stat(discoveryPath);
  const beforeReadRaw = await readFile(discoveryPath, 'utf8');
  now += 60_001;
  assert.equal((await discovery.status(ticket.sessionId))?.state, 'expired');
  const listed = await discovery.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.state, 'expired');
  const afterReadStat = await stat(discoveryPath);
  assert.equal(afterReadStat.ino, beforeReadStat.ino, 'status()/list() must not replace discovery journal on disk');
  assert.equal(await readFile(discoveryPath, 'utf8'), beforeReadRaw);

  // 2. AgentProposalStore mutators succeed under live lease
  const makeProposal = (key: string) => ({
    version: 1 as const,
    created: Date.now(),
    requestKey: key,
    before: '0'.repeat(64),
    action: { kind: 'create_project' as const, name: 'Fenced Proj', publicationTitle: 'Fenced Pub' },
  });
  const p1 = await enqueueProposal(root, makeProposal(randomUUID()), livePolicy1);
  assert.equal(p1.state, 'pending');
  await claimProposal(root, p1.requestId, 'actor-1', 'decline', livePolicy1);
  await finishProposal(root, { requestId: p1.requestId, state: 'declined' }, livePolicy1);
  const removeAnnouncement = await announceDraftWriter(root, { port: 3000, fencePolicy: livePolicy1 });
  await removeAnnouncement();

  // 3. run-storage writers succeed under live lease
  const recipeDir = path.join(root, 'production-recipes-v1');
  await mkdir(recipeDir, { recursive: true, mode: 0o700 });
  const recipePath = path.join(recipeDir, 'recipe-1.json');
  const ledgerPath = path.join(recipeDir, 'ledger-1.json');
  await writeRecipeAtomically(recipeDir, recipePath, Buffer.from('{"ok":1}'), livePolicy1);
  await replaceFileAtomically(recipeDir, ledgerPath, Buffer.from('{"stage":1}'), livePolicy1);

  // 4. materializeExecutionInput succeeds under live lease
  const inputBytes = Buffer.from('fenced-execution-input');
  const inputSha = createHash('sha256').update(inputBytes).digest('hex');
  const matInput = await materializeExecutionInput(root, inputBytes, inputSha, 'docx', { fencePolicy: livePolicy1 });
  await access(matInput);

  // 5. recordNativeDelivery succeeds under live lease and rejects duplicate (write-once EEXIST)
  const makeDeliveryFixture = async (runId: string) => {
    const runDir = path.join(root, '.local', 'artifacts', 'publishing', runId);
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    return {
      runDir,
      receipt: {
        runId,
        jobId: randomUUID(),
        runDir,
        derivativeIndd: {
          path: path.join(runDir, `derivative-${runId}.indd`),
          sha256: '1'.repeat(64),
          sizeBytes: 128,
          saved: true,
          reopenVerified: true,
        },
        pdfProof: {
          path: path.join(runDir, `proof-${runId}.pdf`),
          sha256: '2'.repeat(64),
          sizeBytes: 256,
        },
        placement: { overflows: false, textMatchVerified: true },
        composedIdmlQualification: {
          liveQualificationAccepted: true,
          qualificationEvidenceMode: 'live-poppler-verified',
          pdfPageCount: 2,
          composedIdmlSha256Before: '3'.repeat(64),
          composedIdmlSha256After: '3'.repeat(64),
          issueContinuity: {
            pages: 2,
            links: {},
            articles: [{
              position: 1,
              frameCount: 1,
              firstComposedPageIndex: 0,
              lastComposedPageIndex: 1,
              emptyFrameCount: 0,
              unmeasuredFrameCount: 0,
              singleLineFramePageIndices: [],
            }],
            images: [],
            fitChanges: [],
            graphicReview: null,
          },
        },
      } as unknown as NativePublishingEngineReceipt,
    };
  };
  const delivery1 = await makeDeliveryFixture(`r59-${'a'.repeat(64)}`);
  await recordNativeDelivery(root, 'secret-hmac-key', delivery1.receipt, livePolicy1);
  await assert.rejects(
    recordNativeDelivery(root, 'secret-hmac-key', delivery1.receipt, livePolicy1),
    (err: NodeJS.ErrnoException) => err.code === 'EEXIST',
  );

  // Release lease1: all six auxiliary writers must fail closed with PROJECT_WRITER_AUTHORITY_RELEASED
  await lease1.release();

  const matWorkspace = path.join(root, 'native-materializations');
  const idmlBytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const idmlSha = createHash('sha256').update(idmlBytes).digest('hex');
  const sourceId = 'art_11111111-1111-4111-8111-111111111111';
  const derivId = 'art_22222222-2222-4222-8222-222222222222';
  const releasedMaterializer = new NativeDerivativeMaterializer(
    matWorkspace,
    {
      get: async (id) =>
        id === derivId
          ? {
              artifactId: derivId,
              projectId: 'proj-1',
              kind: 'derivative',
              cleanupState: 'active',
              sourceArtifactId: sourceId,
              jobId: 'job-1',
              sha256: idmlSha,
              sizeBytes: idmlBytes.length,
            } as never
          : { artifactId: sourceId, projectId: 'proj-1', kind: 'source', sha256: '4'.repeat(64) } as never,
      read: async () => idmlBytes,
    },
    { get: async () => ({ jobId: 'job-1', projectId: 'proj-1', state: 'succeeded', sourceArtifactId: sourceId, sourceSha256: '4'.repeat(64), resultArtifactIds: [derivId] }) as never },
    { recordMaterialization: async () => undefined },
    { fencePolicy: livePolicy1 },
  );
  await assert.rejects(() => releasedMaterializer.materialize(derivId), /PROJECT_WRITER_AUTHORITY_RELEASED/);
  await assert.rejects(() => discovery.activate('21.0.0', '8.0.0'), /PROJECT_WRITER_AUTHORITY_RELEASED/);
  await assert.rejects(() => access(`${discoveryPath}.activation-lock`), /ENOENT/);

  const inputBytes2 = Buffer.from('fenced-execution-input-2');
  const inputSha2 = createHash('sha256').update(inputBytes2).digest('hex');
  await assert.rejects(
    () => materializeExecutionInput(root, inputBytes2, inputSha2, 'docx', { fencePolicy: livePolicy1 }),
    /PROJECT_WRITER_AUTHORITY_RELEASED/,
  );
  await assert.rejects(
    () => enqueueProposal(root, makeProposal(randomUUID()), livePolicy1),
    /PROJECT_WRITER_AUTHORITY_RELEASED/,
  );
  await assert.rejects(
    () => writeRecipeAtomically(recipeDir, path.join(recipeDir, 'recipe-released.json'), Buffer.from('{"ok":2}'), livePolicy1),
    /PROJECT_WRITER_AUTHORITY_RELEASED/,
  );
  await assert.rejects(
    () => replaceFileAtomically(recipeDir, ledgerPath, Buffer.from('{"stage":2}'), livePolicy1),
    /PROJECT_WRITER_AUTHORITY_RELEASED/,
  );
  const delivery2 = await makeDeliveryFixture(`r59-${'b'.repeat(64)}`);
  await assert.rejects(
    () => recordNativeDelivery(root, 'secret-hmac-key', delivery2.receipt, livePolicy1),
    /PROJECT_WRITER_AUTHORITY_RELEASED/,
  );
  await assert.rejects(() => access(path.join(delivery2.runDir, 'editor-delivery-v1.json')), /ENOENT/);

  // Acquire lease2 and invalidate its lock mid-flight: all six auxiliary writers must fail with INVALIDATED
  const lease2 = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(() => lease2.releaseSync());
  const livePolicy2: WriterFencePolicy = { mode: 'fenced', token: getLeaseWriterFenceToken(lease2) };

  const invalidatedMaterializer = new NativeDerivativeMaterializer(
    matWorkspace,
    {
      get: async (id) =>
        id === derivId
          ? {
              artifactId: derivId,
              projectId: 'proj-1',
              kind: 'derivative',
              cleanupState: 'active',
              sourceArtifactId: sourceId,
              jobId: 'job-1',
              sha256: idmlSha,
              sizeBytes: idmlBytes.length,
            } as never
          : { artifactId: sourceId, projectId: 'proj-1', kind: 'source', sha256: '4'.repeat(64) } as never,
      read: async () => idmlBytes,
    },
    { get: async () => ({ jobId: 'job-1', projectId: 'proj-1', state: 'succeeded', sourceArtifactId: sourceId, sourceSha256: '4'.repeat(64), resultArtifactIds: [derivId] }) as never },
    { recordMaterialization: async () => undefined },
    {
      fencePolicy: livePolicy2,
      fault: async (point) => {
        if (point === 'after-temp-sync') {
          await replaceLockFile(root);
        }
      },
    },
  );
  await assert.rejects(() => invalidatedMaterializer.materialize(derivId), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  assert.deepEqual(await readdir(matWorkspace), [], 'mid-flight lock replacement must leave no materialized IDML or temp file');

  const discovery2 = new NativeDiscoverySessionStore(discoveryPath, { enabled: true, fencePolicy: livePolicy2 });
  await assert.rejects(() => discovery2.load(), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  await assert.rejects(
    () => materializeExecutionInput(root, inputBytes2, inputSha2, 'docx', { fencePolicy: livePolicy2 }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  await assert.rejects(
    () => enqueueProposal(root, makeProposal(randomUUID()), livePolicy2),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  await assert.rejects(
    () => writeRecipeAtomically(recipeDir, path.join(recipeDir, 'recipe-invalidated.json'), Buffer.from('{"ok":3}'), livePolicy2),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  await assert.rejects(
    () => replaceFileAtomically(recipeDir, ledgerPath, Buffer.from('{"stage":3}'), livePolicy2),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  await assert.rejects(
    () => recordNativeDelivery(root, 'secret-hmac-key', delivery2.receipt, livePolicy2),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  await assert.rejects(() => access(path.join(delivery2.runDir, 'editor-delivery-v1.json')), /ENOENT/);
});
