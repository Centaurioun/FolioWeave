import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import http, { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import JSZip from 'jszip';
import { ProjectRepository } from '../src/server/repository.ts';
import { acquireProjectWriterLease, bindProjectRepository } from '../src/server/writer-authority.ts';
import { createAppServer } from '../server.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function toMB(bytes: number): number {
  return round2(bytes / (1024 * 1024));
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function rawHttpGet(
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

async function buildMultiSpreadIdml(pageCount: number, issueTag: string): Promise<Buffer> {
  const spreadCount = pageCount / 2;
  const zip = new JSZip();
  const pinnedDate = new Date('2000-01-01T00:00:00.000Z');
  const put = (filePath: string, content: string, store = false) => {
    zip.file(filePath, content, {
      date: pinnedDate,
      compression: store ? 'STORE' : 'DEFLATE',
    });
  };

  put('mimetype', 'application/vnd.adobe.indesign-idml-package', true);
  put(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="designmap.xml" media-type="text/xml"/></rootfiles>
</container>`
  );
  put(
    'Resources/Styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Styles xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <RootParagraphStyleGroup Self="u_pstyle_root">
    <ParagraphStyle Self="ParagraphStyle/Baslik_Ana" Name="Baslik_Ana" PointSize="28"><Properties><AppliedFont type="string">Fraunces</AppliedFont><Leading type="unit">32</Leading></Properties></ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Govde_Metin" Name="Govde_Metin" PointSize="9.5"><Properties><AppliedFont type="string">Source Serif 4</AppliedFont><Leading type="unit">13.5</Leading></Properties></ParagraphStyle>
  </RootParagraphStyleGroup>
  <RootCharacterStyleGroup Self="u_cstyle_root"><CharacterStyle Self="CharacterStyle/$ID/[No character style]" Name="$ID/[No character style]"/></RootCharacterStyleGroup>
  <RootObjectStyleGroup Self="u_ostyle_root"><ObjectStyle Self="ObjectStyle/Metin_Sutunu" Name="Metin_Sutunu"/></RootObjectStyleGroup>
</idPkg:Styles>`
  );
  put(
    'Resources/Graphic.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Graphic xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Color Self="Color/Paper" Name="Paper" Model="Process" Space="CMYK" ColorValue="0 0 0 0"/>
  <Color Self="Color/Black" Name="Black" Model="Process" Space="CMYK" ColorValue="0 0 0 100"/>
</idPkg:Graphic>`
  );
  put(
    'Resources/Fonts.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Fonts xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <FontFamily Self="di1" Name="Fraunces"><Font Self="di2" FontFamily="di1" Name="Fraunces Regular" PostScriptName="Synth-Fraunces" Status="NotAvailable" FontStyleName="Regular" FontType="Unknown"/></FontFamily>
  <FontFamily Self="di3" Name="Source Serif 4"><Font Self="di4" FontFamily="di3" Name="Source Serif 4 Regular" PostScriptName="Synth-SourceSerif4" Status="NotAvailable" FontStyleName="Regular" FontType="Unknown"/></FontFamily>
</idPkg:Fonts>`
  );

  const spreadRefs: string[] = [];
  const storyIds: string[] = [];
  for (let s = 1; s <= spreadCount; s++) {
    const leftPage = (s - 1) * 2 + 1;
    const rightPage = leftPage + 1;
    const spreadId = `u_${issueTag}_sp_${s}`;
    const storyLeft = `story_${issueTag}_p${leftPage}`;
    const storyRight = `story_${issueTag}_p${rightPage}`;
    spreadRefs.push(`  <idPkg:Spread src="Spreads/Spread_${spreadId}.xml"/>`);
    storyIds.push(storyLeft, storyRight);
    put(
      `Spreads/Spread_${spreadId}.xml`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="${spreadId}" PageCount="2" BindingLocation="1">
    <Page Self="u_${issueTag}_pg_${leftPage}" Name="${leftPage}" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 -595.28 0"/>
    <Page Self="u_${issueTag}_pg_${rightPage}" Name="${rightPage}" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="tf_${issueTag}_p${leftPage}" ParentStory="${storyLeft}" PreviousTextFrame="n" NextTextFrame="n" Visible="true" ItemLayer="layer_body" GeometricBounds="48 -553 760 -36" ItemTransform="1 0 0 1 0 0"><TextFramePreference TextColumnCount="2"/></TextFrame>
    <TextFrame Self="tf_${issueTag}_p${rightPage}" ParentStory="${storyRight}" PreviousTextFrame="n" NextTextFrame="n" Visible="true" ItemLayer="layer_body" GeometricBounds="48 36 760 553" ItemTransform="1 0 0 1 0 0"><TextFramePreference TextColumnCount="2"/></TextFrame>
    <Rectangle Self="img_${issueTag}_p${leftPage}" Visible="true" ItemLayer="layer_body" GeometricBounds="48 -553 320 -36" ItemTransform="1 0 0 1 0 0"><Image Self="img_inner_${issueTag}_${leftPage}"><Link Self="link_${issueTag}_${leftPage}" LinkResourceURI="file:///synthetic/${issueTag}_${leftPage}.jpg"/></Image></Rectangle>
  </Spread>
</idPkg:Spread>`
    );
    for (const [pageNum, sid] of [
      [leftPage, storyLeft],
      [rightPage, storyRight],
    ] as const) {
      put(
        `Stories/Story_${sid}.xml`,
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="${sid}">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana"><CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]"><Content>Sentetik Sayi ${issueTag} Sayfa ${pageNum}</Content></CharacterStyleRange></ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin"><CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]"><Content>Anadolu mimarlik ve tipografi arsivinden olusturulan sentetik govde metni ornegi ${issueTag}-${pageNum}.</Content></CharacterStyleRange></ParagraphStyleRange>
  </Story>
</idPkg:Story>`
      );
    }
  }

  put(
    'designmap.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0" StoryList="${storyIds.join(' ')}">
  <idPkg:Graphic src="Resources/Graphic.xml"/>
  <idPkg:Fonts src="Resources/Fonts.xml"/>
  <idPkg:Styles src="Resources/Styles.xml"/>
${spreadRefs.join('\n')}
${storyIds.map((id) => `  <idPkg:Story src="Stories/Story_${id}.xml"/>`).join('\n')}
</Document>`
  );

  return zip.generateAsync({ type: 'nodebuffer' });
}

async function buildLargeSyntheticDocx(articleIndex: number, paragraphCount = 30): Promise<Buffer> {
  const base = await buildSyntheticDocxBuffer('simple-article');
  const zip = await JSZip.loadAsync(base);
  const paragraphs = Array.from({ length: paragraphCount }, (_, p) =>
    `<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Makale ${articleIndex} paragraf ${p + 1}: İstanbul, İzmir ve Ankara kıyı şeritlerinde erken Cumhuriyet dönemi dergi tipografisi, sütun ızgarası, satır aralığı ve baskı öncesi kalite denetimi üzerine uzun sentetik editoryal metin bloğu.</w:t></w:r></w:p>`
  ).join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Sentetik Makale ${articleIndex} — Tipografik Bellek</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Subtitle"/></w:pPr><w:r><w:t>Sayı performansı kıyaslaması için çok paragraflı sentetik yazma</w:t></w:r></w:p>
    ${paragraphs}
  </w:body>
</w:document>`;
  zip.file('word/document.xml', xml);
  return zip.generateAsync({ type: 'nodebuffer' });
}

interface ScenarioConfig {
  label: string;
  idmlCount: number;
  idmlPages: number;
  articlesPerIssue: number;
  paragraphsPerArticle: number;
}

async function fetchAllPaginated(
  baseUrl: string,
  basePath: string,
  acceptEncoding: string,
  extraHeaders: Record<string, string> = {}
): Promise<{
  pageCount: number;
  maxPageRawBytes: number;
  totalRawBytes: number;
  maxPageWireBytes: number;
  totalWireBytes: number;
  elapsedMs: number;
}> {
  let cursor: string | null = null;
  let pageCount = 0;
  let maxPageRawBytes = 0;
  let totalRawBytes = 0;
  let maxPageWireBytes = 0;
  let totalWireBytes = 0;
  const start = performance.now();

  do {
    const reqPath = cursor ? `${basePath}?cursor=${encodeURIComponent(cursor)}` : basePath;
    const res = await rawHttpGet(baseUrl, reqPath, { 'Accept-Encoding': acceptEncoding, ...extraHeaders });
    if (res.statusCode !== 200) {
      throw new Error(`Expected 200 for ${reqPath}, got ${res.statusCode}`);
    }
    const wireBytes = res.body.byteLength;
    const rawBuf = res.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(res.body) : res.body;
    const rawBytes = rawBuf.byteLength;
    maxPageWireBytes = Math.max(maxPageWireBytes, wireBytes);
    totalWireBytes += wireBytes;
    maxPageRawBytes = Math.max(maxPageRawBytes, rawBytes);
    totalRawBytes += rawBytes;
    const parsed = JSON.parse(rawBuf.toString('utf8')) as {
      pagination?: { hasMore: boolean; nextCursor: string | null };
    };
    cursor = parsed.pagination?.hasMore ? parsed.pagination.nextCursor : null;
    pageCount++;
  } while (cursor);

  return {
    pageCount,
    maxPageRawBytes,
    totalRawBytes,
    maxPageWireBytes,
    totalWireBytes,
    elapsedMs: round2(performance.now() - start),
  };
}

async function runScenario(config: ScenarioConfig) {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), `fw-summary-bench-${config.label}-`));
  const lease = await acquireProjectWriterLease(tempRoot, {
    createRoot: true,
    adjustRootPermissions: false,
  });
  const repository = new ProjectRepository(path.join(tempRoot, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  const project = repository.createProject({
    name: `Benchmark ${config.label}`,
    publicationTitle: 'FolioWeave Synthetic Quarterly',
  });

  try {
    let firstIdmlFileId = '';
    let firstArticleId = '';

    for (let i = 1; i <= config.idmlCount; i++) {
      const idmlBuf = await buildMultiSpreadIdml(config.idmlPages, `issue${i}`);
      const idmlRes = await repository.ingestBuffer(
        project.projectId,
        `synthetic_issue_${i}_${config.idmlPages}p.idml`,
        idmlBuf,
        true
      );
      if (!firstIdmlFileId) firstIdmlFileId = idmlRes.file.fileId;
      for (let a = 1; a <= config.articlesPerIssue; a++) {
        const idx = (i - 1) * config.articlesPerIssue + a;
        const docxBuf = await buildLargeSyntheticDocx(idx, config.paragraphsPerArticle);
        const docxRes = await repository.ingestBuffer(
          project.projectId,
          `synthetic_article_${idx}.docx`,
          docxBuf,
          true
        );
        if (!firstArticleId && docxRes.article) firstArticleId = docxRes.article.articleId;
      }
    }

    const app = await createAppServer({
      projectRepository: repository,
      dataRoot: tempRoot,
      approvalHmacKey: 'benchmark-only-synthetic-hmac-key-32-bytes',
    });
    const server: Server = createServer(app as unknown as import('node:http').RequestListener);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Failed to bind benchmark server');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const authHeaders = { 'X-FolioWeave-Local-Token': String(app.locals.localApiToken) };

    try {
      // Warmup
      repository.getWorkspaceSummaryPage(project.projectId);

      let peakHeapBytes = process.memoryUsage().heapUsed;
      let peakRssBytes = process.memoryUsage().rss;
      const sampleMemory = () => {
        const mem = process.memoryUsage();
        if (mem.heapUsed > peakHeapBytes) peakHeapBytes = mem.heapUsed;
        if (mem.rss > peakRssBytes) peakRssBytes = mem.rss;
      };

      const eld = monitorEventLoopDelay({ resolution: 10 });
      eld.enable();

      // 1. Legacy snapshot HTTP check (capped at 1 MiB -> returns 413 on large workspaces)
      const legacySnapshotRes = await rawHttpGet(
        baseUrl,
        `/api/projects/${encodeURIComponent(project.projectId)}`,
        { 'Accept-Encoding': 'identity', ...authHeaders }
      );
      sampleMemory();
      const legacySnapshotGzipRes = await rawHttpGet(
        baseUrl,
        `/api/projects/${encodeURIComponent(project.projectId)}`,
        { 'Accept-Encoding': 'gzip', ...authHeaders }
      );
      sampleMemory();

      // 2. Paginated summary benchmark (5 full HTTP runs with gzip)
      const summaryLatenciesMs: number[] = [];
      let lastSummaryStats = await fetchAllPaginated(
        baseUrl,
        `/api/projects/${encodeURIComponent(project.projectId)}/summary`,
        'gzip',
        authHeaders
      );
      sampleMemory();
      for (let r = 0; r < 5; r++) {
        lastSummaryStats = await fetchAllPaginated(
          baseUrl,
          `/api/projects/${encodeURIComponent(project.projectId)}/summary`,
          'gzip',
          authHeaders
        );
        summaryLatenciesMs.push(lastSummaryStats.elapsedMs);
        sampleMemory();
      }

      // 3. Paginated article detail benchmark
      const articleDetailStats = await fetchAllPaginated(
        baseUrl,
        `/api/projects/${encodeURIComponent(project.projectId)}/articles/${encodeURIComponent(firstArticleId)}`,
        'gzip',
        authHeaders
      );
      sampleMemory();

      // 4. Paginated IDML report detail benchmark
      const idmlDetailStats = await fetchAllPaginated(
        baseUrl,
        `/api/projects/${encodeURIComponent(project.projectId)}/idml-reports/${encodeURIComponent(firstIdmlFileId)}`,
        'gzip',
        authHeaders
      );
      sampleMemory();

      eld.disable();

      const nsToMs = (ns: number) => round2(ns / 1e6);
      const legacyRawBytes =
        legacySnapshotRes.statusCode === 200 ? legacySnapshotRes.body.byteLength : null;
      const legacyGzipBytes =
        legacySnapshotGzipRes.statusCode === 200 ? legacySnapshotGzipRes.body.byteLength : null;

      return {
        label: config.label,
        idmlCount: config.idmlCount,
        idmlPagesEach: config.idmlPages,
        articleCount: config.idmlCount * config.articlesPerIssue,
        paragraphsPerArticle: config.paragraphsPerArticle,
        legacySnapshot: {
          httpStatus: legacySnapshotRes.statusCode,
          rawBytes: legacyRawBytes,
          rawKB: legacyRawBytes !== null ? round2(legacyRawBytes / 1024) : null,
          gzipBytes: legacyGzipBytes,
          gzipKB: legacyGzipBytes !== null ? round2(legacyGzipBytes / 1024) : null,
        },
        summaryPaginated: {
          pageCount: lastSummaryStats.pageCount,
          maxPageRawBytes: lastSummaryStats.maxPageRawBytes,
          maxPageRawKB: round2(lastSummaryStats.maxPageRawBytes / 1024),
          totalRawBytes: lastSummaryStats.totalRawBytes,
          totalRawKB: round2(lastSummaryStats.totalRawBytes / 1024),
          maxPageGzipBytes: lastSummaryStats.maxPageWireBytes,
          totalGzipBytes: lastSummaryStats.totalWireBytes,
          totalGzipKB: round2(lastSummaryStats.totalWireBytes / 1024),
          medianTraversalMs: round2(median(summaryLatenciesMs)),
        },
        articleDetailPaginated: {
          pageCount: articleDetailStats.pageCount,
          maxPageRawBytes: articleDetailStats.maxPageRawBytes,
          maxPageRawKB: round2(articleDetailStats.maxPageRawBytes / 1024),
          totalRawBytes: articleDetailStats.totalRawBytes,
          totalGzipBytes: articleDetailStats.totalWireBytes,
          elapsedMs: articleDetailStats.elapsedMs,
        },
        idmlDetailPaginated: {
          pageCount: idmlDetailStats.pageCount,
          maxPageRawBytes: idmlDetailStats.maxPageRawBytes,
          maxPageRawKB: round2(idmlDetailStats.maxPageRawBytes / 1024),
          totalRawBytes: idmlDetailStats.totalRawBytes,
          totalGzipBytes: idmlDetailStats.totalWireBytes,
          elapsedMs: idmlDetailStats.elapsedMs,
        },
        rawReductionVsLegacyPct:
          legacyRawBytes !== null
            ? round2((1 - lastSummaryStats.totalRawBytes / legacyRawBytes) * 100)
            : null,
        memory: {
          peakHeapUsedMB: toMB(peakHeapBytes),
          peakRssMB: toMB(peakRssBytes),
        },
        eventLoopDelayMs: {
          mean: nsToMs(eld.mean),
          p95: nsToMs(eld.percentile(95)),
          p99: nsToMs(eld.percentile(99)),
          max: nsToMs(eld.max),
        },
      };
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await lease.release();
    await rm(tempRoot, { recursive: true, force: true });
  }
}

async function main() {
  const scenarios: ScenarioConfig[] = [
    {
      label: '1-issue-baseline',
      idmlCount: 1,
      idmlPages: 64,
      articlesPerIssue: 12,
      paragraphsPerArticle: 30,
    },
    {
      label: '3-issue-baseline',
      idmlCount: 3,
      idmlPages: 64,
      articlesPerIssue: 12,
      paragraphsPerArticle: 30,
    },
    {
      label: '6-issue-large-workspace',
      idmlCount: 6,
      idmlPages: 64,
      articlesPerIssue: 12,
      paragraphsPerArticle: 30,
    },
    {
      label: 'single-large-detail',
      idmlCount: 1,
      idmlPages: 192,
      articlesPerIssue: 1,
      paragraphsPerArticle: 350,
    },
  ];

  const results = [];
  for (const scenario of scenarios) {
    results.push(await runScenario(scenario));
  }
  console.log(JSON.stringify({ benchmark: 'workspace-bounded-pagination', results }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
