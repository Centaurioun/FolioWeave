import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { access, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import express from 'express';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import type { NativePublishingEngineReceipt } from '../packages/native-bridge/src/native-publishing-engine.ts';
import { createAppServer } from '../server.ts';
import {
  claimProposal,
  enqueueProposal,
  finishProposal,
  fingerprint,
} from '../src/server/agent-proposal-store.ts';
import { LocalApprovalStore, type ApprovalScope } from '../src/server/approval-store.ts';
import { ApprovalClaimJournal } from '../src/server/approval-claim-journal.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { registerExecutionAuthorityRoutes } from '../src/server/execution-authority-routes.ts';
import { openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import { materializeExecutionInput } from '../src/server/execution-input-materializer.ts';
import { fencedLinkNewFile } from '../src/server/fenced-persistence.ts';
import { closeServerAndDrainWriter } from '../src/server/graceful-shutdown.ts';
import {
  NativeDerivativeMaterializer,
  type ArtifactAccess,
  type JobAccess,
} from '../src/server/native-derivative-materializer.ts';
import { NativeDiscoverySessionStore } from '../src/server/native-discovery-session.ts';
import { recordNativeDelivery } from '../src/server/native-issue-delivery.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import {
  createEmptyNativeStageLedger,
  writeNativeStageLedger,
} from '../src/server/production/neon106/native-run-stages.ts';
import {
  replaceFileAtomically,
  writeRecipeAtomically,
} from '../src/server/production/neon106/run-storage.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { captureRawBodyText } from '../src/server/strict-json-preflight.ts';
import {
  acquireProjectWriterLease,
  assertWriterFenceToken,
  bindProjectRepository,
  getLeaseWriterFenceToken,
  getProjectWriterFenceToken,
  withProjectWriterOperation,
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

test('fencedLinkNewFile enforces mode 0o600, EEXIST semantics, and aborts before link on lock takeover', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-fence-link-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  const fenceToken = getLeaseWriterFenceToken(lease);
  const target = path.join(root, 'published.json');
  await fencedLinkNewFile({
    targetPath: target,
    tempPath: path.join(root, `.tmp-${randomUUID()}`),
    content: JSON.stringify({ first: true }),
    fenceToken,
  });
  const st = await stat(target);
  assert.equal(st.mode & 0o777, 0o600);

  await assert.rejects(
    fencedLinkNewFile({
      targetPath: target,
      tempPath: path.join(root, `.tmp-${randomUUID()}`),
      content: JSON.stringify({ second: true }),
      fenceToken,
    }),
    (err: NodeJS.ErrnoException) => err.code === 'EEXIST',
  );
  assert.equal(await readFile(target, 'utf8'), JSON.stringify({ first: true }));

  // ignoreExisting preserves idempotency without replacing the existing file.
  await fencedLinkNewFile({
    targetPath: target,
    tempPath: path.join(root, `.tmp-${randomUUID()}`),
    content: JSON.stringify({ ignored: true }),
    fenceToken,
    ignoreExisting: true,
  });
  assert.equal(await readFile(target, 'utf8'), JSON.stringify({ first: true }));

  const blockedTarget = path.join(root, 'blocked.json');
  await assert.rejects(
    fencedLinkNewFile({
      targetPath: blockedTarget,
      tempPath: path.join(root, `.tmp-${randomUUID()}`),
      content: 'should-not-publish',
      fenceToken,
      onBeforeLink: async () => {
        await replaceLockFile(root);
      },
    }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  await assert.rejects(access(blockedTarget), /ENOENT/);
  const entries = await readdir(root);
  assert.equal(entries.some((name) => name.startsWith('.tmp-')), false, 'temp file must be cleaned up');
});

test('NativeDerivativeMaterializer aborts publication before link when lock inode is replaced', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-fence-mat-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  const fenceToken = getLeaseWriterFenceToken(lease);
  const bytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const sha = createHash('sha256').update(bytes).digest('hex');
  const sourceId = 'art_11111111-1111-4111-8111-111111111111';
  const derivId = 'art_22222222-2222-4222-8222-222222222222';
  const workspace = path.join(root, 'native-materializations');
  const artifacts: ArtifactAccess = {
    get: async (id) =>
      id === sourceId
        ? ({ artifactId: sourceId, kind: 'source', projectId: 'p1', sha256: sha, sizeBytes: bytes.length } as never)
        : id === derivId
          ? ({
              artifactId: derivId,
              kind: 'derivative',
              projectId: 'p1',
              sourceArtifactId: sourceId,
              jobId: 'job-1',
              sha256: sha,
              sizeBytes: bytes.length,
              cleanupState: 'active',
            } as never)
          : null,
    read: async () => Buffer.from(bytes),
  };
  const jobs: JobAccess = {
    get: async () =>
      ({
        jobId: 'job-1',
        projectId: 'p1',
        state: 'succeeded',
        resultArtifactIds: [derivId],
        sourceArtifactId: sourceId,
        sourceSha256: sha,
      } as never),
  };
  let recorded = 0;
  const materializer = new NativeDerivativeMaterializer(
    workspace,
    artifacts,
    jobs,
    { recordMaterialization: async () => { recorded += 1; } },
    {
      fenceToken,
      fault: async (point) => {
        if (point === 'after-temp-sync') {
          await replaceLockFile(root);
        }
      },
    },
  );

  await assert.rejects(materializer.materialize(derivId), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  assert.equal(recorded, 0);
  const files = await readdir(workspace);
  assert.deepEqual(files, [], 'no materialized .idml or .tmp file may remain after fenced abort');
});

test('NativeDiscoverySessionStore fences activation lock and keeps status/list strictly read-only on lease loss', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-fence-discovery-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  const fenceToken = getLeaseWriterFenceToken(lease);
  const journalPath = path.join(root, 'native-discovery-v1', 'journal.json');
  let now = Date.now();
  const store = new NativeDiscoverySessionStore(journalPath, {
    enabled: true,
    now: () => now,
    fenceToken,
  });
  await store.load();
  const ticket = await store.activate('21.0.0', '8.0.0');
  const journalBefore = await readFile(journalPath, 'utf8');

  // Release the lease and advance clock past session expiry.
  await lease.release();
  now += 120_000;

  // Read methods must still compute expired state without writing to disk.
  const status = await store.status(ticket.sessionId);
  assert.equal(status?.state, 'expired');
  const listed = await store.list();
  assert.equal(listed.length, 0);
  assert.equal(await readFile(journalPath, 'utf8'), journalBefore, 'GET status/list must never mutate journal on disk');

  // Mutating methods must reject with PROJECT_WRITER_AUTHORITY_RELEASED and never create .activation-lock.
  await assert.rejects(store.activate('21.0.0', '8.0.0'), /PROJECT_WRITER_AUTHORITY_RELEASED/);
  await assert.rejects(store.revoke(ticket.sessionId), /PROJECT_WRITER_AUTHORITY_RELEASED/);
  await assert.rejects(access(`${journalPath}.activation-lock`), /ENOENT/);
});

test('materializeExecutionInput enforces writer fence token while preserving EEXIST idempotency', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-fence-exec-input-')));
  await chmod(root, 0o700);
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  const fenceToken = getLeaseWriterFenceToken(lease);
  const bytes = Buffer.from('synthetic-docx-payload');
  const sha = createHash('sha256').update(bytes).digest('hex');

  const first = await materializeExecutionInput(root, bytes, sha, 'docx', { fenceToken });
  const second = await materializeExecutionInput(root, bytes, sha, 'docx', { fenceToken });
  assert.equal(second, first);

  await replaceLockFile(root);
  const nextBytes = Buffer.from('blocked-idml-payload');
  const nextSha = createHash('sha256').update(nextBytes).digest('hex');
  await assert.rejects(
    materializeExecutionInput(root, nextBytes, nextSha, 'idml', { fenceToken }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  await assert.rejects(access(path.join(root, 'execution-inputs-v1', `${nextSha}.idml`)), /ENOENT/);
});

test('AgentProposalStore mutators enforce writer fence token and preserve EEXIST idempotency', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-fence-proposals-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  const fenceToken = getLeaseWriterFenceToken(lease);
  const proposal = {
    version: 1 as const,
    created: Date.now(),
    requestKey: randomUUID(),
    before: 'a'.repeat(64),
    action: {
      kind: 'create_project' as const,
      name: 'Fenced Proposal Project',
      publicationTitle: 'FolioWeave Test',
    },
  };
  const first = await enqueueProposal(root, proposal, { fenceToken });
  assert.equal(first.state, 'pending');
  // EEXIST idempotency on duplicate requestKey still returns the existing proposal status.
  const duplicate = await enqueueProposal(root, proposal, { fenceToken });
  assert.equal(duplicate.requestId, first.requestId);

  await replaceLockFile(root);

  await assert.rejects(
    enqueueProposal(root, { ...proposal, requestKey: randomUUID() }, { fenceToken }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  await assert.rejects(
    claimProposal(root, first.requestId, 'operator-1', 'accept', { fenceToken }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  await assert.rejects(
    finishProposal(root, { requestId: first.requestId, state: 'declined' }, { fenceToken }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  await assert.rejects(access(path.join(root, 'agent-proposals-v1', `${first.requestId}.claim`)), /ENOENT/);
  await assert.rejects(access(path.join(root, 'agent-proposals-v1', `${first.requestId}.receipt`)), /ENOENT/);
});

test('production run-storage and native stage ledger enforce writer fence token', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-fence-prod-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  const fenceToken = getLeaseWriterFenceToken(lease);
  const folder = path.join(root, 'production-recipes-v1');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const recipePath = path.join(folder, `${'1'.repeat(64)}.json`);
  const initialBytes = Buffer.from(JSON.stringify({ format: 1, v: 1 }));
  await writeRecipeAtomically(folder, recipePath, initialBytes, { fenceToken });
  // EEXIST idempotency keeps initial bytes intact.
  await writeRecipeAtomically(folder, recipePath, Buffer.from(JSON.stringify({ format: 1, v: 2 })), { fenceToken });
  assert.deepEqual(await readFile(recipePath), initialBytes);

  const ledger = createEmptyNativeStageLedger({
    projectId: 'proj-fence',
    runRef: '2'.repeat(64),
    planId: 'plan-fence',
    planVersion: 1,
    compositionId: 'comp-fence',
    derivativeSha256: '3'.repeat(64),
  });
  await writeNativeStageLedger(root, ledger, { fenceToken });

  await lease.release();

  const blockedRecipePath = path.join(folder, `${'4'.repeat(64)}.json`);
  await assert.rejects(
    writeRecipeAtomically(folder, blockedRecipePath, Buffer.from('{}'), { fenceToken }),
    /PROJECT_WRITER_AUTHORITY_RELEASED/,
  );
  await assert.rejects(access(blockedRecipePath), /ENOENT/);

  const replacedPath = path.join(folder, 'replaced.json');
  await assert.rejects(
    replaceFileAtomically(folder, replacedPath, Buffer.from('{}'), undefined, { fenceToken }),
    /PROJECT_WRITER_AUTHORITY_RELEASED/,
  );
  await assert.rejects(access(replacedPath), /ENOENT/);

  await assert.rejects(
    writeNativeStageLedger(root, { ...ledger, updatedAt: new Date(Date.now() + 1000).toISOString() }, { fenceToken }),
    /PROJECT_WRITER_AUTHORITY_RELEASED/,
  );
});

test('recordNativeDelivery enforces writer fence token and write-once EEXIST semantics', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-fence-delivery-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  const fenceToken = getLeaseWriterFenceToken(lease);
  const runId = `r59-${'a'.repeat(64)}`;
  const runDir = path.join(root, '.local', 'artifacts', 'publishing', runId);
  await mkdir(runDir, { recursive: true, mode: 0o700 });
  const inddPath = path.join(runDir, `derivative-${runId}.indd`);
  const pdfPath = path.join(runDir, `proof-${runId}.pdf`);
  const inddBytes = Buffer.from('synthetic-indd');
  const pdfBytes = Buffer.from('%PDF-1.4\n');
  await writeFile(inddPath, inddBytes, { mode: 0o600 });
  await writeFile(pdfPath, pdfBytes, { mode: 0o600 });

  const sha = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
  const composed = 'b'.repeat(64);
  const receipt = {
    runId,
    jobId: randomUUID(),
    runDir,
    derivativeIndd: {
      path: inddPath,
      sha256: sha(inddBytes),
      sizeBytes: inddBytes.length,
      saved: true,
      reopenVerified: true,
    },
    pdfProof: {
      path: pdfPath,
      sha256: sha(pdfBytes),
      sizeBytes: pdfBytes.length,
    },
    placement: { overflows: false, textMatchVerified: true },
    composedIdmlQualification: {
      liveQualificationAccepted: true,
      qualificationEvidenceMode: 'live-poppler-verified',
      pdfPageCount: 2,
      composedIdmlSha256Before: composed,
      composedIdmlSha256After: composed,
      issueContinuity: {
        pages: 2,
        pageLabels: ['1', '2'],
        spreadPages: [[1, 2]],
        links: { roots: { inside: 0, outside: 0, unresolved: 0 } },
        linkRepairs: { restored: 0, datesReset: 0 },
        flowAdjustments: { balanced: 0, keeps: 0, rolledBack: false },
        fitChanges: [],
        images: [],
        articles: [{
          position: 1,
          frameCount: 1,
          firstComposedPageIndex: 0,
          lastComposedPageIndex: 1,
          emptyFrameCount: 0,
          unmeasuredFrameCount: 0,
          singleLineFramePageIndices: [],
        }],
        graphicReview: null,
      },
    },
  } as unknown as NativePublishingEngineReceipt;

  const key = 'test-delivery-hmac-key-0123456789';
  await recordNativeDelivery(root, key, receipt, { fenceToken });
  const deliveryFile = path.join(runDir, 'editor-delivery-v1.json');
  const deliveryStat = await stat(deliveryFile);
  assert.equal(deliveryStat.mode & 0o777, 0o600);

  // Write-once semantics: second write must fail with EEXIST.
  await assert.rejects(
    recordNativeDelivery(root, key, receipt, { fenceToken }),
    (err: NodeJS.ErrnoException) => err.code === 'EEXIST',
  );

  // After lock replacement, a new run must be rejected before publishing editor-delivery-v1.json.
  await replaceLockFile(root);
  const runId2 = `r59-${'c'.repeat(64)}`;
  const runDir2 = path.join(root, '.local', 'artifacts', 'publishing', runId2);
  await mkdir(runDir2, { recursive: true, mode: 0o700 });
  await assert.rejects(
    recordNativeDelivery(
      root,
      key,
      {
        ...receipt,
        runId: runId2,
        runDir: runDir2,
        derivativeIndd: { ...receipt.derivativeIndd, path: path.join(runDir2, `derivative-${runId2}.indd`) },
        pdfProof: { ...receipt.pdfProof, path: path.join(runDir2, `proof-${runId2}.pdf`) },
      } as unknown as NativePublishingEngineReceipt,
      { fenceToken },
    ),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  await assert.rejects(access(path.join(runDir2, 'editor-delivery-v1.json')), /ENOENT/);
});

test('createAppServer fences native discovery and proposal routes after lock takeover while keeping GET read-only and readOnly mode intact', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-fence-server-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  const pairingSecret = 'fenced-server-integration-secret-123456';
  const prevProposalsEnv = process.env.FOLIOWEAVE_AGENT_PROPOSALS;
  process.env.FOLIOWEAVE_AGENT_PROPOSALS = '1';
  t.after(() => {
    if (prevProposalsEnv === undefined) delete process.env.FOLIOWEAVE_AGENT_PROPOSALS;
    else process.env.FOLIOWEAVE_AGENT_PROPOSALS = prevProposalsEnv;
  });

  let now = Date.now();
  const app = await createAppServer({
    dataRoot: root,
    projectRepository: repository,
    pairingSecret,
    nativeDiscoveryEnabled: true,
    now: () => now,
  });
  const listener = app.listen(0, '127.0.0.1');
  t.after(async () => {
    if (listener.listening) await new Promise<void>((resolve) => listener.close(() => resolve()));
  });
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const token = String(app.locals.localApiToken);

  const pairRes = await fetch(`${base}/api/local-identity/pair`, {
    method: 'POST',
    headers: {
      Origin: base,
      'Content-Type': 'application/json',
      'X-FolioWeave-Local-Token': token,
    },
    body: JSON.stringify({ pairingSecret }),
  });
  assert.equal(pairRes.status, 200);
  const cookie = pairRes.headers.get('set-cookie')!.split(';')[0]!;

  // Enqueue one pending proposal while lease is active.
  const proposal = {
    version: 1 as const,
    created: Date.now(),
    requestKey: randomUUID(),
    before: fingerprint(repository.listProjects().map((p) => [p.projectId, p.name, p.publicationTitle]).sort()),
    action: {
      kind: 'create_project' as const,
      name: 'Server Fenced Project',
      publicationTitle: 'FolioWeave Magazine',
    },
  };
  const enqueued = await enqueueProposal(root, proposal, { fenceToken: getProjectWriterFenceToken(repository) });

  const discoveryRequest = (
    reqPath: string,
    method: string,
    headers: Record<string, string>,
    body?: string,
  ) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port: address.port,
          path: reqPath,
          method,
          headers: {
            Host: '127.0.0.1:3000',
            Origin: 'http://127.0.0.1:3000',
            'Sec-Fetch-Site': 'same-origin',
            'X-FolioWeave-Local-Token': token,
            ...(body ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) } : {}),
            ...headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });

  // Activate a discovery session while lease is active.
  const actBody = JSON.stringify({
    expectedHostVersion: '21.0.0',
    expectedUxpVersion: '8.0.0',
    confirmZeroDocumentDiscovery: true,
  });
  const actRes = await discoveryRequest('/api/native-discovery/activation', 'POST', { Cookie: cookie }, actBody);
  assert.equal(actRes.status, 201, actRes.body);
  const { ticket } = JSON.parse(actRes.body) as { ticket: { sessionId: string } };
  const journalPath = path.join(root, 'native-discovery-v1', 'journal.json');
  const journalBefore = await readFile(journalPath, 'utf8');

  // Advance time past discovery expiry while lease is active: GET discovery routes must return expired state without mutating journal.json on disk.
  now += 120_000;
  const listRes = await discoveryRequest('/api/native-discovery/sessions', 'GET', { Cookie: cookie });
  assert.equal(listRes.status, 200, listRes.body);
  const statusRes = await discoveryRequest(`/api/native-discovery/sessions/${ticket.sessionId}`, 'GET', { Cookie: cookie });
  assert.equal(statusRes.status, 200, statusRes.body);
  assert.equal((JSON.parse(statusRes.body) as { session: { state: string } }).session.state, 'expired');
  assert.equal(await readFile(journalPath, 'utf8'), journalBefore);

  // Replace lock file to simulate takeover: mutating discovery and proposal routes must fail closed with 503 PROJECT_WRITER_AUTHORITY_INVALIDATED.
  await replaceLockFile(root);
  const blockedAct = await discoveryRequest('/api/native-discovery/activation', 'POST', { Cookie: cookie }, actBody);
  assert.equal(blockedAct.status, 503, blockedAct.body);
  assert.match(blockedAct.body, /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  assert.equal(await readFile(journalPath, 'utf8'), journalBefore);

  const blockedDecision = await fetch(`${base}/api/editor-proposals/decision`, {
    method: 'POST',
    headers: {
      Origin: base,
      Cookie: cookie,
      'Content-Type': 'application/json',
      'X-FolioWeave-Local-Token': token,
    },
    body: JSON.stringify({ requestId: enqueued.requestId, decision: 'decline' }),
  });
  assert.equal(blockedDecision.status, 503);
  assert.match(await blockedDecision.text(), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  await assert.rejects(access(path.join(root, 'agent-proposals-v1', `${enqueued.requestId}.claim`)), /ENOENT/);

  // Verify readOnly: true server boots cleanly without a writer fence token and rejects mutating endpoints.
  const readOnlyRepo = new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  const readOnlyApp = await createAppServer({
    dataRoot: root,
    projectRepository: readOnlyRepo,
    readOnly: true,
    nativeDiscoveryEnabled: true,
  });
  const roListener = readOnlyApp.listen(0, '127.0.0.1');
  t.after(async () => {
    if (roListener.listening) await new Promise<void>((resolve) => roListener.close(() => resolve()));
  });
  await new Promise<void>((resolve) => roListener.once('listening', resolve));
  const roAddr = roListener.address();
  assert.ok(roAddr && typeof roAddr !== 'string');
  const roBase = `http://127.0.0.1:${roAddr.port}`;
  const roRes = await fetch(`${roBase}/api/native-discovery/activation`, {
    method: 'POST',
    headers: {
      Origin: roBase,
      'Content-Type': 'application/json',
      'X-FolioWeave-Local-Token': String(readOnlyApp.locals.localApiToken),
    },
    body: '{}',
  });
  assert.equal(roRes.status, 403);
});
