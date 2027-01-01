import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AIArticleProposalSchema,
  SCHEMA_VERSION,
  type AIArticleProposal,
  type LayoutArchetype,
} from '../packages/contracts/src/index.ts';
import { suggestArticleArchetypeWithGemini } from '../packages/ai-provider/src/index.ts';
import {
  buildSyntheticDocxBuffer,
  getSampleArchetypes,
} from '../packages/fixtures/src/index.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { createAppServer } from '../server.ts';
import { api } from '../src/lib/api.ts';
import { createWorkspaceSessionController } from '../src/hooks/useFolioWeaveWorkbench.ts';
import { ManuscriptLibraryView } from '../src/components/ManuscriptLibraryView.tsx';
import { LayoutWorkspaceView } from '../src/components/LayoutWorkspaceView.tsx';

function withTempGeminiKey(t: test.TestContext, value: string | undefined) {
  const oldKey = process.env.GEMINI_API_KEY;
  if (value === undefined) {
    delete process.env.GEMINI_API_KEY;
  } else {
    process.env.GEMINI_API_KEY = value;
  }
  t.after(() => {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  });
}

test('AIArticleProposalSchema enforces matchStatus and recommendedArchetypeIds invariants', () => {
  const validMatched = AIArticleProposalSchema.safeParse({
    schemaVersion: SCHEMA_VERSION,
    articleId: 'art-1',
    matchStatus: 'matched',
    suggestedEditorialType: 'essay',
    recommendedArchetypeIds: ['arch-1'],
    rationale: 'Suitable essay archetype.',
    confidence: 0.8,
    unknowns: [],
    reviewRequired: true,
  });
  assert.equal(validMatched.success, true);

  const validNoMatch = AIArticleProposalSchema.safeParse({
    schemaVersion: SCHEMA_VERSION,
    articleId: 'art-1',
    matchStatus: 'no-match',
    suggestedEditorialType: 'essay',
    recommendedArchetypeIds: [],
    rationale: 'No suitable archetype found.',
    confidence: 0,
    unknowns: ['missing-slot'],
    reviewRequired: true,
  });
  assert.equal(validNoMatch.success, true);

  const invalidEmptyMatched = AIArticleProposalSchema.safeParse({
    schemaVersion: SCHEMA_VERSION,
    articleId: 'art-1',
    matchStatus: 'matched',
    suggestedEditorialType: 'essay',
    recommendedArchetypeIds: [],
    rationale: 'Empty list should fail when matched.',
    confidence: 0.5,
    unknowns: [],
    reviewRequired: true,
  });
  assert.equal(invalidEmptyMatched.success, false);

  const invalidNonEmptyNoMatch = AIArticleProposalSchema.safeParse({
    schemaVersion: SCHEMA_VERSION,
    articleId: 'art-1',
    matchStatus: 'no-match',
    suggestedEditorialType: 'essay',
    recommendedArchetypeIds: ['arch-1'],
    rationale: 'Non-empty list should fail when no-match.',
    confidence: 0,
    unknowns: [],
    reviewRequired: true,
  });
  assert.equal(invalidNonEmptyNoMatch.success, false);
});

test('suggestArticleArchetypeWithGemini excludes rejected archetypes from prompt catalog and accepted IDs', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folio-ai-rejected-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const article = repository.getWorkspaceSnapshot(repository.listProjects()[0].projectId)!.articles[0];
  withTempGeminiKey(t, 'synthetic-test-key');

  const sample = getSampleArchetypes();
  assert.ok(sample.length >= 2);
  const archetypes: LayoutArchetype[] = sample.map((arch, idx) =>
    idx === 0 ? { ...arch, status: 'rejected' } : { ...arch, status: 'approved' }
  );
  const rejectedId = archetypes[0].archetypeId;
  const firstEligibleId = archetypes[1].archetypeId;

  let promptSent = '';
  const proposal = await suggestArticleArchetypeWithGemini(article, archetypes, {
    generateContent: async (request) => {
      promptSent = String(request.contents);
      return {
        text: JSON.stringify({
          suggestedEditorialType: 'essay',
          recommendedArchetypeIds: [rejectedId, 1],
          rationale: 'Selected first eligible option.',
          confidence: 0.85,
          unknowns: [],
        }),
      };
    },
  });

  // Catalog must only include eligible archetypes (options 1..sample.length - 1).
  assert.doesNotMatch(promptSent, new RegExp(`"option":${sample.length}\\b`));
  assert.equal(proposal.matchStatus, 'matched');
  assert.deepEqual(proposal.recommendedArchetypeIds, [firstEligibleId]);
  assert.ok(!proposal.recommendedArchetypeIds.includes(rejectedId));
});

test('suggestArticleArchetypeWithGemini parses markdown-fenced JSON, clamps NaN confidence, fills rationale, and deduplicates IDs', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folio-ai-harden-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const article = repository.getWorkspaceSnapshot(repository.listProjects()[0].projectId)!.articles[0];
  withTempGeminiKey(t, 'synthetic-test-key');

  const archetypes = getSampleArchetypes();
  assert.ok(archetypes.length >= 2);

  const proposal = await suggestArticleArchetypeWithGemini(article, archetypes, {
    generateContent: async () => ({
      text: [
        '```json',
        JSON.stringify({
          suggestedEditorialType: 'essay',
          recommendedArchetypeIds: [2, 1, 2, archetypes[0].archetypeId, 999],
          rationale: '   ',
          confidence: 'not-a-number',
          unknowns: [''],
        }),
        '```',
      ].join('\n'),
    }),
  });

  assert.equal(proposal.matchStatus, 'matched');
  assert.deepEqual(proposal.recommendedArchetypeIds, [archetypes[1].archetypeId, archetypes[0].archetypeId]);
  assert.equal(proposal.confidence, 0.5);
  assert.ok(proposal.rationale.length > 0);
  assert.equal(proposal.reviewRequired, true);

  // Non-plain-object JSON root must fail cleanly instead of crashing downstream.
  await assert.rejects(
    suggestArticleArchetypeWithGemini(article, archetypes, {
      generateContent: async () => ({ text: '```json\n["not-an-object"]\n```' }),
    }),
    /YAPAY_ZEKA_GECERSIZ_JSON/,
  );

  // Empty valid matches return schema-valid no-match proposal with localized default rationale.
  const noMatch = await suggestArticleArchetypeWithGemini(article, archetypes, {
    generateContent: async () => ({
      text: '```\n{"suggestedEditorialType":"essay","recommendedArchetypeIds":[],"rationale":"","confidence":"NaN","unknowns":[]}\n```',
    }),
  });
  assert.equal(noMatch.matchStatus, 'no-match');
  assert.deepEqual(noMatch.recommendedArchetypeIds, []);
  assert.equal(noMatch.confidence, 0);
  assert.ok(noMatch.rationale.length > 0);
  assert.equal(AIArticleProposalSchema.safeParse(noMatch).success, true);
});

test('suggestArticleArchetypeWithGemini aborts after configured timeout without retrying', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folio-ai-timeout-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const article = repository.getWorkspaceSnapshot(repository.listProjects()[0].projectId)!.articles[0];
  withTempGeminiKey(t, 'synthetic-test-key');

  let calls = 0;
  let capturedSignal: AbortSignal | undefined;

  await assert.rejects(
    suggestArticleArchetypeWithGemini(article, getSampleArchetypes(), {
      timeoutMs: 30,
      generateContent: async (request) => {
        calls += 1;
        capturedSignal = request.config?.abortSignal;
        return new Promise((_resolve, reject) => {
          capturedSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    }),
    /AI_REQUEST_TIMEOUT/,
  );

  assert.equal(calls, 1, 'provider must fail fast without automatic retries');
  assert.equal(capturedSignal?.aborted, true, 'abortSignal must be aborted on timeout');
});

test('api.suggestArticleWithAI aborts stalled fetch after timeout and workbench session releases isBusy', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let fetchCalls = 0;
  let seenSignal: AbortSignal | undefined;
  globalThis.fetch = ((_input: unknown, init?: RequestInit) => {
    fetchCalls += 1;
    seenSignal = init?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener(
        'abort',
        () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
        { once: true },
      );
    });
  }) as typeof fetch;

  let busyState = false;
  const controller = createWorkspaceSessionController('proj-timeout', (busy) => {
    busyState = busy;
  });

  const op = controller.beginOperation({ trackBusy: true });
  assert.equal(busyState, true);
  try {
    await assert.rejects(
      api.suggestArticleWithAI(
        { projectId: 'proj-timeout', articleId: 'art-timeout', grant: 'grant-1' },
        { timeoutMs: 25 },
      ),
      /AI_REQUEST_TIMEOUT/,
    );
  } finally {
    op.finish();
  }

  assert.equal(fetchCalls, 1, 'client fetch must not retry automatically');
  assert.equal(seenSignal?.aborted, true, 'fetch AbortSignal must be aborted on timeout');
  assert.equal(busyState, false, 'workbench busy state must be released cleanly after timeout');
});

test('POST /api/ai/consent and /api/ai/suggest-article return 503 AI_PROVIDER_UNAVAILABLE when offline and 504 on timeout', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folio-ai-offline-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(path.join(root, 'runtime-offline'));
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Offline AI Gate', publicationTitle: 'Offline AI Gate' });
  const imported = await repository.ingestBuffer(
    project.projectId,
    'offline-article.docx',
    await buildSyntheticDocxBuffer('simple-article'),
    false,
  );
  assert.ok(imported.article);
  withTempGeminiKey(t, undefined);

  const offlineApp = await createAppServer({
    projectRepository: repository,
    dataRoot: path.join(root, 'runtime-offline'),
  });
  const offlineServer: Server = createServer(offlineApp as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => offlineServer.listen(0, '127.0.0.1', resolve));
  const offlineAddress = offlineServer.address();
  assert.ok(offlineAddress && typeof offlineAddress !== 'string');
  t.after(async () => new Promise<void>((resolve, reject) => offlineServer.close((err) => (err ? reject(err) : resolve()))));
  const offlineBase = `http://127.0.0.1:${offlineAddress.port}`;
  const offlineHeaders = {
    Origin: offlineBase,
    'Content-Type': 'application/json',
    'X-FolioWeave-Local-Token': String(offlineApp.locals.localApiToken),
  };

  const consentRes = await fetch(`${offlineBase}/api/ai/consent`, {
    method: 'POST',
    headers: offlineHeaders,
    body: JSON.stringify({
      projectId: project.projectId,
      articleId: imported.article.articleId,
      confirmed: true,
      disclosureVersion: 'gemini-minimized-v1',
    }),
  });
  assert.equal(consentRes.status, 503);
  assert.deepEqual(await consentRes.json(), { error: 'AI_PROVIDER_UNAVAILABLE' });

  const suggestRes = await fetch(`${offlineBase}/api/ai/suggest-article`, {
    method: 'POST',
    headers: offlineHeaders,
    body: JSON.stringify({
      projectId: project.projectId,
      articleId: imported.article.articleId,
      grant: 'any-grant',
    }),
  });
  assert.equal(suggestRes.status, 503);
  assert.deepEqual(await suggestRes.json(), { error: 'AI_PROVIDER_UNAVAILABLE' });

  // Timeout mapping with injected provider returns 504 AI_PROVIDER_TIMEOUT
  const timeoutApp = await createAppServer({
    projectRepository: repository,
    dataRoot: path.join(root, 'runtime-timeout'),
    aiSuggestionProvider: async () => {
      throw new Error('AI_REQUEST_TIMEOUT');
    },
  });
  const timeoutServer: Server = createServer(timeoutApp as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => timeoutServer.listen(0, '127.0.0.1', resolve));
  const timeoutAddress = timeoutServer.address();
  assert.ok(timeoutAddress && typeof timeoutAddress !== 'string');
  t.after(async () => new Promise<void>((resolve, reject) => timeoutServer.close((err) => (err ? reject(err) : resolve()))));
  const timeoutBase = `http://127.0.0.1:${timeoutAddress.port}`;
  const timeoutHeaders = {
    Origin: timeoutBase,
    'Content-Type': 'application/json',
    'X-FolioWeave-Local-Token': String(timeoutApp.locals.localApiToken),
  };

  const timeoutConsent = await fetch(`${timeoutBase}/api/ai/consent`, {
    method: 'POST',
    headers: timeoutHeaders,
    body: JSON.stringify({
      projectId: project.projectId,
      articleId: imported.article.articleId,
      confirmed: true,
      disclosureVersion: 'gemini-minimized-v1',
    }),
  });
  assert.equal(timeoutConsent.status, 201);
  const { grant } = (await timeoutConsent.json()) as { grant: string };

  const timeoutSuggest = await fetch(`${timeoutBase}/api/ai/suggest-article`, {
    method: 'POST',
    headers: timeoutHeaders,
    body: JSON.stringify({
      projectId: project.projectId,
      articleId: imported.article.articleId,
      grant,
    }),
  });
  assert.equal(timeoutSuggest.status, 504);
  assert.deepEqual(await timeoutSuggest.json(), { error: 'AI_PROVIDER_TIMEOUT' });
});

test('UI disables both AI suggestion buttons when offline and renders neutral no-match uncertainty with review CTA', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folio-ai-ui-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const snapshot = repository.getWorkspaceSnapshot(repository.listProjects()[0].projectId)!;
  const article = snapshot.articles[0];

  const noMatchProposal: AIArticleProposal = {
    schemaVersion: SCHEMA_VERSION,
    articleId: article.articleId,
    matchStatus: 'no-match',
    suggestedEditorialType: 'essay',
    recommendedArchetypeIds: [],
    rationale: 'Uygun kayıtlı arketip bulunamadı.',
    confidence: 0,
    unknowns: ['özel sütun yapısı'],
    reviewRequired: true,
  };

  const manuscriptHtml = renderToStaticMarkup(
    React.createElement(ManuscriptLibraryView, {
      articles: [article],
      selectedArticleId: article.articleId,
      onSelectArticle: () => {},
      onUploadDocx: async () => {},
      onLoadFixture: async () => {},
      onRequestAISuggestion: async () => {},
      aiProposalsByArticleId: { [article.articleId]: noMatchProposal },
      aiAvailable: false,
      aiNotice: 'GEMINI_API_KEY tanımlı değil',
      isBusy: false,
      onReviewArchetypes: () => {},
    }),
  );

  assert.match(manuscriptHtml, /<button[^>]*disabled=""[^>]*>[\s\S]*?Gemini ile Arketip Öner/);
  assert.match(manuscriptHtml, /Deterministik mod aktif/);
  assert.match(manuscriptHtml, /Tasarım DNA’sı ve Sayı Planlayıcı/);
  assert.match(manuscriptHtml, /GEMINI EŞLEŞME BULAMADI/);
  assert.match(manuscriptHtml, /İlk şablon otomatik atanmadı/);
  assert.match(manuscriptHtml, /Sayı Planlayıcıda Manuel İncele/);

  const layoutHtml = renderToStaticMarkup(
    React.createElement(LayoutWorkspaceView, {
      projectId: snapshot.project.projectId,
      files: snapshot.files,
      idmlReports: snapshot.idmlReports,
      articles: [article],
      selectedIdmlFileId: undefined,
      onSelectIdmlFile: () => {},
      selectedPdfFileId: undefined,
      onSelectPdfFile: () => {},
      onValidateOperation: async () => ({ valid: false }),
      onRequestAISuggestion: async () => {},
      aiAvailable: false,
      isBusy: false,
    }),
  );

  assert.match(layoutHtml, /<button[^>]*disabled=""[^>]*>[\s\S]*?İçin AI Önerisi İste/);
  assert.match(layoutHtml, /Deterministik mod aktif/);
  assert.match(layoutHtml, /Tasarım DNA’sı ve Sayı Planlayıcı/);
});
