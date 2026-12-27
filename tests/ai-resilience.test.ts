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
import { buildSyntheticDocxBuffer, getSampleArchetypes } from '../packages/fixtures/src/index.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';
import { createAppServer } from '../server.ts';
import { api } from '../src/lib/api.ts';
import { ManuscriptLibraryView } from '../src/components/ManuscriptLibraryView.tsx';
import { LayoutWorkspaceView } from '../src/components/LayoutWorkspaceView.tsx';

function withSyntheticGeminiKey(t: test.TestContext): void {
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'synthetic-resilience-key';
  t.after(() => {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  });
}

function withoutGeminiKey(t: test.TestContext): void {
  const oldKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  t.after(() => {
    if (oldKey !== undefined) process.env.GEMINI_API_KEY = oldKey;
  });
}

async function createSampleArticle(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folio-ai-resilience-'));
  const repository = await createLeasedTestProjectRepository(path.join(root, 'runtime'));
  t.after(async () => {
    await releaseLeasedTestProjectRepository(repository);
    await rm(root, { recursive: true, force: true });
  });
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Resilience Test', publicationTitle: 'Synthetic' });
  const ingested = await repository.ingestBuffer(
    project.projectId,
    'synthetic-article.docx',
    await buildSyntheticDocxBuffer('simple-article'),
    false
  );
  assert.ok(ingested.article);
  return { root, repository, project, article: ingested.article };
}

test('AIArticleProposalSchema validates matched vs no-match invariants', () => {
  const matched = AIArticleProposalSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    articleId: 'art-1',
    suggestedEditorialType: 'essay',
    recommendedArchetypeIds: ['arch-1'],
    rationale: 'Valid match',
    confidence: 0.75,
    unknowns: [],
    reviewRequired: true,
    source: 'gemini',
    matchStatus: 'matched',
  });
  assert.equal(matched.matchStatus, 'matched');

  const noMatch = AIArticleProposalSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    articleId: 'art-1',
    suggestedEditorialType: 'essay',
    recommendedArchetypeIds: [],
    rationale: 'No match found',
    confidence: 0,
    unknowns: ['needs-review'],
    reviewRequired: true,
    source: 'deterministic-offline',
    matchStatus: 'no-match',
    fallbackReason: 'GEMINI_API_KEY missing',
  });
  assert.equal(noMatch.matchStatus, 'no-match');
  assert.equal(noMatch.recommendedArchetypeIds.length, 0);

  assert.throws(() =>
    AIArticleProposalSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      articleId: 'art-1',
      suggestedEditorialType: 'essay',
      recommendedArchetypeIds: [],
      rationale: 'Invalid matched with empty IDs',
      confidence: 0.5,
      unknowns: [],
      reviewRequired: true,
      source: 'gemini',
      matchStatus: 'matched',
    })
  );

  assert.throws(() =>
    AIArticleProposalSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      articleId: 'art-1',
      suggestedEditorialType: 'essay',
      recommendedArchetypeIds: ['arch-1'],
      rationale: 'Invalid no-match with non-empty IDs',
      confidence: 0,
      unknowns: [],
      reviewRequired: true,
      source: 'gemini',
      matchStatus: 'no-match',
    })
  );
});

test('suggestArticleArchetypeWithGemini filters rejected archetypes, strips fences, clamps NaN confidence, fills blank rationale, and deduplicates IDs', async (t) => {
  withSyntheticGeminiKey(t);
  const { article } = await createSampleArticle(t);

  const sampleArchetypes = getSampleArchetypes();
  assert.ok(sampleArchetypes.length >= 2);
  const archetypes: LayoutArchetype[] = [
    { ...sampleArchetypes[0]!, archetypeId: 'arch-rejected', status: 'rejected' },
    { ...sampleArchetypes[0]!, archetypeId: 'arch-approved-1', status: 'approved' },
    { ...sampleArchetypes[1]!, archetypeId: 'arch-inferred-2', status: 'inferred-candidate' },
  ];

  let promptSent = '';
  const proposal = await suggestArticleArchetypeWithGemini(article, archetypes, {
    generateContent: async (request) => {
      promptSent = String(request.contents);
      return {
        text: [
          '```json',
          JSON.stringify({
            suggestedEditorialType: 'essay',
            recommendedArchetypeIds: [2, 1, 2, 99, 'arch-rejected', 1],
            rationale: '   ',
            confidence: 'not-a-number',
            unknowns: [''],
          }),
          '```',
        ].join('\n'),
      };
    },
  });

  // Only 2 non-rejected archetypes should be in the prompt catalog
  assert.match(promptSent, /"option":1/);
  assert.match(promptSent, /"option":2/);
  assert.doesNotMatch(promptSent, /"option":3/);
  assert.ok(!promptSent.includes('arch-rejected'));

  // Deduplicated in rank order, rejected ID excluded
  assert.deepEqual(proposal.recommendedArchetypeIds, ['arch-inferred-2', 'arch-approved-1']);
  assert.equal(proposal.matchStatus, 'matched');
  assert.equal(proposal.source, 'gemini');
  assert.equal(proposal.confidence, 0.5);
  assert.ok(proposal.rationale.trim().length > 0);
  assert.equal(proposal.reviewRequired, true);
});

test('suggestArticleArchetypeWithGemini returns schema-valid no-match abstention on malformed, non-object, empty, or all-rejected responses', async (t) => {
  withSyntheticGeminiKey(t);
  const { article } = await createSampleArticle(t);
  const archetypes = getSampleArchetypes();

  const malformedInputs = [
    '',
    '   ',
    'not valid json at all',
    '```json\n[1, 2, 3]\n```',
    '```json\n"just-a-string"\n```',
    JSON.stringify({
      suggestedEditorialType: 'invalid-role',
      recommendedArchetypeIds: [],
      rationale: '',
      confidence: Number.NaN,
      unknowns: [],
    }),
  ];

  for (const text of malformedInputs) {
    const proposal = await suggestArticleArchetypeWithGemini(article, archetypes, {
      generateContent: async () => ({ text }),
    });
    assert.equal(proposal.matchStatus, 'no-match');
    assert.equal(proposal.source, 'gemini');
    assert.deepEqual(proposal.recommendedArchetypeIds, []);
    assert.equal(proposal.confidence, 0);
    assert.ok(proposal.rationale.trim().length > 0);
    assert.equal(proposal.reviewRequired, true);
  }

  // All archetypes rejected: returns no-match without calling generateContent
  let externalCalls = 0;
  const allRejected = archetypes.map((a) => ({ ...a, status: 'rejected' as const }));
  const rejectedProposal = await suggestArticleArchetypeWithGemini(article, allRejected, {
    generateContent: async () => {
      externalCalls++;
      return { text: '{}' };
    },
  });
  assert.equal(externalCalls, 0);
  assert.equal(rejectedProposal.matchStatus, 'no-match');
  assert.deepEqual(rejectedProposal.recommendedArchetypeIds, []);
});

test('suggestArticleArchetypeWithGemini aborts hung generateContent within timeout and retries transient 5xx once', async (t) => {
  withSyntheticGeminiKey(t);
  const { article } = await createSampleArticle(t);
  const archetypes = getSampleArchetypes();

  // 1. Hung mock aborts cleanly within configured timeout
  let hungAttempts = 0;
  const startedAt = Date.now();
  await assert.rejects(
    suggestArticleArchetypeWithGemini(article, archetypes, {
      timeoutMs: 40,
      maxRetries: 1,
      generateContent: async (request) => {
        hungAttempts++;
        assert.ok(request.config?.abortSignal instanceof AbortSignal);
        return new Promise(() => {
          // Intentionally never resolves
        });
      },
    }),
    /AI_PROVIDER_TIMEOUT/
  );
  const elapsedMs = Date.now() - startedAt;
  assert.equal(hungAttempts, 2, 'should attempt once and retry once on timeout');
  assert.ok(elapsedMs < 1500, `hung request should abort promptly, took ${elapsedMs}ms`);

  // 2. Transient 503 succeeds on the single retry
  let transientAttempts = 0;
  const retriedProposal = await suggestArticleArchetypeWithGemini(article, archetypes, {
    timeoutMs: 500,
    maxRetries: 1,
    generateContent: async () => {
      transientAttempts++;
      if (transientAttempts === 1) {
        const err = new Error('503 Service Unavailable') as Error & { status?: number };
        err.status = 503;
        throw err;
      }
      return {
        text: JSON.stringify({
          suggestedEditorialType: 'essay',
          recommendedArchetypeIds: [1],
          rationale: 'Recovered on retry',
          confidence: 0.8,
          unknowns: [],
        }),
      };
    },
  });
  assert.equal(transientAttempts, 2);
  assert.equal(retriedProposal.matchStatus, 'matched');
  assert.equal(retriedProposal.recommendedArchetypeIds.length, 1);

  // 3. Caller-initiated abort fails immediately without retrying
  let abortAttempts = 0;
  const callerController = new AbortController();
  callerController.abort();
  await assert.rejects(
    suggestArticleArchetypeWithGemini(article, archetypes, {
      timeoutMs: 500,
      maxRetries: 1,
      signal: callerController.signal,
      generateContent: async () => {
        abortAttempts++;
        return { text: '{}' };
      },
    }),
    /AI_PROVIDER_ABORTED/
  );
  assert.equal(abortAttempts, 0);
});

test('server guards /api/ai/consent and /api/ai/suggest-article with 503 when offline and serves consent-free /api/ai/suggest-article-offline', async (t) => {
  withoutGeminiKey(t);
  const { root, repository, project, article } = await createSampleArticle(t);

  const app = await createAppServer({
    projectRepository: repository,
    dataRoot: path.join(root, 'runtime-offline'),
  });
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  t.after(
    async () =>
      new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  );

  const headers = {
    Origin: base,
    'Content-Type': 'application/json',
    'X-FolioWeave-Local-Token': String(app.locals.localApiToken),
  };

  // 1. /api/ai/consent returns 503 AI_PROVIDER_UNAVAILABLE without issuing a grant
  const consentRes = await fetch(`${base}/api/ai/consent`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      projectId: project.projectId,
      articleId: article.articleId,
      confirmed: true,
      disclosureVersion: 'gemini-minimized-v1',
    }),
  });
  assert.equal(consentRes.status, 503);
  assert.deepEqual(await consentRes.json(), { error: 'AI_PROVIDER_UNAVAILABLE' });

  // 2. /api/ai/suggest-article returns 503 AI_PROVIDER_UNAVAILABLE before consuming grants
  const suggestRes = await fetch(`${base}/api/ai/suggest-article`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      projectId: project.projectId,
      articleId: article.articleId,
      grant: 'any-grant',
    }),
  });
  assert.equal(suggestRes.status, 503);
  assert.deepEqual(await suggestRes.json(), { error: 'AI_PROVIDER_UNAVAILABLE' });

  // 3. /api/ai/suggest-article-offline works with zero consent grants and returns deterministic-offline proposal
  const offlineRes = await fetch(`${base}/api/ai/suggest-article-offline`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      projectId: project.projectId,
      articleId: article.articleId,
      fallbackReason: 'GEMINI_API_KEY tanımlı değil',
    }),
  });
  assert.equal(offlineRes.status, 200);
  const offlineBody = (await offlineRes.json()) as { proposal: AIArticleProposal };
  const validated = AIArticleProposalSchema.parse(offlineBody.proposal);
  assert.equal(validated.source, 'deterministic-offline');
  assert.equal(validated.articleId, article.articleId);
  assert.equal(validated.fallbackReason, 'GEMINI_API_KEY tanımlı değil');
  assert.equal(validated.reviewRequired, true);
  // New project without IDML has no archetypes -> schema-valid no-match
  assert.equal(validated.matchStatus, 'no-match');
  assert.deepEqual(validated.recommendedArchetypeIds, []);

  // 4. On seeded demo project (which has non-rejected sample archetypes), offline endpoint returns ranked matches
  const demoProject = repository.listProjects().find((p) => p.isSampleData);
  assert.ok(demoProject);
  const demoArticle = repository.getWorkspaceSnapshot(demoProject.projectId)?.articles[0];
  assert.ok(demoArticle);

  const demoOfflineRes = await fetch(`${base}/api/ai/suggest-article-offline`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      projectId: demoProject.projectId,
      articleId: demoArticle.articleId,
    }),
  });
  assert.equal(demoOfflineRes.status, 200);
  const demoBody = (await demoOfflineRes.json()) as { proposal: AIArticleProposal };
  const validatedDemo = AIArticleProposalSchema.parse(demoBody.proposal);
  assert.equal(validatedDemo.source, 'deterministic-offline');
  assert.equal(validatedDemo.matchStatus, 'matched');
  assert.ok(validatedDemo.recommendedArchetypeIds.length >= 1);
});

test('api.suggestArticleWithAI aborts on client timeout and caller cancellation', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = ((_input: unknown, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    })) as typeof fetch;

  await assert.rejects(
    api.suggestArticleWithAI(
      { projectId: 'p1', articleId: 'a1', grant: 'g1' },
      { timeoutMs: 30 }
    ),
    /AI_REQUEST_TIMEOUT/
  );

  const controller = new AbortController();
  const promise = api.suggestArticleWithAI(
    { projectId: 'p1', articleId: 'a1', grant: 'g1' },
    { signal: controller.signal, timeoutMs: 5000 }
  );
  controller.abort();
  await assert.rejects(promise, /AI_REQUEST_CANCELLED/);
});

test('ManuscriptLibraryView and LayoutWorkspaceView render offline deterministic mode, provenance badges, and neutral no-match card with review CTA', async (t) => {
  const { article } = await createSampleArticle(t);

  const noMatchProposal: AIArticleProposal = {
    schemaVersion: SCHEMA_VERSION,
    articleId: article.articleId,
    suggestedEditorialType: article.editorialType,
    recommendedArchetypeIds: [],
    rationale: 'Uygun arketip eşleşmesi bulunamadı.',
    confidence: 0,
    unknowns: ['Manuel tasarım incelemesi gerekir.'],
    reviewRequired: true,
    source: 'deterministic-offline',
    matchStatus: 'no-match',
    fallbackReason: 'GEMINI_API_KEY yapılandırılmamış',
  };

  const manuscriptOfflineHtml = renderToStaticMarkup(
    React.createElement(ManuscriptLibraryView, {
      articles: [article],
      selectedArticleId: article.articleId,
      onSelectArticle: () => {},
      onUploadDocx: async () => {},
      onLoadFixture: async () => {},
      onRequestAISuggestion: async () => {},
      onReviewArchetypes: () => {},
      aiProposalsByArticleId: { [article.articleId]: noMatchProposal },
      aiAvailable: false,
      aiNotice: '',
      isBusy: false,
    })
  );

  assert.match(manuscriptOfflineHtml, /Yerel Deterministik Arketip Öner/);
  assert.doesNotMatch(manuscriptOfflineHtml, /Gemini ile Arketip Öner/);
  assert.match(manuscriptOfflineHtml, /Yerel Deterministik/);
  assert.match(manuscriptOfflineHtml, /BELİRSİZ EŞLEŞME — UYGUN ARKETİP BULUNAMADI/);
  assert.match(manuscriptOfflineHtml, /Arketipleri Manuel İncele/);

  const geminiMatchedProposal: AIArticleProposal = {
    schemaVersion: SCHEMA_VERSION,
    articleId: article.articleId,
    suggestedEditorialType: 'essay',
    recommendedArchetypeIds: ['arch-1'],
    rationale: 'Yapısal eşleşme doğrulandı.',
    confidence: 0.82,
    unknowns: [],
    reviewRequired: true,
    source: 'gemini',
    matchStatus: 'matched',
  };

  const manuscriptGeminiHtml = renderToStaticMarkup(
    React.createElement(ManuscriptLibraryView, {
      articles: [article],
      selectedArticleId: article.articleId,
      onSelectArticle: () => {},
      onUploadDocx: async () => {},
      onLoadFixture: async () => {},
      onRequestAISuggestion: async () => {},
      onCancelAISuggestion: () => {},
      aiProposalsByArticleId: { [article.articleId]: geminiMatchedProposal },
      aiLoadingByArticleId: { [article.articleId]: true },
      aiAvailable: true,
      aiNotice: '',
      isBusy: false,
    })
  );

  assert.match(manuscriptGeminiHtml, /Öneri hazırlanıyor…/);
  assert.match(manuscriptGeminiHtml, /İptal Et/);
  assert.match(manuscriptGeminiHtml, />Gemini</);

  const layoutOfflineHtml = renderToStaticMarkup(
    React.createElement(LayoutWorkspaceView, {
      projectId: 'proj-syn',
      files: [{ fileId: 'idml-1', originalName: 'syn.idml', kind: 'idml', isSampleData: true } as never],
      idmlReports: {
        'idml-1': {
          schemaVersion: SCHEMA_VERSION,
          fileId: 'idml-1',
          fileName: 'syn.idml',
          documentFingerprint: 'a'.repeat(64),
          isSampleData: true,
          previewKind: 'approximate-structural-idml',
          spreads: [{ spreadId: 'sp-1', pages: [{ pageId: 'p-1', name: '1' }], textFrameIds: ['tf-1'], imageFrameIds: [] }],
          masterSpreads: [],
          textFrames: [{ frameId: 'tf-1', parentStoryId: 'st-1', spreadId: 'sp-1', spreadType: 'spread', textContentPreview: 'Hi' }],
          imageFrames: [],
          stories: [{ storyId: 'st-1', isActive: true, storyContext: 'document-active', editSafety: 'safe-editable', referencedByFrameIds: ['tf-1'], referencedOnSpreadIds: ['sp-1'], referencedOnMasterSpreadIds: [], paragraphStyleIds: [], characterStyleIds: [], wordCount: 5, textPreview: 'Hi' }],
          styles: [],
          findings: [],
          orphanStoryIds: [],
          activeStoryIds: ['st-1'],
          threadWarnings: [],
        } as never,
      },
      articles: [article],
      onValidateOperation: async () => ({ valid: true }),
      onRequestAISuggestion: async () => {},
      onReviewArchetypes: () => {},
      aiProposalsByArticleId: { [article.articleId]: noMatchProposal },
      aiAvailable: false,
      isBusy: false,
    })
  );

  assert.match(layoutOfflineHtml, /Yerel Deterministik Eşleştirme/);
  assert.match(layoutOfflineHtml, /İçin Yerel Deterministik Öneri/);
  assert.match(layoutOfflineHtml, /Belirsiz Eşleşme — Uygun Arketip Bulunamadı/);
  assert.match(layoutOfflineHtml, /Arketipleri Manuel İncele/);
});
