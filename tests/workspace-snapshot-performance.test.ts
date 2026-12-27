import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import express from 'express';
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
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { createFolioWeaveMcpServer } from '../src/server/mcp/server.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { registerWorkspaceSnapshotRoute } from '../src/server/workspace-snapshot-response.ts';
import { api, clearProjectSnapshotCache, type WorkspaceSnapshot } from '../src/lib/api.ts';
import { buildSampleSourceProofPdfBuffer } from '../packages/fixtures/src/index.ts';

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

    const lowerQualityGzipRes = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}`, {
      headers: { 'Accept-Encoding': 'gzip;q=0.5', 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(lowerQualityGzipRes.statusCode, 200);
    assert.equal(lowerQualityGzipRes.headers['content-encoding'], undefined);

    const identityForbiddenRes = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}`, {
      headers: { 'Accept-Encoding': 'identity;q=0, gzip;q=0.5', 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(identityForbiddenRes.statusCode, 200);
    assert.equal(identityForbiddenRes.headers['content-encoding'], 'gzip');

    const invalidQualityRes = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}`, {
      headers: { 'Accept-Encoding': 'gzip;q=1.1', 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(invalidQualityRes.statusCode, 200);
    assert.equal(invalidQualityRes.headers['content-encoding'], undefined);

    const noAcceptableEncodingRes = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}`, {
      headers: { 'Accept-Encoding': 'identity;q=0, gzip;q=0', 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(noAcceptableEncodingRes.statusCode, 406);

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

    // 6. GET /api/projects/:projectId/design-dna
    const dnaRes = await fetch(`${baseUrl}/api/projects/${project.projectId}/design-dna`, {
      headers: authHeaders,
    });
    assert.equal(dnaRes.status, 200);
    const dnaBody = await dnaRes.json();
    assert.equal(dnaBody.designProfile.profileId, `profile-${project.projectId}`);

    // 7. GET /api/projects/:projectId/articles/:articleId/compiled-manuscript
    const manuscriptRes = await fetch(
      `${baseUrl}/api/projects/${project.projectId}/articles/${docxIngest.article!.articleId}/compiled-manuscript`,
      { headers: authHeaders },
    );
    assert.equal(manuscriptRes.status, 200);
    const manuscriptBody = await manuscriptRes.json();
    assert.equal(manuscriptBody.contract.articleId, docxIngest.article!.articleId);

    // 8. MCP get_project_overview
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
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('ProjectRepository maintains per-project secondary indexes and monotonic revisions across writes, reload, and rollback', async () => {
  const dataRoot = mkdtempSync(path.join(os.tmpdir(), 'folioweave-index-parity-'));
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

    assert.equal(repo.getProjectRevision('missing-project'), undefined);

    const projA = repo.createProject({ name: 'Project A', publicationTitle: 'Pub A' });
    const projB = repo.createProject({ name: 'Project B', publicationTitle: 'Pub B' });

    const revA1 = repo.getProjectRevision(projA.projectId)!;
    const revB1 = repo.getProjectRevision(projB.projectId)!;
    assert.ok(revA1 >= 1);
    assert.ok(revB1 >= 1);

    const idmlA = await repo.ingestBuffer(
      projA.projectId,
      'issue-a.idml',
      await buildSyntheticIdmlBuffer('two-stories-with-orphan'),
      false,
    );
    const docxA = await repo.ingestBuffer(
      projA.projectId,
      'article-a.docx',
      await buildSyntheticDocxBuffer('simple-article'),
      false,
    );
    await repo.ingestBuffer(projB.projectId, 'proof-b.pdf', buildSampleSourceProofPdfBuffer(), false);

    const revA2 = repo.getProjectRevision(projA.projectId)!;
    const revB2 = repo.getProjectRevision(projB.projectId)!;
    assert.ok(revA2 > revA1);
    assert.ok(revB2 > revB1);

    // Save issue plan v2 on Project A
    const planA1 = repo.getProjectOverview(projA.projectId)!.issuePlans[0]!;
    const planA2 = {
      ...planA1,
      version: planA1.version + 1,
      articles: [
        {
          articleId: docxA.article!.articleId,
          position: 1,
          sectionLabel: 'Dosya',
          archetypeCandidates: [repo.getProjectArchetypes(projA.projectId)[0]!.archetypeId],
          estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const, rationale: 'test' },
          targetIssueFileId: idmlA.file.fileId,
          targetStoryId: 'u320',
          bindingStatus: 'inferred' as const,
          locked: false,
          reviewRequired: true,
        },
      ],
    };
    repo.saveIssuePlan(planA2);
    const revA3 = repo.getProjectRevision(projA.projectId)!;
    assert.ok(revA3 > revA2);

    // Save composition on Project A
    const compRecord = {
      schemaVersion: SCHEMA_VERSION,
      compositionId: 'comp-index-1',
      jobId: 'job-index-1',
      projectId: projA.projectId,
      planId: planA2.planId,
      planVersion: planA2.version,
      idmlSourceFileId: idmlA.file.fileId,
      idmlSourceSha256: idmlA.file.sha256,
      articles: [
        {
          articleId: docxA.article!.articleId,
          docxFileId: docxA.file.fileId,
          docxSha256: docxA.file.sha256,
          targetStoryId: 'u320',
          blocks: [],
        },
      ],
      requestDigest: 'a'.repeat(64),
      lifecycleStatus: 'queued' as const,
      warnings: [],
      overset: 'not-measured' as const,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nativeLayoutVerified: false as const,
    };
    repo.saveIssueComposition(compRecord);
    const revA4 = repo.getProjectRevision(projA.projectId)!;
    assert.ok(revA4 > revA3);

    // Verify per-project isolation via snapshot, overview, and listIssueCompositions
    const snapA = repo.getWorkspaceSnapshot(projA.projectId)!;
    const snapB = repo.getWorkspaceSnapshot(projB.projectId)!;
    assert.equal(snapA.files.length, 2);
    assert.equal(snapA.articles.length, 1);
    assert.equal(snapA.issuePlans.length, 1);
    assert.equal(snapA.issuePlans[0]!.version, 2);
    assert.equal(snapA.issueCompositions.length, 1);
    assert.equal(snapA.issueCompositions[0]!.compositionId, 'comp-index-1');
    assert.equal(repo.listIssueCompositions(projA.projectId).length, 1);
    assert.equal(repo.findCompositionByRequestDigest(projA.projectId, 'a'.repeat(64))?.compositionId, 'comp-index-1');

    assert.equal(snapB.files.length, 1);
    assert.equal(snapB.articles.length, 0);
    assert.equal(snapB.issuePlans.length, 1);
    assert.equal(snapB.issueCompositions.length, 0);
    assert.equal(repo.listIssueCompositions(projB.projectId).length, 0);

    const overviewA = repo.getProjectOverview(projA.projectId)!;
    assert.equal(overviewA.files.length, 2);
    assert.deepEqual(overviewA.counts, { idmlReports: 1, articles: 1, compositions: 1 });

    // Trigger rollback faults across file upload, issue plan save, and project creation
    injectFault = true;
    const extraDocx = await buildSyntheticDocxBuffer('simple-article');
    await assert.rejects(
      () => repo.ingestBuffer(projA.projectId, 'will-rollback.docx', extraDocx, false),
      /SIMULATED_INDEX_ROLLBACK_FAULT/,
    );
    assert.throws(
      () => repo.saveIssuePlan({ ...planA2, version: planA2.version + 1 }),
      /SIMULATED_INDEX_ROLLBACK_FAULT/,
    );
    assert.throws(
      () => repo.createProject({ name: 'Rolled Back', publicationTitle: 'Rolled Back Pub' }),
      /SIMULATED_INDEX_ROLLBACK_FAULT/,
    );
    injectFault = false;

    // Verify secondary indexes and projectRevision rolled back cleanly
    assert.equal(repo.getProjectRevision(projA.projectId), revA4);
    const snapAAfterRollback = repo.getWorkspaceSnapshot(projA.projectId)!;
    assert.equal(snapAAfterRollback.files.length, 2);
    assert.equal(snapAAfterRollback.articles.length, 1);
    assert.equal(snapAAfterRollback.issuePlans[0]!.version, 2);
    assert.equal(snapAAfterRollback.issueCompositions.length, 1);

    // Reload from disk in a fresh read-only repository and verify secondary index parity
    const reloaded = new ProjectRepository(repo.writerAuthorityDataRoot(), undefined, { accessMode: 'read-only' });
    await reloaded.ensureInitialized();
    assert.equal(reloaded.getProjectRevision(projA.projectId), 1);
    const reloadedSnapA = reloaded.getWorkspaceSnapshot(projA.projectId)!;
    assert.equal(reloadedSnapA.files.length, 2);
    assert.equal(reloadedSnapA.articles.length, 1);
    assert.equal(reloadedSnapA.issuePlans[0]!.version, 2);
    assert.equal(reloadedSnapA.issueCompositions.length, 1);
    assert.deepEqual(reloaded.getProjectOverview(projA.projectId)!.counts, {
      idmlReports: 1,
      articles: 1,
      compositions: 1,
    });
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('GET /api/projects/:projectId returns ETag, handles If-None-Match 304, updates ETag on mutation, and caches async gzip per revision', async () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'folioweave-etag-cache-'));
  const repository = await createLeasedTestProjectRepository(tempRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'ETag Test', publicationTitle: 'ETag Pub' });
  await repository.ingestBuffer(
    project.projectId,
    'issue.idml',
    await buildSyntheticIdmlBuffer('two-stories-with-orphan'),
    false,
  );

  let snapshotCalls = 0;
  const originalGetSnapshot = repository.getWorkspaceSnapshot.bind(repository);
  repository.getWorkspaceSnapshot = (projectId: string) => {
    snapshotCalls += 1;
    return originalGetSnapshot(projectId);
  };

  const app = await createAppServer({ dataRoot: tempRoot, projectRepository: repository });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const localApiToken = String(app.locals.localApiToken);

  try {
    // 1. First request builds snapshot once and returns ETag + async gzip
    const res1 = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}`, {
      headers: { 'Accept-Encoding': 'gzip', 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(res1.statusCode, 200);
    assert.equal(res1.headers['content-encoding'], 'gzip');
    assert.equal(res1.headers['vary'], 'Accept-Encoding');
    const etag1 = String(res1.headers['etag'] ?? '');
    assert.ok(etag1.startsWith('W/"') && etag1.endsWith('"'));
    assert.equal(snapshotCalls, 1);

    // 2. Second request for same revision (plain JSON) hits LRU cache without re-running getWorkspaceSnapshot
    const res2 = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}`, {
      headers: { 'Accept-Encoding': 'identity', 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(res2.statusCode, 200);
    assert.equal(res2.headers['etag'], etag1);
    assert.equal(snapshotCalls, 1);
    assert.deepEqual(
      JSON.parse(gunzipSync(res1.body).toString('utf8')),
      JSON.parse(res2.body.toString('utf8')),
    );

    // 3. Matching If-None-Match returns 304 Not Modified with empty body and zero snapshot calls
    const res304 = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}`, {
      headers: {
        'Accept-Encoding': 'gzip',
        'If-None-Match': etag1,
        'X-FolioWeave-Local-Token': localApiToken,
      },
    });
    assert.equal(res304.statusCode, 304);
    assert.equal(res304.headers['etag'], etag1);
    assert.equal(res304.headers['vary'], 'Accept-Encoding');
    assert.equal(res304.body.byteLength, 0);
    assert.equal(snapshotCalls, 1);

    // Weak ETag and comma-separated If-None-Match also match
    const res304Weak = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}`, {
      headers: {
        'If-None-Match': `"other,opaque-tag", ${etag1}`,
        'X-FolioWeave-Local-Token': localApiToken,
      },
    });
    assert.equal(res304Weak.statusCode, 304);

    const res304CrossEncoding = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}`, {
      headers: {
        'Accept-Encoding': 'identity',
        'If-None-Match': etag1,
        'X-FolioWeave-Local-Token': localApiToken,
      },
    });
    assert.equal(res304CrossEncoding.statusCode, 304);

    const res304Wildcard = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}`, {
      headers: { 'If-None-Match': '*', 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(res304Wildcard.statusCode, 304);

    const res200Nonmatching = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}`, {
      headers: { 'If-None-Match': '"different-snapshot"', 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(res200Nonmatching.statusCode, 200);

    // 4. Non-existent project returns 404 even with If-None-Match: *
    const res404 = await rawHttpRequest(baseUrl, '/api/projects/no-such-project', {
      headers: {
        'If-None-Match': '*',
        'X-FolioWeave-Local-Token': localApiToken,
      },
    });
    assert.equal(res404.statusCode, 404);

    // 5. Mutating the project bumps revision and changes ETag; stale If-None-Match receives 200
    await repository.ingestBuffer(
      project.projectId,
      'new-article.docx',
      await buildSyntheticDocxBuffer('simple-article'),
      false,
    );
    const resAfterMutation = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}`, {
      headers: {
        'Accept-Encoding': 'gzip',
        'If-None-Match': etag1,
        'X-FolioWeave-Local-Token': localApiToken,
      },
    });
    assert.equal(resAfterMutation.statusCode, 200);
    const etag2 = String(resAfterMutation.headers['etag'] ?? '');
    assert.notEqual(etag2, etag1);
    assert.equal(snapshotCalls, 2);
    const updatedSnap = JSON.parse(gunzipSync(resAfterMutation.body).toString('utf8'));
    assert.equal(updatedSnap.articles.length, 1);

    // 6. New ETag now returns 304
    const res304Updated = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}`, {
      headers: {
        'If-None-Match': etag2,
        'X-FolioWeave-Local-Token': localApiToken,
      },
    });
    assert.equal(res304Updated.statusCode, 304);
    assert.equal(res304Updated.headers['etag'], etag2);
    assert.equal(snapshotCalls, 2);

    const eraBefore = String(res304Updated.headers['etag']);
    repository.extractDesignDna(project.projectId, { eraId: 'era-snapshot-scope-test', eraLabel: 'Snapshot Scope Test' });
    const afterEraMutation = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}`, {
      headers: { 'If-None-Match': eraBefore, 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(afterEraMutation.statusCode, 200);
    assert.notEqual(afterEraMutation.headers['etag'], eraBefore);
    assert.equal(JSON.parse(afterEraMutation.body.toString('utf8')).designDna.activeEraId, 'era-snapshot-scope-test');

    const scopeA = repository.createProject({ name: 'ETag Scope A', publicationTitle: 'Scope A' });
    const scopeB = repository.createProject({ name: 'ETag Scope B', publicationTitle: 'Scope B' });
    const scopeAResponse = await rawHttpRequest(baseUrl, `/api/projects/${scopeA.projectId}`, {
      headers: { 'X-FolioWeave-Local-Token': localApiToken },
    });
    const scopeBResponse = await rawHttpRequest(baseUrl, `/api/projects/${scopeB.projectId}`, {
      headers: { 'If-None-Match': String(scopeAResponse.headers['etag']), 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(scopeBResponse.statusCode, 200);
    assert.equal(JSON.parse(scopeBResponse.body.toString('utf8')).project.projectId, scopeB.projectId);
    assert.notEqual(scopeBResponse.headers['etag'], scopeAResponse.headers['etag']);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('workspace snapshot response keeps the captured body and validator coherent during async gzip mutation', async () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'folioweave-etag-concurrency-'));
  let revision = 1;
  let version = 1;
  let mutateAfterCapture = true;
  const repository = {
    getProjectRevision: () => revision,
    getWorkspaceSnapshot: () => {
      const capturedVersion = version;
      if (mutateAfterCapture) {
        mutateAfterCapture = false;
        queueMicrotask(() => { revision = 2; version = 2; });
      }
      return { project: { projectId: 'concurrent-project' }, version: capturedVersion };
    },
  } as unknown as ProjectRepository;
  const app = express();
  registerWorkspaceSnapshotRoute(app, repository);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    const oldResponse = await rawHttpRequest(baseUrl, '/api/projects/concurrent-project', {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    assert.equal(oldResponse.statusCode, 200);
    assert.equal(JSON.parse(gunzipSync(oldResponse.body).toString('utf8')).version, 1);
    const oldEtag = String(oldResponse.headers['etag']);

    const newResponse = await rawHttpRequest(baseUrl, '/api/projects/concurrent-project', {
      headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': oldEtag },
    });
    assert.equal(newResponse.statusCode, 200);
    assert.notEqual(newResponse.headers['etag'], oldEtag);
    assert.equal(JSON.parse(gunzipSync(newResponse.body).toString('utf8')).version, 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('workspace snapshot validator changes across a real process restart before a revision tag can repeat', () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'folioweave-etag-restart-'));
  const runStage = (mode: 'seed' | 'restart', projectId?: string, etag?: string) => {
    const childSource = `
      import path from 'node:path';
      import { ProjectRepository } from './src/server/repository.ts';
      import { acquireProjectWriterLease, bindProjectRepository } from './src/server/writer-authority.ts';
      import { buildSyntheticDocxBuffer } from './packages/fixtures/src/index.ts';
      import { createAppServer } from './server.ts';
      const [stage, root, existingProjectId, previousEtag] = process.argv.slice(1);
      const lease = await acquireProjectWriterLease(root, { createRoot: true, adjustRootPermissions: false });
      const repository = new ProjectRepository(path.join(root, 'projects-v1'));
      bindProjectRepository(lease, repository);
      await repository.ensureInitialized();
      let selectedProjectId = existingProjectId;
      if (stage === 'seed') {
        const project = repository.createProject({ name: 'Restart validator fixture', publicationTitle: 'Synthetic' });
        selectedProjectId = project.projectId;
        await repository.ingestBuffer(project.projectId, 'before-restart.docx', await buildSyntheticDocxBuffer('simple-article'), false);
      } else {
        if (!selectedProjectId || !previousEtag) throw new Error('RESTART_FIXTURE_INPUT_MISSING');
        await repository.ingestBuffer(selectedProjectId, 'after-restart.docx', await buildSyntheticDocxBuffer('simple-article'), false);
      }
      const app = await createAppServer({ dataRoot: root, projectRepository: repository });
      const server = app.listen(0, '127.0.0.1');
      await new Promise(resolve => server.once('listening', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('SERVER_ADDRESS_MISSING');
      try {
        const response = await fetch('http://127.0.0.1:' + address.port + '/api/projects/' + selectedProjectId, {
          headers: {
            'X-FolioWeave-Local-Token': String(app.locals.localApiToken),
            ...(previousEtag ? { 'If-None-Match': previousEtag } : {}),
          },
        });
        const body = response.status === 200 ? await response.json() : null;
        process.stdout.write(JSON.stringify({ projectId: selectedProjectId, etag: response.headers.get('etag'), status: response.status, articleCount: body?.articles?.length ?? null }));
      } finally {
        await new Promise(resolve => server.close(resolve));
        await lease.release();
      }
    `;
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', childSource, mode, tempRoot, projectId ?? '', etag ?? ''], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 30_000,
      env: process.env,
    });
    assert.equal(child.status, 0, child.stderr || child.error?.message);
    return JSON.parse(child.stdout) as { projectId: string; etag: string; status: number; articleCount: number | null };
  };

  try {
    const beforeRestart = runStage('seed');
    assert.equal(beforeRestart.status, 200);
    assert.equal(beforeRestart.articleCount, 1);

    // A distinct OS process reopens the persisted project, resets its in-memory revision,
    // mutates it to the old revision number, then receives the old conditional validator.
    const afterRestart = runStage('restart', beforeRestart.projectId, beforeRestart.etag);
    assert.equal(afterRestart.status, 200);
    assert.equal(afterRestart.articleCount, 2);
    assert.notEqual(afterRestart.etag, beforeRestart.etag);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('api.getProjectSnapshot sends If-None-Match, reuses cached snapshot on 304, and replaces on 200', async () => {
  const originalFetch = globalThis.fetch;
  clearProjectSnapshotCache();

  const snapshotV1 = { project: { projectId: 'proj-client-etag', name: 'V1' } } as unknown as WorkspaceSnapshot;
  const snapshotV2 = { project: { projectId: 'proj-client-etag', name: 'V2' } } as unknown as WorkspaceSnapshot;
  const observedIfNoneMatch: Array<string | null> = [];
  let callIndex = 0;

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    observedIfNoneMatch.push(headers.get('if-none-match'));
    callIndex += 1;
    if (callIndex === 1) {
      return new Response(JSON.stringify(snapshotV1), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: 'W/"snapshot-proj-client-etag-generation-r1"' },
      });
    }
    if (callIndex === 2) {
      return new Response(null, {
        status: 304,
        headers: { ETag: 'W/"snapshot-proj-client-etag-generation-r1"' },
      });
    }
    if (callIndex === 3) {
      return new Response(JSON.stringify(snapshotV2), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: 'W/"snapshot-proj-client-etag-generation-r2"' },
      });
    }
    return new Response(JSON.stringify({ error: 'Proje bulunamadı.' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const first = await api.getProjectSnapshot('proj-client-etag');
    assert.equal(first.project.name, 'V1');

    const second = await api.getProjectSnapshot('proj-client-etag');
    assert.strictEqual(second, first);

    const third = await api.getProjectSnapshot('proj-client-etag');
    assert.equal(third.project.name, 'V2');
    assert.notStrictEqual(third, first);

    await assert.rejects(() => api.getProjectSnapshot('proj-client-etag'), /Proje bulunamadı/);

    assert.deepEqual(observedIfNoneMatch, [
      null,
      'W/"snapshot-proj-client-etag-generation-r1"',
      'W/"snapshot-proj-client-etag-generation-r1"',
      'W/"snapshot-proj-client-etag-generation-r2"',
    ]);
  } finally {
    clearProjectSnapshotCache();
    globalThis.fetch = originalFetch;
  }
});
