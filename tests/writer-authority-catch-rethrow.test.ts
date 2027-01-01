import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { unlinkSync } from 'node:fs';
import { mkdtemp, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { createAppServer } from '../server.ts';
import { computeOpenFileReference } from '../src/server/agent-inbox-source.ts';
import {
  applyAutomaticProposal,
  applyProposal,
  proposalBaseline,
  type ArchiveSource,
} from '../src/server/agent-proposal-actions.ts';
import { registerProposalRoutes } from '../src/server/agent-proposal-routes.ts';
import { enqueueProposal, proposalStatus } from '../src/server/agent-proposal-store.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { IssueCompositionService } from '../src/server/issue-composition-service.ts';
import { LOCAL_API_TOKEN_HEADER } from '../src/server/local-api-token.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import {
  acquireProjectWriterLease,
  bindProjectRepository,
  getProjectWriterFenceToken,
  getProjectWriterLockIdentity,
} from '../src/server/writer-authority.ts';
import { createApiErrorHandler, installWriterRouteWrapper } from '../r01/server-security-middleware.ts';
import { captureRawBodyText } from '../src/server/strict-json-preflight.ts';
import { registerNativeProofAndDeliveryRoutes } from '../r01/neon106/execution-authority-proof-routes.ts';
import type { ServerRouteContext } from '../r01/server-context.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

async function createLeaseWorkspace(t: test.TestContext, prefix: string) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const lock = getProjectWriterLockIdentity(lease);
  const repo = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repo);
  await repo.ensureInitialized();
  t.after(async () => {
    await lease.release().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });
  return { root, lease, lock, repo };
}

async function createCompositionStub(root: string): Promise<IssueCompositionService> {
  const jobs = new NativeJobStore(path.join(root, 'native-jobs-v1'));
  const artifacts = new LocalArtifactStore(path.join(root, 'artifacts-v1'));
  await Promise.all([jobs.load(), artifacts.load()]);
  return new IssueCompositionService({
    repository: {
      resolve: () => undefined,
      findCompositionByRequestDigest: () => undefined,
      findCompositionByJobId: () => undefined,
      saveIssueComposition: () => undefined,
    },
    artifacts,
    jobs,
    compose: async () => {
      throw new Error('UNUSED');
    },
  });
}

async function listenExpress(t: test.TestContext, app: express.Express): Promise<string> {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function postJson(baseUrl: string, routePath: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}${routePath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl, ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as { error?: string } };
}

function createProposalHarness(
  t: test.TestContext,
  opts: { root: string; repo: ProjectRepository; composition: IssueCompositionService; archive?: ArchiveSource },
) {
  const app = express();
  app.use(express.json());
  installWriterRouteWrapper(app, opts.repo, false);
  const fenceToken = getProjectWriterFenceToken(opts.repo);
  const archive: ArchiveSource = opts.archive ?? (async () => ({ artifactStorage: { status: 'stored' } }));
  registerProposalRoutes(
    app,
    opts.repo,
    opts.root,
    undefined,
    archive,
    opts.composition,
    () => 'editor-1',
    { mode: 'fenced', token: fenceToken },
  );
  app.use(createApiErrorHandler());
  return listenExpress(t, app);
}

function buildIntentBodies() {
  return [
    {
      path: '/api/editor-proposals/issue-intent',
      expected409: 'ISSUE_REVIEW_UNAVAILABLE',
      body: {
        requestKey: randomUUID(),
        projectId: 'proj-missing',
        issueTitle: 'Issue 1',
        issueNumber: '01',
        targetPageBudget: 16,
        manuscripts: [{ fileId: 'file-1', sourceSha256: HASH_A, section: 'Cover' }],
      },
    },
    {
      path: '/api/editor-proposals/design-intent',
      expected409: 'DESIGN_INTENT_UNAVAILABLE',
      body: {
        kind: 'reference_era',
        requestKey: randomUUID(),
        projectId: 'proj-missing',
        expectedStateVersion: 0,
        label: 'Era 1',
        references: [
          { fileId: 'file-1', sourceSha256: HASH_A },
          { fileId: 'file-2', sourceSha256: HASH_B },
        ],
      },
    },
    {
      path: '/api/editor-proposals/continuation',
      expected409: 'CONTINUATION_UNAVAILABLE',
      body: {
        requestKey: randomUUID(),
        projectId: 'proj-missing',
        planId: 'plan-1',
        expectedVersion: 1,
        layoutFileId: 'layout-1',
        layoutSha256: HASH_A,
      },
    },
    {
      path: '/api/editor-proposals/image-intent',
      expected409: 'IMAGE_INTENT_UNAVAILABLE',
      body: {
        requestKey: randomUUID(),
        projectId: 'proj-missing',
        planId: 'plan-1',
        expectedVersion: 1,
        layoutFileId: 'layout-1',
        layoutSha256: HASH_A,
        assignments: [],
        remove: [],
      },
    },
  ];
}

function buildReadRouteCases(revisionRequestId: string) {
  return [
    {
      path: '/api/editor-proposals/profile-comparison',
      expected409: 'PROFILE_UNAVAILABLE',
      body: { projectId: 'proj-missing', planId: 'plan-1', expectedVersion: 1, eraId: 'era-1', designVersion: 1 },
    },
    {
      path: '/api/editor-proposals/image-frames',
      expected409: 'FRAME_SELECTION_UNAVAILABLE',
      body: {
        projectId: 'proj-missing',
        planId: 'plan-1',
        expectedVersion: 1,
        layoutFileId: 'layout-1',
        layoutSha256: HASH_A,
        position: 1,
        offset: 0,
        samePageOnly: false,
      },
    },
    {
      path: '/api/editor-proposals/revision-page',
      expected409: 'REVISION_PAGE_UNAVAILABLE',
      body: { requestId: revisionRequestId, position: 1, range: 0, block: 0, part: 0 },
    },
  ];
}

function stubRepoInvalidated(t: test.TestContext, repo: ProjectRepository) {
  const originals = {
    getProjectOverview: repo.getProjectOverview.bind(repo),
    getProject: repo.getProject.bind(repo),
    getDesignDnaProjection: repo.getDesignDnaProjection.bind(repo),
    getIssuePlan: repo.getIssuePlan.bind(repo),
  };
  const throwInvalidated = () => {
    throw new Error('PROJECT_WRITER_AUTHORITY_INVALIDATED');
  };
  repo.getProjectOverview = throwInvalidated;
  repo.getProject = throwInvalidated;
  repo.getDesignDnaProjection = throwInvalidated;
  repo.getIssuePlan = throwInvalidated;
  t.after(() => {
    Object.assign(repo, originals);
  });
}

test('proposal intent and read routes rethrow writer authority errors as HTTP 503 and keep 409 for domain errors', async (t) => {
  const { root, repo } = await createLeaseWorkspace(t, 'fw-prop-intents-');
  const composition = await createCompositionStub(root);
  const fenceToken = getProjectWriterFenceToken(repo);
  const revEnqueued = await enqueueProposal(
    root,
    {
      version: 1,
      requestKey: randomUUID(),
      created: Date.now(),
      before: HASH_A,
      action: {
        kind: 'revise_issue',
        projectId: 'proj-missing',
        planId: 'plan-1',
        expectedVersion: 1,
        digest: HASH_B,
        replacements: [{ position: 1, originalSha256: HASH_A, fileId: 'file-1', sourceSha256: HASH_B }],
      },
    },
    { mode: 'fenced', token: fenceToken },
  );
  const baseUrl = await createProposalHarness(t, { root, repo, composition });
  const cases = [...buildIntentBodies(), ...buildReadRouteCases(revEnqueued.requestId)];

  for (const item of cases) {
    const res = await postJson(baseUrl, item.path, item.body);
    assert.equal(res.status, 409, `${item.path} should preserve HTTP 409 on domain error`);
    assert.equal(res.body.error, item.expected409);
  }

  stubRepoInvalidated(t, repo);

  for (const item of cases) {
    const res = await postJson(baseUrl, item.path, item.body);
    assert.equal(res.status, 503, `${item.path} must return HTTP 503 on writer authority error`);
    assert.equal(res.body.error, 'PROJECT_WRITER_AUTHORITY_INVALIDATED');
  }
});

test('GET /api/editor-proposals rethrows writer authority errors from buildProposalCard as HTTP 503', async (t) => {
  const { root, repo } = await createLeaseWorkspace(t, 'fw-prop-list-');
  const composition = await createCompositionStub(root);
  const fenceToken = getProjectWriterFenceToken(repo);
  const action = { kind: 'create_project' as const, name: 'List Test', publicationTitle: 'List Pub' };
  await enqueueProposal(
    root,
    { version: 1, requestKey: randomUUID(), created: Date.now(), before: proposalBaseline(repo, action), action },
    { mode: 'fenced', token: fenceToken },
  );
  const baseUrl = await createProposalHarness(t, { root, repo, composition });

  const okRes = await fetch(`${baseUrl}/api/editor-proposals`);
  assert.equal(okRes.status, 200);

  const origList = repo.listProjects.bind(repo);
  repo.listProjects = () => {
    throw new Error('PROJECT_WRITER_AUTHORITY_INVALIDATED');
  };
  t.after(() => {
    repo.listProjects = origList;
  });

  const failRes = await fetch(`${baseUrl}/api/editor-proposals`);
  assert.equal(failRes.status, 503);
  assert.equal(((await failRes.json()) as { error: string }).error, 'PROJECT_WRITER_AUTHORITY_INVALIDATED');
});

test('POST /api/editor-proposals/decision rethrows writer authority errors as HTTP 503 and resets deciding in finally', async (t) => {
  const { root, repo } = await createLeaseWorkspace(t, 'fw-prop-decision-');
  const composition = await createCompositionStub(root);
  const fenceToken = getProjectWriterFenceToken(repo);
  const action = { kind: 'create_project' as const, name: 'Decision Test', publicationTitle: 'Decision Pub' };
  const enqueued = await enqueueProposal(
    root,
    { version: 1, requestKey: randomUUID(), created: Date.now(), before: proposalBaseline(repo, action), action },
    { mode: 'fenced', token: fenceToken },
  );
  const baseUrl = await createProposalHarness(t, { root, repo, composition });

  const origCreate = repo.createProject.bind(repo);
  repo.createProject = () => {
    throw new Error('PROJECT_WRITER_AUTHORITY_INVALIDATED');
  };
  const first = await postJson(baseUrl, '/api/editor-proposals/decision', {
    requestId: enqueued.requestId,
    decision: 'accept',
  });
  assert.equal(first.status, 503);
  assert.equal(first.body.error, 'PROJECT_WRITER_AUTHORITY_INVALIDATED');

  repo.createProject = origCreate;
  const second = await postJson(baseUrl, '/api/editor-proposals/decision', {
    requestId: HASH_A,
    decision: 'accept',
  });
  assert.equal(second.status, 409, 'deciding flag must be cleared in finally after 503');
  assert.equal(second.body.error, 'DECISION_REQUIRES_RECONCILIATION');
});

test('POST /api/editor-proposals/decision returns HTTP 503 on draining writer lease', async (t) => {
  const { root, lease, repo } = await createLeaseWorkspace(t, 'fw-prop-drain-');
  const composition = await createCompositionStub(root);
  const baseUrl = await createProposalHarness(t, { root, repo, composition });

  lease.releaseSync();
  const res = await postJson(baseUrl, '/api/editor-proposals/decision', {
    requestId: HASH_A,
    decision: 'decline',
  });
  assert.equal(res.status, 503);
  assert.equal(res.body.error, 'PROJECT_WRITER_AUTHORITY_RELEASED');
});

test('applyInboxIngestAction rethrows writer authority errors instead of returning uncertain', async (t) => {
  const { root, lock, repo } = await createLeaseWorkspace(t, 'fw-inbox-auth-');
  const composition = await createCompositionStub(root);
  const project = repo.createProject({ name: 'Inbox Auth', publicationTitle: 'Inbox Pub' });
  const inboxDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-inbox-src-')));
  t.after(() => rm(inboxDir, { recursive: true, force: true }));
  const docxBytes = await buildSyntheticDocxBuffer('plain-article');
  const filePath = path.join(inboxDir, 'story.docx');
  await writeFile(filePath, docxBytes);
  const fileInfo = await stat(filePath, { bigint: true });
  const sha256 = createHash('sha256').update(docxBytes).digest('hex');
  const reference = computeOpenFileReference({ name: 'story.docx' }, fileInfo);
  const action = {
    kind: 'import_files' as const,
    projectId: project.projectId,
    files: [{ name: 'story.docx', reference, sha256, sizeBytes: docxBytes.length }],
  };
  const proposal = {
    version: 1 as const,
    created: Date.now(),
    requestKey: randomUUID(),
    before: proposalBaseline(repo, action),
    action,
  };

  const nonAuthReceipt = await applyProposal(
    repo,
    root,
    inboxDir,
    async () => {
      throw new Error('ARCHIVE_DISK_FULL');
    },
    HASH_A,
    proposal,
    composition,
  );
  assert.equal(nonAuthReceipt.state, 'uncertain');

  const project2 = repo.createProject({ name: 'Inbox Auth 2', publicationTitle: 'Inbox Pub 2' });
  const action2 = { ...action, projectId: project2.projectId };
  const proposal2 = { ...proposal, before: proposalBaseline(repo, action2), action: action2 };
  await unlink(lock.lockPath);

  await assert.rejects(
    applyProposal(repo, root, inboxDir, async () => ({ artifactStorage: { status: 'stored' } }), HASH_B, proposal2, composition),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
});

test('applyAutomaticProposal propagates writer authority errors on invalidation and drain, keeping uncertain for domain errors', async (t) => {
  const { root, lease, lock, repo } = await createLeaseWorkspace(t, 'fw-auto-auth-');
  const composition = await createCompositionStub(root);
  const fencePolicy = { mode: 'fenced', token: getProjectWriterFenceToken(repo) } as const;
  const archive: ArchiveSource = async () => ({ artifactStorage: { status: 'stored' } });

  const action1 = { kind: 'create_project' as const, name: 'Domain Fail', publicationTitle: 'Pub 1' };
  const p1 = await enqueueProposal(
    root,
    { version: 1, requestKey: randomUUID(), created: Date.now(), before: proposalBaseline(repo, action1), action: action1 },
    fencePolicy,
  );
  const origCreate = repo.createProject.bind(repo);
  repo.createProject = () => {
    throw new Error('DOMAIN_STORAGE_CONFLICT');
  };
  const uncertain = await applyAutomaticProposal({
    repo,
    root,
    inbox: undefined,
    archive,
    composition,
    requestId: p1.requestId,
    fencePolicy,
  });
  assert.equal(uncertain.state, 'uncertain');

  const action2 = { kind: 'create_project' as const, name: 'Auth Invalidate', publicationTitle: 'Pub 2' };
  const p2 = await enqueueProposal(
    root,
    { version: 1, requestKey: randomUUID(), created: Date.now(), before: proposalBaseline(repo, action2), action: action2 },
    fencePolicy,
  );
  repo.createProject = () => {
    throw new Error('PROJECT_WRITER_AUTHORITY_INVALIDATED');
  };
  await assert.rejects(
    applyAutomaticProposal({ repo, root, inbox: undefined, archive, composition, requestId: p2.requestId, fencePolicy }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
  assert.equal((await proposalStatus(root, p2.requestId)).state, 'claimed_or_uncertain');

  repo.createProject = origCreate;
  await unlink(lock.lockPath).catch(() => undefined);
  lease.releaseSync();
  await assert.rejects(
    applyAutomaticProposal({ repo, root, inbox: undefined, archive, composition, requestId: p2.requestId, fencePolicy }),
    /PROJECT_WRITER_AUTHORITY_(INVALIDATED|RELEASED)/,
  );
});

function createProofHarness(
  t: test.TestContext,
  opts: { root: string; repo: ProjectRepository; onAuthenticate?: () => void },
) {
  const app = express();
  app.use(express.json({ verify: captureRawBodyText }));
  const wrapWriterRoute = installWriterRouteWrapper(app, opts.repo, false);
  const ctx = {
    app,
    dataRoot: opts.root,
    executionAuthorityRoot: path.join(opts.root, 'execution-authority-v1'),
    repository: opts.repo,
    approvalHmacKey: randomBytes(32),
    writerFenceToken: getProjectWriterFenceToken(opts.repo),
    wrapWriterRoute,
    isSameOriginLoopbackBrowserRequest: () => true,
    localPairing: {
      authenticate: () => {
        opts.onAuthenticate?.();
        return { actorId: 'editor-1' };
      },
    },
  } as unknown as ServerRouteContext;
  registerNativeProofAndDeliveryRoutes(ctx, new Map());
  app.use(createApiErrorHandler());
  return listenExpress(t, app);
}

test('native proof access and delivery routes rethrow in-handler writer authority errors as HTTP 503 and keep 409 otherwise', async (t) => {
  const proofBody = {
    action: 'monitor',
    runId: randomUUID(),
    allowPages: false,
    compositionId: 'comp-1',
    planId: 'plan-1',
    expectedVersion: 1,
    derivativeSha256: HASH_A,
  };
  const deliveryBody = {
    runId: randomUUID(),
    kind: 'summary',
    compositionId: 'comp-1',
    planId: 'plan-1',
    expectedVersion: 1,
    derivativeSha256: HASH_A,
  };

  await assertInHandlerProofInvalidation(t, '/api/native-proof-access', proofBody, 'PROOF_SHARE_UNAVAILABLE');
  await assertInHandlerProofInvalidation(t, '/api/native-issue-delivery', deliveryBody, 'NATIVE_DELIVERY_UNAVAILABLE');
  await assertDrainingProofRoutesReturn503(t, proofBody, deliveryBody);
});

async function assertInHandlerProofInvalidation(
  t: test.TestContext,
  routePath: string,
  body: Record<string, unknown>,
  expected409: string,
) {
  const { root, lock, repo } = await createLeaseWorkspace(t, 'fw-proof-auth-');
  const app = await createAppServer({ dataRoot: root, projectRepository: repo, localApiToken: randomBytes(32).toString('base64url') });
  assert.ok(app.locals.localApiToken);

  let invalidateInHandler = false;
  const baseUrl = await createProofHarness(t, {
    root,
    repo,
    onAuthenticate: () => {
      if (invalidateInHandler) {
        invalidateInHandler = false;
        unlinkSync(lock.lockPath);
      }
    },
  });

  const nonAuth = await postJson(baseUrl, routePath, body);
  assert.equal(nonAuth.status, 409);
  assert.equal(nonAuth.body.error, expected409);

  invalidateInHandler = true;
  const invalidated = await postJson(baseUrl, routePath, body);
  assert.equal(invalidated.status, 503);
  assert.equal(invalidated.body.error, 'PROJECT_WRITER_AUTHORITY_INVALIDATED');
}

async function assertDrainingProofRoutesReturn503(
  t: test.TestContext,
  proofBody: Record<string, unknown>,
  deliveryBody: Record<string, unknown>,
) {
  const { root, lease, repo } = await createLeaseWorkspace(t, 'fw-proof-drain-');
  const token = randomBytes(32).toString('base64url');
  const app = await createAppServer({ dataRoot: root, projectRepository: repo, localApiToken: token });
  const baseUrl = await listenExpress(t, app);
  const headers = { [LOCAL_API_TOKEN_HEADER]: token };

  lease.releaseSync();
  const proofDrain = await postJson(baseUrl, '/api/native-proof-access', proofBody, headers);
  assert.equal(proofDrain.status, 503);
  assert.equal(proofDrain.body.error, 'PROJECT_WRITER_AUTHORITY_RELEASED');

  const deliveryDrain = await postJson(baseUrl, '/api/native-issue-delivery', deliveryBody, headers);
  assert.equal(deliveryDrain.status, 503);
  assert.equal(deliveryDrain.body.error, 'PROJECT_WRITER_AUTHORITY_RELEASED');
}
