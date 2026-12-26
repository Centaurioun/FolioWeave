import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { Express } from 'express';
import test from 'node:test';
import {
  ArticleSummarySchema,
  IdmlInspectionReportSchema,
  IdmlInspectionReportSummarySchema,
  StructuredArticleSchema,
  WorkspaceSummarySchema,
} from '../packages/contracts/src/index.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { deriveArchetypesFromIdml, estimateHeuristicPageRange, recommendArchetypes } from '../packages/issue-planner/src/index.ts';
import { summarizeStructuredArticle } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { createFolioWeaveMcpServer } from '../src/server/mcp/server.ts';
import { createAppServer } from '../server.ts';

async function listen(app: Express) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

test('GET /api/projects/:projectId/summary omits heavy arrays, emits archetypes once, and supports gzip', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'fw-summary-http-'));
  const repository = await createLeasedTestProjectRepository(tempRoot);
  await repository.ensureInitialized();
  const projectA = repository.createProject({ name: 'Project A', publicationTitle: 'Pub A' });
  const projectB = repository.createProject({ name: 'Project B', publicationTitle: 'Pub B' });

  const idmlA = await repository.ingestBuffer(
    projectA.projectId,
    'issue-a.idml',
    await buildSyntheticIdmlBuffer('two-stories-with-orphan'),
    true
  );
  const docxA = await repository.ingestBuffer(
    projectA.projectId,
    'article-a.docx',
    await buildSyntheticDocxBuffer('complex-article'),
    true
  );
  const idmlB = await repository.ingestBuffer(
    projectB.projectId,
    'issue-b.idml',
    await buildSyntheticIdmlBuffer('threaded-story'),
    true
  );
  const docxB = await repository.ingestBuffer(
    projectB.projectId,
    'article-b.docx',
    await buildSyntheticDocxBuffer('simple-article'),
    true
  );

  const app = await createAppServer({
    projectRepository: repository,
    dataRoot: tempRoot,
    approvalHmacKey: 'test-only-synthetic-hmac-key-32-bytes',
  });
  const { server, baseUrl } = await listen(app);
  const authHeaders = { 'X-FolioWeave-Local-Token': String(app.locals.localApiToken) };

  try {
    // 1. Summary endpoint (uncompressed)
    const summaryRes = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(projectA.projectId)}/summary`, {
      headers: { 'Accept-Encoding': 'identity', ...authHeaders },
    });
    assert.equal(summaryRes.status, 200);
    assert.equal(summaryRes.headers.get('vary'), 'Accept-Encoding');
    const summaryBody = await summaryRes.json();
    const parsedSummary = WorkspaceSummarySchema.parse(summaryBody);

    assert.equal(parsedSummary.project.projectId, projectA.projectId);
    assert.equal('archetypes' in (summaryBody as Record<string, unknown>), false, 'top-level duplicate archetypes must be omitted');
    assert.ok(parsedSummary.designProfile.archetypes.length > 0, 'archetypes remain under designProfile.archetypes');

    // Heavy arrays omitted in summary
    assert.equal(parsedSummary.articles.length, 1);
    const articleSummary = parsedSummary.articles[0]!;
    ArticleSummarySchema.parse(articleSummary);
    assert.equal('segments' in (articleSummary as Record<string, unknown>), false);
    assert.equal(articleSummary.segmentCount, docxA.article!.segments.length);
    assert.ok(articleSummary.segmentRoles.length > 0);
    assert.equal(articleSummary.sourceSha256, docxA.article!.sourceSha256);

    const reportSummary = parsedSummary.idmlReports[idmlA.file.fileId]!;
    IdmlInspectionReportSummarySchema.parse(reportSummary);
    for (const omittedField of ['zipManifest', 'spreads', 'stories', 'textFrames', 'imageFrames']) {
      assert.equal(omittedField in (reportSummary as Record<string, unknown>), false, `${omittedField} must be omitted from summary`);
    }
    assert.equal(reportSummary.sha256, idmlA.file.sha256);
    assert.equal(reportSummary.counts.storiesActive, idmlA.idmlReport!.counts.storiesActive);

    // Summary endpoint with gzip (raw HTTP check via node:http so fetch doesn't hide Content-Encoding)
    const gzipWire = await new Promise<{ status: number; encoding: string | undefined; body: Buffer }>((resolve, reject) => {
      const req = import('node:http').then((http) => {
        const clientReq = http.get(
          `${baseUrl}/api/projects/${encodeURIComponent(projectA.projectId)}/summary`,
          { headers: { 'Accept-Encoding': 'gzip', ...authHeaders } },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
            res.on('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                encoding: res.headers['content-encoding'],
                body: Buffer.concat(chunks),
              })
            );
          }
        );
        clientReq.on('error', reject);
      });
      void req;
    });
    assert.equal(gzipWire.status, 200);
    assert.equal(gzipWire.encoding, 'gzip');
    const decompressedSummary = WorkspaceSummarySchema.parse(
      JSON.parse(zlib.gunzipSync(gzipWire.body).toString('utf8'))
    );
    assert.equal(decompressedSummary.project.projectId, projectA.projectId);

    // 2. On-demand full article endpoint + cross-project 404 guard
    const articleRes = await fetch(
      `${baseUrl}/api/projects/${encodeURIComponent(projectA.projectId)}/articles/${encodeURIComponent(docxA.article!.articleId)}`,
      { headers: authHeaders }
    );
    assert.equal(articleRes.status, 200);
    const fullArticle = StructuredArticleSchema.parse(await articleRes.json());
    assert.equal(fullArticle.articleId, docxA.article!.articleId);
    assert.equal(fullArticle.segments.length, docxA.article!.segments.length);

    const crossProjectArticleRes = await fetch(
      `${baseUrl}/api/projects/${encodeURIComponent(projectA.projectId)}/articles/${encodeURIComponent(docxB.article!.articleId)}`,
      { headers: authHeaders }
    );
    assert.equal(crossProjectArticleRes.status, 404);

    // 3. On-demand full IDML report endpoint + cross-project 404 guard
    const reportRes = await fetch(
      `${baseUrl}/api/projects/${encodeURIComponent(projectA.projectId)}/idml-reports/${encodeURIComponent(idmlA.file.fileId)}`,
      { headers: authHeaders }
    );
    assert.equal(reportRes.status, 200);
    const fullReport = IdmlInspectionReportSchema.parse(await reportRes.json());
    assert.equal(fullReport.fileId, idmlA.file.fileId);
    assert.ok(fullReport.spreads.length > 0);
    assert.ok(fullReport.stories.length > 0);

    const crossProjectReportRes = await fetch(
      `${baseUrl}/api/projects/${encodeURIComponent(projectA.projectId)}/idml-reports/${encodeURIComponent(idmlB.file.fileId)}`,
      { headers: authHeaders }
    );
    assert.equal(crossProjectReportRes.status, 404);

    // Non-IDML fileId returns 404
    const docxAsIdmlRes = await fetch(
      `${baseUrl}/api/projects/${encodeURIComponent(projectA.projectId)}/idml-reports/${encodeURIComponent(docxA.file.fileId)}`,
      { headers: authHeaders }
    );
    assert.equal(docxAsIdmlRes.status, 404);

    // Unknown project returns 404 on summary
    const missingProjectRes = await fetch(`${baseUrl}/api/projects/does-not-exist/summary`, {
      headers: authHeaders,
    });
    assert.equal(missingProjectRes.status, 404);

    // 4. Backward compatibility: GET /api/projects/:projectId still returns full snapshot
    const legacyRes = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(projectA.projectId)}`, {
      headers: authHeaders,
    });
    assert.equal(legacyRes.status, 200);
    const legacySnap = (await legacyRes.json()) as Record<string, unknown>;
    assert.ok(Array.isArray(legacySnap.archetypes));
    assert.ok(Array.isArray((legacySnap.articles as Array<{ segments: unknown[] }>)[0]?.segments));
    assert.ok(
      Array.isArray(
        (legacySnap.idmlReports as Record<string, { spreads: unknown[] }>)[idmlA.file.fileId]?.spreads
      )
    );

    // 5. Narrow lookups: GET /api/render-jobs & POST /api/ai/consent
    const jobsOk = await fetch(`${baseUrl}/api/render-jobs?projectId=${encodeURIComponent(projectA.projectId)}`, {
      headers: authHeaders,
    });
    assert.equal(jobsOk.status, 200);
    const jobsMissing = await fetch(`${baseUrl}/api/render-jobs?projectId=missing-project`, {
      headers: authHeaders,
    });
    assert.equal(jobsMissing.status, 404);

    const consentOk = await fetch(`${baseUrl}/api/ai/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        projectId: projectA.projectId,
        articleId: docxA.article!.articleId,
        disclosureVersion: 'gemini-minimized-v1',
        confirmed: true,
      }),
    });
    assert.equal(consentOk.status, 201);

    const consentCrossProject = await fetch(`${baseUrl}/api/ai/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        projectId: projectA.projectId,
        articleId: docxB.article!.articleId,
        disclosureVersion: 'gemini-minimized-v1',
        confirmed: true,
      }),
    });
    assert.equal(consentCrossProject.status, 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await releaseLeasedTestProjectRepository(repository);
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('deriveArchetypesFromIdml linear grouping, repository memoization, summary planner helpers, and MCP overview', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'fw-summary-memo-'));
  const repository = await createLeasedTestProjectRepository(tempRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Memo Proj', publicationTitle: 'Memo Pub' });

  try {
    const idmlBuf = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
    const ingestedIdml = await repository.ingestBuffer(project.projectId, 'memo.idml', idmlBuf, true);
    const ingestedDocx = await repository.ingestBuffer(
      project.projectId,
      'memo.docx',
      await buildSyntheticDocxBuffer('simple-article'),
      true
    );

    const directReport = await inspectIdmlBuffer(idmlBuf, {
      fileId: ingestedIdml.file.fileId,
      fileName: ingestedIdml.file.sanitizedName,
      isSampleData: true,
    });
    const derived = deriveArchetypesFromIdml(directReport);
    assert.ok(derived.length > 0);
    assert.ok(derived.every((a) => a.sourceEvidence[0]?.sourceFileHash === directReport.sha256));

    // Repeated summary calls reuse memoized archetype objects
    const sum1 = repository.getWorkspaceSummary(project.projectId)!;
    const sum2 = repository.getWorkspaceSummary(project.projectId)!;
    assert.deepEqual(sum1.designProfile.archetypes, sum2.designProfile.archetypes);
    assert.equal(
      sum1.designProfile.archetypes[0],
      sum2.designProfile.archetypes[0],
      'derived archetype object should be reused from (fileId, sha256) cache'
    );

    // ArticleSummary produces identical recommendations and heuristic page ranges as full StructuredArticle
    const fullArticle = ingestedDocx.article!;
    const articleSummary = summarizeStructuredArticle(fullArticle);
    assert.deepEqual(
      recommendArchetypes(articleSummary, sum1.designProfile.archetypes),
      recommendArchetypes(fullArticle, sum1.designProfile.archetypes)
    );
    assert.deepEqual(
      estimateHeuristicPageRange(articleSummary, sum1.designProfile.archetypes[0]),
      estimateHeuristicPageRange(fullArticle, sum1.designProfile.archetypes[0])
    );

    // MCP overview projection works without full snapshot
    const overview = repository.getProjectOverview(project.projectId);
    assert.ok(overview);
    assert.equal(overview.counts.idmlReports, 1);
    assert.equal(overview.counts.articles, 1);
    assert.equal(overview.counts.compositions, 0);
    assert.ok(createFolioWeaveMcpServer(repository));
  } finally {
    await releaseLeasedTestProjectRepository(repository);
    await rm(tempRoot, { recursive: true, force: true });
  }
});
