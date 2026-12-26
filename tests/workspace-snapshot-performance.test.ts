import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import type { Express } from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  SCHEMA_VERSION,
  type IdmlInspectionReport,
  type LayoutArchetype,
} from '../packages/contracts/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { deriveArchetypesFromIdml } from '../packages/issue-planner/src/index.ts';
import {
  buildSampleSourceProofPdfBuffer,
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';
import { createFolioWeaveMcpServer } from '../src/server/mcp/server.ts';
import { api, clearProjectSnapshotCache } from '../src/lib/api.ts';
import { createAppServer } from '../server.ts';

function normalizeSlotReference(value: string): string {
  return value.toLocaleLowerCase('tr-TR').replace(/[\s_-]+/g, '');
}

function referenceDeriveArchetypesFromIdml(report: IdmlInspectionReport): LayoutArchetype[] {
  if (report.status !== 'parsed' && report.status !== 'partially-parsed') return [];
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
          const normalized = normalizeSlotReference(styleName);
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
  options: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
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
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function listenApp(app: Express): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(app as unknown as http.RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function closeServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

test('deriveArchetypesFromIdml matches unoptimized reference output including tr-TR slots, hidden frames, and orphan stories', async () => {
  const baseReport = await inspectIdmlBuffer(await buildSyntheticIdmlBuffer('minimal-valid'), {
    fileId: 'file-1234abcd',
    fileName: 'sayi-50.idml',
    isSampleData: false,
  });
  const report: IdmlInspectionReport = {
    ...baseReport,
    sha256: 'a'.repeat(64),
    status: 'parsed',
    isSampleData: false,
    spreads: [
      { spreadId: 'u_master', filePath: 'MasterSpreads/MasterSpread_u_master.xml', spreadType: 'master-spread', pageCount: 2, pages: [], textFrameIds: [], imageFrameIds: [] },
      { spreadId: 'u_sp_1', filePath: 'Spreads/Spread_u_sp_1.xml', spreadType: 'document-spread', pageCount: 2, pages: [], textFrameIds: ['tf_1', 'tf_2', 'tf_hidden'], imageFrameIds: ['img_1'] },
      { spreadId: 'u_sp_2', filePath: 'Spreads/Spread_u_sp_2.xml', spreadType: 'document-spread', pageCount: 2, pages: [], textFrameIds: ['tf_empty'], imageFrameIds: ['img_hidden'] },
    ],
    textFrames: [
      { frameId: 'tf_1', spreadId: 'u_sp_1', spreadType: 'document-spread', parentStoryId: 'st_1', parentStoryResolved: true, previousFrameId: null, nextFrameId: null, isVisible: true, columnCount: 2, nestingDepth: 0, resolutionConfidence: 'exact', bounds: null },
      { frameId: 'tf_2', spreadId: 'u_sp_1', spreadType: 'document-spread', parentStoryId: 'st_2', parentStoryResolved: true, previousFrameId: null, nextFrameId: null, isVisible: true, columnCount: 3, nestingDepth: 0, resolutionConfidence: 'exact', bounds: null },
      { frameId: 'tf_hidden', spreadId: 'u_sp_1', spreadType: 'document-spread', parentStoryId: 'st_hidden', parentStoryResolved: true, previousFrameId: null, nextFrameId: null, isVisible: false, columnCount: 6, nestingDepth: 0, resolutionConfidence: 'exact', bounds: null },
      { frameId: 'tf_empty', spreadId: 'u_sp_2', spreadType: 'document-spread', parentStoryId: 'st_orphan', parentStoryResolved: true, previousFrameId: null, nextFrameId: null, isVisible: true, nestingDepth: 0, resolutionConfidence: 'exact', bounds: null },
    ],
    imageFrames: [
      { frameId: 'img_1', spreadId: 'u_sp_1', spreadType: 'document-spread', isVisible: true, nestingDepth: 0, resolutionConfidence: 'exact', linkedResourceUri: null, bounds: null },
      { frameId: 'img_hidden', spreadId: 'u_sp_2', spreadType: 'document-spread', isVisible: false, nestingDepth: 0, resolutionConfidence: 'exact', linkedResourceUri: null, bounds: null },
    ],
    stories: [
      { storyId: 'st_1', filePath: 'Stories/Story_st_1.xml', isActive: true, storyContext: 'document-active', editSafety: 'safe-editable', referencedByFrameIds: ['tf_1'], referencedOnSpreadIds: ['u_sp_1'], referencedByMasterFrameIds: [], referencedOnMasterSpreadIds: [], appliedParagraphStyles: ['Ana BAŞLIK', 'Yazar_Byline'], appliedCharacterStyles: [], characterCount: 120, wordCount: 20, paragraphCount: 2, sampleExcerpt: 'Ana', unsupportedConstructs: [] },
      { storyId: 'st_2', filePath: 'Stories/Story_st_2.xml', isActive: true, storyContext: 'document-active', editSafety: 'safe-editable', referencedByFrameIds: ['tf_2'], referencedOnSpreadIds: ['u_sp_1'], referencedByMasterFrameIds: [], referencedOnMasterSpreadIds: [], appliedParagraphStyles: ['Alıntı', 'AltYazı'], appliedCharacterStyles: [], characterCount: 80, wordCount: 14, paragraphCount: 2, sampleExcerpt: 'Alıntı', unsupportedConstructs: [] },
      { storyId: 'st_hidden', filePath: 'Stories/Story_st_hidden.xml', isActive: true, storyContext: 'hidden-only', editSafety: 'review-required', referencedByFrameIds: ['tf_hidden'], referencedOnSpreadIds: ['u_sp_1'], referencedByMasterFrameIds: [], referencedOnMasterSpreadIds: [], appliedParagraphStyles: ['Subtitle'], appliedCharacterStyles: [], characterCount: 30, wordCount: 5, paragraphCount: 1, sampleExcerpt: 'Sub', unsupportedConstructs: [] },
      { storyId: 'st_orphan', filePath: 'Stories/Story_st_orphan.xml', isActive: false, storyContext: 'orphan', editSafety: 'unsupported-read-only', referencedByFrameIds: [], referencedOnSpreadIds: [], referencedByMasterFrameIds: [], referencedOnMasterSpreadIds: [], appliedParagraphStyles: ['Headline'], appliedCharacterStyles: [], characterCount: 20, wordCount: 4, paragraphCount: 1, sampleExcerpt: 'Orphan', unsupportedConstructs: [] },
    ],
  };

  const optimized = deriveArchetypesFromIdml(report);
  const reference = referenceDeriveArchetypesFromIdml(report);
  assert.deepEqual(optimized, reference);
  assert.equal(optimized.length, 2);
  assert.deepEqual(optimized[0]!.expectedSlots, ['byline', 'caption', 'headline', 'image', 'pullQuote']);
  assert.equal(optimized[0]!.recommendedColumns, 3);
  assert.deepEqual(optimized[1]!.expectedSlots, ['body']);
  assert.equal(optimized[1]!.recommendedColumns, undefined);
});

test('ProjectRepository secondary indexes, revision counter, and archetype cache stay consistent across create, ingest, update, reload, and rollback', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'fw-repo-index-test-'));
  let failWrite = false;
  let activeRepo: ProjectRepository | undefined;
  try {
    const repo = await createLeasedTestProjectRepository(root, {
      fault: (stage) => {
        if (failWrite && stage === 'manifest-write') throw new Error('INJECTED_PERSIST_FAULT');
      },
    });
    activeRepo = repo;
    await repo.ensureInitialized();

    const p1 = repo.createProject({ name: 'Issue 1', publicationTitle: 'Dergi 1' });
    const p2 = repo.createProject({ name: 'Issue 2', publicationTitle: 'Dergi 2' });
    const rev1Initial = repo.getProjectRevision(p1.projectId)!;
    assert.ok(rev1Initial >= 1);
    assert.equal(repo.hasProject(p1.projectId), true);
    assert.equal(repo.hasProject('non-existent'), false);
    assert.equal(repo.listProjectFiles(p1.projectId).length, 0);
    assert.equal(repo.listProjectIssuePlans(p1.projectId).length, 1);

    const idmlBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
    const docxBytes = await buildSyntheticDocxBuffer('simple-article');
    const pdfBytes = buildSampleSourceProofPdfBuffer();

    // Pass isSampleData=true so ingestBuffer skips persisted Design DNA auto-extraction
    // and exercises the fallback derivedArchetypesCache memoization and rollback path.
    const ingestedIdml = await repo.ingestBuffer(p1.projectId, 'layout.idml', idmlBytes, true);
    const ingestedDocx = await repo.ingestBuffer(p1.projectId, 'article.docx', docxBytes, false);
    await repo.ingestBuffer(p2.projectId, 'proof.pdf', pdfBytes, false);

    assert.equal(repo.listProjectFiles(p1.projectId).length, 2);
    assert.equal(repo.listProjectFiles(p2.projectId).length, 1);
    assert.equal(repo.listProjectArticles(p1.projectId).length, 1);
    assert.equal(repo.listProjectArticles(p2.projectId).length, 0);
    assert.equal(repo.getArticleByFileId(ingestedDocx.file.fileId)?.articleId, ingestedDocx.article!.articleId);
    assert.deepEqual(repo.getProjectCounts(p1.projectId), { idmlReports: 1, articles: 1, compositions: 0 });
    assert.deepEqual(repo.getProjectCounts(p2.projectId), { idmlReports: 0, articles: 0, compositions: 0 });

    const revAfterIngest = repo.getProjectRevision(p1.projectId)!;
    assert.ok(revAfterIngest > rev1Initial);

    // Archetype memoization cache hit returns identical object reference across repeated reads
    const firstArchetypes = repo.getProjectArchetypes(p1.projectId)!;
    const secondArchetypes = repo.getProjectArchetypes(p1.projectId)!;
    assert.ok(firstArchetypes.length > 0);
    assert.equal(firstArchetypes[0], secondArchetypes[0]);

    // Update plan and verify index + revision bump
    const plan = repo.listProjectIssuePlans(p1.projectId)[0]!;
    repo.saveIssuePlan({ ...plan, version: plan.version + 1, issueTitle: 'Updated Issue 1' });
    assert.equal(repo.listProjectIssuePlans(p1.projectId)[0]!.version, 2);
    const revAfterPlan = repo.getProjectRevision(p1.projectId)!;
    assert.ok(revAfterPlan > revAfterIngest);

    // Trigger persistence failure and verify rollback restores secondary indexes, revision, and clears archetype cache
    failWrite = true;
    await assert.rejects(
      () => repo.ingestBuffer(p1.projectId, 'rolled-back.pdf', pdfBytes, false),
      /INJECTED_PERSIST_FAULT/
    );
    failWrite = false;

    assert.equal(repo.listProjectFiles(p1.projectId).length, 2);
    assert.equal(repo.getProjectRevision(p1.projectId), revAfterPlan);
    const postRollbackArchetypes = repo.getProjectArchetypes(p1.projectId)!;
    assert.deepEqual(postRollbackArchetypes, firstArchetypes);
    assert.notEqual(postRollbackArchetypes[0], firstArchetypes[0], 'rollback must clear archetype memoization cache');

    // Reopen from disk and verify secondary indexes match primary maps
    await releaseLeasedTestProjectRepository(repo);
    activeRepo = undefined;
    const reopened = await createLeasedTestProjectRepository(root);
    activeRepo = reopened;
    await reopened.ensureInitialized();
    assert.equal(reopened.listProjectFiles(p1.projectId).length, 2);
    assert.equal(reopened.listProjectArticles(p1.projectId).length, 1);
    assert.equal(reopened.listProjectIssuePlans(p1.projectId)[0]!.version, 2);
    assert.equal(reopened.getProjectCounts(p1.projectId)?.idmlReports, 1);
    assert.equal(reopened.getProjectMetadataSummary(p1.projectId)?.fileCount, 2);
    assert.equal(reopened.getIdmlReport(ingestedIdml.file.fileId)?.sha256, ingestedIdml.file.sha256);
  } finally {
    try {
      if (activeRepo) await releaseLeasedTestProjectRepository(activeRepo);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('GET /api/projects/:projectId supports ETag/304 with zero snapshot serialization, gzip/br compression, and ?projection=compact', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'fw-snapshot-http-test-'));
  const repo = await createLeasedTestProjectRepository(root);
  await repo.ensureInitialized();
  const project = repo.createProject({ name: 'HTTP Snapshot Test', publicationTitle: 'Dergi HTTP' });
  const idmlBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const docxBytes = await buildSyntheticDocxBuffer('complex-article');
  await repo.ingestBuffer(project.projectId, 'issue.idml', idmlBytes, false);
  await repo.ingestBuffer(project.projectId, 'story.docx', docxBytes, false);

  const artifacts = new LocalArtifactStore(path.join(root, 'artifacts'));
  await artifacts.load();
  const jobs = new NativeJobStore(path.join(root, 'jobs'));
  const app = await createAppServer({
    projectRepository: repo,
    artifactStore: artifacts,
    jobStore: jobs,
    dataRoot: path.join(root, 'data'),
  });
  const { server, baseUrl } = await listenApp(app);
  const localApiToken = String(app.locals.localApiToken);

  try {
    // 1. Default full route (uncompressed) preserves backward compatibility with top-level archetypes
    const fullUncompressed = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}`, {
      headers: { 'Accept-Encoding': 'identity', 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(fullUncompressed.status, 200);
    assert.equal(fullUncompressed.headers['content-encoding'], undefined);
    assert.equal(fullUncompressed.headers['vary'], 'Accept-Encoding');
    const fullEtag = fullUncompressed.headers['etag'];
    assert.ok(typeof fullEtag === 'string' && fullEtag.length > 0);
    const fullJson = JSON.parse(fullUncompressed.body.toString('utf8')) as Record<string, unknown>;
    assert.ok(Array.isArray(fullJson.archetypes));
    assert.deepEqual(fullJson.archetypes, (fullJson.designProfile as { archetypes: unknown[] }).archetypes);

    // 2. Compact projection omits top-level archetypes while preserving designProfile.archetypes
    const compactUncompressed = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}?projection=compact`, {
      headers: { 'Accept-Encoding': 'identity', 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(compactUncompressed.status, 200);
    const compactEtag = compactUncompressed.headers['etag'];
    assert.ok(typeof compactEtag === 'string' && compactEtag !== fullEtag);
    const compactJson = JSON.parse(compactUncompressed.body.toString('utf8')) as Record<string, unknown>;
    assert.equal('archetypes' in compactJson, false);
    assert.deepEqual((compactJson.designProfile as { archetypes: unknown[] }).archetypes, fullJson.archetypes);
    assert.ok(compactUncompressed.body.byteLength < fullUncompressed.body.byteLength);

    // 3. Gzip negotiation
    const gzipResp = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}?projection=compact`, {
      headers: { 'Accept-Encoding': 'gzip', 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(gzipResp.status, 200);
    assert.equal(gzipResp.headers['content-encoding'], 'gzip');
    assert.equal(gzipResp.headers['vary'], 'Accept-Encoding');
    assert.deepEqual(JSON.parse(gunzipSync(gzipResp.body).toString('utf8')), compactJson);
    assert.ok(gzipResp.body.byteLength < compactUncompressed.body.byteLength);

    // 4. Brotli negotiation
    const brResp = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}?projection=compact`, {
      headers: { 'Accept-Encoding': 'gzip, br', 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(brResp.status, 200);
    assert.equal(brResp.headers['content-encoding'], 'br');
    assert.equal(brResp.headers['vary'], 'Accept-Encoding');
    assert.deepEqual(JSON.parse(brotliDecompressSync(brResp.body).toString('utf8')), compactJson);

    // 5. q=0 disables compression
    const disabledResp = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}`, {
      headers: { 'Accept-Encoding': 'br;q=0, gzip;q=0', 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(disabledResp.status, 200);
    assert.equal(disabledResp.headers['content-encoding'], undefined);

    // 6. If-None-Match returns 304 Not Modified without invoking getWorkspaceSnapshot
    const originalSnapshot = repo.getWorkspaceSnapshot.bind(repo);
    let snapshotCalls = 0;
    repo.getWorkspaceSnapshot = ((id: string) => {
      snapshotCalls += 1;
      return originalSnapshot(id);
    }) as typeof repo.getWorkspaceSnapshot;

    const notModified = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}?projection=compact`, {
      headers: { 'If-None-Match': compactEtag, 'Accept-Encoding': 'gzip', 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(notModified.status, 304);
    assert.equal(notModified.body.byteLength, 0);
    assert.equal(snapshotCalls, 0, '304 Not Modified must not build or serialize snapshot');
    repo.getWorkspaceSnapshot = originalSnapshot;

    // 7. Mutation bumps revision and invalidates old ETag
    await repo.ingestBuffer(project.projectId, 'second-proof.pdf', buildSampleSourceProofPdfBuffer(), false);
    const afterMutation = await rawHttpRequest(baseUrl, `/api/projects/${project.projectId}?projection=compact`, {
      headers: { 'If-None-Match': compactEtag, 'Accept-Encoding': 'gzip', 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(afterMutation.status, 200);
    assert.notEqual(afterMutation.headers['etag'], compactEtag);

    // 8. Missing project returns 404
    const missingRes = await rawHttpRequest(baseUrl, '/api/projects/does-not-exist', {
      headers: { 'Accept-Encoding': 'gzip', 'X-FolioWeave-Local-Token': localApiToken },
    });
    assert.equal(missingRes.status, 404);
  } finally {
    try {
      await closeServer(server);
    } finally {
      try {
        await releaseLeasedTestProjectRepository(repo);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
});

test('narrow and existence-only routes do not invoke getWorkspaceSnapshot', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'fw-narrow-routes-test-'));
  const repo = await createLeasedTestProjectRepository(root);
  await repo.ensureInitialized();
  const project = repo.createProject({ name: 'Narrow Route Test', publicationTitle: 'Dergi Narrow' });
  const idml = await repo.ingestBuffer(project.projectId, 'layout.idml', await buildSyntheticIdmlBuffer('minimal-valid'), false);
  const docx = await repo.ingestBuffer(project.projectId, 'article.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  const plan = repo.listProjectIssuePlans(project.projectId)[0]!;

  const artifacts = new LocalArtifactStore(path.join(root, 'artifacts'));
  await artifacts.load();
  const jobs = new NativeJobStore(path.join(root, 'jobs'));
  const app = await createAppServer({
    projectRepository: repo,
    artifactStore: artifacts,
    jobStore: jobs,
    dataRoot: path.join(root, 'data'),
    aiSuggestionProvider: async (article) => ({
      schemaVersion: SCHEMA_VERSION,
      articleId: article.articleId,
      suggestedEditorialType: 'essay',
      recommendedArchetypeIds: ['sample-essay-two-col'],
      rationale: 'Synthetic test proposal',
      confidence: 0.75,
      unknowns: [],
      reviewRequired: true,
    }),
  });
  const { server, baseUrl } = await listenApp(app);
  const authHeaders = { 'X-FolioWeave-Local-Token': String(app.locals.localApiToken) };
  const jsonHeaders = { 'Content-Type': 'application/json', ...authHeaders };

  // Poison getWorkspaceSnapshot to prove these routes never call it
  const originalSnapshot = repo.getWorkspaceSnapshot.bind(repo);
  repo.getWorkspaceSnapshot = (() => {
    throw new Error('getWorkspaceSnapshot must not be invoked by narrow routes');
  }) as typeof repo.getWorkspaceSnapshot;

  try {
    // GET /api/render-jobs
    const jobsRes = await fetch(`${baseUrl}/api/render-jobs?projectId=${encodeURIComponent(project.projectId)}`, {
      headers: authHeaders,
    });
    assert.equal(jobsRes.status, 200);
    assert.deepEqual(await jobsRes.json(), { jobs: [] });

    const jobsMissing = await fetch(`${baseUrl}/api/render-jobs?projectId=missing-proj`, {
      headers: authHeaders,
    });
    assert.equal(jobsMissing.status, 404);
    assert.equal((await jobsMissing.json()).error, 'PROJECT_NOT_FOUND');

    // POST /api/render-jobs
    const renderRes = await fetch(`${baseUrl}/api/render-jobs`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        adapterId: 'dry-run-structural',
        projectId: project.projectId,
        issuePlanId: plan.planId,
        sourceFileId: idml.file.fileId,
        idempotencyKey: 'narrow-route-render-1',
      }),
    });
    assert.equal(renderRes.status, 201);

    const badJobRes = await fetch(`${baseUrl}/api/render-jobs`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        projectId: project.projectId,
        issuePlanId: 'nonexistent-plan',
        sourceFileId: idml.file.fileId,
        idempotencyKey: 'narrow-job-key-2',
      }),
    });
    assert.equal(badJobRes.status, 404);
    assert.equal((await badJobRes.json()).error, 'PROJECT_PLAN_OR_SOURCE_NOT_FOUND');

    // POST /api/ai/consent
    const consentRes = await fetch(`${baseUrl}/api/ai/consent`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        projectId: project.projectId,
        articleId: docx.article!.articleId,
        disclosureVersion: 'gemini-minimized-v1',
        confirmed: true,
      }),
    });
    assert.equal(consentRes.status, 201);
    const { grant } = await consentRes.json() as { grant: string };
    assert.ok(grant);

    // POST /api/ai/suggest-article
    const suggestRes = await fetch(`${baseUrl}/api/ai/suggest-article`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        projectId: project.projectId,
        articleId: docx.article!.articleId,
        grant,
      }),
    });
    assert.equal(suggestRes.status, 200);
    const suggested = await suggestRes.json() as { proposal: { articleId: string } };
    assert.equal(suggested.proposal.articleId, docx.article!.articleId);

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

    // MCP get_project_overview
    const mcpServer = createFolioWeaveMcpServer(repo);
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
    repo.getWorkspaceSnapshot = originalSnapshot;
    try {
      await closeServer(server);
    } finally {
      try {
        await releaseLeasedTestProjectRepository(repo);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
});

test('api.getProjectSnapshot requests compact projection, reattaches archetypes, and reuses cached snapshot on 304', async () => {
  clearProjectSnapshotCache();
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; ifNoneMatch: string | null }> = [];
  const fakeArchetype: LayoutArchetype = {
    schemaVersion: SCHEMA_VERSION,
    archetypeId: 'arch-1',
    label: 'Arch 1',
    description: 'Desc',
    sourceEvidence: [],
    contentRole: 'other',
    expectedSlots: ['body'],
    hardConstraints: [],
    softConstraints: [],
    adjustableGeometry: true,
    confidence: null,
    status: 'inferred-candidate',
  };
  const compactPayload = {
    project: { projectId: 'proj-client', name: 'Client', publicationTitle: 'Pub', createdAt: '2026-01-01T00:00:00Z', isSampleData: false },
    files: [],
    idmlReports: {},
    articles: [],
    issuePlans: [],
    issueCompositions: [],
    designProfile: {
      schemaVersion: SCHEMA_VERSION,
      profileId: 'prof-1',
      version: '1.0.0',
      publicationName: 'Pub',
      issueLineageCount: 0,
      pageDimensionsMm: null,
      globalTokens: { fontFamilies: [], primaryBodySizePt: null, primaryLeadingPt: null, swatches: [], columnGrid: '' },
      rules: [],
      archetypes: [fakeArchetype],
      isSampleData: false,
    },
  };

  let callCount = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    callCount += 1;
    const headers = new Headers(init?.headers);
    requests.push({ url: String(input), ifNoneMatch: headers.get('if-none-match') });
    if (callCount === 1) {
      return new Response(JSON.stringify(compactPayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: 'W/"proj-client:1:compact"' },
      });
    }
    return new Response(null, {
      status: 304,
      headers: { ETag: 'W/"proj-client:1:compact"' },
    });
  }) as typeof fetch;

  try {
    const first = await api.getProjectSnapshot('proj-client');
    assert.deepEqual(first.archetypes, [fakeArchetype]);
    assert.equal(requests[0]!.url, '/api/projects/proj-client?projection=compact');
    assert.equal(requests[0]!.ifNoneMatch, null);

    const second = await api.getProjectSnapshot('proj-client');
    assert.equal(second, first);
    assert.equal(requests[1]!.ifNoneMatch, 'W/"proj-client:1:compact"');
  } finally {
    globalThis.fetch = originalFetch;
    clearProjectSnapshotCache();
  }
});
