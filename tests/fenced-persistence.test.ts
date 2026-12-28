import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { access, mkdtemp, readdir, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import express from 'express';
import { createAppServer } from '../server.ts';
import { LocalApprovalStore, type ApprovalScope } from '../src/server/approval-store.ts';
import { ApprovalClaimJournal } from '../src/server/approval-claim-journal.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { registerExecutionAuthorityRoutes } from '../src/server/execution-authority-routes.ts';
import { openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import { closeServerAndDrainWriter } from '../src/server/graceful-shutdown.ts';
import { cleanupOwnedLocalApiTokenFileSync, generateLocalApiToken, publishLocalApiTokenFile } from '../src/server/local-api-token.ts';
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

test('discovery GET expiry routes execute inside writer operation, fail 503 when lease is invalidated, and drain before lease release', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-fence-discovery-get-')));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  t.after(async () => {
    lease.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  const secret = 'stage-zero-discovery-fenced-get-secret-123456';
  let now = Date.now();
  const app = await createAppServer({
    dataRoot: root,
    projectRepository: repository,
    pairingSecret: secret,
    nativeDiscoveryEnabled: true,
    now: () => now,
  });

  const { createServer } = await import('node:http');
  const listener = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const token = String(app.locals.localApiToken);
  t.after(() => new Promise<void>((resolve) => listener.close(() => resolve())));

  const pair = await fetch(`${base}/api/local-identity/pair`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json', 'X-FolioWeave-Local-Token': token },
    body: JSON.stringify({ pairingSecret: secret }),
  });
  assert.equal(pair.status, 200);
  const cookie = pair.headers.get('set-cookie')!.split(';')[0]!;

  const { request: httpRequest } = await import('node:http');
  const send = (reqPath: string, method: string, body?: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest({
        hostname: '127.0.0.1',
        port: address.port,
        path: reqPath,
        method,
        headers: {
          Host: '127.0.0.1:3000',
          Origin: 'http://127.0.0.1:3000',
          'Sec-Fetch-Site': 'same-origin',
          Cookie: cookie,
          'X-FolioWeave-Local-Token': token,
          ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });

  const activated = await send(
    '/api/native-discovery/activation',
    'POST',
    JSON.stringify({ expectedHostVersion: '21.0.0', expectedUxpVersion: '8.0.0', confirmZeroDocumentDiscovery: true }),
  );
  assert.equal(activated.status, 201, activated.body);
  const { ticket } = JSON.parse(activated.body) as { ticket: { sessionId: string } };

  // Advance clock past expiry so GET status / GET list must persist expiry state.
  now += 61_000;
  await replaceLockFile(root);

  const statusRes = await send(`/api/native-discovery/sessions/${ticket.sessionId}`, 'GET');
  assert.equal(statusRes.status, 503, statusRes.body);
  assert.match(statusRes.body, /PROJECT_WRITER_AUTHORITY_INVALIDATED/);

  const listRes = await send('/api/native-discovery/sessions', 'GET');
  assert.equal(listRes.status, 503, listRes.body);
  assert.match(listRes.body, /PROJECT_WRITER_AUTHORITY_INVALIDATED/);

  // Verify the on-disk journal still has the original active record (expiry write was fenced).
  const journal = JSON.parse(await readFile(path.join(root, 'native-discovery-v1', 'journal.json'), 'utf8')) as {
    records: Array<{ sessionId: string; state: string }>;
  };
  assert.equal(journal.records.find((r) => r.sessionId === ticket.sessionId)?.state, 'active');
});

test('local-api-token is published via fenced atomic replace, cleaned up before lease release, and never unlinks a successor token', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-fence-token-file-')));
  const lease1 = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(async () => {
    lease1.releaseSync();
    await rm(root, { recursive: true, force: true });
  });

  const tokenFilePath = path.join(root, 'local-api-token');
  const token1 = generateLocalApiToken();
  const identity1 = await publishLocalApiTokenFile(tokenFilePath, token1, getLeaseWriterFenceToken(lease1));
  assert.ok(identity1, 'published token file must record (dev, ino) identity');
  assert.equal((await readFile(tokenFilePath, 'utf8')).trim(), token1);

  // Verify closeServerAndDrainWriter executes beforeLeaseRelease while the lease is STILL held.
  let lockHeldDuringCleanup = false;
  let tokenRemovedBeforeRelease = false;
  const fakeListener = {
    listening: true,
    close(cb: (error?: Error) => void) {
      this.listening = false;
      cb();
    },
  };
  await closeServerAndDrainWriter(
    fakeListener,
    { close: async () => undefined },
    lease1,
    {
      beforeLeaseRelease: async () => {
        lockHeldDuringCleanup = await access(lockPathFor(root)).then(() => true, () => false);
        tokenRemovedBeforeRelease = cleanupOwnedLocalApiTokenFileSync(tokenFilePath, identity1);
      },
    },
  );
  assert.equal(lockHeldDuringCleanup, true, 'writer lease lock must still be held during beforeLeaseRelease');
  assert.equal(tokenRemovedBeforeRelease, true, 'owner cleanup must unlink its own token inode');
  assert.equal(await access(tokenFilePath).then(() => true, () => false), false);

  // Stale fence token from lease1 must refuse to publish a new token file.
  await assert.rejects(
    publishLocalApiTokenFile(tokenFilePath, generateLocalApiToken(), getLeaseWriterFenceToken(lease1)),
    /PROJECT_WRITER_AUTHORITY_RELEASED/,
  );

  // A successor acquires a new lease and publishes its own token file (different inode).
  const lease2 = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  t.after(() => lease2.releaseSync());
  const token2 = generateLocalApiToken();
  const identity2 = await publishLocalApiTokenFile(tokenFilePath, token2, getLeaseWriterFenceToken(lease2));
  assert.ok(identity2);

  // A late cleanup from the exiting process (with identity1) must NOT unlink the successor's token,
  // even when the filesystem immediately reuses the previously unlinked (dev, ino).
  assert.equal(cleanupOwnedLocalApiTokenFileSync(tokenFilePath, identity1), false);
  assert.equal(
    cleanupOwnedLocalApiTokenFileSync(tokenFilePath, { dev: identity2.dev, ino: identity2.ino, token: token1 }),
    false,
  );
  assert.equal((await readFile(tokenFilePath, 'utf8')).trim(), token2);

  // Cleanup with the successor's own identity removes it cleanly.
  assert.equal(cleanupOwnedLocalApiTokenFileSync(tokenFilePath, identity2), true);
  assert.equal(await access(tokenFilePath).then(() => true, () => false), false);
});
