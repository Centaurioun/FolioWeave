import { performance } from 'node:perf_hooks';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import JSZip from 'jszip';
import { ProjectRepository } from '../src/server/repository.ts';
import { acquireProjectWriterLease, bindProjectRepository } from '../src/server/writer-authority.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { createAppServer } from '../server.ts';

interface LatencyStats {
  minMs: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function summarize(samples: number[]): LatencyStats {
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  const median =
    n % 2 === 1 ? sorted[Math.floor(n / 2)]! : (sorted[n / 2 - 1]! + sorted[n / 2]!) / 2;
  const p95Index = Math.min(n - 1, Math.max(0, Math.ceil(0.95 * n) - 1));
  return {
    minMs: round2(sorted[0]!),
    medianMs: round2(median),
    p95Ms: round2(sorted[p95Index]!),
    maxMs: round2(sorted[n - 1]!),
  };
}

async function build48SpreadSyntheticIdml(label: string): Promise<Buffer> {
  const spreadCount = 48;
  const pageCount = spreadCount * 2;
  const zip = new JSZip();
  const pinnedDate = new Date('2000-01-01T00:00:00.000Z');
  const put = (filePath: string, content: string, store = false) => {
    zip.file(filePath, content, { date: pinnedDate, compression: store ? 'STORE' : 'DEFLATE' });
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
    <ParagraphStyle Self="ParagraphStyle/Baslik_Ana" Name="Baslik_Ana" PointSize="28"/>
    <ParagraphStyle Self="ParagraphStyle/Govde_Metin" Name="Govde_Metin" PointSize="9.5"/>
  </RootParagraphStyleGroup>
  <RootCharacterStyleGroup Self="u_cstyle_root">
    <CharacterStyle Self="CharacterStyle/$ID/[No character style]" Name="$ID/[No character style]"/>
  </RootCharacterStyleGroup>
  <RootObjectStyleGroup Self="u_ostyle_root">
    <ObjectStyle Self="ObjectStyle/Metin_Sutunu" Name="Metin_Sutunu"/>
  </RootObjectStyleGroup>
</idPkg:Styles>`
  );
  put(
    'Resources/Graphic.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Graphic xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Color Self="Color/Black" Name="Black" Model="Process" Space="CMYK" ColorValue="0 0 0 100"/>
</idPkg:Graphic>`
  );
  put(
    'Resources/Fonts.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Fonts xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <FontFamily Self="di1" Name="Source Serif 4"><Font Self="di2" FontFamily="di1" Name="Source Serif 4 Regular" PostScriptName="Synth-SourceSerif4" Status="NotAvailable" FontStyleName="Regular" FontType="Unknown"/></FontFamily>
</idPkg:Fonts>`
  );

  const spreadRefs: string[] = [];
  const storyIds: string[] = [];

  for (let s = 1; s <= spreadCount; s++) {
    const leftPage = (s - 1) * 2 + 1;
    const rightPage = leftPage + 1;
    const spreadId = `u_${label}_sp_${s}`;
    const storyLeft = `story_${label}_p${leftPage}`;
    const storyRight = `story_${label}_p${rightPage}`;
    spreadRefs.push(`  <idPkg:Spread src="Spreads/Spread_${spreadId}.xml"/>`);
    storyIds.push(storyLeft, storyRight);

    put(
      `Spreads/Spread_${spreadId}.xml`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="${spreadId}" PageCount="2" BindingLocation="1">
    <Page Self="u_pg_${leftPage}" Name="${leftPage}" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 -595.28 0"/>
    <Page Self="u_pg_${rightPage}" Name="${rightPage}" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="tf_p${leftPage}" ParentStory="${storyLeft}" PreviousTextFrame="n" NextTextFrame="n" Visible="true" ItemLayer="layer_body" GeometricBounds="48 -553 760 -36" ItemTransform="1 0 0 1 0 0">
      <TextFramePreference TextColumnCount="2"/>
    </TextFrame>
    <TextFrame Self="tf_p${rightPage}" ParentStory="${storyRight}" PreviousTextFrame="n" NextTextFrame="n" Visible="true" ItemLayer="layer_body" GeometricBounds="48 36 760 553" ItemTransform="1 0 0 1 0 0">
      <TextFramePreference TextColumnCount="2"/>
    </TextFrame>
  </Spread>
</idPkg:Spread>`
    );

    for (const [pageNum, sid] of [[leftPage, storyLeft], [rightPage, storyRight]] as const) {
      put(
        `Stories/Story_${sid}.xml`,
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="${sid}">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]"><Content>Sayfa ${pageNum}: Başlık</Content></CharacterStyleRange>
    </ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]"><Content>İstanbul ve Iğdır ekseninde sentetik dergi gövde metni.</Content></CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`
      );
    }
  }

  const storyRefs = storyIds.map((id) => `  <idPkg:Story src="Stories/Story_${id}.xml"/>`).join('\n');
  put(
    'designmap.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0" Self="d">
  <Layer Self="layer_body" Name="Metin" Visible="true" Locked="false"/>
  <DocumentPreference PageHeight="841.89" PageWidth="595.28" FacingPages="true" PagesPerDocument="${pageCount}"/>
  <idPkg:Graphic src="Resources/Graphic.xml"/>
  <idPkg:Fonts src="Resources/Fonts.xml"/>
  <idPkg:Styles src="Resources/Styles.xml"/>
${spreadRefs.join('\n')}
  <StoryList>${storyIds.join(' ')}</StoryList>
${storyRefs}
</Document>`
  );

  return zip.generateAsync({ type: 'nodebuffer' });
}

async function build40ParagraphSyntheticDocx(articleIndex: number): Promise<Buffer> {
  const zip = new JSZip();
  const pinnedDate = new Date('2000-01-01T00:00:00.000Z');
  const put = (filePath: string, content: string) => {
    zip.file(filePath, content, { date: pinnedDate, compression: 'DEFLATE' });
  };

  const paragraphs: string[] = [
    `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Makale ${articleIndex}: Çağdaş Mimarlık ve Tipografi</w:t></w:r></w:p>`,
  ];
  for (let p = 1; p < 40; p++) {
    paragraphs.push(
      `<w:p><w:r><w:t>Paragraf ${p} (Makale ${articleIndex}): İstanbul, İzmir ve Iğdır ölçeğinde yürütülen editoryal mizanpaj çözümlemesi, Türkçe şğüöçıİ karakterlerinin bütünlüğünü ve kaynak blok sırasını koruyarak yapısal planlama verisi üretir.</w:t></w:r></w:p>`
    );
  }

  put(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );
  put(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );
  put(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${paragraphs.join('')}</w:body>
</w:document>`
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

function rawGet(baseUrl: string, reqPath: string, headers: Record<string, string>) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; bytes: number; elapsedMs: number }>((resolve, reject) => {
    const start = performance.now();
    const req = http.request(new URL(reqPath, baseUrl), { method: 'GET', headers }, (res) => {
      let bytes = 0;
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.byteLength;
      });
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          bytes,
          elapsedMs: performance.now() - start,
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function buildDocxFixtures(count: number): Promise<Buffer[]> {
  const docxBuffers: Buffer[] = [];
  for (let i = 1; i <= count; i++) {
    docxBuffers.push(await build40ParagraphSyntheticDocx(i));
  }
  return docxBuffers;
}

async function ingestProjectFixture(
  repo: ProjectRepository,
  projectIndex: number,
  idmlA: Buffer,
  idmlB: Buffer,
  docxBuffers: Buffer[]
): Promise<string> {
  const project = repo.createProject({
    name: `Bench Issue ${projectIndex}`,
    publicationTitle: `Dergi ${projectIndex}`,
  });
  await repo.ingestBuffer(project.projectId, `issue_${projectIndex}_a.idml`, idmlA, true);
  await repo.ingestBuffer(project.projectId, `issue_${projectIndex}_b.idml`, idmlB, true);
  for (let i = 0; i < docxBuffers.length; i++) {
    await repo.ingestBuffer(
      project.projectId,
      `issue_${projectIndex}_art_${i + 1}.docx`,
      docxBuffers[i]!,
      true
    );
  }
  return project.projectId;
}

async function seedBenchmarkRepository(repo: ProjectRepository, projectCount: number): Promise<string> {
  const idmlA = await build48SpreadSyntheticIdml('a');
  const idmlB = await build48SpreadSyntheticIdml('b');
  const docxBuffers = await buildDocxFixtures(20);
  const projectIds: string[] = [];
  for (let p = 1; p <= projectCount; p++) {
    const projectId = await ingestProjectFixture(repo, p, idmlA, idmlB, docxBuffers);
    projectIds.push(projectId);
  }
  return projectIds[0]!;
}

function measureSnapshotBuilds(repo: ProjectRepository, targetProjectId: string) {
  const tColdStart = performance.now();
  const coldSnapshot = repo.getWorkspaceSnapshot(targetProjectId)!;
  const coldMs = round2(performance.now() - tColdStart);

  const warmSamples: number[] = [];
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    repo.getWorkspaceSnapshot(targetProjectId);
    warmSamples.push(performance.now() - t0);
  }

  return {
    coldSnapshot,
    snapshotBuild: {
      coldMs,
      warm: summarize(warmSamples),
    },
  };
}

function measurePayloadCompression(coldSnapshot: NonNullable<ReturnType<ProjectRepository['getWorkspaceSnapshot']>>) {
  const fullJson = Buffer.from(JSON.stringify(coldSnapshot), 'utf8');
  const { archetypes: _omitted, ...compactPayload } = coldSnapshot;
  const compactJson = Buffer.from(JSON.stringify(compactPayload), 'utf8');
  const fullGzip = gzipSync(fullJson);
  const compactGzip = gzipSync(compactJson);
  const compactBrotli = brotliCompressSync(compactJson, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
  });

  return {
    rawFullBytes: fullJson.byteLength,
    rawCompactBytes: compactJson.byteLength,
    fullGzipBytes: fullGzip.byteLength,
    compactGzipBytes: compactGzip.byteLength,
    compactBrotliBytes: compactBrotli.byteLength,
    gzipReductionVsRawFullPct: round2((1 - compactGzip.byteLength / fullJson.byteLength) * 100),
    brotliReductionVsRawFullPct: round2((1 - compactBrotli.byteLength / fullJson.byteLength) * 100),
  };
}

async function measure304Latency(
  baseUrl: string,
  targetProjectId: string,
  etag: string,
  authHeaders: Record<string, string>
): Promise<LatencyStats> {
  const samples: number[] = [];
  for (let i = 0; i < 15; i++) {
    const res = await rawGet(baseUrl, `/api/projects/${targetProjectId}?projection=compact`, {
      'Accept-Encoding': 'gzip',
      'If-None-Match': etag,
      ...authHeaders,
    });
    if (res.status !== 304) {
      throw new Error(`Expected 304 Not Modified, got ${res.status}`);
    }
    samples.push(res.elapsedMs);
  }
  return summarize(samples);
}

async function measureHttpEndpoints(
  root: string,
  repo: ProjectRepository,
  targetProjectId: string
) {
  const artifacts = new LocalArtifactStore(path.join(root, 'artifacts'));
  await artifacts.load();
  const jobs = new NativeJobStore(path.join(root, 'jobs'));
  const app = await createAppServer({
    projectRepository: repo,
    artifactStore: artifacts,
    jobStore: jobs,
    dataRoot: path.join(root, 'data'),
  });
  const server = http.createServer(app as unknown as http.RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind benchmark server');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const authHeaders = { 'X-FolioWeave-Local-Token': String(app.locals.localApiToken) };

  try {
    const httpFull = await rawGet(baseUrl, `/api/projects/${targetProjectId}`, {
      'Accept-Encoding': 'identity',
      ...authHeaders,
    });
    const httpCompactGzip = await rawGet(baseUrl, `/api/projects/${targetProjectId}?projection=compact`, {
      'Accept-Encoding': 'gzip',
      ...authHeaders,
    });
    const httpCompactBr = await rawGet(baseUrl, `/api/projects/${targetProjectId}?projection=compact`, {
      'Accept-Encoding': 'br',
      ...authHeaders,
    });
    const etag = String(httpCompactGzip.headers['etag'] ?? '');
    const etag304Latency = await measure304Latency(baseUrl, targetProjectId, etag, authHeaders);

    return {
      fullUncompressedBytes: httpFull.bytes,
      compactGzipBytes: httpCompactGzip.bytes,
      compactBrotliBytes: httpCompactBr.bytes,
      etag304Latency,
    };
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

async function releaseBenchmarkRoot(
  lease: Awaited<ReturnType<typeof acquireProjectWriterLease>>,
  root: string
): Promise<void> {
  try {
    await lease.release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function benchmarkFixture(name: string, projectCount: number) {
  const root = mkdtempSync(path.join(os.tmpdir(), `fw-snapshot-bench-${name}-`));
  const lease = await acquireProjectWriterLease(root, {
    createRoot: true,
    adjustRootPermissions: false,
  });
  try {
    const repo = new ProjectRepository(path.join(root, 'projects-v1'));
    bindProjectRepository(lease, repo);
    await repo.ensureInitialized();

    const targetProjectId = await seedBenchmarkRepository(repo, projectCount);
    const { coldSnapshot, snapshotBuild } = measureSnapshotBuilds(repo, targetProjectId);
    const payloadBytes = measurePayloadCompression(coldSnapshot);
    const httpMetrics = await measureHttpEndpoints(root, repo, targetProjectId);

    return {
      fixture: name,
      projectCount,
      idmlsPerProject: 2,
      spreadsPerIdml: 48,
      docxPerProject: 20,
      paragraphsPerDocx: 40,
      snapshotBuild,
      payloadBytes,
      http: httpMetrics,
    };
  } finally {
    await releaseBenchmarkRoot(lease, root);
  }
}

async function main() {
  const oneIssue = await benchmarkFixture('1-issue', 1);
  const threeIssues = await benchmarkFixture('3-issue-multi-project', 3);
  console.log(
    JSON.stringify(
      {
        schemaVersion: 1,
        benchmarkId: 'workspace-snapshot-etag-compression-v1',
        measuredAt: new Date().toISOString(),
        environment: {
          nodeVersion: process.version,
          platform: os.platform(),
          arch: os.arch(),
          cpuModel: os.cpus()[0]?.model ?? 'unknown',
          cpuCount: os.cpus().length,
        },
        results: [oneIssue, threeIssues],
      },
      null,
      2
    )
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
