import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  IdmlInspectionReport,
  LayoutArchetype,
  SCHEMA_VERSION,
} from '../packages/contracts/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { deriveArchetypesFromIdml } from '../packages/issue-planner/src/index.ts';
import {
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';
import { createAppServer } from '../server.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { createFolioWeaveMcpServer } from '../src/server/mcp/server.ts';

function baselineDeriveArchetypesFromIdml(report: IdmlInspectionReport): LayoutArchetype[] {
  if (report.status !== 'parsed' && report.status !== 'partially-parsed') return [];
  const normalizeSlot = (value: string) => value.toLocaleLowerCase('tr-TR').replace(/[\s_-]+/g, '');
  return report.spreads
    .filter((spread) => spread.spreadType === 'document-spread')
    .map((spread, pageIndex) => {
      const textFrames = report.textFrames.filter((frame) => frame.spreadId === spread.spreadId && frame.isVisible);
      const imageFrames = report.imageFrames.filter((frame) => frame.spreadId === spread.spreadId && frame.isVisible);
      const storyIds = new Set(textFrames.map((frame) => frame.parentStoryId).filter((id): id is string => Boolean(id)));
      const stories = report.stories.filter((story) => storyIds.has(story.storyId) && story.isActive);
      const expectedSlots = new Set<string>();
      for (const story of stories) {
        for (const styleName of story.appliedParagraphStyles) {
          const normalized = normalizeSlot(styleName);
          if (/headline|title|başlık/.test(normalized)) expectedSlots.add('headline');
          else if (/subtitle|dek|spot|altbaşlık/.test(normalized)) expectedSlots.add('subtitle');
          else if (/byline|author|yazar/.test(normalized)) expectedSlots.add('byline');
          else if (/quote|alıntı/.test(normalized)) expectedSlots.add('pullQuote');
          else if (/caption|altyazı/.test(normalized)) expectedSlots.add('caption');
          else if (/heading|ara başlık/.test(normalized)) expectedSlots.add('heading');
        }
      }
      if (textFrames.length > 0 && expectedSlots.size === 0) expectedSlots.add('body');
      if (imageFrames.length > 0) expectedSlots.add('image');
      if (expectedSlots.size === 0) expectedSlots.add('body');
      const columns = textFrames.map((frame) => frame.columnCount).filter((count): count is number => Number.isInteger(count) && count !== undefined && count > 0);
      const recommendedColumns = columns.length ? Math.max(1, Math.min(6, Math.round(columns.reduce((sum, count) => sum + count, 0) / columns.length))) : undefined;
      const archetypeId = `idml-${report.sha256.slice(0, 10)}-${spread.spreadId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
      return {
        schemaVersion: SCHEMA_VERSION,
        archetypeId,
        label: `${report.fileName} · ${spread.spreadId} (${textFrames.length} metin ç.)`,
        description: `${textFrames.length} görünür metin ve ${imageFrames.length} görünür görsel çerçevesi; IDML yapısından türetilmiş aday.`,
        sourceEvidence: [{ issueId: report.fileId, pageIndex, sourceFileHash: report.sha256, spreadId: spread.spreadId, note: report.fileName }],
        contentRole: 'other' as const,
        expectedSlots: [...expectedSlots].sort(),
        hardConstraints: [],
        softConstraints: ['IDML frame/story yapısından türetilmiş; gerçek tipografik uyum ve sayfa taşması ölçülmemiştir.'],
        ...(recommendedColumns ? { recommendedColumns } : {}),
        adjustableGeometry: true,
        confidence: null,
        status: report.isSampleData ? 'sample-only' as const : 'inferred-candidate' as const,
      };
    });
}

function rawHttpRequest(
  baseUrl: string,
  reqPath: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const req = http.request(
      url,
      {
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

test('deriveArchetypesFromIdml matches naive quadratic baseline with Turkish tr-TR styles and visibility filters', async () => {
  const baseReport = await inspectIdmlBuffer(await buildSyntheticIdmlBuffer('two-stories-with-orphan'), {
    fileId: 'file-a1b2c3d4',
    fileName: 'sayi50_turkce.idml',
    isSampleData: false,
  });
  const docSpread = baseReport.spreads.find((s) => s.spreadType === 'document-spread')!;
  const templateFrame = baseReport.textFrames[0]!;
  const templateStory = baseReport.stories.find((s) => s.isActive)!;

  const report: IdmlInspectionReport = {
    ...baseReport,
    spreads: [
      ...baseReport.spreads.filter((s) => s.spreadType === 'master-spread'),
      { ...docSpread, spreadId: 'sp_01' },
      { ...docSpread, spreadId: 'sp_02' },
      { ...docSpread, spreadId: 'sp_03' },
    ],
    textFrames: [
      { ...templateFrame, frameId: 'tf1', spreadId: 'sp_01', parentStoryId: 'st1', isVisible: true, columnCount: 2 },
      { ...templateFrame, frameId: 'tf2', spreadId: 'sp_01', parentStoryId: 'st2', isVisible: true, columnCount: 4 },
      { ...templateFrame, frameId: 'tf_hidden', spreadId: 'sp_01', parentStoryId: 'st_hidden', isVisible: false, columnCount: 6 },
      { ...templateFrame, frameId: 'tf3', spreadId: 'sp_02', parentStoryId: 'st3', isVisible: true, columnCount: 3 },
      { ...templateFrame, frameId: 'tf_orphan_ref', spreadId: 'sp_03', parentStoryId: 'uc29', isVisible: true, columnCount: 1 },
    ],
    imageFrames: [
      {
        frameId: 'img1',
        spreadId: 'sp_01',
        spreadType: 'document-spread',
        isVisible: true,
        nestingDepth: 0,
        resolutionConfidence: 'exact',
        linkedResourceUri: null,
        bounds: null,
      },
      {
        frameId: 'img_hidden',
        spreadId: 'sp_02',
        spreadType: 'document-spread',
        isVisible: false,
        nestingDepth: 0,
        resolutionConfidence: 'exact',
        linkedResourceUri: null,
        bounds: null,
      },
    ],
    stories: [
      {
        ...templateStory,
        storyId: 'st1',
        isActive: true,
        appliedParagraphStyles: ['BAŞLIK_ANA', 'Spot_Metin', 'YAZAR_IMZA'],
      },
      {
        ...templateStory,
        storyId: 'st2',
        isActive: true,
        appliedParagraphStyles: ['ALINTI_KUTUSU', 'ALTYAZI_GORSEL', 'Heading_Bolum'],
      },
      {
        ...templateStory,
        storyId: 'st_hidden',
        isActive: true,
        appliedParagraphStyles: ['Quote_Hidden'],
      },
      {
        ...templateStory,
        storyId: 'st3',
        isActive: true,
        appliedParagraphStyles: ['Gövde_Metin'],
      },
      {
        ...templateStory,
        storyId: 'uc29',
        isActive: false,
        storyContext: 'orphan',
        appliedParagraphStyles: ['Headline_Orphan'],
      },
    ],
  };

  const actual = deriveArchetypesFromIdml(report);
  const expected = baselineDeriveArchetypesFromIdml(report);
  assert.deepEqual(actual, expected);
  assert.equal(actual.length, 3);
  assert.deepEqual(actual[0]!.expectedSlots, ['byline', 'caption', 'heading', 'headline', 'image', 'pullQuote', 'subtitle']);
  assert.equal(actual[0]!.recommendedColumns, 3);
  assert.deepEqual(actual[1]!.expectedSlots, ['body']);
  assert.deepEqual(actual[2]!.expectedSlots, ['body']);
});

test('ProjectRepository memoizes derived archetypes and invalidates on sha256 change or persistence rollback', async () => {
  const dataRoot = mkdtempSync(path.join(os.tmpdir(), 'folioweave-cache-test-'));
  let injectFault = false;
  try {
    const repo = await createLeasedTestProjectRepository(dataRoot, { fault: (stage) => {
      if (injectFault && stage === 'manifest-write') {
        throw new Error('SIMULATED_MANIFEST_WRITE_FAULT');
      }
    } });
    await repo.ensureInitialized();
    const project = repo.createProject({ name: 'Cache Test', publicationTitle: 'Cache Pub' });
    const idmlBuf = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
    // Pass isSampleData=true so ingestBuffer skips persisted Design DNA auto-extraction
    // and exercises the fallback derivedArchetypeCache memoization path.
    const ingested = await repo.ingestBuffer(project.projectId, 'issue.idml', idmlBuf, true);
    const fileId = ingested.file.fileId;

    const snap1 = repo.getWorkspaceSnapshot(project.projectId)!;
    const snap2 = repo.getWorkspaceSnapshot(project.projectId)!;
    assert.ok(snap1.archetypes.length > 0);
    // Cached archetype instances are reused on repeat calls when sha256 is unchanged
    assert.strictEqual(snap1.archetypes[0], snap2.archetypes[0]);

    const archetypesHelper = repo.getProjectArchetypes(project.projectId);
    assert.strictEqual(archetypesHelper[0], snap1.archetypes[0]);

    // Simulate sha256 change on the stored report -> cache must invalidate and recompute
    const existingReport = repo.getIdmlReport(fileId)!;
    const mutatedReport: IdmlInspectionReport = {
      ...existingReport,
      sha256: 'f'.repeat(64),
    };
    (repo as unknown as { idmlReports: Map<string, IdmlInspectionReport> }).idmlReports.set(fileId, mutatedReport);

    const snap3 = repo.getWorkspaceSnapshot(project.projectId)!;
    assert.notStrictEqual(snap3.archetypes[0], snap1.archetypes[0]);
    assert.ok(snap3.archetypes[0]!.archetypeId.startsWith('idml-ffffffffff-'));

    // Persistence rollback clears the archetype cache and restores the committed report
    injectFault = true;
    assert.throws(() => {
      repo.createProject({ name: 'Will Roll Back', publicationTitle: 'Rollback Pub' });
    }, /SIMULATED_MANIFEST_WRITE_FAULT/);
    injectFault = false;

    const snapAfterRollback = repo.getWorkspaceSnapshot(project.projectId)!;
    assert.ok(snapAfterRollback.archetypes[0]!.archetypeId.startsWith(`idml-${existingReport.sha256.slice(0, 10)}-`));
    assert.notStrictEqual(snapAfterRollback.archetypes[0], snap3.archetypes[0]);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('GET /api/projects/:projectId gzip-compresses when requested and falls back to plain JSON otherwise', async () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'folioweave-gzip-test-'));
  const repository = await createLeasedTestProjectRepository(tempRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Gzip Test', publicationTitle: 'Gzip Pub' });
  await repository.ingestBuffer(project.projectId, 'issue.idml', await buildSyntheticIdmlBuffer('two-stories-with-orphan'), false);
  await repository.ingestBuffer(project.projectId, 'article.docx', await buildSyntheticDocxBuffer('complex-article'), false);

  const app = await createAppServer({ dataRoot: tempRoot, projectRepository: repository });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const localApiToken = String(app.locals.localApiToken);

  try {
    const gzipRes = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}`, {
      headers: { 'Accept-Encoding': 'gzip, deflate', 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(gzipRes.statusCode, 200);
    assert.equal(gzipRes.headers['content-encoding'], 'gzip');
    assert.match(String(gzipRes.headers['content-type']), /^application\/json; charset=utf-8$/i);
    assert.equal(gzipRes.headers['vary'], 'Accept-Encoding');

    const plainRes = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}`, {
      headers: { 'Accept-Encoding': 'identity', 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(plainRes.statusCode, 200);
    assert.equal(plainRes.headers['content-encoding'], undefined);
    assert.equal(plainRes.headers['vary'], 'Accept-Encoding');

    const refusedGzipRes = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}`, {
      headers: { 'Accept-Encoding': 'gzip;q=0', 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(refusedGzipRes.statusCode, 200);
    assert.equal(refusedGzipRes.headers['content-encoding'], undefined);

    const gunzippedJson = JSON.parse(gunzipSync(gzipRes.body).toString('utf8'));
    const plainJson = JSON.parse(plainRes.body.toString('utf8'));
    assert.deepEqual(gunzippedJson, plainJson);
    assert.ok(gzipRes.body.byteLength < plainRes.body.byteLength);

    const missingRes = await rawHttpRequest(baseUrl, '/api/projects/does-not-exist', {
      headers: { 'Accept-Encoding': 'gzip', 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(missingRes.statusCode, 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('narrow server routes and MCP get_project_overview succeed without calling getWorkspaceSnapshot', async () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'folioweave-narrow-routes-'));
  const repository = await createLeasedTestProjectRepository(tempRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Narrow Routes', publicationTitle: 'Narrow Pub' });
  const idmlIngest = await repository.ingestBuffer(
    project.projectId,
    'issue.idml',
    await buildSyntheticIdmlBuffer('two-stories-with-orphan'),
    false,
  );
  const docxIngest = await repository.ingestBuffer(
    project.projectId,
    'article.docx',
    await buildSyntheticDocxBuffer('simple-article'),
    false,
  );
  const initialPlan = repository.getProjectOverview(project.projectId)!.issuePlans[0]!;
  const updatedPlan = {
    ...initialPlan,
    version: initialPlan.version + 1,
    articles: [
      {
        articleId: docxIngest.article!.articleId,
        position: 1,
        sectionLabel: 'Dosya',
        archetypeCandidates: [repository.getProjectArchetypes(project.projectId)[0]!.archetypeId],
        estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const, rationale: 'test' },
        targetIssueFileId: idmlIngest.file.fileId,
        targetStoryId: 'u320',
        bindingStatus: 'inferred' as const,
        locked: false,
        reviewRequired: true,
      },
    ],
  };
  repository.saveIssuePlan(updatedPlan);

  const app = await createAppServer({
    dataRoot: tempRoot,
    projectRepository: repository,
    aiSuggestionProvider: async (article, archetypes) => ({
      schemaVersion: SCHEMA_VERSION,
      articleId: article.articleId,
      suggestedEditorialType: article.editorialType,
      recommendedArchetypeIds: archetypes.slice(0, 1).map((a) => a.archetypeId),
      rationale: 'Synthetic stub recommendation',
      confidence: 0.5,
      unknowns: [],
      reviewRequired: true,
    }),
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const authHeaders = { 'X-FolioWeave-Local-Token': String(app.locals.localApiToken) };
  const jsonHeaders = { 'Content-Type': 'application/json', ...authHeaders };

  // Forbid getWorkspaceSnapshot for all narrow routes and MCP overview below
  repository.getWorkspaceSnapshot = () => {
    throw new Error('FORBIDDEN_GET_WORKSPACE_SNAPSHOT_CALL');
  };

  try {
    // 1. GET /api/render-jobs
    const jobsRes = await fetch(`${baseUrl}/api/render-jobs?projectId=${project.projectId}`, {
      headers: authHeaders,
    });
    assert.equal(jobsRes.status, 200);
    assert.deepEqual((await jobsRes.json()).jobs, []);

    const jobsMissing = await fetch(`${baseUrl}/api/render-jobs?projectId=missing-proj`, {
      headers: authHeaders,
    });
    assert.equal(jobsMissing.status, 404);
    assert.equal((await jobsMissing.json()).error, 'PROJECT_NOT_FOUND');

    // 2. POST /api/render-jobs
    const createJobRes = await fetch(`${baseUrl}/api/render-jobs`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        projectId: project.projectId,
        issuePlanId: updatedPlan.planId,
        sourceFileId: idmlIngest.file.fileId,
        idempotencyKey: 'narrow-job-key-1',
      }),
    });
    assert.equal(createJobRes.status, 201);

    const badJobRes = await fetch(`${baseUrl}/api/render-jobs`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        projectId: project.projectId,
        issuePlanId: 'nonexistent-plan',
        sourceFileId: idmlIngest.file.fileId,
        idempotencyKey: 'narrow-job-key-2',
      }),
    });
    assert.equal(badJobRes.status, 404);
    assert.equal((await badJobRes.json()).error, 'PROJECT_PLAN_OR_SOURCE_NOT_FOUND');

    // 3. POST /api/ai/consent & POST /api/ai/suggest-article
    const consentRes = await fetch(`${baseUrl}/api/ai/consent`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        projectId: project.projectId,
        articleId: docxIngest.article!.articleId,
        disclosureVersion: 'gemini-minimized-v1',
        confirmed: true,
      }),
    });
    assert.equal(consentRes.status, 201);
    const { grant } = await consentRes.json();
    assert.equal(typeof grant, 'string');

    const suggestRes = await fetch(`${baseUrl}/api/ai/suggest-article`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        projectId: project.projectId,
        articleId: docxIngest.article!.articleId,
        grant,
      }),
    });
    assert.equal(suggestRes.status, 200);
    const suggestBody = await suggestRes.json();
    assert.equal(suggestBody.proposal.articleId, docxIngest.article!.articleId);

    const missingArticleRes = await fetch(`${baseUrl}/api/ai/consent`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        projectId: project.projectId,
        articleId: 'missing-article',
        disclosureVersion: 'gemini-minimized-v1',
        confirmed: true,
      }),
    });
    assert.equal(missingArticleRes.status, 404);
    assert.equal((await missingArticleRes.json()).error, 'AI_ARTICLE_NOT_FOUND');

    // 4. POST /api/operations/validate
    const validateRes = await fetch(`${baseUrl}/api/operations/validate`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        fileId: idmlIngest.file.fileId,
        operation: {
          schemaVersion: SCHEMA_VERSION,
          operationId: 'op-narrow-validate',
          documentFingerprint: idmlIngest.idmlReport!.documentFingerprint,
          operation: 'inspect_story_frames',
          target: { storyId: 'u320' },
          preconditions: [],
          preserve: [],
          requiresApproval: false,
        },
      }),
    });
    assert.equal(validateRes.status, 200);
    assert.equal((await validateRes.json()).valid, true);

    // 5. POST /api/issue-plans/:id/production-output
    const prodRes = await fetch(`${baseUrl}/api/issue-plans/${updatedPlan.planId}/production-output`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        projectId: project.projectId,
        layoutFileId: idmlIngest.file.fileId,
        idempotencyKey: 'narrow-prod-key-1',
      }),
    });
    assert.equal(prodRes.status, 201);

    // 6. MCP get_project_overview
    const mcpServer = createFolioWeaveMcpServer(repository);
    const mcpClient = new Client({ name: 'narrow-test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);
    const overview = await mcpClient.callTool({
      name: 'get_project_overview',
      arguments: { projectId: project.projectId },
    });
    assert.equal(overview.isError, undefined);
    const overviewJson = JSON.parse((overview.content as Array<{ text: string }>)[0]!.text);
    assert.equal(overviewJson.project.projectId, project.projectId);
    assert.equal(overviewJson.counts.idmlReports, 1);
    assert.equal(overviewJson.counts.articles, 1);

    // 7. GET /api/projects/:projectId/design-dna
    const dnaRes = await fetch(`${baseUrl}/api/projects/${project.projectId}/design-dna`, {
      headers: authHeaders,
    });
    assert.equal(dnaRes.status, 200);
    const dnaBody = await dnaRes.json();
    assert.equal(dnaBody.designProfile.profileId, `profile-${project.projectId}`);

    // 8. GET /api/projects/:projectId/articles/:articleId/compiled-manuscript
    const compiledRes = await fetch(
      `${baseUrl}/api/projects/${project.projectId}/articles/${docxIngest.article!.articleId}/compiled-manuscript`,
      { headers: authHeaders },
    );
    assert.equal(compiledRes.status, 200);
    const compiledBody = await compiledRes.json();
    assert.equal(compiledBody.contract.articleId, docxIngest.article!.articleId);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('ProjectRepository secondary indexes and projectRevision stay consistent across mutations, rollback faults, and reloads', async () => {
  const dataRoot = mkdtempSync(path.join(os.tmpdir(), 'folioweave-index-test-'));
  let injectFault = false;
  try {
    const repo = await createLeasedTestProjectRepository(dataRoot, {
      fault: (stage) => {
        if (injectFault && stage === 'manifest-write') {
          throw new Error('SIMULATED_INDEX_ROLLBACK_FAULT');
        }
      },
    });
    await repo.ensureInitialized();

    const projA = repo.createProject({ name: 'Index Proj A', publicationTitle: 'Pub A' });
    const projB = repo.createProject({ name: 'Index Proj B', publicationTitle: 'Pub B' });
    const revA1 = repo.getProjectRevision(projA.projectId);
    const revB1 = repo.getProjectRevision(projB.projectId);
    assert.equal(revA1, 1);
    assert.equal(revB1, 1);
    assert.equal(repo.getProjectRevision('missing-project'), null);

    // Ingest IDML and DOCX into Project A, and a separate DOCX into Project B
    const idmlA = await repo.ingestBuffer(
      projA.projectId,
      'a-layout.idml',
      await buildSyntheticIdmlBuffer('two-stories-with-orphan'),
      false,
    );
    const docxA = await repo.ingestBuffer(
      projA.projectId,
      'a-article.docx',
      await buildSyntheticDocxBuffer('simple-article'),
      false,
    );
    const docxB = await repo.ingestBuffer(
      projB.projectId,
      'b-article.docx',
      await buildSyntheticDocxBuffer('complex-article'),
      false,
    );

    const revA2 = repo.getProjectRevision(projA.projectId)!;
    const revB2 = repo.getProjectRevision(projB.projectId)!;
    assert.ok(revA2 > revA1!);
    assert.ok(revB2 > revB1!);

    // Verify per-project isolation via indexed getters
    assert.equal(repo.getProjectFiles(projA.projectId).length, 2);
    assert.equal(repo.getProjectFiles(projB.projectId).length, 1);
    assert.equal(repo.getProjectArticles(projA.projectId).length, 1);
    assert.equal(repo.getProjectArticles(projB.projectId).length, 1);
    assert.equal(repo.getProjectArticle(projA.projectId, docxA.article!.articleId)?.articleId, docxA.article!.articleId);
    assert.equal(repo.getProjectArticle(projA.projectId, docxB.article!.articleId), undefined);
    assert.equal(repo.getProjectIdmlReport(projA.projectId, idmlA.file.fileId)?.fileId, idmlA.file.fileId);
    assert.equal(repo.getProjectIdmlReport(projB.projectId, idmlA.file.fileId), undefined);

    // Update issue plan on Project A and verify revision increments only for Project A
    const planA = repo.getProjectIssuePlans(projA.projectId)[0]!;
    repo.saveIssuePlan({
      ...planA,
      version: planA.version + 1,
      issueTitle: 'Updated Plan A',
    });
    const revA3 = repo.getProjectRevision(projA.projectId)!;
    assert.equal(revA3, revA2 + 1);
    assert.equal(repo.getProjectRevision(projB.projectId), revB2);

    // Save an issue composition on Project A and verify listIssueCompositions index
    repo.saveIssueComposition({
      schemaVersion: SCHEMA_VERSION,
      compositionId: 'comp-idx-01',
      jobId: 'job-idx-01',
      projectId: projA.projectId,
      planId: planA.planId,
      planVersion: planA.version + 1,
      idmlSourceFileId: idmlA.file.fileId,
      idmlSourceSha256: idmlA.file.sha256,
      articles: [
        {
          articleId: docxA.article!.articleId,
          docxFileId: docxA.file.fileId,
          docxSha256: docxA.file.sha256,
          targetStoryId: 'u320',
          blocks: docxA.article!.segments.map((segment, orderIndex) => ({
            sourceBlockId: segment.sourceBlockId,
            orderIndex,
            role: segment.role,
            preservationStatus: segment.preservationStatus,
          })),
        },
      ],
      requestDigest: 'a'.repeat(64),
      lifecycleStatus: 'queued',
      warnings: [],
      overset: 'not-measured',
      nativeLayoutVerified: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const revA4 = repo.getProjectRevision(projA.projectId)!;
    assert.equal(revA4, revA3 + 1);
    assert.equal(repo.listIssueCompositions(projA.projectId).length, 1);
    assert.equal(repo.listIssueCompositions(projB.projectId).length, 0);

    // Inject persistence rollback fault on issue plan update and file ingestion
    injectFault = true;
    assert.throws(() => {
      repo.saveIssuePlan({
        ...planA,
        version: planA.version + 2,
        issueTitle: 'Should Roll Back',
      });
    }, /SIMULATED_INDEX_ROLLBACK_FAULT/);
    await assert.rejects(
      repo.ingestBuffer(projA.projectId, 'rollback-file.docx', await buildSyntheticDocxBuffer('simple-article'), false),
      /SIMULATED_INDEX_ROLLBACK_FAULT/,
    );
    injectFault = false;

    // Committed revision, files, articles, plans, and compositions remain intact after rollback
    assert.equal(repo.getProjectRevision(projA.projectId), revA4);
    assert.equal(repo.getProjectFiles(projA.projectId).length, 2);
    assert.equal(repo.getProjectArticles(projA.projectId).length, 1);
    assert.equal(repo.getProjectIssuePlans(projA.projectId)[0]!.issueTitle, 'Updated Plan A');
    assert.equal(repo.listIssueCompositions(projA.projectId).length, 1);

    // Fresh repository instance reloading from disk rebuilds all secondary indexes
    await releaseLeasedTestProjectRepository(repo);
    const reloaded = await createLeasedTestProjectRepository(dataRoot);
    await reloaded.ensureInitialized();
    assert.equal(reloaded.getProjectFiles(projA.projectId).length, 2);
    assert.equal(reloaded.getProjectArticles(projA.projectId).length, 1);
    assert.equal(reloaded.listIssueCompositions(projA.projectId).length, 1);
    assert.equal(reloaded.getProjectFiles(projB.projectId).length, 1);
    assert.equal(reloaded.getProjectRevision(projA.projectId), 1);
    await releaseLeasedTestProjectRepository(reloaded);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('GET /api/projects/:projectId supports ETag/304 without serialization, async gzip without gzipSync, ?view=summary, and project-scoped detail endpoints', async () => {
  // Confirm server.ts does not use synchronous gzipSync
  const serverSource = readFileSync(path.resolve('server.ts'), 'utf8');
  assert.equal(serverSource.includes('gzipSync'), false);

  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'folioweave-etag-summary-'));
  const repository = await createLeasedTestProjectRepository(tempRoot);
  await repository.ensureInitialized();
  const projectA = repository.createProject({ name: 'Project A', publicationTitle: 'Pub A' });
  const projectB = repository.createProject({ name: 'Project B', publicationTitle: 'Pub B' });

  const idmlA = await repository.ingestBuffer(
    projectA.projectId,
    'issue-a.idml',
    await buildSyntheticIdmlBuffer('two-stories-with-orphan'),
    false,
  );
  const docxA = await repository.ingestBuffer(
    projectA.projectId,
    'article-a.docx',
    await buildSyntheticDocxBuffer('complex-article'),
    false,
  );
  const idmlB = await repository.ingestBuffer(
    projectB.projectId,
    'issue-b.idml',
    await buildSyntheticIdmlBuffer('threaded-story'),
    false,
  );
  const docxB = await repository.ingestBuffer(
    projectB.projectId,
    'article-b.docx',
    await buildSyntheticDocxBuffer('simple-article'),
    false,
  );

  const app = await createAppServer({ dataRoot: tempRoot, projectRepository: repository });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const tokenHeader = { 'X-FolioWeave-Local-Token': String(app.locals.localApiToken) };

  try {
    // 1. Default full GET /api/projects/:projectId emits strong ETag, Vary, Cache-Control, and full legacy JSON shape
    const fullRes = await rawHttpRequest(baseUrl, `/api/projects/${projectA.projectId}`, {
      headers: { ...tokenHeader, 'Accept-Encoding': 'gzip' },
    });
    assert.equal(fullRes.statusCode, 200);
    assert.equal(fullRes.headers['content-encoding'], 'gzip');
    assert.equal(fullRes.headers['vary'], 'Accept-Encoding');
    assert.equal(fullRes.headers['cache-control'], 'no-store');
    const fullEtag = String(fullRes.headers['etag'] ?? '');
    assert.match(fullEtag, /^"proj-/);
    const fullBody = JSON.parse(gunzipSync(fullRes.body).toString('utf8'));
    assert.ok(Array.isArray(fullBody.archetypes));
    assert.ok(fullBody.articles[0].segments.length > 0);
    assert.ok(fullBody.idmlReports[idmlA.file.fileId].spreads.length > 0);

    // 2. Conditional 304 Not Modified returns immediately without calling getWorkspaceSnapshot
    const originalGetSnapshot = repository.getWorkspaceSnapshot.bind(repository);
    let snapshotCallsDuring304 = 0;
    repository.getWorkspaceSnapshot = (projectId: string) => {
      snapshotCallsDuring304 += 1;
      return originalGetSnapshot(projectId);
    };
    try {
      const notModifiedRes = await rawHttpRequest(baseUrl, `/api/projects/${projectA.projectId}`, {
        headers: { ...tokenHeader, 'Accept-Encoding': 'gzip', 'If-None-Match': fullEtag },
      });
      assert.equal(notModifiedRes.statusCode, 304);
      assert.equal(notModifiedRes.body.byteLength, 0);
      assert.equal(notModifiedRes.headers['etag'], fullEtag);
      assert.equal(notModifiedRes.headers['vary'], 'Accept-Encoding');
      assert.equal(snapshotCallsDuring304, 0);
    } finally {
      repository.getWorkspaceSnapshot = originalGetSnapshot;
    }

    // 3. ?view=summary omits duplicate top-level archetypes, article segments, and IDML spread/frame/story arrays
    const summaryRes = await rawHttpRequest(baseUrl, `/api/projects/${projectA.projectId}?view=summary`, {
      headers: { ...tokenHeader, 'Accept-Encoding': 'identity' },
    });
    assert.equal(summaryRes.statusCode, 200);
    assert.equal(summaryRes.headers['vary'], 'Accept-Encoding');
    const summaryEtag = String(summaryRes.headers['etag'] ?? '');
    assert.ok(summaryEtag.length > 0);
    assert.notEqual(summaryEtag, fullEtag);
    const summaryBody = JSON.parse(summaryRes.body.toString('utf8'));
    assert.equal('archetypes' in summaryBody, false);
    assert.ok(Array.isArray(summaryBody.designProfile.archetypes));
    assert.equal(summaryBody.articles.length, 1);
    assert.equal('segments' in summaryBody.articles[0], false);
    assert.equal('images' in summaryBody.articles[0], false);
    assert.equal(summaryBody.articles[0].segmentCount, fullBody.articles[0].segments.length);
    assert.equal(summaryBody.articles[0].summaryOnly, true);

    const summaryIdml = summaryBody.idmlReports[idmlA.file.fileId];
    assert.ok(summaryIdml);
    assert.equal('spreads' in summaryIdml, false);
    assert.equal('textFrames' in summaryIdml, false);
    assert.equal('imageFrames' in summaryIdml, false);
    assert.equal('stories' in summaryIdml, false);
    assert.equal('findings' in summaryIdml, false);
    assert.equal(summaryIdml.summaryOnly, true);
    assert.equal(summaryIdml.counts.spreads, fullBody.idmlReports[idmlA.file.fileId].counts.spreads);
    assert.ok(summaryRes.body.byteLength < Buffer.byteLength(JSON.stringify(fullBody), 'utf8'));

    // Summary 304 Not Modified
    const summary304 = await rawHttpRequest(baseUrl, `/api/projects/${projectA.projectId}?view=summary`, {
      headers: { ...tokenHeader, 'If-None-Match': summaryEtag },
    });
    assert.equal(summary304.statusCode, 304);
    assert.equal(summary304.body.byteLength, 0);

    // Invalid ?view parameter returns 400
    const badViewRes = await rawHttpRequest(baseUrl, `/api/projects/${projectA.projectId}?view=unknown`, {
      headers: tokenHeader,
    });
    assert.equal(badViewRes.statusCode, 400);

    // 4. Detail endpoints return full article and IDML records with ETag, 304, async gzip, and 404 on cross-project access
    const articleRes = await rawHttpRequest(
      baseUrl,
      `/api/projects/${projectA.projectId}/articles/${docxA.article!.articleId}`,
      { headers: { ...tokenHeader, 'Accept-Encoding': 'gzip' } },
    );
    assert.equal(articleRes.statusCode, 200);
    assert.equal(articleRes.headers['content-encoding'], 'gzip');
    assert.equal(articleRes.headers['vary'], 'Accept-Encoding');
    assert.equal(articleRes.headers['cache-control'], 'no-store');
    const articleEtag = String(articleRes.headers['etag'] ?? '');
    assert.ok(articleEtag.length > 0);
    const articleDetail = JSON.parse(gunzipSync(articleRes.body).toString('utf8'));
    assert.deepEqual(articleDetail, fullBody.articles[0]);

    const article304 = await rawHttpRequest(
      baseUrl,
      `/api/projects/${projectA.projectId}/articles/${docxA.article!.articleId}`,
      { headers: { ...tokenHeader, 'If-None-Match': articleEtag } },
    );
    assert.equal(article304.statusCode, 304);

    const idmlRes = await rawHttpRequest(
      baseUrl,
      `/api/projects/${projectA.projectId}/idml-reports/${idmlA.file.fileId}`,
      { headers: { ...tokenHeader, 'Accept-Encoding': 'gzip' } },
    );
    assert.equal(idmlRes.statusCode, 200);
    assert.equal(idmlRes.headers['content-encoding'], 'gzip');
    assert.equal(idmlRes.headers['vary'], 'Accept-Encoding');
    const idmlEtag = String(idmlRes.headers['etag'] ?? '');
    assert.ok(idmlEtag.length > 0);
    const idmlDetail = JSON.parse(gunzipSync(idmlRes.body).toString('utf8'));
    assert.deepEqual(idmlDetail, fullBody.idmlReports[idmlA.file.fileId]);

    const idml304 = await rawHttpRequest(
      baseUrl,
      `/api/projects/${projectA.projectId}/idml-reports/${idmlA.file.fileId}`,
      { headers: { ...tokenHeader, 'If-None-Match': idmlEtag } },
    );
    assert.equal(idml304.statusCode, 304);

    // Cross-project access returns 404
    const crossArticle = await rawHttpRequest(
      baseUrl,
      `/api/projects/${projectA.projectId}/articles/${docxB.article!.articleId}`,
      { headers: tokenHeader },
    );
    assert.equal(crossArticle.statusCode, 404);

    const crossIdml = await rawHttpRequest(
      baseUrl,
      `/api/projects/${projectA.projectId}/idml-reports/${idmlB.file.fileId}`,
      { headers: tokenHeader },
    );
    assert.equal(crossIdml.statusCode, 404);

    // Mutation bumps projectRevision and produces a fresh ETag (no stale 304)
    const planA = repository.getProjectIssuePlans(projectA.projectId)[0]!;
    repository.saveIssuePlan({ ...planA, version: planA.version + 1, issueTitle: 'Mutated Plan' });
    const afterMutateRes = await rawHttpRequest(baseUrl, `/api/projects/${projectA.projectId}?view=summary`, {
      headers: { ...tokenHeader, 'If-None-Match': summaryEtag },
    });
    assert.equal(afterMutateRes.statusCode, 200);
    assert.notEqual(afterMutateRes.headers['etag'], summaryEtag);

    // 5. Read-only server mode also permits the new read-only detail endpoints
    const roRepository = new ProjectRepository(path.join(tempRoot, 'projects-v1'), undefined, { accessMode: 'read-only' });
    await roRepository.ensureInitialized();
    const roApp = await createAppServer({ dataRoot: tempRoot, projectRepository: roRepository, readOnly: true });
    const roServer = roApp.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => roServer.once('listening', resolve));
    const roAddress = roServer.address();
    assert.ok(roAddress && typeof roAddress === 'object');
    const roBaseUrl = `http://127.0.0.1:${roAddress.port}`;
    const roToken = { 'X-FolioWeave-Local-Token': String(roApp.locals.localApiToken) };
    try {
      const roArt = await rawHttpRequest(
        roBaseUrl,
        `/api/projects/${projectA.projectId}/articles/${docxA.article!.articleId}`,
        { headers: roToken },
      );
      assert.equal(roArt.statusCode, 200);
      const roIdml = await rawHttpRequest(
        roBaseUrl,
        `/api/projects/${projectA.projectId}/idml-reports/${idmlA.file.fileId}`,
        { headers: roToken },
      );
      assert.equal(roIdml.statusCode, 200);
    } finally {
      await new Promise<void>((resolve) => roServer.close(() => resolve()));
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
