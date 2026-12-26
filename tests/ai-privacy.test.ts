import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import test from 'node:test';
import { AIConsentGrants, AI_CONSENT_TTL_MS } from '../src/server/ai-consent.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { createAppServer } from '../server.ts';
import { suggestArticleArchetypeWithGemini } from '../packages/ai-provider/src/index.ts';
import { getSampleArchetypes } from '../packages/fixtures/src/index.ts';

test('AI consent grants bind source digest, expire, revoke, and consume once', () => {
  let now = 100;
  const grants = new AIConsentGrants(() => now);
  const grant = grants.issue('p', 'a', 'a'.repeat(64));
  assert.equal(grants.consume(grant, 'p', 'a', 'b'.repeat(64)), false);
  assert.equal(grants.consume(grant, 'p', 'a', 'a'.repeat(64)), false, 'mismatch consumes grant fail-closed');
  const revoked = grants.issue('p', 'a', 'a'.repeat(64));
  assert.equal(grants.revoke(revoked), true);
  assert.equal(grants.consume(revoked, 'p', 'a', 'a'.repeat(64)), false);
  const expired = grants.issue('p', 'a', 'a'.repeat(64));
  now += AI_CONSENT_TTL_MS;
  assert.equal(grants.consume(expired, 'p', 'a', 'a'.repeat(64)), false);
  const singleUse = grants.issue('p', 'a', 'a'.repeat(64));
  now++;
  assert.equal(grants.consume(singleUse, 'p', 'a', 'a'.repeat(64)), true);
  assert.equal(grants.consume(singleUse, 'p', 'a', 'a'.repeat(64)), false);
});

test('AI endpoint denies by default, requires disclosure, and consumes explicit consent once', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folio-ai-consent-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(path.join(root, 'runtime'));
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Synthetic only', publicationTitle: 'Synthetic only' });
  const imported = await repository.ingestBuffer(project.projectId, 'synthetic.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  assert.ok(imported.article);
  let calls = 0;
  const app = await createAppServer({ projectRepository: repository, dataRoot: path.join(root, 'runtime'), aiSuggestionProvider: async (article) => { calls++; return { schemaVersion: '1.0.0', articleId: article.articleId, suggestedEditorialType: 'essay', recommendedArchetypeIds: [], rationale: '', confidence: 0.5, unknowns: [], reviewRequired: true }; } });
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const headers = { Origin: base, 'Content-Type': 'application/json', 'X-FolioWeave-Local-Token': String(app.locals.localApiToken) };
  const article = imported.article;
  const request = (url: string, body: unknown) => fetch(`${base}${url}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const denied = await request('/api/ai/suggest-article', { projectId: project.projectId, articleId: article.articleId });
  assert.equal(denied.status, 403); assert.equal(calls, 0);
  const malformed = await request('/api/ai/consent', { projectId: project.projectId, articleId: article.articleId, confirmed: true });
  assert.equal(malformed.status, 400);
  const consent = await request('/api/ai/consent', { projectId: project.projectId, articleId: article.articleId, confirmed: true, disclosureVersion: 'gemini-minimized-v1' });
  assert.equal(consent.status, 201);
  const { grant } = await consent.json() as { grant: string };
  const revokedConsent = await request('/api/ai/consent', { projectId: project.projectId, articleId: article.articleId, confirmed: true, disclosureVersion: 'gemini-minimized-v1' });
  const { grant: revokedGrant } = await revokedConsent.json() as { grant: string };
  assert.deepEqual(await (await request('/api/ai/consent/revoke', { grant: revokedGrant })).json(), { revoked: true });
  const revokedAttempt = await request('/api/ai/suggest-article', { projectId: project.projectId, articleId: article.articleId, grant: revokedGrant });
  assert.equal(revokedAttempt.status, 403);
  const authorized = await request('/api/ai/suggest-article', { projectId: project.projectId, articleId: article.articleId, grant });
  assert.equal(authorized.status, 200, await authorized.clone().text()); assert.equal(calls, 1);
  const replay = await request('/api/ai/suggest-article', { projectId: project.projectId, articleId: article.articleId, grant });
  assert.equal(replay.status, 403); assert.equal(calls, 1);
  const errorApp = await createAppServer({ projectRepository: repository, dataRoot: path.join(root, 'runtime-2'), aiSuggestionProvider: async () => { throw new Error('synthetic-secret-key-and-private-prompt'); } });
  const errorServer: Server = createServer(errorApp as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => errorServer.listen(0, '127.0.0.1', resolve));
  const errorAddress = errorServer.address(); assert.ok(errorAddress && typeof errorAddress !== 'string');
  t.after(async () => new Promise<void>((resolve, reject) => errorServer.close((error) => error ? reject(error) : resolve())));
  const errorBase = `http://127.0.0.1:${errorAddress.port}`;
  const errorHeaders = { Origin: errorBase, 'Content-Type': 'application/json', 'X-FolioWeave-Local-Token': String(errorApp.locals.localApiToken) };
  const errorConsent = await fetch(`${errorBase}/api/ai/consent`, { method: 'POST', headers: errorHeaders, body: JSON.stringify({ projectId: project.projectId, articleId: article.articleId, confirmed: true, disclosureVersion: 'gemini-minimized-v1' }) });
  const { grant: errorGrant } = await errorConsent.json() as { grant: string };
  const failed = await fetch(`${errorBase}/api/ai/suggest-article`, { method: 'POST', headers: errorHeaders, body: JSON.stringify({ projectId: project.projectId, articleId: article.articleId, grant: errorGrant }) });
  assert.equal(failed.status, 502); assert.deepEqual(await failed.json(), { error: 'AI_PROVIDER_REQUEST_FAILED' });
});

test('Gemini request contains only disclosed structural counts and no identifying or editorial text', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folio-ai-minimized-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Synthetic privacy fixture', publicationTitle: 'Synthetic only' });
  const result = await repository.ingestBuffer(project.projectId, 'private-filename-synthetic.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  assert.ok(result.article);
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'synthetic-test-key';
  t.after(() => { if (oldKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = oldKey; });
  let sent = '';
  const identifyingSlot = 'confidential-editorial-name-cobalt-otter';
  const archetypes = getSampleArchetypes().map((archetype, index) => index === 0
    ? { ...archetype, expectedSlots: [...archetype.expectedSlots, identifyingSlot] }
    : archetype);
  await suggestArticleArchetypeWithGemini(result.article, archetypes, {
    generateContent: async (request) => {
      sent = String(request.contents);
      return { text: JSON.stringify({ suggestedEditorialType: 'essay', recommendedArchetypeIds: [1], rationale: 'synthetic', confidence: 0.5, unknowns: [] }) };
    },
  });
  assert.ok(!sent.includes(result.article.title));
  assert.ok(!sent.includes(result.article.sourceFileId));
  assert.ok(!sent.includes(result.article.sourceSha256));
  assert.ok(result.article.segments.every((segment) => !sent.includes(segment.text)));
  assert.doesNotMatch(sent, /private-filename-synthetic|sourceBlockId|"articleId"|"sourceSha256"/);
  assert.ok(!sent.includes(identifyingSlot), 'arbitrary user-authored layout slot strings must not leave the machine');
  assert.match(sent, /segmentCount/);
  assert.match(sent, /segmentRoles/);
  assert.match(sent, /"option":1/);
});

test('Gemini empty or invalid choices produce explicit no-match and never select the first archetype', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folio-ai-no-match-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const article = repository.getWorkspaceSnapshot(repository.listProjects()[0].projectId)!.articles[0];
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'synthetic-test-key';
  t.after(() => { if (oldKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = oldKey; });
  for (const choices of [[], [0, 999, -1, 1.5], ['unknown-template']]) {
    await assert.rejects(suggestArticleArchetypeWithGemini(article, getSampleArchetypes(), {
      generateContent: async () => ({ text: JSON.stringify({ suggestedEditorialType: 'essay', recommendedArchetypeIds: choices,
        rationale: 'No supported candidate', confidence: 0, unknowns: ['no-match'] }) }),
    }), /AI_NO_MATCH/);
  }
});

test('GET /api/ai/disclosure returns Turkish copy and POST /api/ai/suggest-article maps known provider errors to typed non-502 responses', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folio-ai-typed-errors-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(path.join(root, 'runtime'));
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Typed error fixture', publicationTitle: 'Typed error fixture' });
  const imported = await repository.ingestBuffer(project.projectId, 'synthetic.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  assert.ok(imported.article);
  const article = imported.article;

  const cases: Array<{
    thrownMessage: string;
    expectedStatus: number;
    expectedCode: string;
    expectedOutcome?: string;
    expectedError?: string;
  }> = [
    {
      thrownMessage: 'AI_NO_MATCH',
      expectedStatus: 200,
      expectedCode: 'AI_NO_MATCH',
      expectedOutcome: 'no-match',
    },
    {
      thrownMessage: 'ARKETIP_LISTESI_BOS: secret-raw-detail-must-not-leak',
      expectedStatus: 409,
      expectedCode: 'ARKETIP_LISTESI_BOS',
      expectedError: 'AI_ARCHETYPE_CATALOG_EMPTY',
    },
    {
      thrownMessage: 'YAPAY_ZEKA_ANAHTARI_YOK: secret-raw-detail-must-not-leak',
      expectedStatus: 409,
      expectedCode: 'YAPAY_ZEKA_ANAHTARI_YOK',
      expectedError: 'AI_PROVIDER_NOT_CONFIGURED',
    },
    {
      thrownMessage: 'YAPAY_ZEKA_BOS_YANIT: secret-raw-detail-must-not-leak',
      expectedStatus: 422,
      expectedCode: 'YAPAY_ZEKA_BOS_YANIT',
      expectedError: 'AI_PROVIDER_EMPTY_RESPONSE',
    },
  ];

  let nextErrorToThrow = cases[0]!.thrownMessage;
  const app = await createAppServer({
    projectRepository: repository,
    dataRoot: path.join(root, 'runtime'),
    aiSuggestionProvider: async () => {
      throw new Error(nextErrorToThrow);
    },
  });
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))));

  const headers = {
    Origin: base,
    'Content-Type': 'application/json',
    'X-FolioWeave-Local-Token': String(app.locals.localApiToken),
  };
  const disclosureRes = await fetch(`${base}/api/ai/disclosure`, {
    headers: { 'X-FolioWeave-Local-Token': String(app.locals.localApiToken) },
  });
  assert.equal(disclosureRes.status, 200);
  const disclosure = await disclosureRes.json() as {
    provider: string;
    purpose: string;
    scope: string;
    retention: string;
    disclosureVersion: string;
  };
  assert.equal(disclosure.disclosureVersion, 'gemini-minimized-v1');
  assert.match(disclosure.purpose, /mizanpaj arketipini önermek/i);
  assert.match(disclosure.scope, /asla gönderilmez/i);
  assert.match(disclosure.retention, /Google Gemini API koşulları/i);

  for (const testCase of cases) {
    nextErrorToThrow = testCase.thrownMessage;
    const consentRes: Response = await fetch(`${base}/api/ai/consent`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: project.projectId,
        articleId: article.articleId,
        confirmed: true,
        disclosureVersion: disclosure.disclosureVersion,
      }),
    });
    assert.equal(consentRes.status, 201);
    const { grant } = await consentRes.json() as { grant: string };

    const suggestRes: Response = await fetch(`${base}/api/ai/suggest-article`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        projectId: project.projectId,
        articleId: article.articleId,
        grant,
      }),
    });
    assert.equal(suggestRes.status, testCase.expectedStatus);
    const bodyText = await suggestRes.text();
    assert.ok(!bodyText.includes('secret-raw-detail-must-not-leak'), 'raw provider error detail must never leak');
    const body = JSON.parse(bodyText) as Record<string, unknown>;
    assert.equal(body.code, testCase.expectedCode);
    if (testCase.expectedOutcome) {
      assert.equal(body.outcome, testCase.expectedOutcome);
      assert.equal(body.reviewRequired, true);
    }
    if (testCase.expectedError) {
      assert.equal(body.error, testCase.expectedError);
    }
    assert.equal(typeof body.message, 'string');
    assert.ok((body.message as string).length > 10);
  }
});
