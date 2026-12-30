import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AIArticleProposalSchema,
  AISuggestionJobSchema,
  type AISuggestionJob,
  type LayoutArchetype,
} from '../packages/contracts/src/index.ts';
import {
  AIProviderAbortedError,
  AIProviderTimeoutError,
  suggestArticleArchetypeWithGemini,
} from '../packages/ai-provider/src/index.ts';
import {
  buildSyntheticDocxBuffer,
  getSampleArchetypes,
} from '../packages/fixtures/src/index.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { AISuggestionJobManager } from '../src/server/ai-suggestion-jobs.ts';
import { createAppServer } from '../server.ts';

async function createTestArticle(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folio-ai-jobs-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(path.join(root, 'runtime'));
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Synthetic AI Jobs', publicationTitle: 'Synthetic Mag' });
  const imported = await repository.ingestBuffer(
    project.projectId,
    'synthetic-article.docx',
    await buildSyntheticDocxBuffer('simple-article'),
    false,
  );
  assert.ok(imported.article);
  return { root, repository, project, article: imported.article };
}

function withSyntheticGeminiKey(t: test.TestContext) {
  const previous = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'synthetic-test-key';
  t.after(() => {
    if (previous === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previous;
  });
}

function withoutGeminiKey(t: test.TestContext) {
  const previous = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  t.after(() => {
    if (previous !== undefined) process.env.GEMINI_API_KEY = previous;
  });
}

async function startTestServer(app: Awaited<ReturnType<typeof createAppServer>>, t: test.TestContext) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(async () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))));
  return `http://127.0.0.1:${address.port}`;
}

async function pollUntilTerminal(
  base: string,
  jobId: string,
  projectId: string,
  localApiToken: string,
  timeoutMs = 2000,
): Promise<AISuggestionJob> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${base}/api/ai/suggestion-jobs/${encodeURIComponent(jobId)}?projectId=${encodeURIComponent(projectId)}`, {
      headers: { 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(res.status, 200);
    const body = await res.json() as { job: AISuggestionJob };
    const parsed = AISuggestionJobSchema.parse(body.job);
    if (
      parsed.state === 'completed' ||
      parsed.state === 'completed-fallback' ||
      parsed.state === 'cancelled' ||
      parsed.state === 'failed'
    ) {
      return parsed;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for job ${jobId} to reach terminal state`);
}

test('suggestArticleArchetypeWithGemini filters rejected archetypes, strips markdown fences, clamps confidence, defaults rationale, and deduplicates IDs', async (t) => {
  const { article } = await createTestArticle(t);
  withSyntheticGeminiKey(t);

  const sample = getSampleArchetypes();
  assert.ok(sample.length >= 2);
  const archetypes: LayoutArchetype[] = [
    { ...sample[0]!, archetypeId: 'arch-rejected', status: 'rejected' },
    { ...sample[0]!, archetypeId: 'arch-approved-1', status: 'approved' },
    { ...sample[1]!, archetypeId: 'arch-approved-2', status: 'inferred-candidate' },
  ];

  let sentPrompt = '';
  const proposal = await suggestArticleArchetypeWithGemini(article, archetypes, {
    generateContent: async (request) => {
      sentPrompt = String(request.contents);
      return {
        text: [
          '```json',
          JSON.stringify({
            suggestedEditorialType: 'not-a-real-role',
            recommendedArchetypeIds: [1, 1, 2, 'arch-rejected', 99],
            rationale: '   ',
            confidence: 'NaN-drift',
            unknowns: ['  needs-review  ', ''],
          }),
          '```',
        ].join('\n'),
      };
    },
  });

  const validated = AIArticleProposalSchema.parse(proposal);
  assert.equal(validated.source, 'gemini');
  assert.equal(validated.matchStatus, 'matched');
  assert.deepEqual(validated.recommendedArchetypeIds, ['arch-approved-1', 'arch-approved-2']);
  assert.equal(validated.suggestedEditorialType, article.editorialType);
  assert.equal(validated.confidence, 0.5);
  assert.ok(validated.rationale.length > 0);
  assert.ok(validated.unknowns.includes('drifted-editorial-type'));
  // Only 2 eligible archetypes should appear in the prompt (options 1 and 2, never option 3).
  assert.match(sentPrompt, /"option":1/);
  assert.match(sentPrompt, /"option":2/);
  assert.doesNotMatch(sentPrompt, /"option":3/);
});

test('suggestArticleArchetypeWithGemini returns schema-valid no-match abstentions for malformed, non-object, empty, or all-rejected responses', async (t) => {
  const { article } = await createTestArticle(t);
  withSyntheticGeminiKey(t);
  const sample = getSampleArchetypes();

  for (const rawText of ['', '   ', 'not valid json {{{', '["array-not-object"]', 'null']) {
    const proposal = await suggestArticleArchetypeWithGemini(article, sample, {
      generateContent: async () => ({ text: rawText }),
    });
    const validated = AIArticleProposalSchema.parse(proposal);
    assert.equal(validated.matchStatus, 'no-match');
    assert.equal(validated.source, 'gemini');
    assert.deepEqual(validated.recommendedArchetypeIds, []);
    assert.equal(validated.reviewRequired, true);
  }

  let providerCalled = false;
  const allRejected = sample.map((item) => ({ ...item, status: 'rejected' as const }));
  const noEligibleProposal = await suggestArticleArchetypeWithGemini(article, allRejected, {
    generateContent: async () => {
      providerCalled = true;
      return { text: '{}' };
    },
  });
  assert.equal(providerCalled, false);
  assert.equal(noEligibleProposal.matchStatus, 'no-match');
  assert.deepEqual(noEligibleProposal.recommendedArchetypeIds, []);
});

test('suggestArticleArchetypeWithGemini honors AbortSignal and bounded timeoutMs', async (t) => {
  const { article } = await createTestArticle(t);
  withSyntheticGeminiKey(t);
  const sample = getSampleArchetypes();

  const controller = new AbortController();
  let observedAborted = false;
  const pending = suggestArticleArchetypeWithGemini(article, sample, {
    signal: controller.signal,
    timeoutMs: 5_000,
    generateContent: (_request, context) =>
      new Promise((_resolve, reject) => {
        context?.signal?.addEventListener('abort', () => {
          observedAborted = true;
          reject(new Error('aborted'));
        });
      }),
  });
  setTimeout(() => controller.abort(), 15);
  await assert.rejects(pending, AIProviderAbortedError);
  assert.equal(observedAborted, true);

  await assert.rejects(
    suggestArticleArchetypeWithGemini(article, sample, {
      timeoutMs: 25,
      generateContent: () => new Promise(() => undefined),
    }),
    AIProviderTimeoutError,
  );
});

test('POST /api/ai/consent returns 503 when offline and no test provider is injected', async (t) => {
  const { root, repository, project, article } = await createTestArticle(t);
  withoutGeminiKey(t);

  const app = await createAppServer({
    projectRepository: repository,
    dataRoot: path.join(root, 'runtime-offline'),
  });
  const base = await startTestServer(app, t);
  const headers = { Origin: base, 'Content-Type': 'application/json', 'X-FolioWeave-Local-Token': String(app.locals.localApiToken) };

  const consentRes = await fetch(`${base}/api/ai/consent`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      projectId: project.projectId,
      articleId: article.articleId,
      disclosureVersion: 'gemini-minimized-v1',
      confirmed: true,
    }),
  });
  assert.equal(consentRes.status, 503);
  assert.deepEqual(await consentRes.json(), {
    error: 'AI_PROVIDER_UNAVAILABLE',
    offlineFallbackAvailable: true,
  });

  // Offline suggestion job works without consent and produces deterministic-offline provenance.
  const jobRes = await fetch(`${base}/api/ai/suggestion-jobs`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      projectId: project.projectId,
      articleId: article.articleId,
      mode: 'offline',
    }),
  });
  assert.equal(jobRes.status, 202);
  const { job } = await jobRes.json() as { job: AISuggestionJob };
  const parsed = AISuggestionJobSchema.parse(job);
  assert.equal(parsed.state, 'completed-fallback');
  assert.equal(parsed.fallbackReason, 'offline');
  assert.equal(parsed.proposal?.source, 'deterministic-offline');
  assert.equal(parsed.proposal?.reviewRequired, true);
});

test('POST /api/ai/suggestion-jobs transitions running -> completed, supports mid-flight cancel aborting provider, and degrades timeout to completed-fallback', async (t) => {
  const { root, repository, project, article } = await createTestArticle(t);

  // 1. running -> completed
  let releaseProvider!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseProvider = resolve;
  });
  const archetypes = getSampleArchetypes();
  const completedApp = await createAppServer({
    projectRepository: repository,
    dataRoot: path.join(root, 'runtime-complete'),
    aiSuggestionProvider: async (art) => {
      await gate;
      return {
        schemaVersion: '1.0.0',
        articleId: art.articleId,
        suggestedEditorialType: 'essay',
        recommendedArchetypeIds: [archetypes[0]!.archetypeId],
        rationale: 'Yapısal eşleşme doğrulandı.',
        confidence: 0.88,
        unknowns: [],
        reviewRequired: true,
        source: 'gemini',
        matchStatus: 'matched',
      };
    },
  });
  const base1 = await startTestServer(completedApp, t);
  const token1 = String(completedApp.locals.localApiToken);
  const headers1 = { Origin: base1, 'Content-Type': 'application/json', 'X-FolioWeave-Local-Token': token1 };
  const consent1 = await fetch(`${base1}/api/ai/consent`, {
    method: 'POST',
    headers: headers1,
    body: JSON.stringify({ projectId: project.projectId, articleId: article.articleId, confirmed: true, disclosureVersion: 'gemini-minimized-v1' }),
  });
  assert.equal(consent1.status, 201);
  const { grant: grant1 } = await consent1.json() as { grant: string };

  const create1 = await fetch(`${base1}/api/ai/suggestion-jobs`, {
    method: 'POST',
    headers: headers1,
    body: JSON.stringify({ projectId: project.projectId, articleId: article.articleId, mode: 'gemini', grant: grant1 }),
  });
  assert.equal(create1.status, 202);
  const { job: runningJob } = await create1.json() as { job: AISuggestionJob };
  assert.equal(runningJob.state, 'running');
  assert.equal(runningJob.cancellable, true);

  releaseProvider();
  const doneJob = await pollUntilTerminal(base1, runningJob.jobId, project.projectId, token1);
  assert.equal(doneJob.state, 'completed');
  assert.equal(doneJob.proposal?.source, 'gemini');
  assert.equal(doneJob.proposal?.matchStatus, 'matched');

  // 2. running -> cancelled (verifying AbortSignal fires on in-flight provider)
  let providerAborted = false;
  const cancelApp = await createAppServer({
    projectRepository: repository,
    dataRoot: path.join(root, 'runtime-cancel'),
    aiSuggestionProvider: async (_art, _archs, opts) =>
      new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => {
          providerAborted = true;
          reject(new AIProviderAbortedError());
        });
      }),
  });
  const base2 = await startTestServer(cancelApp, t);
  const headers2 = { Origin: base2, 'Content-Type': 'application/json', 'X-FolioWeave-Local-Token': String(cancelApp.locals.localApiToken) };
  const consent2 = await fetch(`${base2}/api/ai/consent`, {
    method: 'POST',
    headers: headers2,
    body: JSON.stringify({ projectId: project.projectId, articleId: article.articleId, confirmed: true, disclosureVersion: 'gemini-minimized-v1' }),
  });
  const { grant: grant2 } = await consent2.json() as { grant: string };
  const create2 = await fetch(`${base2}/api/ai/suggestion-jobs`, {
    method: 'POST',
    headers: headers2,
    body: JSON.stringify({ projectId: project.projectId, articleId: article.articleId, mode: 'gemini', grant: grant2 }),
  });
  const { job: inflightJob } = await create2.json() as { job: AISuggestionJob };
  assert.equal(inflightJob.state, 'running');

  const cancelRes = await fetch(`${base2}/api/ai/suggestion-jobs/${encodeURIComponent(inflightJob.jobId)}/cancel`, {
    method: 'POST',
    headers: headers2,
    body: JSON.stringify({ projectId: project.projectId }),
  });
  assert.equal(cancelRes.status, 200);
  const cancelBody = await cancelRes.json() as { job: AISuggestionJob; cancelled: boolean };
  assert.equal(cancelBody.cancelled, true);
  assert.equal(cancelBody.job.state, 'cancelled');
  assert.equal(cancelBody.job.cancellable, false);
  assert.equal(providerAborted, true);

  // 3. running -> timeout -> completed-fallback (deterministic-offline)
  const timeoutApp = await createAppServer({
    projectRepository: repository,
    dataRoot: path.join(root, 'runtime-timeout'),
    aiSuggestionTimeoutMs: 30,
    aiSuggestionProvider: async () => new Promise(() => undefined),
  });
  const base3 = await startTestServer(timeoutApp, t);
  const token3 = String(timeoutApp.locals.localApiToken);
  const headers3 = { Origin: base3, 'Content-Type': 'application/json', 'X-FolioWeave-Local-Token': token3 };
  const consent3 = await fetch(`${base3}/api/ai/consent`, {
    method: 'POST',
    headers: headers3,
    body: JSON.stringify({ projectId: project.projectId, articleId: article.articleId, confirmed: true, disclosureVersion: 'gemini-minimized-v1' }),
  });
  const { grant: grant3 } = await consent3.json() as { grant: string };
  const create3 = await fetch(`${base3}/api/ai/suggestion-jobs`, {
    method: 'POST',
    headers: headers3,
    body: JSON.stringify({ projectId: project.projectId, articleId: article.articleId, mode: 'gemini', grant: grant3, allowFallback: true }),
  });
  const { job: timeoutInitialJob } = await create3.json() as { job: AISuggestionJob };
  const fallbackJob = await pollUntilTerminal(base3, timeoutInitialJob.jobId, project.projectId, token3);
  assert.equal(fallbackJob.state, 'completed-fallback');
  assert.equal(fallbackJob.fallbackReason, 'timeout');
  assert.equal(fallbackJob.proposal?.source, 'deterministic-offline');

  // 4. provider failure never leaks secrets or raw exception messages in job status
  const errorApp = await createAppServer({
    projectRepository: repository,
    dataRoot: path.join(root, 'runtime-error'),
    aiSuggestionProvider: async () => {
      throw new Error('SECRET_KEY_12345 private manuscript prose');
    },
  });
  const base4 = await startTestServer(errorApp, t);
  const token4 = String(errorApp.locals.localApiToken);
  const headers4 = { Origin: base4, 'Content-Type': 'application/json', 'X-FolioWeave-Local-Token': token4 };
  const consent4 = await fetch(`${base4}/api/ai/consent`, {
    method: 'POST',
    headers: headers4,
    body: JSON.stringify({ projectId: project.projectId, articleId: article.articleId, confirmed: true, disclosureVersion: 'gemini-minimized-v1' }),
  });
  const { grant: grant4 } = await consent4.json() as { grant: string };
  const create4 = await fetch(`${base4}/api/ai/suggestion-jobs`, {
    method: 'POST',
    headers: headers4,
    body: JSON.stringify({ projectId: project.projectId, articleId: article.articleId, mode: 'gemini', grant: grant4 }),
  });
  const { job: failingInitialJob } = await create4.json() as { job: AISuggestionJob };
  const failedJob = await pollUntilTerminal(base4, failingInitialJob.jobId, project.projectId, token4);
  assert.equal(failedJob.state, 'failed');
  assert.equal(failedJob.errorCode, 'AI_PROVIDER_REQUEST_FAILED');
  assert.doesNotMatch(JSON.stringify(failedJob), /SECRET_KEY_12345|private manuscript prose/);
});

test('AISuggestionJobManager enforces per-project capacity caps and TTL eviction', async (t) => {
  const { project, article } = await createTestArticle(t);
  let now = 1_000;
  const manager = new AISuggestionJobManager({
    now: () => now,
    ttlMs: 5_000,
    maxJobsPerProject: 3,
  });
  const archetypes = getSampleArchetypes();

  const j1 = manager.startJob({ projectId: project.projectId, article, archetypes, mode: 'offline' });
  now += 10;
  const j2 = manager.startJob({ projectId: project.projectId, article, archetypes, mode: 'offline' });
  now += 10;
  const j3 = manager.startJob({ projectId: project.projectId, article, archetypes, mode: 'offline' });
  now += 10;
  const j4 = manager.startJob({ projectId: project.projectId, article, archetypes, mode: 'offline' });

  assert.equal(manager.activeJobCount, 3);
  assert.equal(manager.getJob(j1.jobId), undefined, 'oldest terminal job should be evicted at cap');
  assert.ok(manager.getJob(j2.jobId));
  assert.ok(manager.getJob(j3.jobId));
  assert.ok(manager.getJob(j4.jobId));

  now += 6_000;
  assert.equal(manager.activeJobCount, 0, 'expired terminal jobs should be evicted after TTL');
  assert.equal(manager.getJob(j4.jobId), undefined);

  const globalManager = new AISuggestionJobManager({
    now: () => now,
    ttlMs: 60_000,
    maxJobsPerProject: 2,
    maxTotalJobs: 3,
  });
  const g1 = globalManager.startJob({ projectId: 'proj-a', article, archetypes, mode: 'offline' });
  now += 10;
  const g2 = globalManager.startJob({ projectId: 'proj-a', article, archetypes, mode: 'offline' });
  now += 10;
  const g3 = globalManager.startJob({ projectId: 'proj-b', article, archetypes, mode: 'offline' });
  now += 10;
  const g4 = globalManager.startJob({ projectId: 'proj-b', article, archetypes, mode: 'offline' });

  assert.equal(globalManager.activeJobCount, 3, 'global maxTotalJobs cap should evict oldest terminal job across projects');
  assert.equal(globalManager.getJob(g1.jobId), undefined);
  assert.ok(globalManager.getJob(g2.jobId));
  assert.ok(globalManager.getJob(g3.jobId));
  assert.ok(globalManager.getJob(g4.jobId));
});
