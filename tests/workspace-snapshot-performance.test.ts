import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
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
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { createFolioWeaveMcpServer } from '../src/server/mcp/server.ts';

const BASELINE_SLOT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/caption|altyazi|resimalti|fotografalti|cutline/, 'caption'],
  [/dipnot|footnote/, 'footnote'],
  [/tablo|table/, 'table'],
  [/subtitle|subhead|dek|deck|spot|altbaslik/, 'subtitle'],
  [/heading|arabaslik/, 'heading'],
  [/headline|title|baslik/, 'headline'],
  [/byline|author|yazar|imza/, 'byline'],
  [/quote|alinti/, 'pullQuote'],
  [/body|govde|metin|normal|paragraf|text/, 'body'],
];

function normalizeBaselineSlot(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{Mark}+/gu, '')
    .replace(/İ/g, 'i')
    .replace(/I/g, 'i')
    .replace(/ı/g, 'i')
    .toLocaleLowerCase('tr-TR')
    .replace(/[^a-z0-9]+/g, '');
}

function classifyBaselineStyleSlot(normalized: string): string | null {
  const match = BASELINE_SLOT_PATTERNS.find(([pattern]) => pattern.test(normalized));
  return match ? match[1] : null;
}

function collectBaselineStoryEvidence(
  story: IdmlInspectionReport['stories'][number],
  expectedSlots: Set<string>,
  normalizedStyles: string[]
): boolean {
  let hasUnclassified = story.appliedParagraphStyles.length === 0;
  if (story.unsupportedConstructs.some((c) => /table/i.test(c))) expectedSlots.add('table');
  if (story.unsupportedConstructs.some((c) => /footnote|endnote/i.test(c))) expectedSlots.add('footnote');
  for (const styleName of story.appliedParagraphStyles) {
    const normalized = normalizeBaselineSlot(styleName);
    normalizedStyles.push(normalized);
    const slot = classifyBaselineStyleSlot(normalized);
    if (slot) expectedSlots.add(slot);
    else hasUnclassified = true;
  }
  return hasUnclassified;
}

function collectBaselineFrameEvidence(
  report: IdmlInspectionReport,
  frame: IdmlInspectionReport['textFrames'][number],
  expectedSlots: Set<string>,
  seenStories: Map<string, IdmlInspectionReport['stories'][number]>,
  normalizedStyles: string[]
): boolean {
  const stories = frame.parentStoryId
    ? report.stories.filter((story) => story.storyId === frame.parentStoryId && story.isActive)
    : [];
  if (stories.length === 0) return true;
  let hasUnclassified = false;
  for (const story of stories) {
    seenStories.set(story.storyId, story);
    if (collectBaselineStoryEvidence(story, expectedSlots, normalizedStyles)) {
      hasUnclassified = true;
    }
  }
  return hasUnclassified;
}

function collectBaselineSpreadEvidence(
  report: IdmlInspectionReport,
  textFrames: IdmlInspectionReport['textFrames']
) {
  const expectedSlots = new Set<string>();
  const seenStories = new Map<string, IdmlInspectionReport['stories'][number]>();
  const normalizedStyles: string[] = [];
  let hasUnclassifiedTextFrame = false;

  for (const frame of textFrames) {
    if (collectBaselineFrameEvidence(report, frame, expectedSlots, seenStories, normalizedStyles)) {
      hasUnclassifiedTextFrame = true;
    }
  }
  return { expectedSlots, seenStories, normalizedStyles, hasUnclassifiedTextFrame };
}

function inferBaselineContentRole(
  normalizedStyles: string[],
  imageCount: number,
  textCount: number,
  totalWords: number,
  pageCount: number
): LayoutArchetype['contentRole'] {
  const hasStyle = (pattern: RegExp) => normalizedStyles.some((style) => pattern.test(style));
  if (hasStyle(/interview|soylesi|roportaj|soru|cevap|question|answer/)) return 'interview';
  if (hasStyle(/siir|poetry|poem|verse|dize/)) return 'poetry';
  if (hasStyle(/elestiri|review|kitap|sinema|kritik/)) return 'review';
  if (hasStyle(/dosya|dossier|special/)) return 'dossier';
  const isPhotoEssay = imageCount > 0 && (textCount === 0 || (imageCount >= 2 && imageCount >= textCount && totalWords < 300));
  if (isPhotoEssay) return 'photo-essay';
  if (pageCount === 1 && textCount > 0) return 'column';
  if (totalWords > 1500) return 'dossier';
  return textCount > 0 ? 'essay' : 'other';
}

function computeBaselineRecommendedColumns(textFrames: IdmlInspectionReport['textFrames']): number | undefined {
  const columns = textFrames
    .map((frame) => frame.columnCount)
    .filter((count): count is number => Number.isInteger(count) && count !== undefined && count > 0);
  if (columns.length === 0) return undefined;
  const average = Math.round(columns.reduce((sum, count) => sum + count, 0) / columns.length);
  return Math.max(1, Math.min(6, average));
}

function buildBaselineSpreadArchetype(
  report: IdmlInspectionReport,
  spread: IdmlInspectionReport['spreads'][number],
  pageIndex: number
): LayoutArchetype {
  const textFrames = report.textFrames.filter((frame) => frame.spreadId === spread.spreadId && frame.isVisible);
  const imageFrames = report.imageFrames.filter((frame) => frame.spreadId === spread.spreadId && frame.isVisible);
  const { expectedSlots, seenStories, normalizedStyles, hasUnclassifiedTextFrame } =
    collectBaselineSpreadEvidence(report, textFrames);
  if (hasUnclassifiedTextFrame) expectedSlots.add('body');
  if (imageFrames.length > 0) expectedSlots.add('image');
  if (expectedSlots.size === 0) expectedSlots.add('body');
  const totalWords = [...seenStories.values()].reduce((sum, story) => sum + story.wordCount, 0);
  const contentRole = inferBaselineContentRole(
    normalizedStyles,
    imageFrames.length,
    textFrames.length,
    totalWords,
    spread.pageCount
  );
  const recommendedColumns = computeBaselineRecommendedColumns(textFrames);
  const archetypeId = `idml-${report.sha256.slice(0, 10)}-${spread.spreadId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  return {
    schemaVersion: SCHEMA_VERSION,
    archetypeId,
    label: `${report.fileName} · ${spread.spreadId} (${textFrames.length} metin ç.)`,
    description: `${textFrames.length} görünür metin ve ${imageFrames.length} görünür görsel çerçevesi; IDML yapısından türetilmiş aday.`,
    sourceEvidence: [{ issueId: report.fileId, pageIndex, sourceFileHash: report.sha256, spreadId: spread.spreadId, note: report.fileName }],
    contentRole,
    expectedSlots: [...expectedSlots].sort(),
    hardConstraints: [],
    softConstraints: ['IDML frame/story yapısından türetilmiş; gerçek tipografik uyum ve sayfa taşması ölçülmemiştir.'],
    ...(recommendedColumns ? { recommendedColumns } : {}),
    adjustableGeometry: true,
    confidence: null,
    status: report.isSampleData ? 'sample-only' as const : 'inferred-candidate' as const,
  };
}

function baselineDeriveArchetypesFromIdml(report: IdmlInspectionReport): LayoutArchetype[] {
  if (report.status !== 'parsed' && report.status !== 'partially-parsed') return [];
  return report.spreads
    .filter((spread) => spread.spreadType === 'document-spread')
    .map((spread, pageIndex) => buildBaselineSpreadArchetype(report, spread, pageIndex));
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
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
