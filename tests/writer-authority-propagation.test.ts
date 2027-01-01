import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { lstat, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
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
  assert.equal(
    await withWriterAuthorityPassthrough(() => 'ok', () => 'fallback'),
    'ok',
  );
});

test('proposal routes propagate ProjectWriterAuthorityError as HTTP 503, preserve 409 domain errors, and release deciding lock', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-proposal-503-')));
  const staleRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-proposal-stale-')));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(staleRoot, { recursive: true, force: true });
  });

  const activeLease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repo = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(activeLease, repo);
  await repo.ensureInitialized();
  t.after(() => activeLease.releaseSync());

  const project = repo.createProject({ name: 'Editorial 503 Test', publicationTitle: 'Test Magazine' });
  const docxBytes = await buildSyntheticDocxBuffer('plain-article');
  const ingested = await repo.ingestBuffer(project.projectId, 'article-1.docx', docxBytes, false);
  const docxFile = ingested.file;

  // Create a second lease whose token is released so inside-handler writes hit PROJECT_WRITER_AUTHORITY_RELEASED
  // while the outer withProjectWriterOperation(repo, ...) admits the request into the handler.
  const staleLease = await acquireProjectWriterLease(staleRoot, { adjustRootPermissions: false });
  const staleToken = getLeaseWriterFenceToken(staleLease);
  await staleLease.release();

  const livePolicy: WriterFencePolicy = { mode: 'fenced', token: getProjectWriterFenceToken(repo) };
  const stalePolicy: WriterFencePolicy = { mode: 'fenced', token: staleToken };

  // Enqueue a valid create_project proposal using the live policy so decision route reaches claimProposal.
  const createProjectAction = {
    kind: 'create_project' as const,
    name: 'Decision 503 Project',
    publicationTitle: 'Decision Pub',
  };
  const enqueued = await enqueueProposal(
    root,
    {
      version: 1,
      requestKey: randomUUID(),
      created: Date.now(),
      before: proposalBaseline(repo, createProjectAction),
      action: createProjectAction,
    },
    livePolicy,
  );

  const composition = await createMinimalComposition(root);

  // Mount proposal routes with the stale fencePolicy under the real single-writer wrapper.
  const app = express();
  app.use(express.json());
  installWriterRouteWrapper(app, repo, false);
  registerProposalRoutes(
    app,
    repo,
    root,
    undefined,
    async () => ({ artifactStorage: { status: 'stored' } }),
    composition,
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

  // 1. POST /api/editor-proposals/issue-intent -> HTTP 503 when enqueueProposal hits writer-authority error
  const issueRes = await postJson('/api/editor-proposals/issue-intent', {
    requestKey: randomUUID(),
    projectId: project.projectId,
    issueTitle: 'Issue 503',
    issueNumber: '503',
    targetPageBudget: 16,
    manuscripts: [{ fileId: docxFile.fileId, sourceSha256: docxFile.sha256, section: 'Feature' }],
  });
  assert.equal(issueRes.status, 503);
  assert.equal(
    PROJECT_WRITER_AUTHORITY_ERROR_CODES.has((await issueRes.json() as { error: string }).error),
    true,
  );

  // Non-authority domain error on issue-intent (unknown project) still yields HTTP 409 ISSUE_REVIEW_UNAVAILABLE
  const domainIssueRes = await postJson('/api/editor-proposals/issue-intent', {
    requestKey: randomUUID(),
    projectId: 'nonexistent-project',
    issueTitle: 'Issue 409',
    issueNumber: '409',
    targetPageBudget: 16,
    manuscripts: [{ fileId: docxFile.fileId, sourceSha256: docxFile.sha256, section: 'Feature' }],
  });
  assert.equal(domainIssueRes.status, 409);
  assert.equal((await domainIssueRes.json() as { error: string }).error, 'ISSUE_REVIEW_UNAVAILABLE');

  // 2. POST /api/editor-proposals/decision -> HTTP 503 when claimProposal hits writer-authority error
  const decisionRes = await postJson('/api/editor-proposals/decision', {
    requestId: enqueued.requestId,
    decision: 'accept',
  });
  assert.equal(decisionRes.status, 503);
  assert.equal(
    PROJECT_WRITER_AUTHORITY_ERROR_CODES.has((await decisionRes.json() as { error: string }).error),
    true,
  );

  // Verify deciding lock was released in finally: next decision with nonexistent requestId returns 409
  // DECISION_REQUIRES_RECONCILIATION, NOT 409 DECISION_BUSY.
  const afterDecisionRes = await postJson('/api/editor-proposals/decision', {
    requestId: 'f'.repeat(64),
    decision: 'decline',
  });
  assert.equal(afterDecisionRes.status, 409);
  assert.equal((await afterDecisionRes.json() as { error: string }).error, 'DECISION_REQUIRES_RECONCILIATION');

  // 3. Verify design-intent, continuation, and image-intent also propagate ProjectWriterAuthorityError -> HTTP 503
  // when a repository call inside the handler throws PROJECT_WRITER_AUTHORITY_INVALIDATED.
  const originalGetProjectOverview = repo.getProjectOverview.bind(repo);
  const originalGetIssuePlan = repo.getIssuePlan.bind(repo);
  const originalGetDesignDnaProjection = repo.getDesignDnaProjection.bind(repo);
  repo.getProjectOverview = () => {
    throw new Error('PROJECT_WRITER_AUTHORITY_INVALIDATED');
  };
  repo.getIssuePlan = () => {
    throw new Error('PROJECT_WRITER_AUTHORITY_INVALIDATED');
  };
  repo.getDesignDnaProjection = () => {
    throw new Error('PROJECT_WRITER_AUTHORITY_INVALIDATED');
  };
  try {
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
    assert.equal(designRes.status, 503);
    assert.equal((await designRes.json() as { error: string }).error, 'PROJECT_WRITER_AUTHORITY_INVALIDATED');

    const continuationRes = await postJson('/api/editor-proposals/continuation', {
      requestKey: randomUUID(),
      projectId: project.projectId,
      planId: 'plan-1',
      expectedVersion: 1,
      layoutFileId: 'layout-1',
      layoutSha256: 'c'.repeat(64),
    });
    assert.equal(continuationRes.status, 503);
    assert.equal((await continuationRes.json() as { error: string }).error, 'PROJECT_WRITER_AUTHORITY_INVALIDATED');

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
    assert.equal(imageRes.status, 503);
    assert.equal((await imageRes.json() as { error: string }).error, 'PROJECT_WRITER_AUTHORITY_INVALIDATED');
  } finally {
    repo.getProjectOverview = originalGetProjectOverview;
    repo.getIssuePlan = originalGetIssuePlan;
    repo.getDesignDnaProjection = originalGetDesignDnaProjection;
  }
});

test('native proof access and native delivery routes propagate ProjectWriterAuthorityError as HTTP 503 and preserve 409 domain errors', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-native-proof-503-')));
  const staleRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-native-stale-')));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(staleRoot, { recursive: true, force: true });
  });

  const activeLease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repo = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(activeLease, repo);
  await repo.ensureInitialized();
  t.after(() => activeLease.releaseSync());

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
    localPairing: {
      authenticate: () => ({ actorId: 'editor-actor' }),
    },
    wrapWriterRoute,
    get writerFenceToken() {
      return currentFenceToken;
    },
  } as unknown as ServerRouteContext;

  registerNativeProofAndDeliveryRoutes(routeCtx, new Map());
  app.use(createApiErrorHandler());
  const baseUrl = await listenApp(t, app);

  const proofPayload = {
    action: 'monitor',
    runId: randomUUID(),
    allowPages: false,
    compositionId: 'comp-1',
    planId: 'plan-1',
    expectedVersion: 1,
    derivativeSha256: 'a'.repeat(64),
  };
  const deliveryPayload = {
    runId: randomUUID(),
    kind: 'summary',
    compositionId: 'comp-1',
    planId: 'plan-1',
    expectedVersion: 1,
    derivativeSha256: 'a'.repeat(64),
  };

  const postAuth = (route: string, body: unknown) =>
    fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'folio_local_session=test-session',
      },
      body: JSON.stringify(body),
    });

  // With mismatched/invalidated fence token inside readRunStatus -> HTTP 503
  const proof503 = await postAuth('/api/native-proof-access', proofPayload);
  assert.equal(proof503.status, 503);
  assert.equal(
    PROJECT_WRITER_AUTHORITY_ERROR_CODES.has((await proof503.json() as { error: string }).error),
    true,
  );

  const delivery503 = await postAuth('/api/native-issue-delivery', deliveryPayload);
  assert.equal(delivery503.status, 503);
  assert.equal(
    PROJECT_WRITER_AUTHORITY_ERROR_CODES.has((await delivery503.json() as { error: string }).error),
    true,
  );

  // With live fence token and nonexistent runId -> domain error still maps to HTTP 409
  currentFenceToken = liveToken;
  const proof409 = await postAuth('/api/native-proof-access', proofPayload);
  assert.equal(proof409.status, 409);
  assert.equal((await proof409.json() as { error: string }).error, 'PROOF_SHARE_UNAVAILABLE');

  const delivery409 = await postAuth('/api/native-issue-delivery', deliveryPayload);
  assert.equal(delivery409.status, 409);
  assert.equal((await delivery409.json() as { error: string }).error, 'NATIVE_DELIVERY_UNAVAILABLE');

  // With active lease lock file invalidated -> HTTP 503 PROJECT_WRITER_AUTHORITY_INVALIDATED
  await replaceLockFile(root);
  const proofInvalidated503 = await postAuth('/api/native-proof-access', proofPayload);
  assert.equal(proofInvalidated503.status, 503);
  assert.equal((await proofInvalidated503.json() as { error: string }).error, 'PROJECT_WRITER_AUTHORITY_INVALIDATED');

  const deliveryInvalidated503 = await postAuth('/api/native-issue-delivery', deliveryPayload);
  assert.equal(deliveryInvalidated503.status, 503);
  assert.equal((await deliveryInvalidated503.json() as { error: string }).error, 'PROJECT_WRITER_AUTHORITY_INVALIDATED');
});

test('applyInboxIngestAction and applyAutomaticProposal propagate ProjectWriterAuthorityError instead of returning uncertain', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-actions-503-')));
  const inbox = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-actions-inbox-')));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(inbox, { recursive: true, force: true });
  });

  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const repo = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repo);
  await repo.ensureInitialized();
  t.after(() => lease.releaseSync());

  const project = repo.createProject({ name: 'Ingest Action Project', publicationTitle: 'Action Pub' });
  const docxBytes = await buildSyntheticDocxBuffer('plain-article');
  const fileName = 'inbox-story.docx';
  const filePath = path.join(inbox, fileName);
  await writeFile(filePath, docxBytes);
  const sha256 = createHash('sha256').update(docxBytes).digest('hex');
  const reference = computeOpenFileReference({ name: fileName }, await lstat(filePath, { bigint: true }));
  const composition = await createMinimalComposition(root);

  const importAction = {
    kind: 'import_files' as const,
    projectId: project.projectId,
    files: [{ reference, sha256, name: fileName, sizeBytes: docxBytes.length }],
  };
  const makeImportProposal = () => ({
    version: 1 as const,
    created: Date.now(),
    requestKey: randomUUID(),
    before: proposalBaseline(repo, importAction),
    action: importAction,
  });

  // 1. Non-authority error inside archive returns uncertain receipt (baseline behavior preserved)
  const uncertainReceipt = await applyProposal(
    repo,
    root,
    inbox,
    async () => {
      throw new Error('ARCHIVE_DISK_ERROR');
    },
    'a'.repeat(64),
    makeImportProposal(),
    composition,
  );
  assert.equal(uncertainReceipt.state, 'uncertain');

  // 2. ProjectWriterAuthorityError inside applyInboxIngestAction propagates out of applyProposal
  const docxBytes2 = await buildSyntheticDocxBuffer('simple-article');
  const fileName2 = 'inbox-story-2.docx';
  const filePath2 = path.join(inbox, fileName2);
  await writeFile(filePath2, docxBytes2);
  const sha256_2 = createHash('sha256').update(docxBytes2).digest('hex');
  const reference2 = computeOpenFileReference({ name: fileName2 }, await lstat(filePath2, { bigint: true }));
  const importAction2 = {
    kind: 'import_files' as const,
    projectId: project.projectId,
    files: [{ reference: reference2, sha256: sha256_2, name: fileName2, sizeBytes: docxBytes2.length }],
  };
  await assert.rejects(
    applyProposal(
      repo,
      root,
      inbox,
      async () => {
        throw new Error('PROJECT_WRITER_AUTHORITY_INVALIDATED');
      },
      'b'.repeat(64),
      {
        version: 1,
        created: Date.now(),
        requestKey: randomUUID(),
        before: proposalBaseline(repo, importAction2),
        action: importAction2,
      },
      composition,
    ),
    /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
  );

  // 3. applyAutomaticProposal propagates ProjectWriterAuthorityError instead of returning uncertain
  const livePolicy: WriterFencePolicy = { mode: 'fenced', token: getProjectWriterFenceToken(repo) };
  const autoAction = {
    kind: 'create_project' as const,
    name: 'Auto Authority Failure Project',
    publicationTitle: 'Auto Pub',
  };
  const enqueuedAuto = await enqueueProposal(
    root,
    {
      version: 1,
      requestKey: randomUUID(),
      created: Date.now(),
      before: proposalBaseline(repo, autoAction),
      action: autoAction,
    },
    livePolicy,
  );

  const originalCreateProject = repo.createProject.bind(repo);
  // First verify non-authority domain error still produces uncertain receipt
  repo.createProject = () => {
    throw new Error('DOMAIN_STORAGE_FAILURE');
  };
  try {
    const domainAutoResult = await applyAutomaticProposal({
      repo,
      root,
      inbox,
      archive: async () => ({ artifactStorage: { status: 'stored' } }),
      composition,
      requestId: enqueuedAuto.requestId,
      fencePolicy: livePolicy,
    });
    assert.equal(domainAutoResult.state, 'uncertain');
  } finally {
    repo.createProject = originalCreateProject;
  }

  // Enqueue a second automatic proposal and invalidate the writer lock right before repo.createProject writes
  const autoAction2 = {
    kind: 'create_project' as const,
    name: 'Auto Authority Invalidation Project',
    publicationTitle: 'Auto Pub 2',
  };
  const enqueuedAuto2 = await enqueueProposal(
    root,
    {
      version: 1,
      requestKey: randomUUID(),
      created: Date.now(),
      before: proposalBaseline(repo, autoAction2),
      action: autoAction2,
    },
    livePolicy,
  );
  repo.createProject = (input) => {
    throw new Error('PROJECT_WRITER_AUTHORITY_INVALIDATED');
    return originalCreateProject(input);
  };
  try {
    await assert.rejects(
      applyAutomaticProposal({
        repo,
        root,
        inbox,
        archive: async () => ({ artifactStorage: { status: 'stored' } }),
        composition,
        requestId: enqueuedAuto2.requestId,
        fencePolicy: livePolicy,
      }),
      /PROJECT_WRITER_AUTHORITY_INVALIDATED/,
    );
  } finally {
    repo.createProject = originalCreateProject;
  }
});

interface CatchViolation {
  file: string;
  line: number;
  kind: 'bare-catch' | 'unguarded-catch';
}

function stripCommentsAndStrings(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += quote;
      i += 1;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < source.length) {
          out += '  ';
          i += 2;
          continue;
        }
        out += source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < source.length) {
        out += quote;
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function extractBraceBlock(source: string, openBraceIndex: number): string {
  let depth = 0;
  for (let i = openBraceIndex; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(openBraceIndex, i + 1);
    }
  }
  return source.slice(openBraceIndex);
}

function findUnguardedCatches(file: string, source: string): CatchViolation[] {
  const sanitized = stripCommentsAndStrings(source);
  const violations: CatchViolation[] = [];
  const catchPattern = /\bcatch\s*(?:\(([^)]*)\))?\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = catchPattern.exec(sanitized)) !== null) {
    const line = sanitized.slice(0, match.index).split('\n').length;
    const param = match[1]?.trim();
    if (!param) {
      violations.push({ file, line, kind: 'bare-catch' });
      continue;
    }
    const openBraceIndex = match.index + match[0].length - 1;
    const block = extractBraceBlock(sanitized, openBraceIndex);
    const hasGuard =
      /\brethrowWriterAuthorityError\s*\(/.test(block) ||
      /\bisProjectWriterAuthorityError\s*\(/.test(block);
    if (!hasGuard) {
      violations.push({ file, line, kind: 'unguarded-catch' });
    }
  }
  return violations;
}

test('static contract: guarded proposal and proof route modules contain no bare or unguarded catch blocks', async () => {
  // Self-test scanner against synthetic violations and valid patterns
  const badBare = 'try { work(); } catch { return res.status(409).json({}); }';
  assert.equal(findUnguardedCatches('synthetic.ts', badBare).length, 1);
  assert.equal(findUnguardedCatches('synthetic.ts', badBare)[0]?.kind, 'bare-catch');

  const badUnguarded = 'try { work(); } catch (err) { return res.status(409).json({ err }); }';
  assert.equal(findUnguardedCatches('synthetic.ts', badUnguarded).length, 1);
  assert.equal(findUnguardedCatches('synthetic.ts', badUnguarded)[0]?.kind, 'unguarded-catch');

  const goodGuarded = 'try { work(); } catch (error) { rethrowWriterAuthorityError(error); return res.status(409).json({}); }';
  assert.deepEqual(findUnguardedCatches('synthetic.ts', goodGuarded), []);

  const goodHelper = 'return withWriterAuthorityPassthrough(() => work(), () => res.status(409).json({}));';
  assert.deepEqual(findUnguardedCatches('synthetic.ts', goodHelper), []);

  const guardedModules = [
    'src/server/agent-proposal-routes.ts',
    'src/server/agent-proposal-actions.ts',
    'r01/neon106/execution-authority-proof-routes.ts',
  ];

  const repoRoot = path.resolve(import.meta.dirname, '..');
  const allViolations: CatchViolation[] = [];
  for (const relPath of guardedModules) {
    const content = await readFile(path.join(repoRoot, relPath), 'utf8');
    allViolations.push(...findUnguardedCatches(relPath, content));
  }

  assert.deepEqual(
    allViolations,
    [],
    `Found bare or unguarded catch blocks that can swallow ProjectWriterAuthorityError: ${JSON.stringify(allViolations)}`,
  );
});
