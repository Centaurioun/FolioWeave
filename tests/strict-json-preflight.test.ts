import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { SCHEMA_VERSION } from '../packages/contracts/src/common.ts';
import type { EditOperation } from '../packages/contracts/src/native-authority.ts';
import { createAppServer } from '../server.ts';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { LocalPairing } from '../src/server/local-pairing.ts';
import { registerExecutionAuthorityRoutes } from '../src/server/execution-authority-routes.ts';
import { openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import {
  captureRawBodyText,
  strictJsonPreflightMiddleware,
  type RequestWithRawBodyText,
} from '../src/server/strict-json-preflight.ts';
import { provisionExecutionAuthority } from '../tools/native-inspector/provision-execution-authority.ts';

const PAIRING_SECRET = 'strict-json-preflight-pairing-secret-0123456789';

function createTempDir(t: test.TestContext, prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const serverTokens = new Map<string, string>();

async function serveApp(t: test.TestContext, app: express.Express): Promise<string> {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  if (typeof app.locals.localApiToken === 'string' && app.locals.localApiToken.length > 0) {
    serverTokens.set(baseUrl, app.locals.localApiToken);
  }
  t.after(() => {
    serverTokens.delete(baseUrl);
    return new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });
  return baseUrl;
}

async function postRawJson(baseUrl: string, route: string, rawBody: string, cookie?: string) {
  const localApiToken = serverTokens.get(baseUrl);
  const response = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      ...(localApiToken ? { 'X-FolioWeave-Local-Token': localApiToken } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: rawBody,
  });
  const body = await response.json() as Record<string, unknown>;
  return { response, body };
}

function countSqliteRuns(authorityRoot: string): number {
  const db = new DatabaseSync(path.join(authorityRoot, 'execution-authority-v1.sqlite'), { readOnly: true });
  try {
    const row = db.prepare('SELECT COUNT(*) AS count FROM runs').get() as { count: number };
    return Number(row.count);
  } finally {
    db.close();
  }
}

async function prepareApprovalFixtures(projectRepository: ProjectRepository) {
  await projectRepository.ensureInitialized();
  const project = projectRepository.listProjects()[0]!;
  const snapshot = projectRepository.getWorkspaceSnapshot(project.projectId)!;
  const file = snapshot.files.find((candidate) => candidate.kind === 'idml')!;
  const report = snapshot.idmlReports[file.fileId]!;
  const plan = snapshot.issuePlans[0]!;
  const planArticle = plan.articles.find((candidate) =>
    candidate.targetIssueFileId === file.fileId &&
    candidate.targetStoryId &&
    report.stories.some((story) => story.storyId === candidate.targetStoryId && story.isActive && story.editSafety === 'safe-editable'),
  )!;
  const story = report.stories.find((candidate) => candidate.storyId === planArticle.targetStoryId)!;
  const confirmedPlan = {
    ...plan,
    version: projectRepository.getIssuePlan(plan.planId)!.version + 1,
    articles: plan.articles.map((article) => article.articleId === planArticle.articleId
      ? { ...article, bindingStatus: 'confirmed' as const }
      : article),
  };
  projectRepository.saveIssuePlan(confirmedPlan);
  const operation: EditOperation = {
    schemaVersion: SCHEMA_VERSION,
    operationId: 'op-strict-json-preflight-test',
    documentFingerprint: report.documentFingerprint,
    operation: 'replace_story_content',
    target: { storyId: story.storyId },
    sourceArticleId: planArticle.articleId,
    bindingState: 'confirmed',
    preconditions: [{ field: 'document.sha256', operator: 'unchanged-hash', value: file.sha256 }],
    preserve: [],
    requiresApproval: false,
  };
  return { file, plan: confirmedPlan, operation };
}

test('POST /api/operations/approvals rejects duplicate keys, non-NFC, -0, lone surrogate, NUL, and forbidden keys with HTTP 422 before writing to approvalStore', async (t) => {
  const root = createTempDir(t, 'fw-strict-preflight-approvals-');
  const dataRoot = path.join(root, 'data');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  t.after(() => releaseLeasedTestProjectRepository(repository));
  const approvalStore = new LocalApprovalStore(path.join(root, 'approvals.json'));
  const app = await createAppServer({
    dataRoot,
    projectRepository: repository,
    approvalStore,
    pairingSecret: PAIRING_SECRET,
  });
  const baseUrl = await serveApp(t, app);

  const paired = await postRawJson(baseUrl, '/api/local-identity/pair', JSON.stringify({ pairingSecret: PAIRING_SECRET }));
  assert.equal(paired.response.status, 200);
  const cookie = paired.response.headers.get('set-cookie')!.split(';', 1)[0]!;

  const { file, plan, operation } = await prepareApprovalFixtures(repository);
  const validPayload = {
    fileId: file.fileId,
    operation,
    planId: plan.planId,
    expectedVersion: plan.version,
    expiresInSeconds: 300,
  };

  const negativeCases: Array<{ name: string; rawBody: string; expectedCode: string }> = [
    {
      name: 'top-level duplicate key',
      rawBody: `{"fileId":${JSON.stringify(file.fileId)},"fileId":${JSON.stringify(file.fileId)},"operation":${JSON.stringify(operation)},"planId":${JSON.stringify(plan.planId)},"expectedVersion":${plan.version}}`,
      expectedCode: 'ERR_CANONICALIZATION_DUPLICATE_RAW_KEY',
    },
    {
      name: 'unicode-escaped duplicate key',
      rawBody: `{"fileId":${JSON.stringify(file.fileId)},"\\u0066ileId":${JSON.stringify(file.fileId)},"operation":${JSON.stringify(operation)},"planId":${JSON.stringify(plan.planId)},"expectedVersion":${plan.version}}`,
      expectedCode: 'ERR_CANONICALIZATION_DUPLICATE_RAW_KEY',
    },
    {
      name: 'NFD non-NFC string value',
      rawBody: JSON.stringify({
        ...validPayload,
        operation: { ...operation, operationId: 'cafe\u0301-op' },
      }),
      expectedCode: 'ERR_CANONICALIZATION_NON_NFC_STRING',
    },
    {
      name: 'NFD non-NFC object key',
      rawBody: `{"cafe\u0301":"nfd-key","fileId":${JSON.stringify(file.fileId)}}`,
      expectedCode: 'ERR_CANONICALIZATION_NON_NFC_STRING',
    },
    {
      name: 'negative zero (-0)',
      rawBody: `{"fileId":${JSON.stringify(file.fileId)},"operation":${JSON.stringify(operation)},"planId":${JSON.stringify(plan.planId)},"expectedVersion":-0}`,
      expectedCode: 'ERR_CANONICALIZATION_NEGATIVE_ZERO',
    },
    {
      name: 'forbidden __proto__ key',
      rawBody: `{"__proto__":{"polluted":true},"fileId":${JSON.stringify(file.fileId)}}`,
      expectedCode: 'ERR_CANONICALIZATION_FORBIDDEN_KEY',
    },
    {
      name: 'forbidden constructor key',
      rawBody: `{"constructor":{"bad":1},"fileId":${JSON.stringify(file.fileId)}}`,
      expectedCode: 'ERR_CANONICALIZATION_FORBIDDEN_KEY',
    },
    {
      name: 'forbidden prototype key',
      rawBody: `{"prototype":{"bad":1},"fileId":${JSON.stringify(file.fileId)}}`,
      expectedCode: 'ERR_CANONICALIZATION_FORBIDDEN_KEY',
    },
    {
      name: 'lone UTF-16 surrogate',
      rawBody: '{"fileId":"\\ud800"}',
      expectedCode: 'ERR_CANONICALIZATION_UNSUPPORTED_TYPE',
    },
    {
      name: 'NUL byte in string',
      rawBody: '{"fileId":"abc\\u0000def"}',
      expectedCode: 'ERR_CANONICALIZATION_UNSUPPORTED_TYPE',
    },
  ];

  for (const testCase of negativeCases) {
    const { response, body } = await postRawJson(baseUrl, '/api/operations/approvals', testCase.rawBody, cookie);
    assert.equal(response.status, 422, `${testCase.name}: expected HTTP 422`);
    assert.equal(response.headers.get('cache-control'), 'no-store', `${testCase.name}: expected Cache-Control: no-store`);
    assert.equal(body.error, testCase.expectedCode, `${testCase.name}: expected error code ${testCase.expectedCode}`);
    assert.equal(body.code, testCase.expectedCode, `${testCase.name}: expected code ${testCase.expectedCode}`);
  }

  assert.equal((await approvalStore.load()).length, 0, 'zero records should be persisted to approvalStore after rejected requests');

  // Positive control: valid UTF-8 NFC payload succeeds and persists 1 approval.
  const valid = await postRawJson(
    baseUrl,
    '/api/operations/approvals',
    JSON.stringify({
      ...validPayload,
      operation: { ...operation, operationId: 'op-caf\u00e9-istanbul-nfc' },
    }),
    cookie,
  );
  assert.equal(valid.response.status, 201);
  assert.equal((await approvalStore.load()).length, 1);
});

test('POST /api/operations/execution-authority/create-run rejects duplicate keys, non-NFC, -0, lone surrogate, NUL, and forbidden keys with HTTP 422 before handler or SQLite write', async (t) => {
  const root = createTempDir(t, 'fw-strict-preflight-authority-');
  provisionExecutionAuthority(['--data-root', root, '--confirm-initialize-execution-authority']);
  const pairing = new LocalPairing(PAIRING_SECRET);
  const paired = pairing.pair(PAIRING_SECRET)!;
  const cookie = `folio_local_session=${encodeURIComponent(paired.sessionToken)}`;

  let resolveScopeCalls = 0;
  let authenticateCalls = 0;
  const app = express();
  app.use(express.json({ verify: captureRawBodyText }));
  registerExecutionAuthorityRoutes(app, {
    authenticate: (req) => {
      authenticateCalls += 1;
      return pairing.authenticate(req.get('cookie')?.split('=', 2)[1] ?? '')?.actorId ?? null;
    },
    resolveScope: async (input) => {
      resolveScopeCalls += 1;
      return { productionRunId: 'strict-preflight-run-nfc', input };
    },
    openAuthority: () => openExecutionAuthority({ dataRoot: root }),
    execute: async () => ({ outcome: 'succeeded' }),
  });

  const baseUrl = await serveApp(t, app);

  const negativeCases: Array<{ name: string; rawBody: string; expectedCode: string }> = [
    {
      name: 'duplicate key at root',
      rawBody: '{"scopeRequest":{"a":1},"scopeRequest":{"a":2}}',
      expectedCode: 'ERR_CANONICALIZATION_DUPLICATE_RAW_KEY',
    },
    {
      name: 'nested duplicate key',
      rawBody: '{"scopeRequest":{"fixture":"a","fixture":"b"}}',
      expectedCode: 'ERR_CANONICALIZATION_DUPLICATE_RAW_KEY',
    },
    {
      name: 'NFD non-NFC string',
      rawBody: JSON.stringify({ scopeRequest: { label: 'cafe\u0301' } }),
      expectedCode: 'ERR_CANONICALIZATION_NON_NFC_STRING',
    },
    {
      name: 'negative zero (-0)',
      rawBody: '{"scopeRequest":{"offset":-0}}',
      expectedCode: 'ERR_CANONICALIZATION_NEGATIVE_ZERO',
    },
    {
      name: 'forbidden __proto__ key',
      rawBody: '{"scopeRequest":{"__proto__":{"admin":true}}}',
      expectedCode: 'ERR_CANONICALIZATION_FORBIDDEN_KEY',
    },
    {
      name: 'forbidden constructor key',
      rawBody: '{"scopeRequest":{"constructor":{}}}',
      expectedCode: 'ERR_CANONICALIZATION_FORBIDDEN_KEY',
    },
    {
      name: 'forbidden prototype key',
      rawBody: '{"scopeRequest":{"prototype":{}}}',
      expectedCode: 'ERR_CANONICALIZATION_FORBIDDEN_KEY',
    },
    {
      name: 'lone UTF-16 surrogate',
      rawBody: '{"scopeRequest":{"text":"\\ud800"}}',
      expectedCode: 'ERR_CANONICALIZATION_UNSUPPORTED_TYPE',
    },
    {
      name: 'NUL byte',
      rawBody: '{"scopeRequest":{"text":"a\\u0000b"}}',
      expectedCode: 'ERR_CANONICALIZATION_UNSUPPORTED_TYPE',
    },
  ];

  for (const testCase of negativeCases) {
    const { response, body } = await postRawJson(
      baseUrl,
      '/api/operations/execution-authority/create-run',
      testCase.rawBody,
      cookie,
    );
    assert.equal(response.status, 422, `${testCase.name}: expected HTTP 422`);
    assert.equal(response.headers.get('cache-control'), 'no-store', `${testCase.name}: expected Cache-Control: no-store`);
    assert.equal(body.error, testCase.expectedCode);
    assert.equal(body.code, testCase.expectedCode);
  }

  assert.equal(authenticateCalls, 0, 'preflight must reject before route handler authentication runs');
  assert.equal(resolveScopeCalls, 0, 'preflight must reject before resolveScope runs');
  assert.equal(countSqliteRuns(root), 0, 'zero runs should be written to SQLite after rejected requests');

  // Positive control: valid UTF-8 NFC payload succeeds and persists 1 run.
  const created = await postRawJson(
    baseUrl,
    '/api/operations/execution-authority/create-run',
    JSON.stringify({ scopeRequest: { label: 'caf\u00e9-nfc', offset: 0 } }),
    cookie,
  );
  assert.equal(created.response.status, 200);
  assert.equal(resolveScopeCalls, 1);
  assert.equal(countSqliteRuns(root), 1);
});

test('protected route fails closed with HTTP 422 when req.rawBodyText is missing', async (t) => {
  const root = createTempDir(t, 'fw-strict-preflight-missing-raw-');
  provisionExecutionAuthority(['--data-root', root, '--confirm-initialize-execution-authority']);

  let handlerInvoked = false;
  const app = express();
  // Intentionally omit `{ verify: captureRawBodyText }` so req.rawBodyText is undefined.
  app.use(express.json());
  registerExecutionAuthorityRoutes(app, {
    authenticate: () => {
      handlerInvoked = true;
      return 'operator-1';
    },
    resolveScope: async () => {
      handlerInvoked = true;
      return { productionRunId: 'should-not-run' };
    },
    openAuthority: () => openExecutionAuthority({ dataRoot: root }),
    execute: async () => ({ outcome: 'succeeded' }),
  });

  const baseUrl = await serveApp(t, app);
  const { response, body } = await postRawJson(
    baseUrl,
    '/api/operations/execution-authority/create-run',
    JSON.stringify({ scopeRequest: { fixture: 'synthetic' } }),
  );
  assert.equal(response.status, 422);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(body.error, 'ERR_CANONICALIZATION_UNSUPPORTED_TYPE');
  assert.equal(body.code, 'ERR_CANONICALIZATION_UNSUPPORTED_TYPE');
  assert.equal(handlerInvoked, false, 'route handler must not execute when req.rawBodyText is missing');
  assert.equal(countSqliteRuns(root), 0);
});

test('strictJsonPreflightMiddleware rejects undefined fields and missing rawBodyText directly in unit invocation', () => {
  const headers: Record<string, string> = {};
  let statusCode = 0;
  let jsonBody: unknown = null;
  let nextCalled = false;

  const makeRes = () => ({
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
    },
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      jsonBody = payload;
      return this;
    },
  });

  // Case 1: undefined field in parsed req.body
  const reqWithUndefined = {
    method: 'POST',
    rawBodyText: '{"a":1}',
    body: { a: undefined },
  } as unknown as RequestWithRawBodyText;

  strictJsonPreflightMiddleware(reqWithUndefined, makeRes() as unknown as express.Response, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, false);
  assert.equal(statusCode, 422);
  assert.equal(headers['cache-control'], 'no-store');
  assert.deepEqual(jsonBody, {
    error: 'ERR_CANONICALIZATION_UNSUPPORTED_TYPE',
    code: 'ERR_CANONICALIZATION_UNSUPPORTED_TYPE',
  });

  // Case 2: empty rawBodyText
  statusCode = 0;
  jsonBody = null;
  const reqEmptyRaw = {
    method: 'POST',
    rawBodyText: '',
    body: {},
  } as unknown as RequestWithRawBodyText;

  strictJsonPreflightMiddleware(reqEmptyRaw, makeRes() as unknown as express.Response, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, false);
  assert.equal(statusCode, 422);
  assert.deepEqual(jsonBody, {
    error: 'ERR_CANONICALIZATION_UNSUPPORTED_TYPE',
    code: 'ERR_CANONICALIZATION_UNSUPPORTED_TYPE',
  });
});
