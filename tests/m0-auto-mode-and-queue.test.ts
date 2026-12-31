import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAppServer } from '../server.ts';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { applyAutomaticProposal, proposalBaseline } from '../src/server/agent-proposal-actions.ts';
import { createProposalRouteContext, drainLocalDraftQueue, startLocalDraftQueue } from '../src/server/agent-proposal-routes.ts';
import {
  announceDraftWriter,
  claimProposal,
  enqueueProposal,
  finishProposal,
  localDraftWriterRunning,
  proposalStatus,
} from '../src/server/agent-proposal-store.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { IssueCompositionService } from '../src/server/issue-composition-service.ts';
import {
  cleanupOwnedLocalApiTokenFileSync,
  LOCAL_API_TOKEN_HEADER,
  publishLocalApiTokenFile,
} from '../src/server/local-api-token.ts';
import { resolveLocalExecutionMode } from '../src/server/local-pairing.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { reconcileStaleStoreWriterLock, StoreWriterLockConflictError } from '../src/server/store-writer-lock.ts';
import {
  acquireProjectWriterLease,
  bindProjectRepository,
  getProjectWriterLockIdentity,
  tryAcquireProjectWriterLease,
} from '../src/server/writer-authority.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

async function serveApp(t: test.TestContext, app: Awaited<ReturnType<typeof createAppServer>>) {
  const server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    port: address.port,
    host: `127.0.0.1:${address.port}`,
    baseUrl: `http://127.0.0.1:${address.port}`,
    token: String(app.locals.localApiToken),
  };
}

test('resolveLocalExecutionMode defaults to auto and respects manual overrides', () => {
  assert.equal(resolveLocalExecutionMode({ env: {} }).mode, 'auto');
  assert.equal(resolveLocalExecutionMode({ env: { FOLIOWEAVE_LOCAL_MODE: 'auto' } }).automaticLocal, true);
  assert.equal(resolveLocalExecutionMode({ env: { FOLIOWEAVE_LOCAL_MODE: 'manual' } }).mode, 'manual');
  assert.equal(resolveLocalExecutionMode({ env: { FOLIOWEAVE_LOCAL_MODE: 'manual' } }).automaticLocal, false);
  assert.equal(resolveLocalExecutionMode({ pairingSecret: 's'.repeat(32), env: {} }).mode, 'manual');
  assert.equal(resolveLocalExecutionMode({ env: { FOLIOWEAVE_LOCAL_PAIRING_SECRET: 's'.repeat(32) } }).mode, 'manual');
  assert.equal(resolveLocalExecutionMode({ readOnly: true, automaticLocal: true, env: {} }).mode, 'manual');
  assert.throws(() => resolveLocalExecutionMode({ env: { FOLIOWEAVE_LOCAL_MODE: 'bogus' } }), /INVALID_FOLIOWEAVE_LOCAL_MODE/);
});

test('auto mode serves /api/health without capability token, auto-provisions authority, and preserves loopback guards', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m0-auto-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  const app = await createAppServer({ dataRoot, projectRepository: repository });
  const srv = await serveApp(t, app);

  // /api/health works on loopback without X-FolioWeave-Local-Token
  const healthRes = await fetch(`${srv.baseUrl}/api/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json() as Record<string, unknown>;
  assert.equal(health.status, 'ok');
  assert.equal(health.localMode, 'auto');
  assert.equal(health.automaticLocal, true);
  assert.equal(health.localPairingEnabled, true);
  assert.equal(health.executionAuthorityProvisioned, true);
  assert.equal(health.approvalKeyConfigured, true);
  assert.equal(health.nativeMutationEnabled, false);

  // Cross-site Origin on /api/health is still rejected
  const crossHealth = await fetch(`${srv.baseUrl}/api/health`, {
    headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(crossHealth.status, 403);
  assert.equal((await crossHealth.json() as { error: string }).error, 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED');

  // Protected API routes still require X-FolioWeave-Local-Token
  const unauthProjects = await fetch(`${srv.baseUrl}/api/projects`);
  assert.equal(unauthProjects.status, 403);
  assert.equal((await unauthProjects.json() as { error: string }).error, 'LOCAL_API_TOKEN_REQUIRED');

  // Auto-mode auto-pairs session for local token + Origin without manual pairing secret
  const authStatus = await fetch(`${srv.baseUrl}/api/operations/execution-authority/status`, {
    method: 'POST',
    headers: {
      Origin: srv.baseUrl,
      'Content-Type': 'application/json',
      [LOCAL_API_TOKEN_HEADER]: srv.token,
    },
    body: JSON.stringify({ runId: 'nonexistent-run-check' }),
  });
  // 409 authority_refused (RUN_NOT_FOUND) proves both auto-pairing and auto-provisioned SQLite store worked
  assert.equal(authStatus.status, 409);
  assert.equal((await authStatus.json() as { error: string }).error, 'authority_refused');
});

test('manual mode preserves pairing gate and does not auto-provision authority', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m0-manual-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  const prevMode = process.env.FOLIOWEAVE_LOCAL_MODE;
  process.env.FOLIOWEAVE_LOCAL_MODE = 'manual';
  t.after(() => {
    if (prevMode === undefined) delete process.env.FOLIOWEAVE_LOCAL_MODE;
    else process.env.FOLIOWEAVE_LOCAL_MODE = prevMode;
  });

  const app = await createAppServer({ dataRoot, projectRepository: repository });
  const srv = await serveApp(t, app);

  const health = await (await fetch(`${srv.baseUrl}/api/health`)).json() as Record<string, unknown>;
  assert.equal(health.localMode, 'manual');
  assert.equal(health.automaticLocal, false);
  assert.equal(health.executionAuthorityProvisioned, false);
  assert.equal(health.approvalKeyConfigured, false);

  const unauthStatus = await fetch(`${srv.baseUrl}/api/operations/execution-authority/status`, {
    method: 'POST',
    headers: {
      Origin: srv.baseUrl,
      'Content-Type': 'application/json',
      [LOCAL_API_TOKEN_HEADER]: srv.token,
    },
    body: JSON.stringify({ runId: 'run-1' }),
  });
  assert.equal(unauthStatus.status, 401);
});

test('startLocalDraftQueue applies legitimate pre-startup pending proposals and skips applied/rejected/stale ones', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m0-queue-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const jobStore = new NativeJobStore(path.join(root, 'native-jobs-v1'));
  const artifactStore = new LocalArtifactStore(path.join(root, 'artifacts-v1'));
  await Promise.all([jobStore.load(), artifactStore.load()]);
  const composition = new IssueCompositionService({
    repository: {
      resolve: () => undefined,
      findCompositionByRequestDigest: () => undefined,
      findCompositionByJobId: () => undefined,
      saveIssueComposition: () => undefined,
    },
    artifacts: artifactStore,
    jobs: jobStore,
    compose: async () => {
      throw new Error('UNUSED');
    },
  });

  const makeCreateProject = (name: string, created: number, requestKey = randomUUID()) => {
    const action = { kind: 'create_project' as const, name, publicationTitle: `${name} Pub` };
    return {
      version: 1 as const,
      created,
      requestKey,
      before: proposalBaseline(repository, action),
      action,
    };
  };

  // Enqueue one legitimate proposal BEFORE queue startup (created 10s ago)
  const preStartupKey = randomUUID();
  const preStartup = makeCreateProject('PreStartupAutoProject', Date.now() - 10_000, preStartupKey);
  const preReceipt = await enqueueProposal(root, preStartup);
  assert.equal(preReceipt.state, 'pending');

  // Enqueue one proposal and mark it declined so it must never be re-applied
  const declined = makeCreateProject('DeclinedAutoProject', Date.now() - 5_000);
  const declinedEnqueued = await enqueueProposal(root, declined);
  await claimProposal(root, declinedEnqueued.requestId, 'editor-1', 'decline');
  await finishProposal(root, { requestId: declinedEnqueued.requestId, state: 'declined' });

  const ctx = createProposalRouteContext({
    repo: repository,
    root,
    inbox: undefined,
    archive: async () => ({ artifactStorage: { status: 'stored' } }),
    composition,
    actor: () => 'local-automation',
  });

  const stop = startLocalDraftQueue(ctx, { pollIntervalMs: 50 });
  t.after(stop);

  for (let i = 0; i < 60; i += 1) {
    const st = await proposalStatus(root, preReceipt.requestId);
    if (st.state !== 'pending' && st.state !== 'claimed_or_uncertain') break;
    await new Promise((r) => setTimeout(r, 25));
  }
  stop();

  const finalPre = await proposalStatus(root, preReceipt.requestId);
  assert.equal(finalPre.state, 'applied');
  assert.equal(repository.listProjects().some((p) => p.name === 'PreStartupAutoProject'), true);
  assert.equal(repository.listProjects().some((p) => p.name === 'DeclinedAutoProject'), false);
  assert.equal((await proposalStatus(root, declinedEnqueued.requestId)).state, 'declined');

  // Re-draining preserves idempotency and never re-applies already applied/declined proposals
  const secondDrain = await drainLocalDraftQueue(ctx);
  assert.equal(secondDrain.processed, 0);

  // Explicit prior-session cutoff marks pending proposals before cutoff as stale
  const cutoffTarget = makeCreateProject('PriorSessionRetired', Date.now() - 2_000);
  const cutoffEnqueued = await enqueueProposal(root, cutoffTarget);
  const retiredDrain = await drainLocalDraftQueue(ctx, { retirePendingBeforeMs: Date.now() });
  assert.equal(retiredDrain.stale, 1);
  assert.equal((await proposalStatus(root, cutoffEnqueued.requestId)).state, 'stale');
  assert.equal(repository.listProjects().some((p) => p.name === 'PriorSessionRetired'), false);

  // Applying an already-applied proposal directly is a safe no-op returning applied receipt
  const repeat = await applyAutomaticProposal({
    repo: repository,
    root,
    inbox: undefined,
    archive: async () => ({ artifactStorage: { status: 'stored' } }),
    composition,
    requestId: preReceipt.requestId,
  });
  assert.equal(repeat.state, 'applied');
});

test('writer lock identity, draft writer announcement, and non-blocking lease acquisition coordinate cleanly', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m0-writer-coord-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const first = await tryAcquireProjectWriterLease(root, { createRoot: true });
  assert.equal(first.acquired, true);
  if (!first.acquired) return;

  const repo = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(first.lease, repo);
  const lockInfo = getProjectWriterLockIdentity(first.lease);
  const removeAnnouncement = await announceDraftWriter(root, {
    lockPath: lockInfo.lockPath,
    lockDev: lockInfo.lockDev,
    lockIno: lockInfo.lockIno,
    port: 31234,
  });

  assert.equal(await localDraftWriterRunning(root), true);
  const contended = await tryAcquireProjectWriterLease(root);
  assert.equal(contended.acquired, false);
  if (!contended.acquired) {
    assert.equal(contended.reason, 'lock-held');
  }

  // Simulate lock release while stale automatic-writer.json remains on disk
  await first.lease.release();
  assert.equal(await localDraftWriterRunning(root), false);
  await removeAnnouncement();

  const reacquired = await tryAcquireProjectWriterLease(root);
  assert.equal(reacquired.acquired, true);
  if (reacquired.acquired) await reacquired.lease.release();
});

test('Cluster F: local-api-token cleanup verifies (dev, ino) and token content, and approval store lock verifies (dev, ino)', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m0-cluster-f-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tokenPath = path.join(root, 'local-api-token');
  const firstToken = 'a'.repeat(43);
  const secondToken = 'b'.repeat(43);

  const firstIdentity = await publishLocalApiTokenFile(tokenPath, firstToken);
  assert.ok(firstIdentity);
  const secondIdentity = await publishLocalApiTokenFile(tokenPath, secondToken);
  assert.ok(secondIdentity);

  // Stale first server cleanup must NOT delete successor's token file
  assert.equal(cleanupOwnedLocalApiTokenFileSync(tokenPath, firstIdentity), false);
  assert.equal((await readFile(tokenPath, 'utf8')).trim(), secondToken);

  // Successor server cleanup removes its own token file
  assert.equal(cleanupOwnedLocalApiTokenFileSync(tokenPath, secondIdentity), true);
  await assert.rejects(lstat(tokenPath), { code: 'ENOENT' });

  // Approval store atomic (dev, ino) lock creates and persists records safely
  const storePath = path.join(root, 'approvals-v1.json');
  const store = new LocalApprovalStore(storePath);
  await store.load();
  const created = await store.create(
    {
      projectId: 'proj-1',
      documentId: 'doc-1',
      sourceSha256: 'c'.repeat(64),
      documentFingerprint: 'fp-1',
      operationDigest: 'd'.repeat(64),
      planId: 'plan-1',
      planVersion: 1,
      capabilities: ['replace-story-content'],
    },
    'actor-1',
    new Date(Date.now() + 60_000).toISOString(),
  );
  assert.ok(created.approvalId);
  await mkdir(path.join(root, 'approval-lock-dir'), { mode: 0o700 });
  const staleLockPath = `${storePath}.writer-lock`;
  await writeFile(staleLockPath, '99999999\n', { mode: 0o600 });
  // Dead PID lock fails closed without auto-steal and exposes (dev, ino) for explicit reconciliation
  let conflictError: unknown;
  await assert.rejects(
    store.create(created.scope, 'actor-1', new Date(Date.now() + 60_000).toISOString()),
    (err) => {
      conflictError = err;
      assert.ok(err instanceof StoreWriterLockConflictError);
      assert.equal(err.diagnostics.format, 'legacy-pid');
      assert.equal(err.diagnostics.liveness, 'dead');
      assert.equal(err.diagnostics.stale, true);
      assert.equal(err.diagnostics.reconciliationRequired, true);
      assert.equal(err.diagnostics.pid, 99999999);
      assert.equal(typeof err.diagnostics.dev, 'number');
      assert.equal(typeof err.diagnostics.ino, 'number');
      return true;
    },
  );
  await lstat(staleLockPath);
  const diagnostics = (conflictError as StoreWriterLockConflictError).diagnostics;
  const reconciled = await reconcileStaleStoreWriterLock({
    lockPath: staleLockPath,
    expectedIdentity: { dev: diagnostics.dev!, ino: diagnostics.ino! },
    expectedLockId: null,
    expectedPid: 99999999,
    storeName: 'LocalApprovalStore',
  });
  assert.equal(reconciled.status, 'removed');
  const second = await store.create(created.scope, 'actor-1', new Date(Date.now() + 60_000).toISOString());
  assert.notEqual(second.approvalId, created.approvalId);
});
