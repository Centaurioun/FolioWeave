import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import express from 'express';
import type { AgentProposal } from '../packages/contracts/src/agent-proposals.ts';
import type { NativePublishingEngineReceipt } from '../packages/native-bridge/src/native-publishing-engine.ts';
import { createAppServer } from '../server.ts';
import { LocalApprovalStore, type ApprovalScope } from '../src/server/approval-store.ts';
import { ApprovalClaimJournal } from '../src/server/approval-claim-journal.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { registerExecutionAuthorityRoutes } from '../src/server/execution-authority-routes.ts';
import { openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import { createFencedStorageFacade } from '../src/server/fenced-storage-facade.ts';
import { closeServerAndDrainWriter } from '../src/server/graceful-shutdown.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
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

function makeProposalDraft(requestKey: string): AgentProposal {
  return {
    version: 1,
    created: Date.now(),
    requestKey,
    before: 'a'.repeat(64),
    action: {
      kind: 'create_project',
      name: 'Facade Test Project',
      publicationTitle: 'Facade Issue',
    },
  };
}

async function makeDeliveryFixture(root: string): Promise<{ runDir: string; receipt: NativePublishingEngineReceipt }> {
  const runId = `r59-${'c'.repeat(64)}`;
  const runDir = path.join(root, '.local', 'artifacts', 'publishing', runId);
  await mkdir(runDir, { recursive: true, mode: 0o700 });
  const inddPath = path.join(runDir, `derivative-${runId}.indd`);
  const pdfPath = path.join(runDir, `proof-${runId}.pdf`);
  const composed = 'd'.repeat(64);
  const receipt = {
    runId,
    jobId: randomUUID(),
    runDir,
    derivativeIndd: { path: inddPath, sha256: '1'.repeat(64), sizeBytes: 12, saved: true, reopenVerified: true },
    pdfProof: { path: pdfPath, sha256: '2'.repeat(64), sizeBytes: 12 },
    placement: { overflows: false, textMatchVerified: true },
    composedIdmlQualification: {
      liveQualificationAccepted: true,
      qualificationEvidenceMode: 'live-poppler-verified',
      pdfPageCount: 2,
      composedIdmlSha256Before: composed,
      composedIdmlSha256After: composed,
      issueContinuity: {
        pages: 2,
        links: { roots: { inside: 0, outside: 0, unresolved: 0 } },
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
  return { runDir, receipt };
}

async function createLeasedFacadeFixture(t: test.TestContext, prefix: string) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  const authorityRoot = path.join(root, 'execution-authority-v1');
  await mkdir(authorityRoot, { recursive: true, mode: 0o700 });
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });
  const facade = createFencedStorageFacade({
    repository,
    dataRoot: root,
    executionAuthorityRoot: authorityRoot,
  });
  return { root, authorityRoot, lease, repository, facade };
}

test('FencedStorageFacade fails closed with PROJECT_WRITER_AUTHORITY_REQUIRED in readOnly mode', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-facade-ro-')));
  const authorityRoot = path.join(root, 'execution-authority-v1');
  await mkdir(authorityRoot, { recursive: true, mode: 0o700 });
  t.after(() => rm(root, { recursive: true, force: true }));

  const repo = new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  const facade = createFencedStorageFacade({
    repository: repo,
    dataRoot: root,
    executionAuthorityRoot: authorityRoot,
    readOnly: true,
  });
  assert.equal(facade.readOnly, true);

  const bytes = Buffer.from('readonly-payload');
  const sha = createHash('sha256').update(bytes).digest('hex');
  const { receipt } = await makeDeliveryFixture(authorityRoot);
  const materializer = facade.createDerivativeMaterializer({
    workspace: path.join(root, 'mat'),
    artifacts: { get: async () => null, read: async () => bytes },
    jobs: { get: async () => null },
    registry: { recordMaterialization: async () => undefined },
  });
  const discovery = facade.createDiscoverySessionStore({ enabled: true });

  await assert.rejects(facade.atomicReplaceFile({ targetPath: path.join(root, 'a'), tempPath: path.join(root, '.a'), content: bytes }), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(facade.linkNewFile({ targetPath: path.join(root, 'b'), tempPath: path.join(root, '.b'), content: bytes }), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(facade.withFencedLockFile({ lockPath: path.join(root, 'c.lock') }, async () => 'x'), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(materializer.materialize(`art_${randomUUID()}`), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(discovery.load(), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(facade.materializeExecutionInput(bytes, sha, 'docx'), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(facade.proposals.enqueue(makeProposalDraft(randomUUID())), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(facade.proposals.claim('a'.repeat(64), 'op', 'accept'), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(facade.proposals.finish({ requestId: 'a'.repeat(64), state: 'declined' }), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(facade.runStorage.writeRecipe(root, path.join(root, 'r.json'), bytes), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(facade.runStorage.writeStageLedger(root, path.join(root, 's.json'), bytes), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
  await assert.rejects(facade.recordNativeDelivery('k'.repeat(64), receipt), /PROJECT_WRITER_AUTHORITY_REQUIRED/);
});

test('FencedStorageFacade aborts all six auxiliary writers without partial files when lock is replaced', async (t) => {
  const f = await createLeasedFacadeFixture(t, 'folioweave-facade-stale-');
  const payload = Buffer.from('execution-input-bytes');
  const payloadSha = createHash('sha256').update(payload).digest('hex');
  const { runDir, receipt } = await makeDeliveryFixture(f.authorityRoot);

  // 1. recordNativeDelivery aborts before link when lock is replaced
  await assert.rejects(
    f.facade.recordNativeDelivery('k'.repeat(64), receipt, { onBeforeLink: () => replaceLockFile(f.root).then(() => undefined) }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  assert.deepEqual(await readdir(runDir), [], 'delivery dir must contain no receipt or temp files after fenced abort');

  // 2. materializeExecutionInput fails closed on invalidated lease
  await assert.rejects(
    f.facade.materializeExecutionInput(payload, payloadSha, 'docx'),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );

  // 3. proposals enqueue/claim/finish fail closed
  await assert.rejects(f.facade.proposals.enqueue(makeProposalDraft(randomUUID())), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  await assert.rejects(f.facade.proposals.claim('a'.repeat(64), 'op', 'accept'), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  await assert.rejects(f.facade.proposals.finish({ requestId: 'a'.repeat(64), state: 'declined' }), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);

  // 4. runStorage writeRecipe and writeStageLedger fail closed
  const recipeDir = path.join(f.root, 'production-recipes-v1');
  await mkdir(recipeDir, { recursive: true, mode: 0o700 });
  await assert.rejects(f.facade.runStorage.writeRecipe(recipeDir, path.join(recipeDir, 'r.json'), payload), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  await assert.rejects(f.facade.runStorage.writeStageLedger(recipeDir, path.join(recipeDir, 's.json'), payload), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  assert.deepEqual(await readdir(recipeDir), [], 'recipe dir must remain clean after fenced abort');

  // 5. NativeDiscoverySessionStore and NativeDerivativeMaterializer fail closed
  const discovery = f.facade.createDiscoverySessionStore({ enabled: true });
  await assert.rejects(discovery.load(), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
  const idmlBytes = Buffer.from('synthetic-idml-placeholder');
  const materializer = f.facade.createDerivativeMaterializer({
    workspace: path.join(f.root, 'native-materializations'),
    artifacts: { get: async () => null, read: async () => idmlBytes },
    jobs: { get: async () => null },
    registry: { recordMaterialization: async () => undefined },
  });
  await assert.rejects(materializer.materialize(`art_${randomUUID()}`), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
});

test('graceful shutdown waits for in-flight FencedStorageFacade auxiliary write before releasing .folioweave-active.lock', async (t) => {
  const f = await createLeasedFacadeFixture(t, 'folioweave-facade-drain-');
  const { runDir, receipt } = await makeDeliveryFixture(f.authorityRoot);

  let writeEntered!: () => void;
  let resumeWrite!: () => void;
  const entered = new Promise<void>((resolve) => { writeEntered = resolve; });
  const gate = new Promise<void>((resolve) => { resumeWrite = resolve; });

  const deliveryWrite = f.facade.recordNativeDelivery('k'.repeat(64), receipt, {
    onBeforeLink: async () => {
      writeEntered();
      await gate;
    },
  });

  await entered;
  let drained = false;
  const releasePromise = f.lease.release().then(() => { drained = true; });
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(drained, false, 'lease release must wait for in-flight facade auxiliary write');
  await assert.rejects(acquireProjectWriterLease(f.root, { adjustRootPermissions: false }), /active or has a stale lease/);

  resumeWrite();
  await deliveryWrite;
  await releasePromise;
  assert.equal(drained, true);
  await access(path.join(runDir, 'editor-delivery-v1.json'));

  const nextLease = await acquireProjectWriterLease(f.root, { adjustRootPermissions: false });
  nextLease.releaseSync();
});

test('NativeDiscoverySessionStore status() and list() stay read-only on expired sessions without touching disk', async (t) => {
  const f = await createLeasedFacadeFixture(t, 'folioweave-discovery-ro-');
  let now = Date.now();
  const journalPath = path.join(f.root, 'native-discovery-v1', 'journal.json');
  const store = f.facade.createDiscoverySessionStore({ enabled: true, now: () => now });
  await store.load();
  const ticket = await store.activate('21.6.0', 'uxp-9.3.0-local');
  const beforeDisk = await readFile(journalPath, 'utf8');

  // Release the writer lease and expire the session; GET read methods must still succeed without writing.
  await f.lease.release();
  now += 65_000;

  const status = await store.status(ticket.sessionId);
  assert.equal(status?.state, 'expired');
  const expiredList = await store.list();
  assert.equal(expiredList.length, 1);
  assert.equal(expiredList[0]?.state, 'expired');

  now += 65_000;
  assert.equal((await store.list()).length, 0);
  assert.equal(await readFile(journalPath, 'utf8'), beforeDisk, 'read-only status/list must not mutate journal on disk');
});

