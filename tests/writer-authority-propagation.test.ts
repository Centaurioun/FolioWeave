import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { lstat, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse } from '@babel/parser';
import express from 'express';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { computeOpenFileReference } from '../src/server/agent-inbox-source.ts';
import {
  applyAutomaticProposal,
  applyProposal,
  proposalBaseline,
} from '../src/server/agent-proposal-actions.ts';
import { registerProposalRoutes } from '../src/server/agent-proposal-routes.ts';
import { enqueueProposal } from '../src/server/agent-proposal-store.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import { IssueCompositionService } from '../src/server/issue-composition-service.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { captureRawBodyText } from '../src/server/strict-json-preflight.ts';
import {
  acquireProjectWriterLease,
  bindProjectRepository,
  getLeaseWriterFenceToken,
  getProjectWriterFenceToken,
  PROJECT_WRITER_AUTHORITY_ERROR_CODES,
  rethrowWriterAuthorityError,
  withWriterAuthorityPassthrough,
  withWriterAuthorityPassthroughSync,
  type WriterFencePolicy,
  type WriterFenceToken,
} from '../src/server/writer-authority.ts';
import { registerNativeProofAndDeliveryRoutes } from '../r01/neon106/execution-authority-proof-routes.ts';
import type { ServerRouteContext } from '../r01/server-context.ts';
import { createApiErrorHandler, installWriterRouteWrapper } from '../r01/server-security-middleware.ts';

function lockPathFor(root: string): string {
  return path.join(path.dirname(root), `.${path.basename(root)}.folioweave-active.lock`);
}

async function replaceLockFile(root: string): Promise<void> {
  const lockPath = lockPathFor(root);
  await unlink(lockPath);
  await writeFile(
    lockPath,
    JSON.stringify({ pid: 999999, hostname: 'replacement', acquiredAt: new Date().toISOString() }),
    { mode: 0o600 },
  );
}

async function listenApp(t: test.TestContext, app: express.Express): Promise<string> {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  return `http://127.0.0.1:${addr.port}`;
}

async function createTempDir(t: test.TestContext, prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function createActiveRepo(t: test.TestContext, root: string): Promise<ProjectRepository> {
  const activeLease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repo = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(activeLease, repo);
  await repo.ensureInitialized();
  t.after(() => activeLease.releaseSync());
  return repo;
}

async function createMinimalComposition(root: string): Promise<IssueCompositionService> {
  const jobStore = new NativeJobStore(path.join(root, 'native-jobs-v1'));
  const artifactStore = new LocalArtifactStore(path.join(root, 'artifacts-v1'));
  await Promise.all([jobStore.load(), artifactStore.load()]);
  return new IssueCompositionService({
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
}

async function assertAuthority503(res: Response, expectedCode?: string): Promise<void> {
  assert.equal(res.status, 503);
  const body = (await res.json()) as { error: string };
  if (expectedCode) {
    assert.equal(body.error, expectedCode);
    return;
  }
  assert.equal(PROJECT_WRITER_AUTHORITY_ERROR_CODES.has(body.error), true);
}

async function assertDomain409(res: Response, expectedError: string): Promise<void> {
  assert.equal(res.status, 409);
  const body = (await res.json()) as { error: string };
  assert.equal(body.error, expectedError);
}

async function setupProposalRouteHarness(t: test.TestContext) {
  const root = await createTempDir(t, 'fw-proposal-503-');
  const staleRoot = await createTempDir(t, 'fw-proposal-stale-');
  const repo = await createActiveRepo(t, root);

  const project = repo.createProject({ name: 'Editorial 503 Test', publicationTitle: 'Test Magazine' });
  const docxBytes = await buildSyntheticDocxBuffer('plain-article');
  const docxFile = (await repo.ingestBuffer(project.projectId, 'article-1.docx', docxBytes, false)).file;

  const staleLease = await acquireProjectWriterLease(staleRoot, { adjustRootPermissions: false });
  const stalePolicy: WriterFencePolicy = { mode: 'fenced', token: getLeaseWriterFenceToken(staleLease) };
  await staleLease.release();

  const livePolicy: WriterFencePolicy = { mode: 'fenced', token: getProjectWriterFenceToken(repo) };
  const createAction = { kind: 'create_project' as const, name: 'Decision 503 Project', publicationTitle: 'Decision Pub' };
  const enqueued = await enqueueProposal(
    root,
    { version: 1, requestKey: randomUUID(), created: Date.now(), before: proposalBaseline(repo, createAction), action: createAction },
    livePolicy,
  );

  const app = express();
  app.use(express.json());
  installWriterRouteWrapper(app, repo, false);
  registerProposalRoutes(
    app,
    repo,
    root,
    undefined,
    async () => ({ artifactStorage: { status: 'stored' } }),
    await createMinimalComposition(root),
    () => 'editor-actor',
    stalePolicy,
  );
  app.use(createApiErrorHandler());
  const baseUrl = await listenApp(t, app);

  const postJson = (route: string, body: unknown) =>
    fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  return { repo, project, docxFile, enqueued, postJson };
}

async function setupNativeProofHarness(t: test.TestContext) {
  const root = await createTempDir(t, 'fw-native-proof-503-');
  const staleRoot = await createTempDir(t, 'fw-native-stale-');
  const repo = await createActiveRepo(t, root);

  const authorityRoot = path.join(root, 'execution-authority-v1');
  const liveToken = getProjectWriterFenceToken(repo);
  openExecutionAuthority({ dataRoot: authorityRoot, initialize: true, fenceToken: liveToken }).close();

  const staleLease = await acquireProjectWriterLease(staleRoot, { adjustRootPermissions: false });
  const staleToken = getLeaseWriterFenceToken(staleLease);
  await replaceLockFile(staleRoot);
  t.after(() => staleLease.releaseSync());

  const app = express();
  app.use(express.json({ verify: captureRawBodyText }));
  const wrapWriterRoute = installWriterRouteWrapper(app, repo, false);

  let currentFenceToken: WriterFenceToken = staleToken;
  const routeCtx = {
    app,
    dataRoot: root,
    executionAuthorityRoot: authorityRoot,
    repository: repo,
    approvalHmacKey: Buffer.alloc(32, 7),
    isSameOriginLoopbackBrowserRequest: () => true,
    localPairing: { authenticate: () => ({ actorId: 'editor-actor' }) },
    wrapWriterRoute,
    get writerFenceToken() {
      return currentFenceToken;
    },
  } as unknown as ServerRouteContext;

  registerNativeProofAndDeliveryRoutes(routeCtx, new Map());
  app.use(createApiErrorHandler());
  const baseUrl = await listenApp(t, app);

  const postAuth = (route: string, body: unknown) =>
    fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: 'folio_local_session=test-session' },
      body: JSON.stringify(body),
    });

  return {
    root,
    liveToken,
    setFenceToken: (token: WriterFenceToken) => {
      currentFenceToken = token;
    },
    postAuth,
  };
}

async function setupActionHarness(t: test.TestContext) {
  const root = await createTempDir(t, 'fw-actions-503-');
  const inbox = await createTempDir(t, 'fw-actions-inbox-');
  const repo = await createActiveRepo(t, root);
  const project = repo.createProject({ name: 'Ingest Action Project', publicationTitle: 'Action Pub' });
  const composition = await createMinimalComposition(root);
  const livePolicy: WriterFencePolicy = { mode: 'fenced', token: getProjectWriterFenceToken(repo) };
  return { root, inbox, repo, project, composition, livePolicy };
}

async function stageInboxDocx(input: {
  inbox: string;
  fixture: 'plain-article' | 'simple-article';
  fileName: string;
}) {
  const docxBytes = await buildSyntheticDocxBuffer(input.fixture);
  const filePath = path.join(input.inbox, input.fileName);
  await writeFile(filePath, docxBytes);
  const sha256 = createHash('sha256').update(docxBytes).digest('hex');
  const reference = computeOpenFileReference({ name: input.fileName }, await lstat(filePath, { bigint: true }));
  return { reference, sha256, name: input.fileName, sizeBytes: docxBytes.length };
}

test('writer-authority passthrough helpers rethrow all authority error codes and pass domain errors to fallback', async () => {
  for (const code of PROJECT_WRITER_AUTHORITY_ERROR_CODES) {
    const authorityError = new Error(code);
    assert.throws(() => rethrowWriterAuthorityError(authorityError), (err) => err === authorityError);
    assert.throws(
      () => withWriterAuthorityPassthroughSync(() => { throw authorityError; }, () => 'fallback'),
      (err) => err === authorityError,
    );
    await assert.rejects(
      withWriterAuthorityPassthrough(() => { throw authorityError; }, () => 'fallback'),
      (err) => err === authorityError,
    );
    await assert.rejects(
      withWriterAuthorityPassthrough(async () => { throw authorityError; }, () => 'fallback'),
      (err) => err === authorityError,
    );
  }

  const domainError = new Error('SOME_DOMAIN_CONFLICT');
  assert.doesNotThrow(() => rethrowWriterAuthorityError(domainError));
  assert.doesNotThrow(() => rethrowWriterAuthorityError('not-an-error'));
  assert.equal(
    withWriterAuthorityPassthroughSync(() => { throw domainError; }, (err) => (err as Error).message),
    'SOME_DOMAIN_CONFLICT',
  );
  assert.equal(
    await withWriterAuthorityPassthrough(async () => { throw domainError; }, (err) => (err as Error).message),
    'SOME_DOMAIN_CONFLICT',
  );
  assert.equal(await withWriterAuthorityPassthrough(() => 'ok', () => 'fallback'), 'ok');
});

test('proposal issue-intent and decision routes propagate ProjectWriterAuthorityError as HTTP 503, preserve 409 domain errors, and release deciding lock', async (t) => {
  const { project, docxFile, enqueued, postJson } = await setupProposalRouteHarness(t);

  const issueRes = await postJson('/api/editor-proposals/issue-intent', {
    requestKey: randomUUID(),
    projectId: project.projectId,
    issueTitle: 'Issue 503',
    issueNumber: '503',
    targetPageBudget: 16,
    manuscripts: [{ fileId: docxFile.fileId, sourceSha256: docxFile.sha256, section: 'Feature' }],
  });
  await assertAuthority503(issueRes);

  const domainIssueRes = await postJson('/api/editor-proposals/issue-intent', {
    requestKey: randomUUID(),
    projectId: 'nonexistent-project',
    issueTitle: 'Issue 409',
    issueNumber: '409',
    targetPageBudget: 16,
    manuscripts: [{ fileId: docxFile.fileId, sourceSha256: docxFile.sha256, section: 'Feature' }],
  });
  await assertDomain409(domainIssueRes, 'ISSUE_REVIEW_UNAVAILABLE');

  const decisionRes = await postJson('/api/editor-proposals/decision', {
    requestId: enqueued.requestId,
    decision: 'accept',
  });
  await assertAuthority503(decisionRes);

  // Verify deciding lock was released in finally (409 DECISION_REQUIRES_RECONCILIATION, not DECISION_BUSY).
  const afterDecisionRes = await postJson('/api/editor-proposals/decision', {
    requestId: 'f'.repeat(64),
    decision: 'decline',
  });
  await assertDomain409(afterDecisionRes, 'DECISION_REQUIRES_RECONCILIATION');
});

test('proposal design-intent, continuation, and image-intent routes propagate ProjectWriterAuthorityError as HTTP 503', async (t) => {
  const { repo, project, postJson } = await setupProposalRouteHarness(t);
  const originalGetProjectOverview = repo.getProjectOverview.bind(repo);
  const originalGetIssuePlan = repo.getIssuePlan.bind(repo);
  const originalGetDesignDnaProjection = repo.getDesignDnaProjection.bind(repo);

  const throwInvalidated = (): never => {
    throw new Error('PROJECT_WRITER_AUTHORITY_INVALIDATED');
  };
  repo.getProjectOverview = throwInvalidated;
  repo.getIssuePlan = throwInvalidated;
  repo.getDesignDnaProjection = throwInvalidated;
  t.after(() => {
    repo.getProjectOverview = originalGetProjectOverview;
    repo.getIssuePlan = originalGetIssuePlan;
    repo.getDesignDnaProjection = originalGetDesignDnaProjection;
  });

  const designRes = await postJson('/api/editor-proposals/design-intent', {
    kind: 'reference_era',
    requestKey: randomUUID(),
    projectId: project.projectId,
    expectedStateVersion: 0,
    label: 'Era 1',
    references: [
      { fileId: 'file-a', sourceSha256: 'a'.repeat(64) },
      { fileId: 'file-b', sourceSha256: 'b'.repeat(64) },
    ],
  });
  await assertAuthority503(designRes, 'PROJECT_WRITER_AUTHORITY_INVALIDATED');

  const continuationRes = await postJson('/api/editor-proposals/continuation', {
    requestKey: randomUUID(),
    projectId: project.projectId,
    planId: 'plan-1',
    expectedVersion: 1,
    layoutFileId: 'layout-1',
    layoutSha256: 'c'.repeat(64),
  });
  await assertAuthority503(continuationRes, 'PROJECT_WRITER_AUTHORITY_INVALIDATED');

  const imageRes = await postJson('/api/editor-proposals/image-intent', {
    requestKey: randomUUID(),
    projectId: project.projectId,
    planId: 'plan-1',
    expectedVersion: 1,
    layoutFileId: 'layout-1',
    layoutSha256: 'c'.repeat(64),
    assignments: [],
    remove: [],
  });
  await assertAuthority503(imageRes, 'PROJECT_WRITER_AUTHORITY_INVALIDATED');
});

test('native proof access and native delivery routes propagate ProjectWriterAuthorityError as HTTP 503 and preserve 409 domain errors', async (t) => {
  const { root, liveToken, setFenceToken, postAuth } = await setupNativeProofHarness(t);
  const sharedFields = {
    compositionId: 'comp-1',
    planId: 'plan-1',
    expectedVersion: 1,
    derivativeSha256: 'a'.repeat(64),
  };
  const proofPayload = { action: 'monitor', runId: randomUUID(), allowPages: false, ...sharedFields };
  const deliveryPayload = { runId: randomUUID(), kind: 'summary', ...sharedFields };

  // With mismatched/invalidated fence token inside readRunStatus -> HTTP 503
  await assertAuthority503(await postAuth('/api/native-proof-access', proofPayload));
  await assertAuthority503(await postAuth('/api/native-issue-delivery', deliveryPayload));

  // With live fence token and nonexistent runId -> domain error still maps to HTTP 409
  setFenceToken(liveToken);
  await assertDomain409(await postAuth('/api/native-proof-access', proofPayload), 'PROOF_SHARE_UNAVAILABLE');
  await assertDomain409(await postAuth('/api/native-issue-delivery', deliveryPayload), 'NATIVE_DELIVERY_UNAVAILABLE');

  // With active lease lock file invalidated -> HTTP 503 PROJECT_WRITER_AUTHORITY_INVALIDATED
  await replaceLockFile(root);
  await assertAuthority503(await postAuth('/api/native-proof-access', proofPayload), 'PROJECT_WRITER_AUTHORITY_INVALIDATED');
  await assertAuthority503(await postAuth('/api/native-issue-delivery', deliveryPayload), 'PROJECT_WRITER_AUTHORITY_INVALIDATED');
});

test('applyInboxIngestAction propagates ProjectWriterAuthorityError instead of returning uncertain', async (t) => {
  const { root, inbox, repo, project, composition } = await setupActionHarness(t);
  const staged1 = await stageInboxDocx({ inbox, fixture: 'plain-article', fileName: 'inbox-story.docx' });
  const importAction1 = { kind: 'import_files' as const, projectId: project.projectId, files: [staged1] };

  const uncertainReceipt = await applyProposal(
    repo,
    root,
    inbox,
    async () => {
      throw new Error('ARCHIVE_DISK_ERROR');
    },
    'a'.repeat(64),
    { version: 1, created: Date.now(), requestKey: randomUUID(), before: proposalBaseline(repo, importAction1), action: importAction1 },
    composition,
  );
  assert.equal(uncertainReceipt.state, 'uncertain');

  const staged2 = await stageInboxDocx({ inbox, fixture: 'simple-article', fileName: 'inbox-story-2.docx' });
  const importAction2 = { kind: 'import_files' as const, projectId: project.projectId, files: [staged2] };
  await assert.rejects(
    applyProposal(
      repo,
      root,
      inbox,
      async () => {
        throw new Error('PROJECT_WRITER_AUTHORITY_INVALIDATED');
      },
      'b'.repeat(64),
      { version: 1, created: Date.now(), requestKey: randomUUID(), before: proposalBaseline(repo, importAction2), action: importAction2 },
      composition,
    ),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
});

test('applyAutomaticProposal propagates ProjectWriterAuthorityError instead of returning uncertain', async (t) => {
  const { root, inbox, repo, composition, livePolicy } = await setupActionHarness(t);
  const originalCreateProject = repo.createProject.bind(repo);
  t.after(() => {
    repo.createProject = originalCreateProject;
  });

  const enqueueAuto = async (name: string) => {
    const action = { kind: 'create_project' as const, name, publicationTitle: 'Auto Pub' };
    return enqueueProposal(
      root,
      { version: 1, requestKey: randomUUID(), created: Date.now(), before: proposalBaseline(repo, action), action },
      livePolicy,
    );
  };

  const enqueuedDomain = await enqueueAuto('Auto Domain Failure Project');
  repo.createProject = () => {
    throw new Error('DOMAIN_STORAGE_FAILURE');
  };
  const domainAutoResult = await applyAutomaticProposal({
    repo,
    root,
    inbox,
    archive: async () => ({ artifactStorage: { status: 'stored' } }),
    composition,
    requestId: enqueuedDomain.requestId,
    fencePolicy: livePolicy,
  });
  assert.equal(domainAutoResult.state, 'uncertain');

  repo.createProject = originalCreateProject;
  const enqueuedAuthority = await enqueueAuto('Auto Authority Invalidation Project');
  repo.createProject = () => {
    throw new Error('PROJECT_WRITER_AUTHORITY_INVALIDATED');
  };
  await assert.rejects(
    applyAutomaticProposal({
      repo,
      root,
      inbox,
      archive: async () => ({ artifactStorage: { status: 'stored' } }),
      composition,
      requestId: enqueuedAuthority.requestId,
      fencePolicy: livePolicy,
    }),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );
});

interface CatchViolation {
  file: string;
  line: number;
  kind: 'bare-catch' | 'unguarded-catch';
}

interface CatchClauseNode {
  type: 'CatchClause';
  param: unknown;
  body: unknown;
  loc?: { start: { line: number } };
}

const AUTHORITY_GUARD_CALLEES = new Set([
  'rethrowWriterAuthorityError',
  'isProjectWriterAuthorityError',
]);

function childNodes(node: unknown): unknown[] {
  if (!node || typeof node !== 'object') return [];
  const values = Array.isArray(node) ? node : Object.values(node);
  return values.filter((value) => value !== null && typeof value === 'object');
}

function isAuthorityGuardCall(node: Record<string, unknown>): boolean {
  if (node.type !== 'CallExpression') return false;
  const callee = node.callee as { type?: string; name?: string } | undefined;
  return callee?.type === 'Identifier' && AUTHORITY_GUARD_CALLEES.has(callee.name ?? '');
}

function hasAuthorityGuardCall(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  if (isAuthorityGuardCall(node as Record<string, unknown>)) return true;
  return childNodes(node).some(hasAuthorityGuardCall);
}

function collectCatchClauses(node: unknown, out: CatchClauseNode[]): void {
  if (!node || typeof node !== 'object') return;
  const record = node as Partial<CatchClauseNode>;
  if (record.type === 'CatchClause') {
    out.push(record as CatchClauseNode);
  }
  for (const child of childNodes(node)) {
    collectCatchClauses(child, out);
  }
}

function classifyCatchClause(file: string, clause: CatchClauseNode): CatchViolation | null {
  const line = clause.loc?.start.line ?? 0;
  if (!clause.param) return { file, line, kind: 'bare-catch' };
  if (!hasAuthorityGuardCall(clause.body)) return { file, line, kind: 'unguarded-catch' };
  return null;
}

function findUnguardedCatches(target: { file: string; source: string }): CatchViolation[] {
  const ast = parse(target.source, { sourceType: 'module', plugins: ['typescript'] });
  const clauses: CatchClauseNode[] = [];
  collectCatchClauses(ast.program, clauses);
  return clauses
    .map((clause) => classifyCatchClause(target.file, clause))
    .filter((violation): violation is CatchViolation => violation !== null);
}

test('static contract: guarded proposal and proof route modules contain no bare or unguarded catch blocks', async () => {
  const badBare = findUnguardedCatches({
    file: 'synthetic.ts',
    source: 'function h() { try { work(); } catch { return res.status(409).json({}); } }',
  });
  assert.equal(badBare.length, 1);
  assert.equal(badBare[0]?.kind, 'bare-catch');

  const badUnguarded = findUnguardedCatches({
    file: 'synthetic.ts',
    source: 'function h() { try { work(); } catch (err) { return res.status(409).json({ err }); } }',
  });
  assert.equal(badUnguarded.length, 1);
  assert.equal(badUnguarded[0]?.kind, 'unguarded-catch');

  const goodGuarded = findUnguardedCatches({
    file: 'synthetic.ts',
    source: 'function h() { try { work(); } catch (error) { rethrowWriterAuthorityError(error); return res.status(409).json({}); } }',
  });
  assert.deepEqual(goodGuarded, []);

  const goodHelper = findUnguardedCatches({
    file: 'synthetic.ts',
    source: 'function h() { return withWriterAuthorityPassthrough(() => work(), () => res.status(409).json({})); }',
  });
  assert.deepEqual(goodHelper, []);

  const guardedModules = [
    'src/server/agent-proposal-routes.ts',
    'src/server/agent-proposal-actions.ts',
    'r01/neon106/execution-authority-proof-routes.ts',
  ];

  const repoRoot = path.resolve(import.meta.dirname, '..');
  const allViolations: CatchViolation[] = [];
  for (const relPath of guardedModules) {
    const source = await readFile(path.join(repoRoot, relPath), 'utf8');
    allViolations.push(...findUnguardedCatches({ file: relPath, source }));
  }

  assert.deepEqual(
    allViolations,
    [],
    `Found bare or unguarded catch blocks that can swallow ProjectWriterAuthorityError: ${JSON.stringify(allViolations)}`,
  );
});
