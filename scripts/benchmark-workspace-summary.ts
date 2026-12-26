import { performance } from 'node:perf_hooks';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import JSZip from 'jszip';
import { ProjectRepository } from '../src/server/repository.ts';
import { createAppServer } from '../server.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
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

async function runScenario(issueCount: number) {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), `fw-summary-bench-${issueCount}-`));
  const repository = new ProjectRepository(path.join(tempRoot, 'projects-v1'));
  await repository.ensureInitialized();
  const project = repository.createProject({
    name: `Benchmark ${issueCount}-Issue Workspace`,
    publicationTitle: 'FolioWeave Synthetic Quarterly',
  });

  try {
    for (let i = 1; i <= issueCount; i++) {
      const idmlBuf = await buildMultiSpreadIdml(64, `issue${i}`);
      await repository.ingestBuffer(project.projectId, `synthetic_issue_${i}_64p.idml`, idmlBuf, true);
      for (let a = 1; a <= 12; a++) {
        const idx = (i - 1) * 12 + a;
        const docxBuf = await buildLargeSyntheticDocx(idx, 30);
        await repository.ingestBuffer(project.projectId, `synthetic_article_${idx}.docx`, docxBuf, true);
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

    try {
      // Warmup
      repository.getWorkspaceSnapshot(project.projectId);
      repository.getWorkspaceSummary(project.projectId);

      const runs = 15;
      const snapshotTimes: number[] = [];
      const summaryTimes: number[] = [];
      let snapshotJson = '';
      let summaryJson = '';

      for (let r = 0; r < runs; r++) {
        const t0 = performance.now();
        snapshotJson = JSON.stringify(repository.getWorkspaceSnapshot(project.projectId));
        snapshotTimes.push(performance.now() - t0);

        const t1 = performance.now();
        summaryJson = JSON.stringify(repository.getWorkspaceSummary(project.projectId));
        summaryTimes.push(performance.now() - t1);
      }

      const snapshotRawBytes = Buffer.byteLength(snapshotJson, 'utf8');
      const summaryRawBytes = Buffer.byteLength(summaryJson, 'utf8');
      const snapshotGzipBytes = zlib.gzipSync(Buffer.from(snapshotJson, 'utf8')).byteLength;
      const summaryGzipBytes = zlib.gzipSync(Buffer.from(summaryJson, 'utf8')).byteLength;

      // Verify HTTP wire sizes as well
      const httpSnapshotRes = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(project.projectId)}`, {
        headers: { 'Accept-Encoding': 'identity' },
      });
      const httpSummaryRes = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(project.projectId)}/summary`, {
        headers: { 'Accept-Encoding': 'identity' },
      });
      const httpSnapshotBytes = Buffer.byteLength(await httpSnapshotRes.text(), 'utf8');
      const httpSummaryBytes = Buffer.byteLength(await httpSummaryRes.text(), 'utf8');

      return {
        issueCount,
        idmlCount: issueCount,
        articleCount: issueCount * 12,
        snapshot: {
          rawBytes: snapshotRawBytes,
          rawKB: round2(snapshotRawBytes / 1024),
          gzipBytes: snapshotGzipBytes,
          gzipKB: round2(snapshotGzipBytes / 1024),
          httpUncompressedBytes: httpSnapshotBytes,
          buildAndSerializeMedianMs: round2(median(snapshotTimes)),
        },
        summary: {
          rawBytes: summaryRawBytes,
          rawKB: round2(summaryRawBytes / 1024),
          gzipBytes: summaryGzipBytes,
          gzipKB: round2(summaryGzipBytes / 1024),
          httpUncompressedBytes: httpSummaryBytes,
          buildAndSerializeMedianMs: round2(median(summaryTimes)),
        },
        rawReductionPct: round2((1 - summaryRawBytes / snapshotRawBytes) * 100),
        gzipReductionPct: round2((1 - summaryGzipBytes / snapshotGzipBytes) * 100),
      };
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

async function main() {
  const results = [await runScenario(1), await runScenario(3)];
  console.log(JSON.stringify({ benchmark: 'workspace-snapshot-vs-summary', results }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
