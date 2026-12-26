import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path, { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import JSZip from 'jszip';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import * as composerMod from '../packages/idml-core/src/composer/index.ts';
import {
  composeIdmlStories,
  composeIdmlStory,
  composeMultiFrameIdmlPackage,
} from '../packages/idml-core/src/composer/index.ts';
import { parseDocxBuffer, compileDocxFidelity } from '../packages/docx-core/src/index.ts';
import { extractPublicationLayoutFeatures } from '../packages/design-dna/src/index.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { validateIssueCompositionOutput } from '../src/server/issue-composition-qc.ts';
import { buildIssueProductionOutput } from '../src/server/production-output.ts';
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
import {
  SCHEMA_VERSION,
  type StructuredArticle,
  type UploadedFileRecord,
  type VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';

export interface SummaryStats {
  minMs: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
  samplesMs: number[];
}

export interface IssueBenchmarkResult {
  pageCount: number;
  spreadCount: number;
  activeStoryCount: number;
  idmlBytes: number;
  docxBytes: number;
  warmRuns: number;
  fixtureBuildMs: number;
  cold: {
    ingestMs: number;
    composeMs: number;
    ingestPlusComposeMs: number;
    designDnaMs: number;
    storyFlowGraphMs: number;
    rssBytes: number;
    heapUsedBytes: number;
  };
  warm: {
    ingest: SummaryStats;
    compose: SummaryStats;
    ingestPlusCompose: SummaryStats;
    designDna: SummaryStats;
    storyFlowGraph: SummaryStats;
    peakRssBytes: number;
    peakHeapUsedBytes: number;
  };
  targetP95Ms: number;
  meetsIngestPlusComposeTarget: boolean;
}

export interface StoryFlowSyntheticCorpusSpec {
  readonly corpusId: string;
  readonly storyCount: number;
  readonly spreadCount: number;
  readonly pageCount: number;
  readonly wordCount: number;
  readonly obstaclesPerPage: number;
  readonly isOption1TriggerCorpus: boolean;
}

export interface StoryFlowStageMetrics {
  readonly coldMs: number;
  readonly warm: SummaryStats;
  readonly coldRssBytes: number;
  readonly coldHeapUsedBytes: number;
  readonly peakRssBytes: number;
  readonly peakHeapUsedBytes: number;
  readonly peakTransientHeapGrowthBytes: number;
}

export interface StoryFlowPaginationCorpusResult {
  readonly corpus: StoryFlowSyntheticCorpusSpec;
  readonly warmRuns: number;
  readonly fixtureBuildMs: number;
  readonly idmlBytes: number;
  readonly blockCount: number;
  readonly actualWordCount: number;
  readonly totalObstacles: number;
  readonly analyzeStoryFlows: StoryFlowStageMetrics & {
    readonly analyzedStoryCount: number;
  };
  readonly solveOverflowLayout: StoryFlowStageMetrics & {
    readonly status: 'fit' | 'overflow-refused';
    readonly fidelityExactMatch: boolean;
    readonly totalPagesUsed: number;
    readonly totalFramesUsed: number;
    readonly generatedFramesCount: number;
    readonly generatedPagesCount: number;
  };
}

export interface Option1PromotionBreach {
  readonly corpusId: string;
  readonly metric:
    | 'solveOverflowLayoutWarmP95Ms'
    | 'analyzeStoryFlowsWarmP95Ms'
    | 'transientHeapGrowthBytes';
  readonly observed: number;
  readonly threshold: number;
  readonly unit: 'ms' | 'bytes';
}

export interface Option1PromotionGateResult {
  readonly option1Id: typeof OPTION_1_PROMOTION_ID;
  readonly baselineSha: typeof BASELINE_SHA;
  readonly thresholds: typeof STORY_FLOW_REVISIT_THRESHOLDS;
  readonly evaluatedCorpusIds: readonly string[];
  readonly shouldPromoteOption1: boolean;
  readonly breaches: readonly Option1PromotionBreach[];
}

export const BASELINE_SHA = 'c6e644f' as const;
export const OPTION_1_PROMOTION_ID = 'option_1_cached_segmenter_and_indexed_scans' as const;

export const STORY_FLOW_REVISIT_THRESHOLDS = Object.freeze({
  solveOverflowLayoutWarmP95Ms: 500,
  analyzeStoryFlowsWarmP95Ms: 100,
  transientHeapGrowthBytes: 128 * 1024 * 1024, // 128 MiB
});

export const STORY_FLOW_SYNTHETIC_CORPORA: readonly StoryFlowSyntheticCorpusSpec[] = Object.freeze([
  Object.freeze({
    corpusId: '20-stories-1000w-10obs',
    storyCount: 20,
    spreadCount: 10,
    pageCount: 20,
    wordCount: 1000,
    obstaclesPerPage: 10,
    isOption1TriggerCorpus: false,
  }),
  Object.freeze({
    corpusId: '50-stories-2500w-25obs',
    storyCount: 50,
    spreadCount: 25,
    pageCount: 50,
    wordCount: 2500,
    obstaclesPerPage: 25,
    isOption1TriggerCorpus: true,
  }),
  Object.freeze({
    corpusId: '100-stories-5000w-40obs',
    storyCount: 100,
    spreadCount: 50,
    pageCount: 100,
    wordCount: 5000,
    obstaclesPerPage: 40,
    isOption1TriggerCorpus: true,
  }),
]);

interface MultiArticleTierMetrics {
  composeStoriesMs: number;
  structuralQcMs: number;
  composePlusQcMs: number;
  multiFrameComposeMs: number;
  docxFidelityCompileMs: number;
  productionBundleMs: number;
  totalMs: number;
  rssBytes: number;
  heapUsedBytes: number;
}

interface MultiArticleBenchmarkResult {
  storyCount: number;
  spreadCount: number;
  pageCount: number;
  docxArticleCount: number;
  idmlBytes: number;
  docxBytesEach: number;
  warmRuns: number;
  fixtureBuildMs: number;
  sessionReuseAvailable: boolean;
  cold: MultiArticleTierMetrics;
  warm: {
    composeStories: SummaryStats;
    structuralQc: SummaryStats;
    composePlusQc: SummaryStats;
    multiFrameCompose: SummaryStats;
    docxFidelityCompile: SummaryStats;
    productionBundle: SummaryStats;
    total: SummaryStats;
    peakRssBytes: number;
    peakHeapUsedBytes: number;
  };
}
const TARGET_INGEST_PLUS_COMPOSE_P95_MS = 5000;
const WARM_RUNS = 5;
const MULTI_ARTICLE_STORY_COUNTS = [20, 50, 100] as const;

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function summarize(samples: number[]): SummaryStats {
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

/**
 * Builds a deterministic synthetic IDML package with `pageCount` pages
 * (`pageCount / 2` facing-page spreads), each spread carrying two active
 * editable stories plus one orphan story (`Self="uc29"`) and one master spread.
 */
export async function buildScaledSyntheticIdml(pageCount: number): Promise<Buffer> {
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
      <MarginPreference ColumnCount="2" ColumnGutter="14" Top="36" Bottom="42" Left="36" Right="42"/>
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

  return zip.generateAsync({ type: 'nodebuffer' });
}

async function runSingleIteration(
  idmlBuffer: Buffer,
  docxBuffer: Buffer,
  pageCount: number,
  iterationLabel: string
) {
  const t0 = performance.now();
  const report = await inspectIdmlBuffer(idmlBuffer, {
    fileId: `bench-idml-${pageCount}-${iterationLabel}`,
    fileName: `synthetic-${pageCount}p.idml`,
    isSampleData: true,
  });
  await parseDocxBuffer(docxBuffer, {
    articleId: `bench-art-${pageCount}-${iterationLabel}`,
    sourceFileId: `bench-docx-${pageCount}-${iterationLabel}`,
    fileName: `synthetic-article.docx`,
    isSampleData: true,
  });
  const tIngest = performance.now();

  await composeIdmlStory({
    source: idmlBuffer,
    storyId: 'story_p1',
    paragraphs: [
      { text: `Sayfa 1 Güncellenmiş Başlık (${iterationLabel})`, paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
      { text: 'Çağdaş düzenleme akışında şğüöçı İ karakterleri korunur.', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
    ],
  });
  const tCompose = performance.now();

  extractPublicationLayoutFeatures(report);
  const tDna = performance.now();

  analyzeStoryFlows(report);
  const tStoryFlowGraph = performance.now();

  const mem = process.memoryUsage();
  const ingestMs = tIngest - t0;
  const composeMs = tCompose - tIngest;
  return {
    ingestMs,
    composeMs,
    ingestPlusComposeMs: ingestMs + composeMs,
    designDnaMs: tDna - tCompose,
    storyFlowGraphMs: tStoryFlowGraph - tDna,
    rssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
  };
}

async function benchmarkPageCount(pageCount: number): Promise<IssueBenchmarkResult> {
  const tBuildStart = performance.now();
  const idmlBuffer = await buildScaledSyntheticIdml(pageCount);
  const docxBuffer = await buildSyntheticDocxBuffer('complex-article');
  const fixtureBuildMs = round2(performance.now() - tBuildStart);

  // Cold run (1st invocation for this fixture size)
  const coldRaw = await runSingleIteration(idmlBuffer, docxBuffer, pageCount, 'cold');

  // Warm runs
  const ingestSamples: number[] = [];
  const composeSamples: number[] = [];
  const ingestPlusComposeSamples: number[] = [];
  const dnaSamples: number[] = [];
  const storyFlowGraphSamples: number[] = [];
  let peakRssBytes = coldRaw.rssBytes;
  let peakHeapUsedBytes = coldRaw.heapUsedBytes;

  for (let i = 1; i <= WARM_RUNS; i++) {
    const sample = await runSingleIteration(idmlBuffer, docxBuffer, pageCount, `warm-${i}`);
    ingestSamples.push(sample.ingestMs);
    composeSamples.push(sample.composeMs);
    ingestPlusComposeSamples.push(sample.ingestPlusComposeMs);
    dnaSamples.push(sample.designDnaMs);
    storyFlowGraphSamples.push(sample.storyFlowGraphMs);
    if (sample.rssBytes > peakRssBytes) peakRssBytes = sample.rssBytes;
    if (sample.heapUsedBytes > peakHeapUsedBytes) peakHeapUsedBytes = sample.heapUsedBytes;
  }

  const ingestPlusCompose = summarize(ingestPlusComposeSamples);
  return {
    pageCount,
    spreadCount: pageCount / 2,
    activeStoryCount: pageCount,
    idmlBytes: idmlBuffer.byteLength,
    docxBytes: docxBuffer.byteLength,
    warmRuns: WARM_RUNS,
    fixtureBuildMs,
    cold: {
      ingestMs: round2(coldRaw.ingestMs),
      composeMs: round2(coldRaw.composeMs),
      ingestPlusComposeMs: round2(coldRaw.ingestPlusComposeMs),
      designDnaMs: round2(coldRaw.designDnaMs),
      storyFlowGraphMs: round2(coldRaw.storyFlowGraphMs),
      rssBytes: coldRaw.rssBytes,
      heapUsedBytes: coldRaw.heapUsedBytes,
    },
    warm: {
      ingest: summarize(ingestSamples),
      compose: summarize(composeSamples),
      ingestPlusCompose,
      designDna: summarize(dnaSamples),
      storyFlowGraph: summarize(storyFlowGraphSamples),
      peakRssBytes,
      peakHeapUsedBytes,
    },
    targetP95Ms: TARGET_INGEST_PLUS_COMPOSE_P95_MS,
    meetsIngestPlusComposeTarget: ingestPlusCompose.p95Ms <= TARGET_INGEST_PLUS_COMPOSE_P95_MS,
  };
}

async function runMultiArticleIteration(
  storyCount: number,
  idmlBuffer: Buffer,
  docxBuffers: Buffer[],
  layoutReport: Awaited<ReturnType<typeof inspectIdmlBuffer>>,
  layoutFile: UploadedFileRecord,
  articles: StructuredArticle[],
  plan: VersionedIssuePlan,
  sourceDocxBytesByFileId: ReadonlyMap<string, Buffer>,
  iterationLabel: string
): Promise<MultiArticleTierMetrics> {
  const replacements = Array.from({ length: storyCount }, (_, idx) => {
    const pageNum = idx + 1;
    return {
      storyId: `story_p${pageNum}`,
      paragraphs: [
        {
          text: `Sayfa ${pageNum}: Güncellenmiş Başlık (${iterationLabel})`,
          paragraphStyleId: 'ParagraphStyle/Baslik_Ana',
        },
        {
          text: `Iğdır ve İstanbul ekseninde Türkçe karakterler (şğüöçı İ) korunur — bölüm ${pageNum}.`,
          paragraphStyleId: 'ParagraphStyle/Govde_Metin',
        },
      ],
    };
  });

  const withSessionsFn = (
    composerMod as unknown as {
      composeIdmlStoriesWithSessions?: (req: {
        source: Buffer;
        replacements: typeof replacements;
      }) => Promise<{
        result: { buffer: Buffer };
        sourceSession: unknown;
        outputSession: unknown;
      }>;
    }
  ).composeIdmlStoriesWithSessions;

  const t0 = performance.now();
  let composedBuffer: Buffer;
  let sourceSession: unknown;
  let outputSession: unknown;
  if (typeof withSessionsFn === 'function') {
    const composed = await withSessionsFn({ source: idmlBuffer, replacements });
    composedBuffer = composed.result.buffer;
    sourceSession = composed.sourceSession;
    outputSession = composed.outputSession;
  } else {
    const composed = await composeIdmlStories({ source: idmlBuffer, replacements });
    composedBuffer = composed.buffer;
  }
  const tComposeStories = performance.now();

  if (sourceSession && outputSession) {
    await (validateIssueCompositionOutput as unknown as (
      src: Buffer,
      out: Buffer,
      reps: typeof replacements,
      opts: { sourceSession: unknown; outputSession: unknown }
    ) => Promise<unknown>)(idmlBuffer, composedBuffer, replacements, {
      sourceSession,
      outputSession,
    });
  } else {
    await validateIssueCompositionOutput(idmlBuffer, composedBuffer, replacements);
  }
  const tQc = performance.now();

  await composeMultiFrameIdmlPackage({
    source: idmlBuffer,
    storyId: 'story_p1',
    paragraphs: Array.from({ length: 12 }, (_, idx) => ({
      text: `Çoklu çerçeve paragraf ${idx + 1} (${iterationLabel}): şğüöçı İ metin bütünlüğü korunur.`,
      paragraphStyleId: idx === 0 ? 'ParagraphStyle/Baslik_Ana' : 'ParagraphStyle/Govde_Metin',
    })),
    frames: [
      {
        frameId: 'tf_p1',
        spreadId: 'u_sp_1',
        pageId: 'u_pg_1',
        geometricBounds: [48, 36, 760, 553],
      },
      {
        frameId: 'tf_mf_cont_1',
        spreadId: 'u_sp_mf_extra',
        pageId: 'u_pg_mf_1',
        pageName: 'MF1',
        pageBounds: [0, 0, 841.89, 595.28],
        geometricBounds: [48, 36, 760, 553],
      },
    ],
  });
  const tMultiFrame = performance.now();

  for (let i = 0; i < docxBuffers.length; i++) {
    await compileDocxFidelity(docxBuffers[i]!, {
      articleId: `bench-art-${storyCount}-${i + 1}`,
      sourceFileId: `bench-docx-${storyCount}-${i + 1}`,
      fileName: `article-${i + 1}.docx`,
    });
  }
  const tDocxFidelity = performance.now();

  await buildIssueProductionOutput({
    projectId: `bench-project-${storyCount}`,
    plan,
    layoutFile,
    layoutBytes: idmlBuffer,
    layoutReport,
    articles,
    sourceDocxBytesByFileId,
  });
  const tBundle = performance.now();

  const mem = process.memoryUsage();
  const composeStoriesMs = tComposeStories - t0;
  const structuralQcMs = tQc - tComposeStories;
  const multiFrameComposeMs = tMultiFrame - tQc;
  const docxFidelityCompileMs = tDocxFidelity - tMultiFrame;
  const productionBundleMs = tBundle - tDocxFidelity;
  return {
    composeStoriesMs,
    structuralQcMs,
    composePlusQcMs: composeStoriesMs + structuralQcMs,
    multiFrameComposeMs,
    docxFidelityCompileMs,
    productionBundleMs,
    totalMs: tBundle - t0,
    rssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
  };
}

async function benchmarkMultiArticleTier(storyCount: number): Promise<MultiArticleBenchmarkResult> {
  const tBuildStart = performance.now();
  const idmlBuffer = await buildScaledSyntheticIdml(storyCount);
  const baseDocxBuffer = await buildSyntheticDocxBuffer('complex-article');
  const docxBuffers = Array.from({ length: storyCount }, () => baseDocxBuffer);

  const projectId = `bench-project-${storyCount}`;
  const layoutFileId = `bench-layout-${storyCount}`;
  const layoutReport = await inspectIdmlBuffer(idmlBuffer, {
    fileId: layoutFileId,
    fileName: `synthetic-${storyCount}s.idml`,
    isSampleData: true,
  });
  const layoutFile: UploadedFileRecord = {
    fileId: layoutFileId,
    projectId,
    originalName: `synthetic-${storyCount}s.idml`,
    sanitizedName: `synthetic-${storyCount}s.idml`,
    kind: 'idml',
    mimeType: 'application/vnd.adobe.indesign-idml-package',
    sizeBytes: idmlBuffer.byteLength,
    sha256: sha256(idmlBuffer),
    uploadedAt: '2026-01-01T00:00:00.000Z',
    status: 'parsed',
    isSampleData: true,
    proofKind: 'approximate-idml-preview',
  };

  const baseArticle = await parseDocxBuffer(baseDocxBuffer, {
    articleId: `bench-art-${storyCount}-1`,
    sourceFileId: `bench-docx-${storyCount}-1`,
    fileName: 'article-1.docx',
    isSampleData: true,
  });

  const articles: StructuredArticle[] = [];
  const sourceDocxBytesByFileId = new Map<string, Buffer>();
  for (let i = 0; i < storyCount; i++) {
    const articleId = `bench-art-${storyCount}-${i + 1}`;
    const sourceFileId = `bench-docx-${storyCount}-${i + 1}`;
    articles.push({
      ...baseArticle,
      articleId,
      sourceFileId,
      sourceFileName: `article-${i + 1}.docx`,
    });
    sourceDocxBytesByFileId.set(sourceFileId, baseDocxBuffer);
  }

  const plan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION,
    planId: `bench-plan-${storyCount}`,
    projectId,
    publicationId: 'pub-bench',
    issueTitle: `Synthetic Benchmark ${storyCount}`,
    issueNumber: `BENCH-${storyCount}`,
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    status: 'approved',
    targetPageBudget: storyCount,
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    isSampleData: true,
    articles: articles.map((article, idx) => ({
      articleId: article.articleId,
      position: idx + 1,
      sectionLabel: 'Dosya',
      archetypeCandidates: ['essay'],
      estimatedPages: { min: 1, max: 1, source: 'heuristic-unmeasured' as const },
      locked: false,
      reviewRequired: false,
      targetIssueFileId: layoutFileId,
      targetStoryId: `story_p${idx + 1}`,
      bindingStatus: 'confirmed' as const,
    })),
  };

  const fixtureBuildMs = round2(performance.now() - tBuildStart);
  const sessionReuseAvailable =
    typeof (composerMod as unknown as { composeIdmlStoriesWithSessions?: unknown })
      .composeIdmlStoriesWithSessions === 'function';

  const coldRaw = await runMultiArticleIteration(
    storyCount,
    idmlBuffer,
    docxBuffers,
    layoutReport,
    layoutFile,
    articles,
    plan,
    sourceDocxBytesByFileId,
    'cold'
  );

  const composeStoriesSamples: number[] = [];
  const structuralQcSamples: number[] = [];
  const composePlusQcSamples: number[] = [];
  const multiFrameSamples: number[] = [];
  const docxFidelitySamples: number[] = [];
  const productionBundleSamples: number[] = [];
  const totalSamples: number[] = [];
  let peakRssBytes = coldRaw.rssBytes;
  let peakHeapUsedBytes = coldRaw.heapUsedBytes;

  for (let i = 1; i <= WARM_RUNS; i++) {
    const sample = await runMultiArticleIteration(
      storyCount,
      idmlBuffer,
      docxBuffers,
      layoutReport,
      layoutFile,
      articles,
      plan,
      sourceDocxBytesByFileId,
      `warm-${i}`
    );
    composeStoriesSamples.push(sample.composeStoriesMs);
    structuralQcSamples.push(sample.structuralQcMs);
    composePlusQcSamples.push(sample.composePlusQcMs);
    multiFrameSamples.push(sample.multiFrameComposeMs);
    docxFidelitySamples.push(sample.docxFidelityCompileMs);
    productionBundleSamples.push(sample.productionBundleMs);
    totalSamples.push(sample.totalMs);
    if (sample.rssBytes > peakRssBytes) peakRssBytes = sample.rssBytes;
    if (sample.heapUsedBytes > peakHeapUsedBytes) peakHeapUsedBytes = sample.heapUsedBytes;
  }

  return {
    storyCount,
    spreadCount: storyCount / 2,
    pageCount: storyCount,
    docxArticleCount: storyCount,
    idmlBytes: idmlBuffer.byteLength,
    docxBytesEach: baseDocxBuffer.byteLength,
    warmRuns: WARM_RUNS,
    fixtureBuildMs,
    sessionReuseAvailable,
    cold: {
      composeStoriesMs: round2(coldRaw.composeStoriesMs),
      structuralQcMs: round2(coldRaw.structuralQcMs),
      composePlusQcMs: round2(coldRaw.composePlusQcMs),
      multiFrameComposeMs: round2(coldRaw.multiFrameComposeMs),
      docxFidelityCompileMs: round2(coldRaw.docxFidelityCompileMs),
      productionBundleMs: round2(coldRaw.productionBundleMs),
      totalMs: round2(coldRaw.totalMs),
      rssBytes: coldRaw.rssBytes,
      heapUsedBytes: coldRaw.heapUsedBytes,
    },
    warm: {
      composeStories: summarize(composeStoriesSamples),
      structuralQc: summarize(structuralQcSamples),
      composePlusQc: summarize(composePlusQcSamples),
      multiFrameCompose: summarize(multiFrameSamples),
      docxFidelityCompile: summarize(docxFidelitySamples),
      productionBundle: summarize(productionBundleSamples),
      total: summarize(totalSamples),
      peakRssBytes,
      peakHeapUsedBytes,
    },
  };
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
  config: StoryFlowScenarioConfig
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

  for (let i = 0; i < WARM_RUNS; i++) {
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
    warmRuns: WARM_RUNS,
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

async function benchmarkWorkspaceSnapshot(): Promise<WorkspaceSnapshotBenchmarkResult> {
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
    for (let i = 0; i < WARM_RUNS; i++) {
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

/**
 * Deterministic Turkish vocabulary containing both precomposed characters
 * (ğ, ş, ı, İ, ö, ü, ç) and NFD combining marks (I\u0307, g\u0306, s\u0327, c\u0327, o\u0308, u\u0308)
 * so grapheme-cluster segmentation in `tr-TR` is realistically exercised.
 */
const TURKISH_COMBINING_TOKENS: readonly string[] = Object.freeze([
  'I\u0307stanbul',
  'C\u0327ag\u0306das\u0327',
  'tipografi',
  'o\u0308lc\u0327u\u0308lu\u0308',
  'mimarlık',
  'su\u0308tun',
  'bos\u0327luk',
  'dengesi',
  'Ig\u0306dır',
  'kültür',
  'yayın',
  'tasarım',
  'sayfa',
  'akıs\u0327ı',
  'o\u0308yku\u0308',
  'c\u0327erc\u0327eve',
  'okunaklılık',
  'harf',
  'aralıg\u0306ı',
  'basım',
  'editoryal',
  'du\u0308zenleme',
  'metin',
  'satır',
]);

const TURKISH_PULL_QUOTES: readonly string[] = Object.freeze([
  '“I\u0307yi bir sayfa akıs\u0327ı, okurun go\u0308zu\u0308nu\u0308 yormadan anlamı tas\u0327ır.”',
  '“C\u0327ag\u0306das\u0327 dergicilikte o\u0308lc\u0327u\u0308lu\u0308 bos\u0327luk, tipografinin sessiz ritmidir.”',
  '“Harflerin dengesi, u\u0308retim su\u0308recinde tek bir karakteri bile kaybetmeden korunur.”',
]);

function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
}

/**
 * Builds a deterministic Turkish editorial manuscript with exact `targetWordCount`
 * words, combining marks, headings, body paragraphs, and periodic pull quotes.
 */
export function buildSyntheticTurkishManuscriptBlocks(
  targetWordCount: number
): { blocks: EditorialFlowBlock[]; actualWordCount: number } {
  if (!Number.isInteger(targetWordCount) || targetWordCount < 20) {
    throw new Error(`targetWordCount must be an integer >= 20, got ${targetWordCount}`);
  }

  const blocks: EditorialFlowBlock[] = [];
  let orderIndex = 0;
  let wordsRemaining = targetWordCount;

  const pushBlock = (
    role: EditorialFlowBlock['role'],
    text: string,
    styleName: string,
    headingLevel: number | null = null
  ) => {
    const wc = countWords(text);
    blocks.push({
      sourceBlockId: `syn-block-${orderIndex + 1}`,
      orderIndex,
      role,
      text,
      styleName,
      headingLevel,
    });
    orderIndex += 1;
    wordsRemaining -= wc;
  };

  pushBlock(
    'headline',
    'I\u0307stanbul ve Ig\u0306dır Ekseninde C\u0327ag\u0306das\u0327 Tipografi Dosyası',
    'Baslik_Ana',
    1
  );
  pushBlock(
    'byline',
    'Hazırlayan: C\u0327ag\u0306la S\u0327ahin — O\u0308zel Aras\u0327tırma',
    'Spot_Giris'
  );

  let tokenCursor = 0;
  let paragraphIndex = 0;

  while (wordsRemaining > 0) {
    if (paragraphIndex > 0 && paragraphIndex % 6 === 0 && wordsRemaining >= 16) {
      const headingWords = ['Bo\u0308lu\u0308m', `${Math.floor(paragraphIndex / 6)}:`, 'Tipografi', 'Dengesi'];
      pushBlock('heading', headingWords.join(' '), 'Baslik_Ana', 2);
    }

    if (paragraphIndex > 0 && paragraphIndex % 4 === 0) {
      const quote = TURKISH_PULL_QUOTES[Math.floor(paragraphIndex / 4) % TURKISH_PULL_QUOTES.length]!;
      const quoteWords = countWords(quote);
      if (wordsRemaining >= quoteWords) {
        pushBlock('pullQuote', quote, 'Spot_Giris');
        if (wordsRemaining <= 0) break;
      }
    }

    const desiredBodyWords = Math.min(wordsRemaining, 65);
    const words: string[] = [];
    for (let i = 0; i < desiredBodyWords; i++) {
      const raw = TURKISH_COMBINING_TOKENS[tokenCursor % TURKISH_COMBINING_TOKENS.length]!;
      tokenCursor += 1;
      const isSentenceEnd = (i + 1) % 13 === 0 || i === desiredBodyWords - 1;
      words.push(isSentenceEnd ? `${raw}.` : raw);
    }
    pushBlock('body', words.join(' '), 'Govde_Metin');
    paragraphIndex += 1;
  }

  const actualWordCount = blocks.reduce((acc, b) => acc + countWords(b.text), 0);
  return { blocks, actualWordCount };
}

/**
 * Builds deterministic `reservedRegions` and `occupiedFrames` (`obstaclesPerPage`
 * total per page) distributed across `pageCount` pages while leaving a clear
 * lower-right slot on every page so `findNonOverlappingSlotOnPage` performs
 * full obstacle overlap scanning and succeeds in placing continuation frames.
 */
export function buildSyntheticPageObstacles(
  pageCount: number,
  obstaclesPerPage: number
): { reservedRegions: ReservedRegion[]; occupiedFrames: OccupiedFrame[] } {
  const reservedRegions: ReservedRegion[] = [];
  const occupiedFrames: OccupiedFrame[] = [];

  for (let pageIndex = 0; pageIndex < pageCount; pageIndex++) {
    for (let k = 0; k < obstaclesPerPage; k++) {
      const col = k % 8;
      const row = Math.floor(k / 8);
      const left = 40 + col * 34 + (row % 2) * 5;
      const top = 40 + row * 24 + (col % 3) * 3;
      const boundsPt = {
        top,
        left,
        bottom: top + 14,
        right: left + 24,
      };
      if (k % 2 === 0) {
        reservedRegions.push({
          id: `res_p${pageIndex}_${k}`,
          pageIndex,
          boundsPt,
          reason: 'synthetic-callout-obstacle',
        });
      } else {
        occupiedFrames.push({
          frameId: `occ_p${pageIndex}_${k}`,
          pageIndex,
          boundsPt,
        });
      }
    }
  }

  return { reservedRegions, occupiedFrames };
}

export async function benchmarkStoryFlowCorpus(
  corpus: StoryFlowSyntheticCorpusSpec,
  warmRuns = WARM_RUNS
): Promise<StoryFlowPaginationCorpusResult> {
  const tBuildStart = performance.now();
  const idmlBuffer = await buildScaledSyntheticIdml(corpus.pageCount);
  const report = await inspectIdmlBuffer(idmlBuffer, {
    fileId: `bench-sf-idml-${corpus.corpusId}`,
    fileName: `synthetic-${corpus.corpusId}.idml`,
    isSampleData: true,
  });
  const { blocks, actualWordCount } = buildSyntheticTurkishManuscriptBlocks(corpus.wordCount);
  const { reservedRegions, occupiedFrames } = buildSyntheticPageObstacles(
    corpus.pageCount,
    corpus.obstaclesPerPage
  );
  const fixtureBuildMs = round2(performance.now() - tBuildStart);

  // Measure analyzeStoryFlows (1 cold + warmRuns)
  const measureAnalyze = () => {
    const heapBefore = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    const flows = analyzeStoryFlows(report);
    const elapsedMs = performance.now() - t0;
    const mem = process.memoryUsage();
    return {
      elapsedMs,
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      transientHeapGrowthBytes: Math.max(0, mem.heapUsed - heapBefore),
      analyzedStoryCount: flows.length,
    };
  };

  const coldAnalyze = measureAnalyze();
  const warmAnalyzeSamples: number[] = [];
  let analyzePeakRss = coldAnalyze.rssBytes;
  let analyzePeakHeap = coldAnalyze.heapUsedBytes;
  let analyzePeakGrowth = coldAnalyze.transientHeapGrowthBytes;

  for (let i = 0; i < warmRuns; i++) {
    const sample = measureAnalyze();
    warmAnalyzeSamples.push(sample.elapsedMs);
    if (sample.rssBytes > analyzePeakRss) analyzePeakRss = sample.rssBytes;
    if (sample.heapUsedBytes > analyzePeakHeap) analyzePeakHeap = sample.heapUsedBytes;
    if (sample.transientHeapGrowthBytes > analyzePeakGrowth) {
      analyzePeakGrowth = sample.transientHeapGrowthBytes;
    }
  }

  // Configure solveOverflowLayout input for multi-frame & multi-page Turkish pagination
  const pageBoundsPt = { top: 0, left: 0, bottom: 841.89, right: 595.28 };
  const initialFrames: LayoutFrameGeometry[] = [
    {
      frameId: 'tf_p1',
      pageIndex: 0,
      pageId: 'u_pg_1',
      spreadId: 'u_sp_1',
      widthPt: 220,
      heightPt: 260,
      columnCount: 1,
      columnGutterPt: 12,
      topPt: 500,
      leftPt: 330,
      pageBoundsPt,
    },
  ];
  const policy: OverflowExpansionPolicy = {
    allowFrameExpansion: true,
    allowPageExpansion: true,
    maxContinuationFrames: corpus.pageCount * 2,
    maxContinuationPages: corpus.pageCount,
    targetPageBudget: corpus.pageCount + 30,
    templatePageGeometry: {
      pageWidthPt: 595.28,
      pageHeightPt: 841.89,
      frameWidthPt: 220,
      frameHeightPt: 260,
      columnCount: 1,
      columnGutterPt: 12,
    },
    continuationFrameGapPt: 8,
  };

  const measureSolve = () => {
    const heapBefore = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    const result = solveOverflowLayout({
      storyId: 'story_p1',
      blocks,
      initialFrames,
      typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
      policy,
      existingTotalPageCount: corpus.pageCount,
      pageBoundsPt,
      reservedRegions,
      occupiedFrames,
      continuationFrameGapPt: 8,
    });
    const elapsedMs = performance.now() - t0;
    const mem = process.memoryUsage();
    return {
      elapsedMs,
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      transientHeapGrowthBytes: Math.max(0, mem.heapUsed - heapBefore),
      result,
    };
  };

  const coldSolve = measureSolve();
  const warmSolveSamples: number[] = [];
  let solvePeakRss = coldSolve.rssBytes;
  let solvePeakHeap = coldSolve.heapUsedBytes;
  let solvePeakGrowth = coldSolve.transientHeapGrowthBytes;

  for (let i = 0; i < warmRuns; i++) {
    const sample = measureSolve();
    warmSolveSamples.push(sample.elapsedMs);
    if (sample.rssBytes > solvePeakRss) solvePeakRss = sample.rssBytes;
    if (sample.heapUsedBytes > solvePeakHeap) solvePeakHeap = sample.heapUsedBytes;
    if (sample.transientHeapGrowthBytes > solvePeakGrowth) {
      solvePeakGrowth = sample.transientHeapGrowthBytes;
    }
  }

  return {
    corpus,
    warmRuns,
    fixtureBuildMs,
    idmlBytes: idmlBuffer.byteLength,
    blockCount: blocks.length,
    actualWordCount,
    totalObstacles: reservedRegions.length + occupiedFrames.length,
    analyzeStoryFlows: {
      coldMs: round2(coldAnalyze.elapsedMs),
      warm: summarize(warmAnalyzeSamples),
      coldRssBytes: coldAnalyze.rssBytes,
      coldHeapUsedBytes: coldAnalyze.heapUsedBytes,
      peakRssBytes: analyzePeakRss,
      peakHeapUsedBytes: analyzePeakHeap,
      peakTransientHeapGrowthBytes: analyzePeakGrowth,
      analyzedStoryCount: coldAnalyze.analyzedStoryCount,
    },
    solveOverflowLayout: {
      coldMs: round2(coldSolve.elapsedMs),
      warm: summarize(warmSolveSamples),
      coldRssBytes: coldSolve.rssBytes,
      coldHeapUsedBytes: coldSolve.heapUsedBytes,
      peakRssBytes: solvePeakRss,
      peakHeapUsedBytes: solvePeakHeap,
      peakTransientHeapGrowthBytes: solvePeakGrowth,
      status: coldSolve.result.status,
      fidelityExactMatch: coldSolve.result.fidelityCheck.exactMatch,
      totalPagesUsed: coldSolve.result.totalPagesUsed,
      totalFramesUsed: coldSolve.result.totalFramesUsed,
      generatedFramesCount: coldSolve.result.generatedFrames.length,
      generatedPagesCount: coldSolve.result.generatedPages.length,
    },
  };
}

/**
 * Evaluates whether measured story-flow pagination telemetry on the 50-story or
 * 5,000-word synthetic corpora breaches any Option 1 promotion threshold.
 */
export function evaluateOption1PromotionGate(
  corpusResults: readonly StoryFlowPaginationCorpusResult[],
  thresholds = STORY_FLOW_REVISIT_THRESHOLDS
): Option1PromotionGateResult {
  const breaches: Option1PromotionBreach[] = [];
  const evaluatedCorpusIds: string[] = [];

  for (const entry of corpusResults) {
    const isTriggerCorpus =
      entry.corpus.isOption1TriggerCorpus ||
      entry.corpus.storyCount >= 50 ||
      entry.corpus.wordCount >= 5000;
    if (!isTriggerCorpus) continue;

    evaluatedCorpusIds.push(entry.corpus.corpusId);

    if (entry.solveOverflowLayout.warm.p95Ms > thresholds.solveOverflowLayoutWarmP95Ms) {
      breaches.push({
        corpusId: entry.corpus.corpusId,
        metric: 'solveOverflowLayoutWarmP95Ms',
        observed: entry.solveOverflowLayout.warm.p95Ms,
        threshold: thresholds.solveOverflowLayoutWarmP95Ms,
        unit: 'ms',
      });
    }

    if (entry.analyzeStoryFlows.warm.p95Ms > thresholds.analyzeStoryFlowsWarmP95Ms) {
      breaches.push({
        corpusId: entry.corpus.corpusId,
        metric: 'analyzeStoryFlowsWarmP95Ms',
        observed: entry.analyzeStoryFlows.warm.p95Ms,
        threshold: thresholds.analyzeStoryFlowsWarmP95Ms,
        unit: 'ms',
      });
    }

    const maxTransientGrowth = Math.max(
      entry.analyzeStoryFlows.peakTransientHeapGrowthBytes,
      entry.solveOverflowLayout.peakTransientHeapGrowthBytes
    );
    if (maxTransientGrowth > thresholds.transientHeapGrowthBytes) {
      breaches.push({
        corpusId: entry.corpus.corpusId,
        metric: 'transientHeapGrowthBytes',
        observed: maxTransientGrowth,
        threshold: thresholds.transientHeapGrowthBytes,
        unit: 'bytes',
      });
    }
  }

  return {
    option1Id: OPTION_1_PROMOTION_ID,
    baselineSha: BASELINE_SHA,
    thresholds: STORY_FLOW_REVISIT_THRESHOLDS,
    evaluatedCorpusIds,
    shouldPromoteOption1: breaches.length > 0,
    breaches,
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const storyFlowOnly = args.has('--story-flow-only');
  const runLegacy = !storyFlowOnly && !args.has('--multi-article-only');
  const runMultiArticle = !storyFlowOnly && !args.has('--legacy-only');

  const results: IssueBenchmarkResult[] = [];
  if (runLegacy) {
    for (const pageCount of [48, 96]) {
      results.push(await benchmarkPageCount(pageCount));
    }
  }

  const multiArticleResults: MultiArticleBenchmarkResult[] = [];
  if (runMultiArticle) {
    for (const storyCount of MULTI_ARTICLE_STORY_COUNTS) {
      multiArticleResults.push(await benchmarkMultiArticleTier(storyCount));
    }
  }

  let workspaceSnapshot: WorkspaceSnapshotBenchmarkResult | undefined;
  if (!storyFlowOnly) {
    workspaceSnapshot = await benchmarkWorkspaceSnapshot();
  }

  const storyFlowPagination: StoryFlowPaginationCorpusResult[] = [];
  for (const corpus of STORY_FLOW_SYNTHETIC_CORPORA) {
    storyFlowPagination.push(await benchmarkStoryFlowCorpus(corpus));
  }
  const option1PromotionGate = evaluateOption1PromotionGate(storyFlowPagination);

  const storyFlowBenchmarks: StoryFlowBenchmarkResult[] = [];
  for (const scenario of STORY_FLOW_SCENARIOS) {
    storyFlowBenchmarks.push(await benchmarkStoryFlowScenario(scenario));
  }

  const payload = {
    schemaVersion: 2,
    benchmarkId: 'FW-6.5.1-synthetic-multi-article-with-story-flow-pagination',
    baselineSha: BASELINE_SHA,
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
    multiArticleResults,
    ...(workspaceSnapshot ? { workspaceSnapshot } : {}),
    storyFlowBenchmarks,
    storyFlowPagination,
    option1PromotionGate,
  };

  console.log(JSON.stringify(payload, null, 2));
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === currentFilePath) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
