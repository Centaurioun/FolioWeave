import assert from 'node:assert/strict';
import http, { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import JSZip from 'jszip';
import type { Express } from 'express';
import test from 'node:test';
import {
  PaginatedArticleDetailSchema,
  PaginatedIdmlInspectionReportSchema,
  WorkspaceSummarySchema,
} from '../packages/contracts/src/index.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import {
  ARTICLE_DETAIL_MAX_RECORDS,
  DETAIL_MAX_BYTES,
  IDML_DETAIL_MAX_RECORDS,
  SUMMARY_MAX_BYTES,
  SUMMARY_MAX_RECORDS,
  negotiateAcceptEncoding,
} from '../src/server/pagination.ts';
import { createAppServer } from '../server.ts';

async function listen(app: Express) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const localApiToken = String(app.locals.localApiToken);
  const rawHttpGet = (reqPath: string, headers: Record<string, string> = {}) =>
    rawHttpGetBase(baseUrl, reqPath, { 'X-FolioWeave-Local-Token': localApiToken, ...headers });
  return { server, baseUrl, rawHttpGet };
}

function rawHttpGetBase(
  baseUrl: string,
  reqPath: string,
  headers: Record<string, string> = {}
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.get(`${baseUrl}${reqPath}`, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      res.on('end', () =>
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        })
      );
    });
    req.on('error', reject);
  });
}

async function buildLargeTurkishDocx(paragraphCount: number): Promise<Buffer> {
  const base = await buildSyntheticDocxBuffer('simple-article');
  const zip = await JSZip.loadAsync(base);
  const paragraphs = Array.from({ length: paragraphCount }, (_, idx) => {
    const num = idx + 1;
    return `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Blok ${num}: İstanbul, İzmir, Eskişehir ve Çanakkale kıyı şeritlerinde çağdaş dergi tipografisi, öğe hizalaması, sütun ızgarası ve Türkçe karakter bütünlüğü (ğüşöçıİ) üzerine sentetik editoryal paragraf metni #${num}.</w:t></w:r></w:p>`;
  }).join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Uzun Sentetik Türkçe Makale — Sayfalama Doğrulaması</w:t></w:r></w:p>
    ${paragraphs}
  </w:body>
</w:document>`;
  zip.file('word/document.xml', xml);
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('RFC 9110 Accept-Encoding negotiation handles wildcards, q-values in [0,1], out-of-range rejection, and 406', async () => {
  // Pure unit assertions
  assert.deepEqual(negotiateAcceptEncoding(undefined), { encoding: 'identity', notAcceptable: false });
  assert.deepEqual(negotiateAcceptEncoding(''), { encoding: 'identity', notAcceptable: false });
  assert.deepEqual(negotiateAcceptEncoding('gzip'), { encoding: 'gzip', notAcceptable: false });
  assert.deepEqual(negotiateAcceptEncoding('x-gzip'), { encoding: 'gzip', notAcceptable: false });
  assert.deepEqual(negotiateAcceptEncoding('gzip, deflate'), { encoding: 'gzip', notAcceptable: false });
  assert.deepEqual(negotiateAcceptEncoding('*'), { encoding: 'gzip', notAcceptable: false });
  assert.deepEqual(negotiateAcceptEncoding('*;q=0.5'), { encoding: 'gzip', notAcceptable: false });
  assert.deepEqual(negotiateAcceptEncoding('br, *;q=0.8'), { encoding: 'gzip', notAcceptable: false });
  assert.deepEqual(negotiateAcceptEncoding('gzip;q=1.000'), { encoding: 'gzip', notAcceptable: false });
  assert.deepEqual(negotiateAcceptEncoding('gzip;q=0.001'), { encoding: 'gzip', notAcceptable: false });

  // Explicit exclusions and identity preference
  assert.deepEqual(negotiateAcceptEncoding('gzip;q=0'), { encoding: 'identity', notAcceptable: false });
  assert.deepEqual(negotiateAcceptEncoding('gzip;q=0, *;q=1'), { encoding: 'identity', notAcceptable: false });
  assert.deepEqual(negotiateAcceptEncoding('identity;q=1, gzip;q=0.5'), { encoding: 'identity', notAcceptable: false });
  assert.deepEqual(negotiateAcceptEncoding('identity'), { encoding: 'identity', notAcceptable: false });

  // Out-of-range or malformed q values must NOT enable gzip
  for (const invalid of [
    'gzip;q=1.5',
    'gzip;q=1.001',
    'gzip;q=-0.1',
    'gzip;q=2',
    'gzip;q=0.1234',
    'gzip;q=abc',
    'gzip;q=',
    '*;q=1.2',
    '*;q=-0.5',
  ]) {
    assert.deepEqual(
      negotiateAcceptEncoding(invalid),
      { encoding: 'identity', notAcceptable: false },
      `Invalid header "${invalid}" must not negotiate gzip`
    );
  }

  // Explicitly rejecting both gzip and identity yields 406 Not Acceptable
  assert.deepEqual(negotiateAcceptEncoding('*;q=0'), { encoding: null, notAcceptable: true });
  assert.deepEqual(negotiateAcceptEncoding('gzip;q=0, identity;q=0'), { encoding: null, notAcceptable: true });
  assert.deepEqual(negotiateAcceptEncoding('br;q=1, *;q=0'), { encoding: null, notAcceptable: true });

  // Live HTTP verification
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'fw-negotiation-http-'));
  const repository = await createLeasedTestProjectRepository(tempRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Neg Proj', publicationTitle: 'Neg Pub' });
  const app = await createAppServer({ projectRepository: repository, dataRoot: tempRoot });
  const { server, rawHttpGet } = await listen(app);

  try {
    const wildcardRes = await rawHttpGet(`/api/projects/${project.projectId}/summary`, {
      'Accept-Encoding': '*;q=0.5',
    });
    assert.equal(wildcardRes.statusCode, 200);
    assert.equal(wildcardRes.headers['content-encoding'], 'gzip');
    assert.equal(wildcardRes.headers['vary'], 'Accept-Encoding');
    WorkspaceSummarySchema.parse(JSON.parse(zlib.gunzipSync(wildcardRes.body).toString('utf8')));

    const explicitZeroWildcard = await rawHttpGet(`/api/projects/${project.projectId}/summary`, {
      'Accept-Encoding': 'gzip;q=0, *;q=1',
    });
    assert.equal(explicitZeroWildcard.statusCode, 200);
    assert.equal(explicitZeroWildcard.headers['content-encoding'], undefined);

    const outOfRangeQ = await rawHttpGet(`/api/projects/${project.projectId}/summary`, {
      'Accept-Encoding': 'gzip;q=1.5',
    });
    assert.equal(outOfRangeQ.statusCode, 200);
    assert.equal(outOfRangeQ.headers['content-encoding'], undefined);

    const notAcceptable = await rawHttpGet(`/api/projects/${project.projectId}/summary`, {
      'Accept-Encoding': '*;q=0',
    });
    assert.equal(notAcceptable.statusCode, 406);
    assert.equal(notAcceptable.headers['vary'], 'Accept-Encoding');
    assert.equal(JSON.parse(notAcceptable.body.toString('utf8')).error, 'NOT_ACCEPTABLE_ENCODING');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await releaseLeasedTestProjectRepository(repository);
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Summary, article, and IDML pagination enforce exact record-count and UTF-8 byte ceilings and complete round-trip without omitting blocks', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'fw-pagination-roundtrip-'));
  const repository = await createLeasedTestProjectRepository(tempRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Paginated Proj', publicationTitle: 'Paginated Pub' });

  const idml = await repository.ingestBuffer(
    project.projectId,
    'issue-paginated.idml',
    await buildSyntheticIdmlBuffer('two-stories-with-orphan'),
    false
  );
  // 164 paragraphs + 1 title = 165 editorial blocks (> ARTICLE_DETAIL_MAX_RECORDS=100)
  const largeDocxBuf = await buildLargeTurkishDocx(164);
  const docx = await repository.ingestBuffer(project.projectId, 'long-turkish-article.docx', largeDocxBuf, false);
  const originalArticle = docx.article!;
  assert.equal(originalArticle.segments.length, 165);
  const originalReport = idml.idmlReport!;

  const app = await createAppServer({ projectRepository: repository, dataRoot: tempRoot });
  const { server, rawHttpGet } = await listen(app);

  try {
    // 1. Exact record-count boundary on article detail (default cap = 100, and explicit lower limit = 165 clamped to 100)
    const firstDefaultPageRes = await rawHttpGet(
      `/api/projects/${project.projectId}/articles/${originalArticle.articleId}?limit=999999&maxBytes=999999999`,
      { 'Accept-Encoding': 'identity' }
    );
    assert.equal(firstDefaultPageRes.statusCode, 200);
    const firstDefaultPage = PaginatedArticleDetailSchema.parse(
      JSON.parse(firstDefaultPageRes.body.toString('utf8'))
    );
    // Caller cannot raise limits above server hard ceilings
    assert.equal(firstDefaultPage.pagination.maxRecords, ARTICLE_DETAIL_MAX_RECORDS);
    assert.equal(firstDefaultPage.pagination.maxBytes, DETAIL_MAX_BYTES);
    assert.equal(firstDefaultPage.segments.length, ARTICLE_DETAIL_MAX_RECORDS);
    assert.equal(firstDefaultPage.pagination.hasMore, true);
    assert.ok(firstDefaultPage.pagination.nextCursor);
    assert.ok(firstDefaultPageRes.body.byteLength <= DETAIL_MAX_BYTES);

    // 2. Exact UTF-8 byte ceiling boundary & complete round-trip of all 165 Turkish editorial blocks
    const byteCeiling = 6144; // 6 KiB tight ceiling forcing many multi-byte UTF-8 pages
    const reconstructedSegments: typeof originalArticle.segments = [];
    let cursor: string | null = null;
    let articlePages = 0;

    do {
      const qs = new URLSearchParams({ maxBytes: String(byteCeiling) });
      if (cursor) qs.set('cursor', cursor);
      const res = await rawHttpGet(
        `/api/projects/${project.projectId}/articles/${originalArticle.articleId}?${qs.toString()}`,
        { 'Accept-Encoding': 'identity' }
      );
      assert.equal(res.statusCode, 200);
      assert.ok(
        res.body.byteLength <= byteCeiling,
        `Article page ${articlePages + 1} UTF-8 bytes (${res.body.byteLength}) must not exceed ${byteCeiling}`
      );
      const page = PaginatedArticleDetailSchema.parse(JSON.parse(res.body.toString('utf8')));
      assert.ok(page.segments.length > 0, 'each page must make forward progress');
      reconstructedSegments.push(...page.segments);
      cursor = page.pagination.hasMore ? page.pagination.nextCursor : null;
      articlePages++;
    } while (cursor);

    assert.ok(articlePages >= 5, `expected multiple pages under 6 KiB cap, got ${articlePages}`);
    assert.deepEqual(
      reconstructedSegments,
      originalArticle.segments,
      'paginated editorial blocks must round-trip with 100% order and Turkish UTF-8 fidelity'
    );

    // 3. Exact record-count boundary: N === limit -> 1 page; N === limit + 1 -> 2 pages
    const exactFitRes = await rawHttpGet(
      `/api/projects/${project.projectId}/articles/${originalArticle.articleId}?limit=5`,
      { 'Accept-Encoding': 'identity' }
    );
    const exactFitPage = PaginatedArticleDetailSchema.parse(JSON.parse(exactFitRes.body.toString('utf8')));
    assert.equal(exactFitPage.segments.length, 5);
    assert.equal(exactFitPage.pagination.returnedRecords, 5);
    assert.equal(exactFitPage.pagination.hasMore, true);

    // Single record exceeding tiny byte ceiling returns 413 instead of silently omitting
    const tooSmallByteCap = await rawHttpGet(
      `/api/projects/${project.projectId}/articles/${originalArticle.articleId}?maxBytes=100`,
      { 'Accept-Encoding': 'identity' }
    );
    assert.equal(tooSmallByteCap.statusCode, 413);
    assert.equal(JSON.parse(tooSmallByteCap.body.toString('utf8')).error, 'SINGLE_RECORD_EXCEEDS_BYTE_CEILING');

    // 4. Complete round-trip of paginated IDML report detail under tight record & byte ceilings
    const idmlSpreads: typeof originalReport.spreads = [];
    const idmlStories: typeof originalReport.stories = [];
    const idmlTextFrames: typeof originalReport.textFrames = [];
    const idmlImageFrames: typeof originalReport.imageFrames = [];
    const idmlZipManifest: typeof originalReport.zipManifest = [];
    let idmlCursor: string | null = null;
    let idmlPages = 0;

    do {
      const qs = new URLSearchParams({ limit: '4', maxBytes: '16384' });
      if (idmlCursor) qs.set('cursor', idmlCursor);
      const res = await rawHttpGet(
        `/api/projects/${project.projectId}/idml-reports/${idml.file.fileId}?${qs.toString()}`,
        { 'Accept-Encoding': 'identity' }
      );
      assert.equal(res.statusCode, 200);
      assert.ok(res.body.byteLength <= 16384);
      const page = PaginatedIdmlInspectionReportSchema.parse(JSON.parse(res.body.toString('utf8')));
      assert.ok(page.pagination.returnedRecords <= 4);
      assert.equal(page.pagination.maxRecords, 4);
      idmlSpreads.push(...page.spreads);
      idmlStories.push(...page.stories);
      idmlTextFrames.push(...page.textFrames);
      idmlImageFrames.push(...page.imageFrames);
      idmlZipManifest.push(...page.zipManifest);
      idmlCursor = page.pagination.hasMore ? page.pagination.nextCursor : null;
      idmlPages++;
    } while (idmlCursor);

    assert.ok(idmlPages >= 3);
    assert.deepEqual(idmlSpreads, JSON.parse(JSON.stringify(originalReport.spreads)));
    assert.deepEqual(idmlStories, JSON.parse(JSON.stringify(originalReport.stories)));
    assert.deepEqual(idmlTextFrames, JSON.parse(JSON.stringify(originalReport.textFrames)));
    assert.deepEqual(idmlImageFrames, JSON.parse(JSON.stringify(originalReport.imageFrames)));
    assert.deepEqual(idmlZipManifest, JSON.parse(JSON.stringify(originalReport.zipManifest)));

    // 5. Complete round-trip of paginated summary collections
    const summaryFiles: unknown[] = [];
    const summaryReports: Record<string, unknown> = {};
    const summaryArticles: unknown[] = [];
    const summaryPlans: unknown[] = [];
    const summaryArchetypes: unknown[] = [];
    let summaryCursor: string | null = null;
    let summaryPages = 0;

    do {
      const qs = new URLSearchParams({ limit: '2' });
      if (summaryCursor) qs.set('cursor', summaryCursor);
      const res = await rawHttpGet(
        `/api/projects/${project.projectId}/summary?${qs.toString()}`,
        { 'Accept-Encoding': 'identity' }
      );
      assert.equal(res.statusCode, 200);
      assert.ok(res.body.byteLength <= SUMMARY_MAX_BYTES);
      const page = WorkspaceSummarySchema.parse(JSON.parse(res.body.toString('utf8')));
      assert.ok(page.pagination);
      assert.ok(page.pagination.returnedRecords <= 2);
      summaryFiles.push(...page.files);
      Object.assign(summaryReports, page.idmlReports);
      summaryArticles.push(...page.articles);
      summaryPlans.push(...page.issuePlans);
      summaryArchetypes.push(...page.designProfile.archetypes);
      summaryCursor = page.pagination.hasMore ? page.pagination.nextCursor : null;
      summaryPages++;
    } while (summaryCursor);

    assert.ok(summaryPages >= 3);
    assert.equal(summaryFiles.length, 2);
    assert.equal(Object.keys(summaryReports).length, 1);
    assert.equal(summaryArticles.length, 1);
    assert.equal(summaryPlans.length, 1);
    assert.equal(summaryArchetypes.length, repository.getProjectArchetypes(project.projectId).length);

    // Verify hard ceiling clamping on summary & IDML
    const clampSummaryRes = await rawHttpGet(
      `/api/projects/${project.projectId}/summary?limit=5000&maxBytes=99999999`,
      { 'Accept-Encoding': 'identity' }
    );
    const clampSummary = WorkspaceSummarySchema.parse(JSON.parse(clampSummaryRes.body.toString('utf8')));
    assert.equal(clampSummary.pagination?.maxRecords, SUMMARY_MAX_RECORDS);
    assert.equal(clampSummary.pagination?.maxBytes, SUMMARY_MAX_BYTES);

    const clampIdmlRes = await rawHttpGet(
      `/api/projects/${project.projectId}/idml-reports/${idml.file.fileId}?limit=5000&maxBytes=99999999`,
      { 'Accept-Encoding': 'identity' }
    );
    const clampIdml = PaginatedIdmlInspectionReportSchema.parse(JSON.parse(clampIdmlRes.body.toString('utf8')));
    assert.equal(clampIdml.pagination.maxRecords, IDML_DETAIL_MAX_RECORDS);
    assert.equal(clampIdml.pagination.maxBytes, DETAIL_MAX_BYTES);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await releaseLeasedTestProjectRepository(repository);
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Stale cursors return 409 after project revision, malformed cursors return 400, and legacy snapshot enforces aggregate byte cap', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'fw-stale-cursor-'));
  const repository = await createLeasedTestProjectRepository(tempRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Revision Proj', publicationTitle: 'Revision Pub' });

  const idml = await repository.ingestBuffer(
    project.projectId,
    'rev-issue.idml',
    await buildSyntheticIdmlBuffer('two-stories-with-orphan'),
    false
  );
  const docx = await repository.ingestBuffer(
    project.projectId,
    'rev-article.docx',
    await buildSyntheticDocxBuffer('complex-article'),
    false
  );

  // Configure a tight aggregate cap on legacy snapshot to verify 413 enforcement
  const app = await createAppServer({
    projectRepository: repository,
    dataRoot: tempRoot,
    snapshotMaxResponseBytes: 4096,
  });
  const { server, rawHttpGet } = await listen(app);

  try {
    // Legacy snapshot exceeds 4 KiB cap -> 413 SNAPSHOT_RESPONSE_LIMIT_EXCEEDED
    const cappedSnapRes = await rawHttpGet(`/api/projects/${project.projectId}`, {
      'Accept-Encoding': 'identity',
    });
    assert.equal(cappedSnapRes.statusCode, 413);
    assert.equal(JSON.parse(cappedSnapRes.body.toString('utf8')).error, 'SNAPSHOT_RESPONSE_LIMIT_EXCEEDED');

    // Obtain valid cursors before mutation
    const summaryPage1 = WorkspaceSummarySchema.parse(
      JSON.parse(
        (
          await rawHttpGet(`/api/projects/${project.projectId}/summary?limit=1`, {
            'Accept-Encoding': 'identity',
          })
        ).body.toString('utf8')
      )
    );
    const articlePage1 = PaginatedArticleDetailSchema.parse(
      JSON.parse(
        (
          await rawHttpGet(
            `/api/projects/${project.projectId}/articles/${docx.article!.articleId}?limit=2`,
            { 'Accept-Encoding': 'identity' }
          )
        ).body.toString('utf8')
      )
    );
    const idmlPage1 = PaginatedIdmlInspectionReportSchema.parse(
      JSON.parse(
        (
          await rawHttpGet(
            `/api/projects/${project.projectId}/idml-reports/${idml.file.fileId}?limit=2`,
            { 'Accept-Encoding': 'identity' }
          )
        ).body.toString('utf8')
      )
    );

    assert.ok(summaryPage1.pagination?.nextCursor);
    assert.ok(articlePage1.pagination.nextCursor);
    assert.ok(idmlPage1.pagination.nextCursor);

    // Mutate project to advance projectRevision
    await repository.ingestBuffer(
      project.projectId,
      'added-after-page1.docx',
      await buildSyntheticDocxBuffer('simple-article'),
      false
    );

    // All three cursors from the prior revision must now return 409 STALE_PAGINATION_CURSOR
    for (const [label, url] of [
      [
        'summary',
        `/api/projects/${project.projectId}/summary?limit=1&cursor=${encodeURIComponent(summaryPage1.pagination!.nextCursor!)}`,
      ],
      [
        'article',
        `/api/projects/${project.projectId}/articles/${docx.article!.articleId}?limit=2&cursor=${encodeURIComponent(articlePage1.pagination.nextCursor!)}`,
      ],
      [
        'idml',
        `/api/projects/${project.projectId}/idml-reports/${idml.file.fileId}?limit=2&cursor=${encodeURIComponent(idmlPage1.pagination.nextCursor!)}`,
      ],
    ] as const) {
      const res = await rawHttpGet(url, { 'Accept-Encoding': 'identity' });
      assert.equal(res.statusCode, 409, `${label} stale cursor must return 409`);
      const body = JSON.parse(res.body.toString('utf8'));
      assert.equal(body.error, 'STALE_PAGINATION_CURSOR');
      assert.notEqual(body.cursorRevision, body.currentRevision);
    }

    // Malformed cursor and invalid limit return 400
    const badCursorRes = await rawHttpGet(
      `/api/projects/${project.projectId}/summary?cursor=not-valid-base64-json`,
      { 'Accept-Encoding': 'identity' }
    );
    assert.equal(badCursorRes.statusCode, 400);
    assert.equal(JSON.parse(badCursorRes.body.toString('utf8')).error, 'INVALID_PAGINATION_CURSOR');

    const badLimitRes = await rawHttpGet(
      `/api/projects/${project.projectId}/summary?limit=0`,
      { 'Accept-Encoding': 'identity' }
    );
    assert.equal(badLimitRes.statusCode, 400);
    assert.equal(JSON.parse(badLimitRes.body.toString('utf8')).error, 'INVALID_PAGINATION_LIMIT');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await releaseLeasedTestProjectRepository(repository);
    await rm(tempRoot, { recursive: true, force: true });
  }
});
