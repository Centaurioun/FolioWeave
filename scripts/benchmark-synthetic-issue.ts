import { performance } from 'node:perf_hooks';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import JSZip from 'jszip';
import {
  clearSharedIdmlSnapshotCache,
  getSharedIdmlSnapshotCacheStats,
  inspectIdmlBuffer,
} from '../packages/idml-core/src/index.ts';
import {
  composeIdmlStories,
  composeMultiFrameIdmlPackage,
} from '../packages/idml-core/src/composer/index.ts';
import {
  clearSharedValidatedDocxCache,
  compileDocxFidelity,
  getSharedValidatedDocxCacheStats,
  parseDocxBuffer,
} from '../packages/docx-core/src/index.ts';
import { extractPublicationLayoutFeatures } from '../packages/design-dna/src/index.ts';
import {
  SCHEMA_VERSION,
  type StructuredArticle,
  type UploadedFileRecord,
  type VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import { validateIssueCompositionOutput } from '../src/server/issue-composition-qc.ts';
import { buildIssueProductionOutput } from '../src/server/production-output.ts';
import { serverParsedArchiveCache } from '../src/server/parsed-archive-cache.ts';
import {
  DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
  analyzeStoryFlows,
  solveOverflowLayout,
  type EditorialFlowBlock,
  type LayoutFrameGeometry,
  type OccupiedFrame,
  type OverflowExpansionPolicy,
  type ReservedRegion,
} from '../packages/story-flow/src/index.ts';
import { ProjectRepository } from '../src/server/repository.ts';

interface SummaryStats {
  minMs: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
  samplesMs: number[];
}

interface StageTimings {
  ingestMs: number;
  multiArticleComposeMs: number;
  multiFrameComposeMs: number;
  qcMs: number;
  docxFidelityMs: number;
  bundleMs: number;
  designDnaMs: number;
  totalPipelineMs: number;
  rssBytes: number;
  heapUsedBytes: number;
}

interface MultiArticleBenchmarkResult {
  articleCount: number;
  pageCount: number;
  spreadCount: number;
  activeStoryCount: number;
  idmlBytes: number;
  totalDocxBytes: number;
  warmRuns: number;
  fixtureBuildMs: number;
  cold: StageTimings;
  warm: {
    ingest: SummaryStats;
    multiArticleCompose: SummaryStats;
    multiFrameCompose: SummaryStats;
    qc: SummaryStats;
    docxFidelity: SummaryStats;
    bundle: SummaryStats;
    designDna: SummaryStats;
    totalPipeline: SummaryStats;
    peakRssBytes: number;
    peakHeapUsedBytes: number;
  };
  cacheStatsAfterWarm: {
    idml: ReturnType<typeof getSharedIdmlSnapshotCacheStats>;
    docxArchive: ReturnType<typeof getSharedValidatedDocxCacheStats>;
  };
}

const DEFAULT_ARTICLE_COUNTS = [20, 50, 100];
const DEFAULT_WARM_RUNS = 3;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function summarize(samples: number[]): SummaryStats {
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  const median =
    n % 2 === 1
      ? sorted[Math.floor(n / 2)]!
      : (sorted[n / 2 - 1]! + sorted[n / 2]!) / 2;
  const p95Index = Math.min(n - 1, Math.max(0, Math.ceil(0.95 * n) - 1));
  return {
    minMs: round2(sorted[0]!),
    medianMs: round2(median),
    p95Ms: round2(sorted[p95Index]!),
    maxMs: round2(sorted[n - 1]!),
    samplesMs: samples.map(round2),
  };
}

function escapeXmlText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/**
 * Builds a deterministic synthetic DOCX buffer unique to `articleIndex` with
 * Turkish `tr-TR` editorial prose, bold/italic character runs, and a small table.
 */
async function buildScaledSyntheticDocx(articleIndex: number): Promise<Buffer> {
  const zip = new JSZip();
  const pinnedDate = new Date('2000-01-01T00:00:00.000Z');
  const put = (filePath: string, content: string) => {
    zip.file(filePath, content, { date: pinnedDate, compression: 'DEFLATE' });
  };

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
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>`
  );

  const heading = escapeXmlText(`Makale ${articleIndex}: İstanbul ve Iğdır Mimari İncelemesi`);
  const body1 = escapeXmlText(
    `Makale #${articleIndex} gövde paragrafı — Çağdaş kültür, ölçülü tipografi ve şğüöçı İ karakterleri eksiksiz korunur.`
  );
  const body2 = escapeXmlText(
    `İkinci paragraf (${articleIndex}): yapısal denetim, içerik defteri ve deterministik üretim paketi doğrulaması.`
  );

  put(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>${heading}</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:t xml:space="preserve">${body1} </w:t></w:r>
      <w:r><w:rPr><w:b/></w:rPr><w:t>Vurgulu metin.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:t>${body2}</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Bölüm</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Sayı ${articleIndex}</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:sectPr/>
  </w:body>
</w:document>`
  );

  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

/**
 * Builds a deterministic synthetic IDML package with `pageCount` pages
 * (`pageCount / 2` facing-page spreads), each spread carrying two active
 * editable stories plus one orphan story (`Self="uc29"`) and one master spread.
 */
async function buildScaledSyntheticIdml(pageCount: number): Promise<Buffer> {
  if (pageCount % 2 !== 0 || pageCount < 2) {
    throw new Error(`pageCount must be an even integer >= 2, got ${pageCount}`);
  }
  const spreadCount = pageCount / 2;
  const zip = new JSZip();
  const pinnedDate = new Date('2000-01-01T00:00:00.000Z');
  const put = (filePath: string, content: string, store = false) => {
    zip.file(filePath, content, {
      date: pinnedDate,
      compression: store ? 'STORE' : 'DEFLATE',
      createFolders: false,
    });
  };

  put('mimetype', 'application/vnd.adobe.indesign-idml-package', true);
  put(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="designmap.xml" media-type="text/xml"/>
  </rootfiles>
</container>`
  );

  put(
    'Resources/Styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Styles xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <RootParagraphStyleGroup Self="u_pstyle_root">
    <ParagraphStyle Self="ParagraphStyle/Baslik_Ana" Name="Baslik_Ana" PointSize="28">
      <Properties><AppliedFont type="string">Fraunces</AppliedFont><Leading type="unit">32</Leading></Properties>
    </ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Govde_Metin" Name="Govde_Metin" PointSize="9.5">
      <Properties><AppliedFont type="string">Source Serif 4</AppliedFont><Leading type="unit">13.5</Leading></Properties>
    </ParagraphStyle>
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

  put(
    'MasterSpreads/MasterSpread_u_master_1.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:MasterSpread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <MasterSpread Self="u_master_1" Name="A-Master" PageCount="2">
    <Page Self="u_mp_1" Name="A" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 -595.28 0"/>
    <Page Self="u_mp_2" Name="B" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="tf_master_folio" ParentStory="story_master_folio" Visible="true" ItemLayer="layer_body" GeometricBounds="800 36 820 200"/>
  </MasterSpread>
</idPkg:MasterSpread>`
  );
  storyIds.push('story_master_folio');
  put(
    'Stories/Story_story_master_folio.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="story_master_folio">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
        <Content>FolioWeave Sentetik Sayi</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`
  );

  for (let s = 1; s <= spreadCount; s++) {
    const leftPage = (s - 1) * 2 + 1;
    const rightPage = leftPage + 1;
    const spreadId = `u_sp_${s}`;
    const storyLeft = `story_p${leftPage}`;
    const storyRight = `story_p${rightPage}`;
    spreadRefs.push(`  <idPkg:Spread src="Spreads/Spread_${spreadId}.xml"/>`);
    storyIds.push(storyLeft, storyRight);

    put(
      `Spreads/Spread_${spreadId}.xml`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="${spreadId}" PageCount="2" BindingLocation="1">
    <Page Self="u_pg_${leftPage}" Name="${leftPage}" AppliedMaster="u_master_1" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 -595.28 0">
      <MarginPreference ColumnCount="2" ColumnGutter="14" Top="36" Bottom="42" Left="42" Right="36"/>
    </Page>
    <Page Self="u_pg_${rightPage}" Name="${rightPage}" AppliedMaster="u_master_1" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0">
      <MarginPreference ColumnCount="2" ColumnGutter="14" Top="36" Bottom="42" Left="42" Right="36"/>
    </Page>
    <TextFrame Self="tf_p${leftPage}" ParentStory="${storyLeft}" PreviousTextFrame="n" NextTextFrame="n" Visible="true" ItemLayer="layer_body" GeometricBounds="48 -553 760 -36" ItemTransform="1 0 0 1 0 0" AppliedObjectStyle="ObjectStyle/Metin_Sutunu">
      <TextFramePreference TextColumnCount="2"/>
    </TextFrame>
    <TextFrame Self="tf_p${rightPage}" ParentStory="${storyRight}" PreviousTextFrame="n" NextTextFrame="n" Visible="true" ItemLayer="layer_body" GeometricBounds="48 36 760 553" ItemTransform="1 0 0 1 0 0" AppliedObjectStyle="ObjectStyle/Metin_Sutunu">
      <TextFramePreference TextColumnCount="2"/>
    </TextFrame>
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
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
        <Content>Sayfa ${pageNum}: Çağdaş Kültür ve Mimarlık İncelemesi</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
        <Content>Iğdır ve İstanbul ekseninde hazırlanan sentetik deneme metni. Ölçülü tipografi ve boşluk dengesi korunarak yapısal doğrulama yapılır.</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`
      );
    }
  }

  // Always include one orphan story to exercise Self="uc29" guard at scale
  storyIds.push('uc29');
  put(
    'Stories/Story_uc29.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="uc29">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
        <Content>Yetim öykü - hiçbir görünür çerçeveye bağlı değil.</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`
  );

  const storyRefs = storyIds.map((id) => `  <idPkg:Story src="Stories/Story_${id}.xml"/>`).join('\n');
  put(
    'designmap.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<?aid style="50" type="document" readerVersion="6.0" featureSet="257" product="19.0"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0" Self="d">
  <Layer Self="layer_body" Name="Metin" Visible="true" Locked="false"/>
  <DocumentPreference PageHeight="841.89" PageWidth="595.28" FacingPages="true" PagesPerDocument="${pageCount}"/>
  <idPkg:Graphic src="Resources/Graphic.xml"/>
  <idPkg:Fonts src="Resources/Fonts.xml"/>
  <idPkg:Styles src="Resources/Styles.xml"/>
  <idPkg:MasterSpread src="MasterSpreads/MasterSpread_u_master_1.xml"/>
${spreadRefs.join('\n')}
  <StoryList>${storyIds.join(' ')}</StoryList>
${storyRefs}
</Document>`
  );

  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

async function runSingleIteration(
  idmlBuffer: Buffer,
  docxBuffers: Buffer[],
  articleCount: number,
  iterationLabel: string
): Promise<StageTimings> {
  const tStart = performance.now();

  // 1. Ingest: IDML inspection + DOCX parsing
  const layoutFileId = `bench-idml-${articleCount}`;
  const report = await inspectIdmlBuffer(idmlBuffer, {
    fileId: layoutFileId,
    fileName: `synthetic-${articleCount}a.idml`,
    isSampleData: true,
  });

  const articles: StructuredArticle[] = [];
  const sourceDocxBytesByFileId = new Map<string, Buffer>();
  for (let i = 0; i < articleCount; i++) {
    const docxBuf = docxBuffers[i]!;
    const sourceFileId = `bench-docx-${articleCount}-${i + 1}`;
    const parsed = await parseDocxBuffer(docxBuf, {
      articleId: `art-${articleCount}-${i + 1}`,
      sourceFileId,
      fileName: `article-${i + 1}.docx`,
      isSampleData: true,
    });
    articles.push(parsed);
    sourceDocxBytesByFileId.set(sourceFileId, docxBuf);
  }
  const tIngest = performance.now();

  // 2. Multi-article composition across all active stories
  const replacements = Array.from({ length: articleCount }, (_, idx) => ({
    storyId: `story_p${idx + 1}`,
    paragraphs: [
      {
        text: `Sayfa ${idx + 1} Güncellenmiş Başlık (${iterationLabel})`,
        paragraphStyleId: 'ParagraphStyle/Baslik_Ana',
      },
      {
        text: `Makale ${idx + 1}: Çağdaş düzenleme akışında şğüöçı İ karakterleri eksiksiz korunur.`,
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
      },
    ],
  }));

  const multiComposed = await composeIdmlStories({
    source: idmlBuffer,
    replacements,
  });
  const tMultiCompose = performance.now();

  // 3. Multi-frame composition (threading continuation on first spread)
  await composeMultiFrameIdmlPackage({
    source: idmlBuffer,
    storyId: 'story_p1',
    paragraphs: [
      {
        text: `Çoklu Çerçeve Başlık (${iterationLabel})`,
        paragraphStyleId: 'ParagraphStyle/Baslik_Ana',
      },
      {
        text: 'Birinci ve devam çerçevesi arasında şğüöçı İ metni korunur.',
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
      },
    ],
    frames: [
      { frameId: 'tf_p1', spreadId: 'u_sp_1', pageId: 'u_pg_1' },
      {
        frameId: 'tf_p1_cont',
        spreadId: 'u_sp_1',
        pageId: 'u_pg_1',
        geometricBounds: [400, 36, 760, 553],
      },
    ],
  });
  const tMultiFrame = performance.now();

  // 4. Independent structural QC on multi-article composed IDML
  await validateIssueCompositionOutput(idmlBuffer, multiComposed.buffer, replacements);
  const tQc = performance.now();

  // 5. DOCX Fidelity compilation across articles
  for (let i = 0; i < articleCount; i++) {
    await compileDocxFidelity(docxBuffers[i]!, {
      articleId: `art-${articleCount}-${i + 1}`,
      sourceFileId: `bench-docx-${articleCount}-${i + 1}`,
      fileName: `article-${i + 1}.docx`,
    });
  }
  const tDocxFidelity = performance.now();

  // 6. Production output ZIP bundling (STORE for nested IDML/DOCX, DEFLATE 6 for JSON sidecars)
  const layoutFile: UploadedFileRecord = {
    fileId: layoutFileId,
    projectId: 'bench-project',
    originalName: `synthetic-${articleCount}a.idml`,
    sanitizedName: `synthetic-${articleCount}a.idml`,
    kind: 'idml',
    mimeType: 'application/vnd.adobe.indesign-idml-package',
    sizeBytes: idmlBuffer.byteLength,
    sha256: sha256(idmlBuffer),
    uploadedAt: '2026-01-01T00:00:00.000Z',
    status: 'parsed',
    proofKind: 'approximate-idml-preview',
    isSampleData: true,
  };
  const plan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION,
    planId: `bench-plan-${articleCount}`,
    projectId: 'bench-project',
    publicationId: 'bench-pub',
    issueTitle: `Sentetik Sayı ${articleCount}`,
    issueNumber: String(articleCount),
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    status: 'approved',
    targetPageBudget: articleCount,
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    isSampleData: true,
    articles: articles.map((article, idx) => ({
      articleId: article.articleId,
      position: idx + 1,
      sectionLabel: 'Dosya',
      archetypeCandidates: ['essay'],
      estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const },
      targetIssueFileId: layoutFileId,
      targetStoryId: `story_p${idx + 1}`,
      bindingStatus: 'confirmed' as const,
      locked: true,
      reviewRequired: false,
    })),
  };

  await buildIssueProductionOutput({
    projectId: 'bench-project',
    plan,
    layoutFile,
    layoutBytes: idmlBuffer,
    layoutReport: report,
    articles,
    sourceDocxBytesByFileId,
  });
  const tBundle = performance.now();

  // 7. Design DNA feature extraction
  extractPublicationLayoutFeatures(report);
  const tEnd = performance.now();

  const mem = process.memoryUsage();
  return {
    ingestMs: round2(tIngest - tStart),
    multiArticleComposeMs: round2(tMultiCompose - tIngest),
    multiFrameComposeMs: round2(tMultiFrame - tMultiCompose),
    qcMs: round2(tQc - tMultiFrame),
    docxFidelityMs: round2(tDocxFidelity - tQc),
    bundleMs: round2(tBundle - tDocxFidelity),
    designDnaMs: round2(tEnd - tBundle),
    totalPipelineMs: round2(tEnd - tStart),
    rssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
  };
}

async function benchmarkArticleCount(
  articleCount: number,
  warmRuns: number
): Promise<MultiArticleBenchmarkResult> {
  const pageCount = articleCount % 2 === 0 ? articleCount : articleCount + 1;
  const tBuildStart = performance.now();
  const idmlBuffer = await buildScaledSyntheticIdml(pageCount);
  const docxBuffers = await Promise.all(
    Array.from({ length: articleCount }, (_, idx) => buildScaledSyntheticDocx(idx + 1))
  );
  const totalDocxBytes = docxBuffers.reduce((sum, buf) => sum + buf.byteLength, 0);
  const fixtureBuildMs = round2(performance.now() - tBuildStart);

  // Clear all caches before the cold-cache measurement
  clearSharedIdmlSnapshotCache();
  clearSharedValidatedDocxCache();
  serverParsedArchiveCache.clear();

  const cold = await runSingleIteration(idmlBuffer, docxBuffers, articleCount, 'cold');

  const ingestSamples: number[] = [];
  const multiComposeSamples: number[] = [];
  const multiFrameSamples: number[] = [];
  const qcSamples: number[] = [];
  const docxFidelitySamples: number[] = [];
  const bundleSamples: number[] = [];
  const designDnaSamples: number[] = [];
  const totalSamples: number[] = [];
  let peakRssBytes = cold.rssBytes;
  let peakHeapUsedBytes = cold.heapUsedBytes;

  for (let i = 1; i <= warmRuns; i++) {
    const sample = await runSingleIteration(idmlBuffer, docxBuffers, articleCount, `warm-${i}`);
    ingestSamples.push(sample.ingestMs);
    multiComposeSamples.push(sample.multiArticleComposeMs);
    multiFrameSamples.push(sample.multiFrameComposeMs);
    qcSamples.push(sample.qcMs);
    docxFidelitySamples.push(sample.docxFidelityMs);
    bundleSamples.push(sample.bundleMs);
    designDnaSamples.push(sample.designDnaMs);
    totalSamples.push(sample.totalPipelineMs);
    if (sample.rssBytes > peakRssBytes) peakRssBytes = sample.rssBytes;
    if (sample.heapUsedBytes > peakHeapUsedBytes) peakHeapUsedBytes = sample.heapUsedBytes;
  }

  return {
    articleCount,
    pageCount,
    spreadCount: pageCount / 2,
    activeStoryCount: pageCount,
    idmlBytes: idmlBuffer.byteLength,
    totalDocxBytes,
    warmRuns,
    fixtureBuildMs,
    cold,
    warm: {
      ingest: summarize(ingestSamples),
      multiArticleCompose: summarize(multiComposeSamples),
      multiFrameCompose: summarize(multiFrameSamples),
      qc: summarize(qcSamples),
      docxFidelity: summarize(docxFidelitySamples),
      bundle: summarize(bundleSamples),
      designDna: summarize(designDnaSamples),
      totalPipeline: summarize(totalSamples),
      peakRssBytes,
      peakHeapUsedBytes,
    },
    cacheStatsAfterWarm: {
      idml: getSharedIdmlSnapshotCacheStats(),
      docxArchive: getSharedValidatedDocxCacheStats(),
    },
  };
}

function parseCliArgs(argv: string[]): { articleCounts: number[]; warmRuns: number } {
  let articleCounts = DEFAULT_ARTICLE_COUNTS;
  let warmRuns = DEFAULT_WARM_RUNS;
  for (const arg of argv) {
    if (arg.startsWith('--articles=')) {
      const parsed = arg
        .slice('--articles='.length)
        .split(',')
        .map((v) => Number(v.trim()))
        .filter((v) => Number.isInteger(v) && v >= 2);
      if (parsed.length > 0) articleCounts = parsed;
    } else if (arg.startsWith('--warm-runs=')) {
      const parsed = Number(arg.slice('--warm-runs='.length));
      if (Number.isInteger(parsed) && parsed >= 1) warmRuns = parsed;
    }
  }
  return { articleCounts, warmRuns };
}

interface StoryFlowScenarioConfig {
  storyCount: number;
  spreadCount: number;
  wordCount: number;
  obstacleCount: number;
}

interface StoryFlowBenchmarkResult {
  storyCount: number;
  spreadCount: number;
  pageCount: number;
  wordCount: number;
  obstacleCount: number;
  warmRuns: number;
  fixtureBuildMs: number;
  analyzedStoryCount: number;
  overflowStatus: string;
  generatedFrameCount: number;
  generatedPageCount: number;
  cold: {
    analyzeStoryFlowsMs: number;
    solveOverflowLayoutMs: number;
    rssBytes: number;
    heapUsedBytes: number;
  };
  warm: {
    analyzeStoryFlows: SummaryStats;
    solveOverflowLayout: SummaryStats;
    peakRssBytes: number;
    peakHeapUsedBytes: number;
  };
}

const STORY_FLOW_SCENARIOS: readonly StoryFlowScenarioConfig[] = [
  { storyCount: 20, spreadCount: 10, wordCount: 1000, obstacleCount: 10 },
  { storyCount: 50, spreadCount: 25, wordCount: 2500, obstacleCount: 25 },
  { storyCount: 100, spreadCount: 50, wordCount: 5000, obstacleCount: 40 },
];

function buildTurkishManuscriptBlocks(wordCount: number): EditorialFlowBlock[] {
  const sentences = [
    'İstanbul’un eski matbaalarında çağdaş tipografi arayışları şğüöçı İ harflerinin dengesini özenle korur.',
    'Cağaloğlu’ndaki atölyelerde i\u0307nce işçilik ve I\u0307stanbul baskı geleneği birlikte değerlendirilir.',
    'Çoklu çerçeve akışında uzun paragraflar hiçbir karakter kaybı olmadan devam sayfalarına taşınır.',
    'Okur\u00A0deneyimi için noktalama işaretleri — tırnaklar, tireler ve yumuşak\u00ADtireler — eksiksiz korunur.',
  ];
  const pullQuoteText =
    '“Doğru satır aralığı ve ölçülü sayfa düzeni, düşüncenin basılı sayfada nefes almasını sağlar.”';

  const blocks: EditorialFlowBlock[] = [
    {
      sourceBlockId: 'bench-headline',
      orderIndex: 0,
      role: 'headline',
      text: 'I\u0307stanbul ve Anadolu Matbaacılığında Ölçülü Çoklu Çerçeve Akışı',
      styleName: 'Baslik_Ana',
      headingLevel: 1,
    },
    {
      sourceBlockId: 'bench-byline',
      orderIndex: 1,
      role: 'byline',
      text: 'Hazırlayan: Çağla Şahin — Özel Dosya İncelemesi',
      styleName: 'Spot_Giris',
      headingLevel: null,
    },
  ];

  let wordsSoFar = 16;
  let orderIndex = 2;
  let paragraphIndex = 1;

  while (wordsSoFar < wordCount) {
    if (paragraphIndex % 6 === 0) {
      blocks.push({
        sourceBlockId: `bench-heading-${paragraphIndex}`,
        orderIndex: orderIndex++,
        role: 'heading',
        text: `Bölüm ${paragraphIndex / 6}: Tipografi ve Sayfa Mimarisi`,
        styleName: 'Baslik_Ana',
        headingLevel: 2,
      });
      wordsSoFar += 6;
    }
    if (paragraphIndex % 8 === 0) {
      blocks.push({
        sourceBlockId: `bench-quote-${paragraphIndex}`,
        orderIndex: orderIndex++,
        role: 'pullQuote',
        text: pullQuoteText,
        styleName: 'Spot_Giris',
        headingLevel: null,
      });
      wordsSoFar += 14;
    }

    const parts: string[] = [];
    for (let s = 0; s < 4 && wordsSoFar < wordCount; s++) {
      const sentence = sentences[(paragraphIndex + s) % sentences.length]!;
      parts.push(sentence);
      wordsSoFar += sentence.split(/\s+/).length;
    }
    blocks.push({
      sourceBlockId: `bench-body-${paragraphIndex}`,
      orderIndex: orderIndex++,
      role: 'body',
      text: parts.join(' '),
      styleName: 'Govde_Metin',
      headingLevel: null,
    });
    paragraphIndex += 1;
  }

  return blocks;
}

function buildPageObstacles(obstacleCount: number): {
  occupiedFrames: OccupiedFrame[];
  reservedRegions: ReservedRegion[];
} {
  const occupiedFrames: OccupiedFrame[] = [];
  const reservedRegions: ReservedRegion[] = [];
  const cols = 4;
  const cellW = 70;
  const cellH = 38;
  const gap = 10;

  for (let i = 0; i < obstacleCount; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const left = 50 + col * (cellW + gap);
    const top = 60 + row * (cellH + gap);
    const boundsPt = {
      top,
      left,
      bottom: top + cellH,
      right: left + cellW,
    };
    if (i % 2 === 0) {
      occupiedFrames.push({
        frameId: `bench-occ-${i}`,
        pageIndex: 0,
        boundsPt,
      });
    } else {
      reservedRegions.push({
        id: `bench-res-${i}`,
        pageIndex: 0,
        boundsPt,
        reason: 'synthetic-obstacle',
      });
    }
  }

  return { occupiedFrames, reservedRegions };
}

async function benchmarkStoryFlowScenario(
  config: StoryFlowScenarioConfig,
  warmRuns = DEFAULT_WARM_RUNS
): Promise<StoryFlowBenchmarkResult> {
  const pageCount = config.spreadCount * 2;
  const tBuildStart = performance.now();
  const idmlBuffer = await buildScaledSyntheticIdml(pageCount);
  const report = await inspectIdmlBuffer(idmlBuffer, {
    fileId: `bench-storyflow-${config.storyCount}`,
    fileName: `synthetic-storyflow-${config.storyCount}.idml`,
    isSampleData: true,
  });
  const blocks = buildTurkishManuscriptBlocks(config.wordCount);
  const { occupiedFrames, reservedRegions } = buildPageObstacles(config.obstacleCount);
  const initialFrames: LayoutFrameGeometry[] = [
    {
      frameId: 'bench-frame-0',
      pageIndex: 0,
      pageId: 'u_pg_1',
      spreadId: 'u_sp_1',
      widthPt: 180,
      heightPt: 180,
      columnCount: 1,
      columnGutterPt: 12,
      topPt: 60,
      leftPt: 380,
      pageBoundsPt: { top: 0, left: 0, bottom: 842, right: 595 },
    },
  ];
  const policy: OverflowExpansionPolicy = {
    allowFrameExpansion: true,
    allowPageExpansion: true,
    maxContinuationFrames: 160,
    maxContinuationPages: 60,
    targetPageBudget: 80,
    templatePageGeometry: {
      pageWidthPt: 595,
      pageHeightPt: 842,
      frameWidthPt: 180,
      frameHeightPt: 180,
      columnCount: 1,
      columnGutterPt: 12,
    },
  };
  const fixtureBuildMs = round2(performance.now() - tBuildStart);

  const runOnce = () => {
    const t0 = performance.now();
    const flows = analyzeStoryFlows(report);
    const t1 = performance.now();
    const overflow = solveOverflowLayout({
      storyId: 'story_p1',
      blocks,
      initialFrames,
      typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
      policy,
      existingTotalPageCount: 1,
      occupiedFrames,
      reservedRegions,
    });
    const t2 = performance.now();
    const mem = process.memoryUsage();
    return {
      analyzeStoryFlowsMs: t1 - t0,
      solveOverflowLayoutMs: t2 - t1,
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      analyzedStoryCount: flows.length,
      overflowStatus: overflow.status,
      generatedFrameCount: overflow.generatedFrames.length,
      generatedPageCount: overflow.generatedPages.length,
    };
  };

  const cold = runOnce();
  const graphSamples: number[] = [];
  const solverSamples: number[] = [];
  let peakRssBytes = cold.rssBytes;
  let peakHeapUsedBytes = cold.heapUsedBytes;

  for (let i = 0; i < warmRuns; i++) {
    const sample = runOnce();
    graphSamples.push(sample.analyzeStoryFlowsMs);
    solverSamples.push(sample.solveOverflowLayoutMs);
    if (sample.rssBytes > peakRssBytes) peakRssBytes = sample.rssBytes;
    if (sample.heapUsedBytes > peakHeapUsedBytes) peakHeapUsedBytes = sample.heapUsedBytes;
  }

  return {
    storyCount: config.storyCount,
    spreadCount: config.spreadCount,
    pageCount,
    wordCount: config.wordCount,
    obstacleCount: config.obstacleCount,
    warmRuns,
    fixtureBuildMs,
    analyzedStoryCount: cold.analyzedStoryCount,
    overflowStatus: cold.overflowStatus,
    generatedFrameCount: cold.generatedFrameCount,
    generatedPageCount: cold.generatedPageCount,
    cold: {
      analyzeStoryFlowsMs: round2(cold.analyzeStoryFlowsMs),
      solveOverflowLayoutMs: round2(cold.solveOverflowLayoutMs),
      rssBytes: cold.rssBytes,
      heapUsedBytes: cold.heapUsedBytes,
    },
    warm: {
      analyzeStoryFlows: summarize(graphSamples),
      solveOverflowLayout: summarize(solverSamples),
      peakRssBytes,
      peakHeapUsedBytes,
    },
  };
}

interface WorkspaceSnapshotBenchmarkResult {
  idmlCount: number;
  spreadsPerIdml: number;
  articleCount: number;
  paragraphsPerArticle: number;
  archetypeCount: number;
  coldSnapshotMs: number;
  warmSnapshot: SummaryStats;
  rawJsonBytes: number;
  gzipBytes: number;
  gzipReductionPct: number;
  gzipCompressMs: number;
  meetsGzipReductionTarget: boolean;
}

async function buildSyntheticFortyParagraphDocx(articleIndex: number): Promise<Buffer> {
  const zip = new JSZip();
  const pinnedDate = new Date('2000-01-01T00:00:00.000Z');
  const put = (filePath: string, content: string) => {
    zip.file(filePath, content, { date: pinnedDate, compression: 'DEFLATE' });
  };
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
  const paragraphs: string[] = [
    `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Makale ${articleIndex}: Çağdaş Dergi Tipografisi ve Mizanpaj İncelemesi</w:t></w:r></w:p>`,
  ];
  for (let p = 2; p <= 40; p++) {
    paragraphs.push(
      `<w:p><w:r><w:t>Paragraf ${p} (Makale ${articleIndex}): İstanbul ve Iğdır hattındaki dergi üretim süreçlerinde şğüöçı İ harfleri ile ölçülmüş gövde metni, sütun dengesi ve editöryal akış korunarak sentetik karşılaştırma verisi oluşturulur.</w:t></w:r></w:p>`
    );
  }
  put(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${paragraphs.join('\n    ')}
  </w:body>
</w:document>`
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function benchmarkWorkspaceSnapshot(
  warmRuns = DEFAULT_WARM_RUNS
): Promise<WorkspaceSnapshotBenchmarkResult> {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'folioweave-snapshot-bench-'));
  try {
    const repo = new ProjectRepository(tempRoot);
    await repo.ensureInitialized();
    const project = repo.createProject({
      name: 'Sentetik 1-Sayı Anlık Görüntü Ölçümü',
      publicationTitle: 'FolioWeave Benchmark Dergisi',
    });

    const idmlBuffer = await buildScaledSyntheticIdml(96); // 48 spreads
    for (let i = 1; i <= 2; i++) {
      await repo.ingestBuffer(project.projectId, `synthetic-issue-forma-${i}.idml`, idmlBuffer, true);
    }
    for (let i = 1; i <= 20; i++) {
      const docxBuffer = await buildSyntheticFortyParagraphDocx(i);
      await repo.ingestBuffer(project.projectId, `synthetic-article-${i}.docx`, docxBuffer, true);
    }

    const tCold0 = performance.now();
    const coldSnapshot = repo.getWorkspaceSnapshot(project.projectId);
    const coldSnapshotMs = round2(performance.now() - tCold0);
    if (!coldSnapshot) {
      throw new Error('Failed to build workspace snapshot for benchmark project');
    }

    const warmSamples: number[] = [];
    for (let i = 0; i < warmRuns; i++) {
      const t0 = performance.now();
      repo.getWorkspaceSnapshot(project.projectId);
      warmSamples.push(performance.now() - t0);
    }

    const rawJson = Buffer.from(JSON.stringify(coldSnapshot), 'utf8');
    const tGzip0 = performance.now();
    const gzipped = gzipSync(rawJson);
    const gzipCompressMs = round2(performance.now() - tGzip0);
    const gzipReductionPct = round2((1 - gzipped.byteLength / rawJson.byteLength) * 100);

    return {
      idmlCount: 2,
      spreadsPerIdml: 48,
      articleCount: 20,
      paragraphsPerArticle: 40,
      archetypeCount: coldSnapshot.archetypes.length,
      coldSnapshotMs,
      warmSnapshot: summarize(warmSamples),
      rawJsonBytes: rawJson.byteLength,
      gzipBytes: gzipped.byteLength,
      gzipReductionPct,
      gzipCompressMs,
      meetsGzipReductionTarget: gzipReductionPct >= 90,
    };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function main() {
  const { articleCounts, warmRuns } = parseCliArgs(process.argv.slice(2));
  const results: MultiArticleBenchmarkResult[] = [];
  for (const articleCount of articleCounts) {
    results.push(await benchmarkArticleCount(articleCount, warmRuns));
  }
  const workspaceSnapshot = await benchmarkWorkspaceSnapshot(warmRuns);

  const storyFlowBenchmarks: StoryFlowBenchmarkResult[] = [];
  for (const scenario of STORY_FLOW_SCENARIOS) {
    storyFlowBenchmarks.push(await benchmarkStoryFlowScenario(scenario, warmRuns));
  }

  const payload = {
    schemaVersion: 2,
    benchmarkId: 'FW-6.5.2-content-addressed-cache-streaming-zip',
    baselineSha: 'c6e644f',
    measuredAt: new Date().toISOString(),
    environment: {
      nodeVersion: process.version,
      platform: os.platform(),
      arch: os.arch(),
      cpuModel: os.cpus()[0]?.model ?? 'unknown',
      cpuCount: os.cpus().length,
      totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
    },
    unmeasuredOperations: {
      nativeInDesignOpenAndPlace: 'NOT_MEASURED — awaiting Owner-authorized FW-1.6.1/FW-6.4.2',
      nativePdfProofExport: 'NOT_MEASURED — awaiting Owner-authorized FW-1.6.1/FW-6.4.2',
    },
    results,
    workspaceSnapshot,
    storyFlowBenchmarks,
  };

  console.log(JSON.stringify(payload, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
