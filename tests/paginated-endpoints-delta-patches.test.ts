import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import {
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';
import { createAppServer } from '../server.ts';
import { PaginationValidationError } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';
import {
  createNormalizedProjectStoreFromOverview,
  hasRevisionGap,
  hydrateArticleDetail,
  hydrateIdmlReportDetail,
  mergeArticlesPage,
  mergeCompositionsPage,
  mergeFilesPage,
  mergeIdmlReportsPage,
  mergeIssuePlansPage,
  patchStoreWithComposition,
  patchStoreWithDesignDna,
  patchStoreWithIngestedFile,
  patchStoreWithIssuePlan,
  projectStoreToWorkspaceSnapshot,
} from '../src/lib/workspace-store.ts';
import type {
  IdmlInspectionReportSummaryDto,
  PaginatedResponseDto,
  ProjectDesignDnaSummaryDto,
  ProjectOverviewDto,
  StructuredArticleSummaryDto,
} from '../src/lib/api.ts';
import type {
  IdmlInspectionReport,
  IssueCompositionRecord,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';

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

function parseJsonResponse<T>(res: { headers: http.IncomingHttpHeaders; body: Buffer }): T {
  const raw =
    res.headers['content-encoding'] === 'gzip'
      ? gunzipSync(res.body).toString('utf8')
      : res.body.toString('utf8');
  return JSON.parse(raw) as T;
}

test('ProjectRepository secondary indexes isolate projects, paginate deterministically, validate cursors/limits, and roll back cleanly', async () => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'fw-paginated-repo-'));
  let injectFault = false;
  try {
    const repo = await createLeasedTestProjectRepository(rootDir, {
      fault: (stage) => {
        if (injectFault && stage === 'manifest-write') {
          throw new Error('SIMULATED_MANIFEST_WRITE_FAULT');
        }
      },
    });
    await repo.ensureInitialized();
    const projA = repo.createProject({
      name: 'Proje A',
      publicationTitle: 'Yayın A',
    });
    const projB = repo.createProject({
      name: 'Proje B',
      publicationTitle: 'Yayın B',
    });

    const idmlBuf = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
    const docxBuf1 = await buildSyntheticDocxBuffer('simple-article');
    const docxBuf2 = await buildSyntheticDocxBuffer('complex-article');

    const revBefore = repo.getProjectRevision(projA.projectId);
    await repo.ingestBuffer(projA.projectId, 'a-issue.idml', idmlBuf, false);
    await repo.ingestBuffer(projA.projectId, 'a-article-1.docx', docxBuf1, false);
    await repo.ingestBuffer(projA.projectId, 'a-article-2.docx', docxBuf2, false);
    await repo.ingestBuffer(projB.projectId, 'b-only.docx', docxBuf1, false);

    const revAfter = repo.getProjectRevision(projA.projectId);
    assert.ok(revAfter > revBefore, 'projectRevision must advance after ingestions');

    const overviewA = repo.getProjectOverviewV2(projA.projectId);
    assert.ok(overviewA);
    assert.equal(overviewA.counts.files, 3);
    assert.equal(overviewA.counts.idmlFiles, 1);
    assert.equal(overviewA.counts.docxFiles, 2);
    assert.equal(overviewA.counts.articles, 2);
    assert.equal(overviewA.counts.idmlReports, 1);
    assert.equal(overviewA.projectRevision, revAfter);
    assert.equal('archetypes' in (overviewA as unknown as Record<string, unknown>), false);
    assert.ok(Array.isArray(overviewA.designProfile.archetypes));

    const overviewB = repo.getProjectOverviewV2(projB.projectId);
    assert.ok(overviewB);
    assert.equal(overviewB.counts.files, 1);
    assert.equal(overviewB.counts.articles, 1);
    assert.equal(overviewB.counts.idmlReports, 0);

    // Cursor pagination across projA files (limit=2 -> 2 pages: 2 + 1)
    const page1 = repo.listProjectFilesPage(projA.projectId, { limit: 2 })!;
    assert.equal(page1.items.length, 2);
    assert.equal(page1.total, 3);
    assert.equal(page1.hasMore, true);
    assert.ok(page1.nextCursor);

    const page2 = repo.listProjectFilesPage(projA.projectId, {
      limit: 2,
      cursor: page1.nextCursor ?? undefined,
    })!;
    assert.equal(page2.items.length, 1);
    assert.equal(page2.total, 3);
    assert.equal(page2.hasMore, false);
    assert.equal(page2.nextCursor, null);

    const seenFileIds = new Set([...page1.items, ...page2.items].map((f) => f.fileId));
    assert.equal(seenFileIds.size, 3);
    assert.equal(
      [...page1.items, ...page2.items].every((f) => f.projectId === projA.projectId),
      true,
    );

    // Summary vs full projection on articles & idmlReports
    const artSummaryPage = repo.listProjectArticlesPage(projA.projectId, {
      limit: 10,
      fields: 'summary',
    })!;
    assert.equal(artSummaryPage.items.length, 2);
    assert.equal('segments' in (artSummaryPage.items[0] as Record<string, unknown>), false);

    const idmlSummaryPage = repo.listProjectIdmlReportsPage(projA.projectId, {
      limit: 10,
      fields: 'summary',
    })!;
    assert.equal(idmlSummaryPage.items.length, 1);
    assert.equal('spreads' in (idmlSummaryPage.items[0] as Record<string, unknown>), false);
    assert.equal('stories' in (idmlSummaryPage.items[0] as Record<string, unknown>), false);

    // Invalid limits / cursors throw PaginationValidationError
    assert.throws(
      () => repo.listProjectFilesPage(projA.projectId, { limit: 0 }),
      PaginationValidationError,
    );
    assert.throws(
      () => repo.listProjectFilesPage(projA.projectId, { limit: 101 }),
      PaginationValidationError,
    );
    assert.throws(
      () => repo.listProjectFilesPage(projA.projectId, { cursor: 'not-valid-base64-cursor!!!' }),
      PaginationValidationError,
    );

    // Fault-injected rollback restores secondary indexes & projectRevision
    const revBeforeFault = repo.getProjectRevision(projA.projectId);
    injectFault = true;
    await assert.rejects(() =>
      repo.ingestBuffer(projA.projectId, 'should-rollback.docx', docxBuf1, false),
    );
    injectFault = false;

    assert.equal(repo.getProjectRevision(projA.projectId), revBeforeFault);
    assert.equal(repo.getProjectOverviewV2(projA.projectId)?.counts.files, 3);
    assert.equal(repo.listProjectFilesPage(projA.projectId, { limit: 50 })!.total, 3);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('Paginated HTTP endpoints enforce bounds, support summary/detail hydration, ETag/304, streaming gzip, and avoid getWorkspaceSnapshot', async () => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'fw-paginated-http-'));
  const repository = await createLeasedTestProjectRepository(rootDir);
  await repository.ensureInitialized();
  const app = await createAppServer({
    dataRoot: rootDir,
    projectRepository: repository,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const localApiToken = String(app.locals.localApiToken);
  const authHeaders = { 'X-FolioWeave-Local-Token': localApiToken };

  try {
    const project = repository.createProject({
      name: 'HTTP Sayfalama Projesi',
      publicationTitle: 'Test Dergisi',
    });
    const pid = project.projectId;

    // Upload 1 IDML and 2 DOCX via fixtures endpoint and verify projectRevision advances
    const idmlRes = await rawHttpRequest(
      baseUrl,
      `/api/projects/${encodeURIComponent(pid)}/fixtures`,
      {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fixtureKey: 'two-stories.idml' }),
      },
    );
    assert.equal(idmlRes.statusCode, 201);
    const idmlBody = parseJsonResponse<{ file: UploadedFileRecord; projectRevision: number }>(
      idmlRes,
    );
    assert.equal(typeof idmlBody.projectRevision, 'number');
    assert.ok(idmlBody.projectRevision >= 1);

    const docx1Res = await rawHttpRequest(
      baseUrl,
      `/api/projects/${encodeURIComponent(pid)}/fixtures`,
      {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fixtureKey: 'simple-article.docx' }),
      },
    );
    assert.equal(docx1Res.statusCode, 201);
    const docx1Body = parseJsonResponse<{ article?: StructuredArticle; projectRevision: number }>(
      docx1Res,
    );
    assert.ok(docx1Body.projectRevision > idmlBody.projectRevision);

    const docx2Res = await rawHttpRequest(
      baseUrl,
      `/api/projects/${encodeURIComponent(pid)}/fixtures`,
      {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fixtureKey: 'complex-article.docx' }),
      },
    );
    assert.equal(docx2Res.statusCode, 201);
    const docx2Body = parseJsonResponse<{ article?: StructuredArticle; projectRevision: number }>(
      docx2Res,
    );
    assert.ok(docx2Body.projectRevision > docx1Body.projectRevision);

    // 1. GET /overview with gzip + ETag + 304 Not Modified
    const overviewRes = await rawHttpRequest(
      baseUrl,
      `/api/projects/${encodeURIComponent(pid)}/overview`,
      { headers: { ...authHeaders, 'Accept-Encoding': 'gzip' } },
    );
    assert.equal(overviewRes.statusCode, 200);
    assert.equal(overviewRes.headers['content-encoding'], 'gzip');
    assert.ok(overviewRes.headers.etag);
    const overview = parseJsonResponse<ProjectOverviewDto>(overviewRes);
    assert.equal(overview.counts.files, 3);
    assert.equal(overview.counts.articles, 2);
    assert.equal(overview.counts.idmlReports, 1);
    assert.equal(overview.projectRevision, docx2Body.projectRevision);
    assert.equal('archetypes' in (overview as unknown as Record<string, unknown>), false);

    const overview304 = await rawHttpRequest(
      baseUrl,
      `/api/projects/${encodeURIComponent(pid)}/overview`,
      {
        headers: {
          ...authHeaders,
          'Accept-Encoding': 'gzip',
          'If-None-Match': String(overviewRes.headers.etag),
        },
      },
    );
    assert.equal(overview304.statusCode, 304);
    assert.equal(overview304.body.length, 0);

    // 2. GET /files cursor pagination & 400 validation
    const filesPage1Res = await rawHttpRequest(
      baseUrl,
      `/api/projects/${encodeURIComponent(pid)}/files?limit=2`,
      { headers: { ...authHeaders, 'Accept-Encoding': 'gzip' } },
    );
    assert.equal(filesPage1Res.statusCode, 200);
    assert.equal(filesPage1Res.headers['content-encoding'], 'gzip');
    const filesPage1 = parseJsonResponse<PaginatedResponseDto<UploadedFileRecord>>(filesPage1Res);
    assert.equal(filesPage1.items.length, 2);
    assert.equal(filesPage1.total, 3);
    assert.equal(filesPage1.hasMore, true);
    assert.ok(filesPage1.nextCursor);

    const filesPage2Res = await rawHttpRequest(
      baseUrl,
      `/api/projects/${encodeURIComponent(pid)}/files?limit=2&cursor=${encodeURIComponent(filesPage1.nextCursor!)}`,
      { headers: authHeaders },
    );
    assert.equal(filesPage2Res.statusCode, 200);
    const filesPage2 = parseJsonResponse<PaginatedResponseDto<UploadedFileRecord>>(filesPage2Res);
    assert.equal(filesPage2.items.length, 1);
    assert.equal(filesPage2.hasMore, false);

    const badLimitHigh = await rawHttpRequest(
      baseUrl,
      `/api/projects/${encodeURIComponent(pid)}/files?limit=101`,
      { headers: authHeaders },
    );
    assert.equal(badLimitHigh.statusCode, 400);

    const badLimitZero = await rawHttpRequest(
      baseUrl,
      `/api/projects/${encodeURIComponent(pid)}/files?limit=0`,
      { headers: authHeaders },
    );
    assert.equal(badLimitZero.statusCode, 400);

    const badCursor = await rawHttpRequest(
      baseUrl,
      `/api/projects/${encodeURIComponent(pid)}/files?cursor=invalid-cursor-payload`,
      { headers: authHeaders },
    );
    assert.equal(badCursor.statusCode, 400);

    // 3. GET /articles?fields=summary + GET /articles/:articleId detail hydration + 400 on bad fields
    const articlesSummaryRes = await rawHttpRequest(
      baseUrl,
      `/api/projects/${encodeURIComponent(pid)}/articles?fields=summary&limit=10`,
      { headers: { ...authHeaders, 'Accept-Encoding': 'gzip' } },
    );
    assert.equal(articlesSummaryRes.statusCode, 200);
    const articlesSummary = parseJsonResponse<PaginatedResponseDto<StructuredArticleSummaryDto>>(
      articlesSummaryRes,
    );
    assert.equal(articlesSummary.items.length, 2);
    assert.equal(
      'segments' in (articlesSummary.items[0] as unknown as Record<string, unknown>),
      false,
    );

    const badFieldsRes = await rawHttpRequest(
      baseUrl,
      `/api/projects/${encodeURIComponent(pid)}/articles?fields=invalid`,
      { headers: authHeaders },
    );
    assert.equal(badFieldsRes.statusCode, 400);

    const firstArticleId = articlesSummary.items[0]!.articleId;
    const articleDetailRes = await rawHttpRequest(
      baseUrl,
      `/api/projects/${encodeURIComponent(pid)}/articles/${encodeURIComponent(firstArticleId)}`,
      { headers: { ...authHeaders, 'Accept-Encoding': 'gzip' } },
    );
    assert.equal(articleDetailRes.statusCode, 200);
    assert.ok(articleDetailRes.headers.etag);
    const articleDetail = parseJsonResponse<{ article: StructuredArticle; projectRevision: number }>(
      articleDetailRes,
    );
    assert.equal(articleDetail.article.articleId, firstArticleId);
    assert.ok(articleDetail.article.segments.length > 0);

    // 4. GET /idml-reports?fields=summary + GET /idml-reports/:fileId detail hydration
    const reportsSummaryRes = await rawHttpRequest(
      baseUrl,
      `/api/projects/${encodeURIComponent(pid)}/idml-reports?fields=summary&limit=10`,
      { headers: authHeaders },
    );
    assert.equal(reportsSummaryRes.statusCode, 200);
    const reportsSummary = parseJsonResponse<PaginatedResponseDto<IdmlInspectionReportSummaryDto>>(
      reportsSummaryRes,
    );
    assert.equal(reportsSummary.items.length, 1);
    assert.equal(
      'spreads' in (reportsSummary.items[0] as unknown as Record<string, unknown>),
      false,
    );

    const reportDetailRes = await rawHttpRequest(
      baseUrl,
      `/api/projects/${encodeURIComponent(pid)}/idml-reports/${encodeURIComponent(idmlBody.file.fileId)}`,
      { headers: { ...authHeaders, 'Accept-Encoding': 'gzip' } },
    );
    assert.equal(reportDetailRes.statusCode, 200);
    const reportDetail = parseJsonResponse<{
      idmlReport: IdmlInspectionReport;
      projectRevision: number;
    }>(reportDetailRes);
    assert.equal(reportDetail.idmlReport.fileId, idmlBody.file.fileId);
    assert.ok(reportDetail.idmlReport.spreads.length > 0);

    // 5. GET /issue-plans and GET /compositions
    const plansRes = await rawHttpRequest(
      baseUrl,
      `/api/projects/${encodeURIComponent(pid)}/issue-plans?limit=10`,
      { headers: authHeaders },
    );
    assert.equal(plansRes.statusCode, 200);
    const plansPage = parseJsonResponse<PaginatedResponseDto<VersionedIssuePlan>>(plansRes);
    assert.equal(plansPage.items.length, 1);

    const compositionsRes = await rawHttpRequest(
      baseUrl,
      `/api/projects/${encodeURIComponent(pid)}/compositions?limit=10`,
      { headers: authHeaders },
    );
    assert.equal(compositionsRes.statusCode, 200);

    // 6. Legacy GET /api/projects/:projectId remains backward compatible + ETag/304 + streaming gzip
    const legacyRes = await rawHttpRequest(
      baseUrl,
      `/api/projects/${encodeURIComponent(pid)}`,
      { headers: { ...authHeaders, 'Accept-Encoding': 'gzip' } },
    );
    assert.equal(legacyRes.statusCode, 200);
    assert.equal(legacyRes.headers['content-encoding'], 'gzip');
    assert.ok(legacyRes.headers.etag);

    const legacy304 = await rawHttpRequest(
      baseUrl,
      `/api/projects/${encodeURIComponent(pid)}`,
      {
        headers: {
          ...authHeaders,
          'Accept-Encoding': 'gzip',
          'If-None-Match': String(legacyRes.headers.etag),
        },
      },
    );
    assert.equal(legacy304.statusCode, 304);

    // 7. Narrowed internal routes (/design-dna, /compiled-manuscript) + all paginated routes succeed when getWorkspaceSnapshot throws
    const originalGetSnapshot = repository.getWorkspaceSnapshot.bind(repository);
    repository.getWorkspaceSnapshot = () => {
      throw new Error('getWorkspaceSnapshot must not be called on narrowed/paginated routes');
    };
    try {
      const dnaRes = await rawHttpRequest(
        baseUrl,
        `/api/projects/${encodeURIComponent(pid)}/design-dna`,
        { headers: authHeaders },
      );
      assert.equal(dnaRes.statusCode, 200);

      const compiledRes = await rawHttpRequest(
        baseUrl,
        `/api/projects/${encodeURIComponent(pid)}/articles/${encodeURIComponent(firstArticleId)}/compiled-manuscript`,
        { headers: authHeaders },
      );
      assert.equal(compiledRes.statusCode, 200);

      const ovAgain = await rawHttpRequest(
        baseUrl,
        `/api/projects/${encodeURIComponent(pid)}/overview`,
        { headers: authHeaders },
      );
      assert.equal(ovAgain.statusCode, 200);

      const filesAgain = await rawHttpRequest(
        baseUrl,
        `/api/projects/${encodeURIComponent(pid)}/files?limit=10`,
        { headers: authHeaders },
      );
      assert.equal(filesAgain.statusCode, 200);
    } finally {
      repository.getWorkspaceSnapshot = originalGetSnapshot;
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('Normalized client workspace store applies pagination, lazy detail hydration, and incremental delta patches without full snapshot reload', async () => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), 'fw-client-store-'));
  try {
    const repo = await createLeasedTestProjectRepository(rootDir);
    await repo.ensureInitialized();
    const project = repo.createProject({
      name: 'Store Delta Testi',
      publicationTitle: 'Delta Dergisi',
    });
    const pid = project.projectId;

    const idmlBuf = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');

    const overview0 = repo.getProjectOverviewV2(pid)!;
    let store = createNormalizedProjectStoreFromOverview(overview0);

    // Initial slices loaded (empty)
    store = mergeFilesPage(store, repo.listProjectFilesPage(pid, { limit: 10 })!, 'replace');
    store = mergeArticlesPage(
      store,
      repo.listProjectArticlesPage(pid, { limit: 10, fields: 'summary' })!,
      'replace',
    );
    store = mergeIdmlReportsPage(
      store,
      repo.listProjectIdmlReportsPage(pid, { limit: 10, fields: 'summary' })!,
      'replace',
    );
    store = mergeIssuePlansPage(
      store,
      repo.listProjectIssuePlansPage(pid, { limit: 10 })!,
      'replace',
    );
    store = mergeCompositionsPage(
      store,
      repo.listProjectCompositionsPage(pid, { limit: 10 })!,
      'replace',
    );

    assert.equal(store.counts.files, 0);
    assert.equal(store.projectRevision, overview0.projectRevision);

    // Delta patch 1: ingest IDML file (non-sample IDML also auto-extracts Design DNA)
    const ingestedIdml = await repo.ingestBuffer(pid, 'delta-issue.idml', idmlBuf, false);
    const rev1 = repo.getProjectRevision(pid);
    assert.ok(rev1 > store.projectRevision);
    store = patchStoreWithIngestedFile(store, {
      file: ingestedIdml.file,
      idmlReport: ingestedIdml.idmlReport,
      projectRevision: rev1,
    });
    assert.equal(store.counts.files, 1);
    assert.equal(store.counts.idmlFiles, 1);
    assert.equal(store.counts.idmlReports, 1);
    assert.equal(store.projectRevision, rev1);
    assert.ok(store.idmlReportsById[ingestedIdml.file.fileId]);

    // Delta patch 2: ingest DOCX file (single revision step)
    const ingestedDocx = await repo.ingestBuffer(pid, 'delta-article.docx', docxBuf, false);
    const rev2 = repo.getProjectRevision(pid);
    assert.equal(hasRevisionGap(store.projectRevision, rev2), false);
    store = patchStoreWithIngestedFile(store, {
      file: ingestedDocx.file,
      article: ingestedDocx.article,
      projectRevision: rev2,
    });
    assert.equal(store.counts.files, 2);
    assert.equal(store.counts.docxFiles, 1);
    assert.equal(store.counts.articles, 1);
    assert.equal(store.projectRevision, rev2);

    // Verify lazy hydration replaces summary stub with full article/report detail
    const summaryPage = repo.listProjectArticlesPage(pid, { limit: 10, fields: 'summary' })!;
    let summaryStore = createNormalizedProjectStoreFromOverview(repo.getProjectOverviewV2(pid)!);
    summaryStore = mergeArticlesPage(summaryStore, summaryPage, 'replace');
    const stubSnapshot = projectStoreToWorkspaceSnapshot(summaryStore)!;
    assert.equal(stubSnapshot.articles[0]!.segments.length, 0);

    summaryStore = hydrateArticleDetail(summaryStore, ingestedDocx.article!);
    const hydratedSnapshot = projectStoreToWorkspaceSnapshot(summaryStore)!;
    assert.ok(hydratedSnapshot.articles[0]!.segments.length > 0);

    const idmlSummaryPage = repo.listProjectIdmlReportsPage(pid, { limit: 10, fields: 'summary' })!;
    summaryStore = mergeIdmlReportsPage(summaryStore, idmlSummaryPage, 'replace');
    assert.equal(
      projectStoreToWorkspaceSnapshot(summaryStore)!.idmlReports[ingestedIdml.file.fileId],
      undefined,
    );
    summaryStore = hydrateIdmlReportDetail(summaryStore, ingestedIdml.idmlReport!);
    assert.ok(
      projectStoreToWorkspaceSnapshot(summaryStore)!.idmlReports[ingestedIdml.file.fileId]!
        .spreads.length > 0,
    );

    // Delta patch 3: issue plan update
    const currentPlan = repo.listProjectIssuePlansPage(pid, { limit: 10 })!.items[0]!;
    const nextPlan: VersionedIssuePlan = {
      ...currentPlan,
      version: currentPlan.version + 1,
      issueTitle: 'Güncellenmiş Delta Planı',
    };
    repo.saveIssuePlan(nextPlan);
    const rev3 = repo.getProjectRevision(pid);
    store = patchStoreWithIssuePlan(store, nextPlan, rev3);
    assert.equal(store.issuePlansById[nextPlan.planId]?.issueTitle, 'Güncellenmiş Delta Planı');
    assert.equal(store.projectRevision, rev3);

    // Delta patch 4: Design DNA update
    const fakeDesignDna = {
      status: 'extracted',
    } as unknown as ProjectDesignDnaSummaryDto;
    const rev4 = rev3 + 1;
    store = patchStoreWithDesignDna(store, {
      designDna: fakeDesignDna,
      projectRevision: rev4,
    });
    assert.equal(store.designDna, fakeDesignDna);
    assert.equal(store.projectRevision, rev4);

    // Revision gap detection triggers resync when server revision jumps by > 1
    assert.equal(hasRevisionGap(rev4, rev4 + 1), false);
    assert.equal(hasRevisionGap(rev4, rev4 + 3), true);

    // Delta patch 5: composition patch
    const fakeComposition = {
      compositionId: 'comp-test-1',
      projectId: pid,
      planId: nextPlan.planId,
      planVersion: nextPlan.version,
      templateFileId: ingestedIdml.file.fileId,
      templateFileName: ingestedIdml.file.originalName,
      templateSha256: ingestedIdml.file.sha256,
      createdAt: new Date().toISOString(),
    } as unknown as IssueCompositionRecord;
    store = patchStoreWithComposition(store, fakeComposition, rev4 + 1);
    assert.equal(store.counts.issueCompositions, 1);
    assert.equal(store.issueCompositionsById['comp-test-1']?.compositionId, 'comp-test-1');
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
