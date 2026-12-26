import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path, { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import JSZip from 'jszip';
import {
  SCHEMA_VERSION,
  type StructuredArticle,
  type UploadedFileRecord,
  type VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import {
  allocateMultiFrameSlots,
  composeIdmlStories,
  composeIdmlStory,
  composeMultiFrameIdmlPackage,
  type ComposeIdmlParagraph,
} from '../packages/idml-core/src/composer/index.ts';
import {
  compileDocxFidelity,
  parseDocxBuffer,
} from '../packages/docx-core/src/index.ts';
import { extractPublicationLayoutFeatures } from '../packages/design-dna/src/index.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import {
  analyzeStoryFlows,
  DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
  solveOverflowLayout,
  type EditorialFlowBlock,
  type LayoutFrameGeometry,
  type OccupiedFrame,
  type OverflowExpansionPolicy,
  type ReservedRegion,
} from '../packages/story-flow/src/index.ts';
import {
  validateIssueCompositionOutput,
  type ExpectedStoryReplacement,
} from '../src/server/issue-composition-qc.ts';
import { buildIssueProductionOutput } from '../src/server/production-output.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { acquireProjectWriterLease, bindProjectRepository } from '../src/server/writer-authority.ts';

export interface SummaryStats {
  sampleCount: number;
  minMs: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
  p95DistinctFromMax: boolean;
  samplesMs: number[];
}

export type StageSummaryStats = Omit<SummaryStats, 'sampleCount' | 'p95DistinctFromMax'> &
  Partial<Pick<SummaryStats, 'sampleCount' | 'p95DistinctFromMax'>>;

export interface StageMemoryStats {
  coldRssBytes: number;
  coldHeapUsedBytes: number;
  maxObservedAfterStageRssBytes: number;
  maxObservedAfterStageHeapUsedBytes: number;
}

export interface StageBenchmarkSummary {
  coldMs: number;
  warm: StageSummaryStats;
  memory: StageMemoryStats;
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

interface StoryFlowGraphBenchmarkResult {
  storyCount: number;
  pageCount: number;
  frameCount: number;
  warmRuns: number;
  coldMs: number;
  warm: SummaryStats;
  peakRssBytes: number;
  peakHeapUsedBytes: number;
  verifiedChainCount: number;
}

interface OverflowLayoutBenchmarkResult {
  profile: 'standard-10' | 'dense-40' | 'dense-60';
  obstaclesPerPage: number;
  wordCountTarget: number;
  actualWordCount: number;
  blockCount: number;
  warmRuns: number;
  coldMs: number;
  warm: SummaryStats;
  peakRssBytes: number;
  peakHeapUsedBytes: number;
  status: 'fit' | 'overflow-refused';
  totalFramesUsed: number;
  totalPagesUsed: number;
  fidelityExactMatch: boolean;
}

export type MultiArticleStageName =
  | 'idmlInspect'
  | 'docxParse'
  | 'docxFidelityCompile'
  | 'multiArticleCompose'
  | 'multiFrameCompose'
  | 'structuralQc'
  | 'multiArticleComposePlusQc'
  | 'productionBundle'
  | 'nestedZipRecompression'
  | 'designDna';

export interface StoryFlowGraphWorkloadSpec {
  readonly activeStoryCount: number;
  readonly spreadCount: number;
  readonly pageCount: number;
}

export interface StoryFlowLayoutWorkloadSpec {
  readonly layoutStoryCount: 1;
  readonly wordCount: number;
  readonly availablePageCount: number;
  readonly obstaclesPerPage: number;
}

export interface StoryFlowSyntheticCorpusSpec {
  readonly corpusId: string;
  readonly description: string;
  readonly graphWorkload: StoryFlowGraphWorkloadSpec;
  readonly layoutWorkload: StoryFlowLayoutWorkloadSpec;
  readonly isProvisionalGateCorpus: boolean;
}

export interface StoryFlowStageMetrics {
  readonly coldMs: number;
  readonly warmupRuns: number;
  readonly measuredRuns: number;
  readonly warm: SummaryStats;
  readonly coldRssBytes: number;
  readonly coldHeapUsedBytes: number;
  readonly peakRssBytes: number;
  readonly peakHeapUsedBytes: number;
  readonly medianRetainedHeapDeltaBytes: number;
  readonly peakRetainedHeapDeltaBytes: number;
}

export interface StoryFlowPaginationCorpusResult {
  readonly corpus: StoryFlowSyntheticCorpusSpec;
  readonly warmupRuns: number;
  readonly measuredRuns: number;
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
    readonly measuredFidelityExactMatchCount: number;
    readonly totalPagesUsed: number;
    readonly totalFramesUsed: number;
    readonly generatedFramesCount: number;
    readonly generatedPagesCount: number;
  };
}

export interface StoryFlowTrialResult {
  readonly trialIndex: number;
  readonly pid: number;
  readonly warmupRuns: number;
  readonly measuredRuns: number;
  readonly corpora: readonly StoryFlowPaginationCorpusResult[];
}

export interface StoryFlowMethodologyMetadata {
  readonly warmupRunsPerTrial: number;
  readonly measuredRunsPerTrial: number;
  readonly freshProcessTrials: number;
  readonly totalMeasuredSamplesPerCorpus: number;
  readonly processIsolation: 'fresh-child-process-per-trial';
  readonly p95Method: string;
  readonly memoryMetricNote: string;
  readonly workloadSeparationNote: string;
  readonly scopeBoundary: string;
}

export interface Option1PromotionBreach {
  readonly corpusId: string;
  readonly stage: 'analyzeStoryFlows' | 'solveOverflowLayout';
  readonly workloadDimension: string;
  readonly metric:
    | 'solveOverflowLayoutWarmP95Ms'
    | 'analyzeStoryFlowsWarmP95Ms'
    | 'retainedHeapDeltaBytes';
  readonly observed: number;
  readonly threshold: number;
  readonly unit: 'ms' | 'bytes';
}

export interface Option1PromotionGateResult {
  readonly gateClassification: 'provisional-synthetic-telemetry';
  readonly comparesOption1AgainstBaseline: false;
  readonly provisionalRationale: string;
  readonly option1Id: typeof OPTION_1_PROMOTION_ID;
  readonly baselineSha: typeof BASELINE_SHA;
  readonly thresholds: typeof STORY_FLOW_REVISIT_THRESHOLDS;
  readonly evaluatedCorpusIds: readonly string[];
  readonly shouldPromoteOption1: boolean;
  readonly breaches: readonly Option1PromotionBreach[];
}

export const BASELINE_SHA = 'c6e644f' as const;
export const OPTION_1_PROMOTION_ID = 'option_1_cached_segmenter_and_indexed_scans' as const;

export const STORY_FLOW_BENCHMARK_DEFAULTS = Object.freeze({
  warmupRunsPerTrial: 3,
  measuredRunsPerTrial: 20,
  freshProcessTrials: 3,
});

export const STORY_FLOW_REVISIT_THRESHOLDS = Object.freeze({
  solveOverflowLayoutWarmP95Ms: 500,
  analyzeStoryFlowsWarmP95Ms: 100,
  retainedHeapDeltaBytes: 128 * 1024 * 1024, // 128 MiB provisional post-call retained heap delta guardrail
});

export const STORY_FLOW_SYNTHETIC_CORPORA: readonly StoryFlowSyntheticCorpusSpec[] = Object.freeze([
  Object.freeze({
    corpusId: 'graph-20s__layout-1x1000w-10obs',
    description:
      'Scaling reference: 20 active IDML graph stories across 10 spreads (analyzeStoryFlows) paired separately with 1 single 1,000-word Turkish layout story across 20 pages with 10 obstacles/page (solveOverflowLayout).',
    graphWorkload: Object.freeze({
      activeStoryCount: 20,
      spreadCount: 10,
      pageCount: 20,
    }),
    layoutWorkload: Object.freeze({
      layoutStoryCount: 1 as const,
      wordCount: 1000,
      availablePageCount: 20,
      obstaclesPerPage: 10,
    }),
    isProvisionalGateCorpus: false,
  }),
  Object.freeze({
    corpusId: 'graph-50s__layout-1x2500w-25obs',
    description:
      'Provisional gate tier (medium): 50 active IDML graph stories across 25 spreads (analyzeStoryFlows) paired separately with 1 single 2,500-word Turkish layout story across 50 pages with 25 obstacles/page (solveOverflowLayout).',
    graphWorkload: Object.freeze({
      activeStoryCount: 50,
      spreadCount: 25,
      pageCount: 50,
    }),
    layoutWorkload: Object.freeze({
      layoutStoryCount: 1 as const,
      wordCount: 2500,
      availablePageCount: 50,
      obstaclesPerPage: 25,
    }),
    isProvisionalGateCorpus: true,
  }),
  Object.freeze({
    corpusId: 'graph-100s__layout-1x5000w-40obs',
    description:
      'Provisional gate tier (large): 100 active IDML graph stories across 50 spreads (analyzeStoryFlows) paired separately with 1 single 5,000-word Turkish layout story across 100 pages with 40 obstacles/page (solveOverflowLayout).',
    graphWorkload: Object.freeze({
      activeStoryCount: 100,
      spreadCount: 50,
      pageCount: 100,
    }),
    layoutWorkload: Object.freeze({
      layoutStoryCount: 1 as const,
      wordCount: 5000,
      availablePageCount: 100,
      obstaclesPerPage: 40,
    }),
    isProvisionalGateCorpus: true,
  }),
]);

export interface MultiArticleBenchmarkResult {
  activeStoryCount: number;
  pageCount: number;
  spreadCount: number;
  docxArticleCount: number;
  idmlBytes: number;
  singleDocxBytes: number;
  totalDocxBytes: number;
  warmRuns: number;
  fixtureBuildMs: number;
  stages: Record<MultiArticleStageName, StageBenchmarkSummary>;
  hypotheticalNestedZipRecompressionSharePct: {
    coldPct: number;
    warmMedianPct: number;
    warmP95Pct: number;
    samplesPct: number[];
  };
  maxObservedAfterStageRssBytes: number;
  maxObservedAfterStageHeapUsedBytes: number;
  thresholds: {
    composePlusQcP95Ms: number;
    maxObservedAfterStageRssBytes: number;
    hypotheticalNestedZipRecompressionSharePct: number;
  };
  thresholdStatus: {
    composePlusQcP95Exceeded: boolean;
    maxObservedAfterStageRssExceeded: boolean;
    anyThresholdExceeded: boolean;
  };
}
export interface MultiArticleOption1PromotionBreach {
  activeStoryCount: number;
  metric: 'composePlusQcP95Ms' | 'maxObservedAfterStageRssBytes';
  observed: number;
  threshold: number;
  unit: 'ms' | 'bytes' | 'percent';
}

export interface Option1PromotionDecision {
  baselineSha: string;
  evaluatedStoryCounts: number[];
  thresholds: {
    composePlusQcP95Ms: number;
    maxObservedAfterStageRssBytes: number;
    maxObservedAfterStageRssMiB: number;
    hypotheticalNestedZipRecompressionSharePct: number;
  };
  breaches: MultiArticleOption1PromotionBreach[];
  candidateComparisonRequired: boolean;
  recommendedOption:
    | 'candidate_comparison_required'
    | 'no_synthetic_trigger_observed'
    | 'inconclusive_missing_required_corpus';
}

export interface MultiArticleBenchmarkOptions {
  warmRuns?: number;
}

export interface BenchmarkCliOptions {
  mode: 'all' | 'multi-article' | 'legacy';
  storyCounts: number[];
  warmRuns: number;
}

export const TARGET_INGEST_PLUS_COMPOSE_P95_MS = 5000;
export const WARM_RUNS = 5;
export const DEFAULT_MULTI_ARTICLE_STORY_COUNTS = [20, 50, 100] as const;

export const OPTION_1_PROMOTION_THRESHOLDS = {
  composePlusQcP95Ms: TARGET_INGEST_PLUS_COMPOSE_P95_MS,
  maxObservedAfterStageRssMiB: 512,
  maxObservedAfterStageRssBytes: 512 * 1024 * 1024,
  hypotheticalNestedZipRecompressionSharePct: 25,
  evaluatedStoryCounts: [50, 100] as readonly number[],
} as const;

const MULTI_ARTICLE_STAGES: readonly MultiArticleStageName[] = [
  'idmlInspect',
  'docxParse',
  'docxFidelityCompile',
  'multiArticleCompose',
  'multiFrameCompose',
  'structuralQc',
  'multiArticleComposePlusQc',
  'productionBundle',
  'nestedZipRecompression',
  'designDna',
];

const PINNED_ZIP_DATE = new Date('2000-01-01T00:00:00.000Z');

function sha256(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function summarize(samples: number[]): SummaryStats {
  if (samples.length === 0) {
    throw new Error('summarize requires at least one sample');
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  const median =
    n % 2 === 1
      ? sorted[Math.floor(n / 2)]!
      : (sorted[n / 2 - 1]! + sorted[n / 2]!) / 2;
  const p95Index = Math.min(n - 1, Math.max(0, Math.ceil(0.95 * n) - 1));
  return {
    sampleCount: n,
    minMs: round2(sorted[0]!),
    medianMs: round2(median),
    p95Ms: round2(sorted[p95Index]!),
    maxMs: round2(sorted[n - 1]!),
    p95DistinctFromMax: p95Index < n - 1,
    samplesMs: samples.map(round2),
  };
}

function medianInteger(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  return n % 2 === 1
    ? Math.round(sorted[Math.floor(n / 2)]!)
    : Math.round((sorted[n / 2 - 1]! + sorted[n / 2]!) / 2);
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
  const put = (filePath: string, content: string, store = false) => {
    zip.file(filePath, content, {
      date: PINNED_ZIP_DATE,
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

export async function benchmarkPageCount(
  pageCount: number,
  warmRuns = WARM_RUNS
): Promise<IssueBenchmarkResult> {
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

  for (let i = 1; i <= warmRuns; i++) {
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
    warmRuns,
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

const TURKISH_EDITORIAL_SENTENCES = [
  'İstanbul’un eski matbaalarında çağdaş tipografi anlayışı, harflerin soluk alan aralığıyla şekillenir.',
  'Iğdır, İzmir ve Eskişehir’den derlenen gözlemler, ğ, ş, ı, İ, ö, ü ve ç harflerinin ölçülü dizgisini sınar.',
  'Çok sütunlu dergi sayfalarında görsel kesitler, dipnotlar ve alıntı kutuları çakışmadan yerleştirilmelidir.',
  'Okur\u00A0deneyimi için noktalama işaretleri — tırnaklar, tireler ve yumuşak\u00ADtireler — eksiksiz korunur.',
  'I\u0307stanbul ve i\u0307nsanlık örneğindeki birleşik işaretler normalize edilmeden özgün kod noktalarıyla saklanır.',
  'Hiçbir paragraf sessizce kırpılmaz; taşma halinde yeni çerçeve veya devam sayfası deterministik kurallarla açılır.',
] as const;

function buildTurkishSyntheticBlocks(targetWordCount: number): {
  blocks: EditorialFlowBlock[];
  actualWordCount: number;
} {
  const blocks: EditorialFlowBlock[] = [
    {
      sourceBlockId: 'bench-headline',
      orderIndex: 0,
      role: 'headline',
      text: 'Çağdaş Dergi Sayfalarında Yoğun Görsel Çevreleyen Türkçe Metin Akışı',
      styleName: 'Baslik_Ana',
      headingLevel: 1,
    },
    {
      sourceBlockId: 'bench-byline',
      orderIndex: 1,
      role: 'byline',
      text: 'Hazırlayan: Çağla Şahin & İhsan Öztürk — Sentetik Ölçüm Dosyası',
      styleName: 'Spot_Giris',
      headingLevel: null,
    },
  ];

  const countWords = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;
  let actualWordCount = blocks.reduce((acc, b) => acc + countWords(b.text), 0);
  let orderIndex = blocks.length;
  let paragraphNum = 1;

  while (actualWordCount < targetWordCount) {
    if (paragraphNum % 6 === 0) {
      const headingText = `Bölüm ${Math.floor(paragraphNum / 6)}: Çoklu Çerçeve ve Ölçüm Önbelleği`;
      blocks.push({
        sourceBlockId: `bench-heading-${paragraphNum}`,
        orderIndex: orderIndex++,
        role: 'heading',
        text: headingText,
        styleName: 'Baslik_Ana',
        headingLevel: 2,
      });
      actualWordCount += countWords(headingText);
    }

    if (paragraphNum % 8 === 0) {
      const quoteText =
        '“Doğru satır aralığı ve tutarlı ızgara dizini, yoğun görselli sayfalarda bile düşüncenin nefes almasını sağlar.”';
      blocks.push({
        sourceBlockId: `bench-quote-${paragraphNum}`,
        orderIndex: orderIndex++,
        role: 'pullQuote',
        text: quoteText,
        styleName: 'Spot_Giris',
        headingLevel: null,
      });
      actualWordCount += countWords(quoteText);
    }

    const parts: string[] = [];
    for (let s = 0; s < 4; s++) {
      parts.push(TURKISH_EDITORIAL_SENTENCES[(paragraphNum + s) % TURKISH_EDITORIAL_SENTENCES.length]!);
    }
    const bodyText = parts.join(' ');
    blocks.push({
      sourceBlockId: `bench-body-${paragraphNum}`,
      orderIndex: orderIndex++,
      role: 'body',
      text: bodyText,
      styleName: 'Govde_Metin',
      headingLevel: null,
    });
    actualWordCount += countWords(bodyText);
    paragraphNum += 1;
  }

  return { blocks, actualWordCount };
}

function buildSyntheticObstaclesForPage(
  pageIndex: number,
  obstaclesPerPage: number
): { occupiedFrames: OccupiedFrame[]; reservedRegions: ReservedRegion[] } {
  const occupiedFrames: OccupiedFrame[] = [];
  const reservedRegions: ReservedRegion[] = [];

  // Place small deterministic cutouts/captions in a staggered grid within the
  // upper-left / middle band of the page while leaving room for continuation frames.
  const cols = obstaclesPerPage <= 10 ? 5 : 8;
  const cellW = 46;
  const cellH = 26;
  const startLeft = 220;
  const startTop = 44;

  for (let i = 0; i < obstaclesPerPage; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const left = startLeft + col * (cellW + 4);
    const top = startTop + row * (cellH + 4);
    const boundsPt = {
      top,
      left,
      bottom: top + cellH,
      right: left + cellW,
    };
    if (i % 2 === 0) {
      occupiedFrames.push({
        frameId: `bench-occ-p${pageIndex}-${i}`,
        pageIndex,
        boundsPt,
      });
    } else {
      reservedRegions.push({
        id: `bench-res-p${pageIndex}-${i}`,
        pageIndex,
        boundsPt,
        reason: 'synthetic-photo-cutout',
        locked: true,
      });
    }
  }

  return { occupiedFrames, reservedRegions };
}

async function benchmarkStoryFlowGraph(storyCount: number): Promise<StoryFlowGraphBenchmarkResult> {
  const idmlBuffer = await buildScaledSyntheticIdml(storyCount);
  const report = await inspectIdmlBuffer(idmlBuffer, {
    fileId: `bench-storyflow-${storyCount}`,
    fileName: `synthetic-${storyCount}-stories.idml`,
    isSampleData: true,
  });

  const tCold0 = performance.now();
  const coldFlows = analyzeStoryFlows(report);
  const coldMs = performance.now() - tCold0;
  const coldMem = process.memoryUsage();

  const warmSamples: number[] = [];
  let peakRssBytes = coldMem.rss;
  let peakHeapUsedBytes = coldMem.heapUsed;

  for (let i = 0; i < WARM_RUNS; i++) {
    const t0 = performance.now();
    analyzeStoryFlows(report);
    warmSamples.push(performance.now() - t0);
    const mem = process.memoryUsage();
    if (mem.rss > peakRssBytes) peakRssBytes = mem.rss;
    if (mem.heapUsed > peakHeapUsedBytes) peakHeapUsedBytes = mem.heapUsed;
  }

  return {
    storyCount,
    pageCount: storyCount,
    frameCount: report.textFrames.length,
    warmRuns: WARM_RUNS,
    coldMs: round2(coldMs),
    warm: summarize(warmSamples),
    peakRssBytes,
    peakHeapUsedBytes,
    verifiedChainCount: coldFlows.filter((f) => f.status === 'verified-structural-chain').length,
  };
}

function benchmarkOverflowLayout(
  profile: 'standard-10' | 'dense-40' | 'dense-60',
  obstaclesPerPage: number,
  wordCountTarget: number
): OverflowLayoutBenchmarkResult {
  const { blocks, actualWordCount } = buildTurkishSyntheticBlocks(wordCountTarget);

  const initialFrames: LayoutFrameGeometry[] = [
    {
      frameId: 'bench-f0',
      pageIndex: 0,
      pageId: 'p1',
      spreadId: 'sp1',
      widthPt: 160,
      heightPt: 220,
      columnCount: 1,
      columnGutterPt: 12,
      topPt: 36,
      leftPt: 36,
      pageBoundsPt: { top: 0, left: 0, bottom: 842, right: 640 },
    },
    {
      frameId: 'bench-f1',
      pageIndex: 1,
      pageId: 'p2',
      spreadId: 'sp1',
      widthPt: 180,
      heightPt: 220,
      columnCount: 1,
      columnGutterPt: 12,
      topPt: 36,
      leftPt: 36,
      pageBoundsPt: { top: 0, left: 0, bottom: 842, right: 640 },
    },
  ];

  const occupiedFrames: OccupiedFrame[] = [];
  const reservedRegions: ReservedRegion[] = [];
  for (const pageIdx of [0, 1]) {
    const obs = buildSyntheticObstaclesForPage(pageIdx, obstaclesPerPage);
    occupiedFrames.push(...obs.occupiedFrames);
    reservedRegions.push(...obs.reservedRegions);
  }

  const policy: OverflowExpansionPolicy = {
    allowFrameExpansion: true,
    allowPageExpansion: true,
    maxContinuationFrames: 40,
    maxContinuationPages: 24,
    targetPageBudget: 30,
    templatePageGeometry: {
      pageWidthPt: 640,
      pageHeightPt: 842,
      frameWidthPt: 160,
      frameHeightPt: 180,
      columnCount: 1,
      columnGutterPt: 12,
    },
  };

  const runOnce = () =>
    solveOverflowLayout({
      storyId: `bench-overflow-${profile}-${wordCountTarget}`,
      blocks,
      initialFrames,
      typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
      policy,
      occupiedFrames,
      reservedRegions,
    });

  const tCold0 = performance.now();
  const coldResult = runOnce();
  const coldMs = performance.now() - tCold0;
  const coldMem = process.memoryUsage();

  const warmSamples: number[] = [];
  let peakRssBytes = coldMem.rss;
  let peakHeapUsedBytes = coldMem.heapUsed;

  for (let i = 0; i < WARM_RUNS; i++) {
    const t0 = performance.now();
    runOnce();
    warmSamples.push(performance.now() - t0);
    const mem = process.memoryUsage();
    if (mem.rss > peakRssBytes) peakRssBytes = mem.rss;
    if (mem.heapUsed > peakHeapUsedBytes) peakHeapUsedBytes = mem.heapUsed;
  }

  return {
    profile,
    obstaclesPerPage,
    wordCountTarget,
    actualWordCount,
    blockCount: blocks.length,
    warmRuns: WARM_RUNS,
    coldMs: round2(coldMs),
    warm: summarize(warmSamples),
    peakRssBytes,
    peakHeapUsedBytes,
    status: coldResult.status,
    totalFramesUsed: coldResult.totalFramesUsed,
    totalPagesUsed: coldResult.totalPagesUsed,
    fidelityExactMatch: coldResult.fidelityCheck.exactMatch,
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

export interface WorkspaceSnapshotBenchmarkResult {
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
  const put = (filePath: string, content: string) => {
    zip.file(filePath, content, { date: PINNED_ZIP_DATE, compression: 'DEFLATE' });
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

export async function benchmarkWorkspaceSnapshot(
  warmRuns = WARM_RUNS
): Promise<WorkspaceSnapshotBenchmarkResult> {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'folioweave-snapshot-bench-'));
  let writerLease: Awaited<ReturnType<typeof acquireProjectWriterLease>> | undefined;
  try {
    const repo = new ProjectRepository(path.join(tempRoot, 'projects-v1'));
    writerLease = await acquireProjectWriterLease(tempRoot, {
      createRoot: false,
      adjustRootPermissions: false,
    });
    bindProjectRepository(writerLease, repo);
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
    try {
      await writerLease?.release();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}

/**
 * Isolates the wall-clock cost of DEFLATE level-6 re-compression of already-compressed
 * `.idml` and `.docx` ZIP entries versus `STORE` without mutating `production-output.ts`.
 */
async function measureNestedZipRecompressionMs(
  layoutBytes: Buffer,
  docxBuffers: readonly Buffer[]
): Promise<number> {
  const buildArchive = async (compression: 'DEFLATE' | 'STORE'): Promise<number> => {
    const zip = new JSZip();
    const put = (filePath: string, bytes: Buffer) =>
      zip.file(filePath, bytes, {
        date: PINNED_ZIP_DATE,
        createFolders: false,
        compression,
        ...(compression === 'DEFLATE' ? { compressionOptions: { level: 6 } } : {}),
      });
    put('sources/layout.idml', layoutBytes);
    for (let i = 0; i < docxBuffers.length; i++) {
      put(`sources/article-${i + 1}.docx`, docxBuffers[i]!);
    }
    const start = performance.now();
    await zip.generateAsync({
      type: 'nodebuffer',
      compression,
      ...(compression === 'DEFLATE' ? { compressionOptions: { level: 6 } } : {}),
      mimeType: 'application/zip',
      platform: 'UNIX',
    });
    return performance.now() - start;
  };

  const deflateMs = await buildArchive('DEFLATE');
  const storeMs = await buildArchive('STORE');
  return Math.max(0, deflateMs - storeMs);
}

interface MultiArticleIterationSample {
  stageMs: Record<MultiArticleStageName, number>;
  stageMemory: Record<MultiArticleStageName, { rssBytes: number; heapUsedBytes: number }>;
  nestedZipRecompressionSharePct: number;
  maxObservedAfterStageRssBytes: number;
  maxObservedAfterStageHeapUsedBytes: number;
}

function captureMemory(): { rssBytes: number; heapUsedBytes: number } {
  const mem = process.memoryUsage();
  return { rssBytes: mem.rss, heapUsedBytes: mem.heapUsed };
}

async function runMultiArticleIteration(
  idmlBuffer: Buffer,
  docxBuffers: readonly Buffer[],
  activeStoryCount: number,
  iterationLabel: string
): Promise<MultiArticleIterationSample> {
  const stageMs = {} as Record<MultiArticleStageName, number>;
  const stageMemory = {} as Record<MultiArticleStageName, { rssBytes: number; heapUsedBytes: number }>;
  let maxObservedAfterStageRssBytes = 0;
  let maxObservedAfterStageHeapUsedBytes = 0;

  const recordStage = (name: MultiArticleStageName, elapsedMs: number) => {
    const mem = captureMemory();
    stageMs[name] = elapsedMs;
    stageMemory[name] = mem;
    if (mem.rssBytes > maxObservedAfterStageRssBytes) maxObservedAfterStageRssBytes = mem.rssBytes;
    if (mem.heapUsedBytes > maxObservedAfterStageHeapUsedBytes) {
      maxObservedAfterStageHeapUsedBytes = mem.heapUsedBytes;
    }
  };

  const projectId = `bench-project-${activeStoryCount}`;
  const layoutFileId = `bench-idml-${activeStoryCount}-${iterationLabel}`;
  const layoutFileName = `synthetic-${activeStoryCount}s.idml`;
  const layoutSha = sha256(idmlBuffer);

  // Stage 1: IDML inspection
  const tInspectStart = performance.now();
  const report = await inspectIdmlBuffer(idmlBuffer, {
    fileId: layoutFileId,
    fileName: layoutFileName,
    isSampleData: true,
  });
  recordStage('idmlInspect', performance.now() - tInspectStart);

  // Stage 2: Parse all N complex-article DOCX buffers
  const tDocxParseStart = performance.now();
  const parsedArticles: StructuredArticle[] = [];
  const sourceDocxBytesByFileId = new Map<string, Buffer>();
  for (let i = 0; i < activeStoryCount; i++) {
    const articleId = `bench-art-${activeStoryCount}-${i + 1}`;
    const sourceFileId = `bench-docx-${activeStoryCount}-${i + 1}`;
    const docxBuffer = docxBuffers[i]!;
    const article = await parseDocxBuffer(docxBuffer, {
      articleId,
      sourceFileId,
      fileName: `synthetic-article-${i + 1}.docx`,
      isSampleData: true,
    });
    parsedArticles.push(article);
    sourceDocxBytesByFileId.set(sourceFileId, docxBuffer);
  }
  recordStage('docxParse', performance.now() - tDocxParseStart);

  // Stage 3: Compile DOCX fidelity (exercises buildDocxContentLedger + duplicate XML pass)
  const tFidelityStart = performance.now();
  for (let i = 0; i < activeStoryCount; i++) {
    await compileDocxFidelity(docxBuffers[i]!, {
      articleId: `bench-art-${activeStoryCount}-${i + 1}`,
      sourceFileId: `bench-docx-${activeStoryCount}-${i + 1}`,
      fileName: `synthetic-article-${i + 1}.docx`,
    });
  }
  recordStage('docxFidelityCompile', performance.now() - tFidelityStart);

  // Prepare deterministic multi-article replacements for all N active stories
  const replacements: Array<{ storyId: string; paragraphs: ComposeIdmlParagraph[] }> = [];
  const expectedReplacements: ExpectedStoryReplacement[] = [];
  for (let i = 1; i <= activeStoryCount; i++) {
    const storyId = `story_p${i}`;
    const paragraphs: ComposeIdmlParagraph[] = [
      {
        text: `Sayfa ${i} Güncellenmiş Başlık (${iterationLabel})`,
        paragraphStyleId: 'ParagraphStyle/Baslik_Ana',
        characterStyleId: 'CharacterStyle/$ID/[No character style]',
      },
      {
        text: `Çağdaş düzenleme akışında şğüöçı İ karakterleri korunur — Makale #${i}.`,
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
        characterStyleId: 'CharacterStyle/$ID/[No character style]',
      },
    ];
    replacements.push({ storyId, paragraphs });
    expectedReplacements.push({
      storyId,
      paragraphs: paragraphs.map((p) => ({
        text: p.text,
        paragraphStyleId: p.paragraphStyleId,
        characterStyleId: p.characterStyleId,
      })),
    });
  }

  // Stage 4: Multi-article IDML composition (composeIdmlStories)
  const tMultiComposeStart = performance.now();
  const composed = await composeIdmlStories({
    source: idmlBuffer,
    replacements,
  });
  const multiComposeMs = performance.now() - tMultiComposeStart;
  recordStage('multiArticleCompose', multiComposeMs);

  // Stage 5: Multi-frame IDML package composition (composeMultiFrameIdmlPackage)
  const tMultiFrameStart = performance.now();
  const multiFrameSlots = allocateMultiFrameSlots({
    report,
    existingFrameIds: ['tf_p1'],
    newFrameCount: 2,
    templatePageBounds: [0, 0, 841.89, 595.28],
    templateFrameBounds: [48, 36, 760, 553],
    columnCount: 2,
  });
  await composeMultiFrameIdmlPackage({
    source: idmlBuffer,
    storyId: 'story_p1',
    paragraphs: replacements[0]!.paragraphs,
    frames: multiFrameSlots,
  });
  recordStage('multiFrameCompose', performance.now() - tMultiFrameStart);

  // Stage 6: Structural QC (validateIssueCompositionOutput)
  const tQcStart = performance.now();
  await validateIssueCompositionOutput(idmlBuffer, composed.buffer, expectedReplacements);
  const qcMs = performance.now() - tQcStart;
  recordStage('structuralQc', qcMs);

  // Derived combined metric: multiArticleCompose + structuralQc
  const composePlusQcMs = multiComposeMs + qcMs;
  const composePlusQcMem = {
    rssBytes: Math.max(
      stageMemory.multiArticleCompose.rssBytes,
      stageMemory.structuralQc.rssBytes
    ),
    heapUsedBytes: Math.max(
      stageMemory.multiArticleCompose.heapUsedBytes,
      stageMemory.structuralQc.heapUsedBytes
    ),
  };
  stageMs.multiArticleComposePlusQc = composePlusQcMs;
  stageMemory.multiArticleComposePlusQc = composePlusQcMem;

  // Stage 7: Production bundle generation (buildIssueProductionOutput)
  const layoutFile: UploadedFileRecord = {
    fileId: layoutFileId,
    projectId,
    originalName: layoutFileName,
    sanitizedName: layoutFileName,
    kind: 'idml',
    mimeType: 'application/vnd.adobe.indesign-idml-package',
    sizeBytes: idmlBuffer.byteLength,
    sha256: layoutSha,
    uploadedAt: '2026-01-01T00:00:00.000Z',
    status: 'parsed',
    proofKind: 'approximate-idml-preview',
    isSampleData: true,
  };
  const plan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION,
    planId: `bench-plan-${activeStoryCount}`,
    projectId,
    publicationId: 'bench-pub',
    issueTitle: `Synthetic ${activeStoryCount}-Story Issue`,
    issueNumber: String(activeStoryCount),
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    status: 'approved',
    targetPageBudget: activeStoryCount,
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    isSampleData: true,
    articles: parsedArticles.map((article, idx) => ({
      articleId: article.articleId,
      position: idx + 1,
      sectionLabel: 'Features',
      archetypeCandidates: ['essay'],
      estimatedPages: { min: 1, max: 1, source: 'heuristic-unmeasured' as const },
      targetIssueFileId: layoutFileId,
      targetStoryId: `story_p${idx + 1}`,
      bindingStatus: 'confirmed' as const,
      locked: true,
      reviewRequired: false,
    })),
  };

  const tBundleStart = performance.now();
  await buildIssueProductionOutput({
    projectId,
    plan,
    layoutFile,
    layoutBytes: idmlBuffer,
    layoutReport: report,
    articles: parsedArticles,
    sourceDocxBytesByFileId,
  });
  const bundleMs = performance.now() - tBundleStart;
  recordStage('productionBundle', bundleMs);

  // Stage 8: Isolate nested ZIP DEFLATE level-6 re-compression cost
  const nestedZipRecompressionMs = await measureNestedZipRecompressionMs(idmlBuffer, docxBuffers);
  recordStage('nestedZipRecompression', nestedZipRecompressionMs);
  const nestedZipRecompressionSharePct =
    bundleMs > 0 ? round2((nestedZipRecompressionMs / bundleMs) * 100) : 0;

  // Stage 9: Design DNA layout feature extraction
  const tDnaStart = performance.now();
  extractPublicationLayoutFeatures(report);
  recordStage('designDna', performance.now() - tDnaStart);

  return {
    stageMs,
    stageMemory,
    nestedZipRecompressionSharePct,
    maxObservedAfterStageRssBytes,
    maxObservedAfterStageHeapUsedBytes,
  };
}

export async function benchmarkMultiArticleCorpus(
  activeStoryCount: number,
  options: MultiArticleBenchmarkOptions = {}
): Promise<MultiArticleBenchmarkResult> {
  if (activeStoryCount % 2 !== 0 || activeStoryCount < 2) {
    throw new Error(`activeStoryCount must be an even integer >= 2, got ${activeStoryCount}`);
  }
  const warmRuns = options.warmRuns ?? WARM_RUNS;
  if (!Number.isInteger(warmRuns) || warmRuns < 1) {
    throw new Error(`warmRuns must be a positive integer, got ${warmRuns}`);
  }

  const tBuildStart = performance.now();
  const idmlBuffer = await buildScaledSyntheticIdml(activeStoryCount);
  const baseDocxBuffer = await buildSyntheticDocxBuffer('complex-article');
  const docxBuffers = Array.from({ length: activeStoryCount }, () => baseDocxBuffer);
  const fixtureBuildMs = round2(performance.now() - tBuildStart);

  const coldSample = await runMultiArticleIteration(
    idmlBuffer,
    docxBuffers,
    activeStoryCount,
    'cold'
  );

  const warmSamples: MultiArticleIterationSample[] = [];
  for (let i = 1; i <= warmRuns; i++) {
    warmSamples.push(
      await runMultiArticleIteration(idmlBuffer, docxBuffers, activeStoryCount, `warm-${i}`)
    );
  }

  const stages = {} as Record<MultiArticleStageName, StageBenchmarkSummary>;
  for (const name of MULTI_ARTICLE_STAGES) {
    const warmTimes = warmSamples.map((s) => s.stageMs[name]);
    const allSamples = [coldSample, ...warmSamples];
    stages[name] = {
      coldMs: round2(coldSample.stageMs[name]),
      warm: summarize(warmTimes),
      memory: {
        coldRssBytes: coldSample.stageMemory[name].rssBytes,
        coldHeapUsedBytes: coldSample.stageMemory[name].heapUsedBytes,
        maxObservedAfterStageRssBytes: Math.max(...allSamples.map((s) => s.stageMemory[name].rssBytes)),
        maxObservedAfterStageHeapUsedBytes: Math.max(...allSamples.map((s) => s.stageMemory[name].heapUsedBytes)),
      },
    };
  }

  const warmShareSamples = warmSamples.map((s) => s.nestedZipRecompressionSharePct);
  const warmShareStats = summarize(warmShareSamples);
  const maxObservedAfterStageRssBytes = Math.max(
    coldSample.maxObservedAfterStageRssBytes,
    ...warmSamples.map((s) => s.maxObservedAfterStageRssBytes)
  );
  const maxObservedAfterStageHeapUsedBytes = Math.max(
    coldSample.maxObservedAfterStageHeapUsedBytes,
    ...warmSamples.map((s) => s.maxObservedAfterStageHeapUsedBytes)
  );

  const composePlusQcP95Exceeded =
    stages.multiArticleComposePlusQc.warm.p95Ms > OPTION_1_PROMOTION_THRESHOLDS.composePlusQcP95Ms;
  const maxObservedAfterStageRssExceeded =
    maxObservedAfterStageRssBytes > OPTION_1_PROMOTION_THRESHOLDS.maxObservedAfterStageRssBytes;

  return {
    activeStoryCount,
    pageCount: activeStoryCount,
    spreadCount: activeStoryCount / 2,
    docxArticleCount: activeStoryCount,
    idmlBytes: idmlBuffer.byteLength,
    singleDocxBytes: baseDocxBuffer.byteLength,
    totalDocxBytes: baseDocxBuffer.byteLength * activeStoryCount,
    warmRuns,
    fixtureBuildMs,
    stages,
    hypotheticalNestedZipRecompressionSharePct: {
      coldPct: coldSample.nestedZipRecompressionSharePct,
      warmMedianPct: warmShareStats.medianMs,
      warmP95Pct: warmShareStats.p95Ms,
      samplesPct: warmShareStats.samplesMs,
    },
    maxObservedAfterStageRssBytes,
    maxObservedAfterStageHeapUsedBytes,
    thresholds: {
      composePlusQcP95Ms: OPTION_1_PROMOTION_THRESHOLDS.composePlusQcP95Ms,
      maxObservedAfterStageRssBytes: OPTION_1_PROMOTION_THRESHOLDS.maxObservedAfterStageRssBytes,
      hypotheticalNestedZipRecompressionSharePct:
        OPTION_1_PROMOTION_THRESHOLDS.hypotheticalNestedZipRecompressionSharePct,
    },
    thresholdStatus: {
      composePlusQcP95Exceeded,
      maxObservedAfterStageRssExceeded,
      anyThresholdExceeded: composePlusQcP95Exceeded || maxObservedAfterStageRssExceeded,
    },
  };
}

/**
 * Evaluates provisional synthetic thresholds on the required 50-story and 100-story corpora.
 * A breach requests a measured candidate comparison; it does not validate Option 1.
 */
export function evaluateOption1PromotionTriggers(
  results: readonly MultiArticleBenchmarkResult[]
): Option1PromotionDecision {
  const evaluated = results.filter((r) =>
    OPTION_1_PROMOTION_THRESHOLDS.evaluatedStoryCounts.includes(r.activeStoryCount)
  );
  const breaches: MultiArticleOption1PromotionBreach[] = [];

  for (const result of evaluated) {
    const composePlusQcP95Ms = result.stages.multiArticleComposePlusQc.warm.p95Ms;
    if (composePlusQcP95Ms > OPTION_1_PROMOTION_THRESHOLDS.composePlusQcP95Ms) {
      breaches.push({
        activeStoryCount: result.activeStoryCount,
        metric: 'composePlusQcP95Ms',
        observed: composePlusQcP95Ms,
        threshold: OPTION_1_PROMOTION_THRESHOLDS.composePlusQcP95Ms,
        unit: 'ms',
      });
    }
    if (result.maxObservedAfterStageRssBytes > OPTION_1_PROMOTION_THRESHOLDS.maxObservedAfterStageRssBytes) {
      breaches.push({
        activeStoryCount: result.activeStoryCount,
        metric: 'maxObservedAfterStageRssBytes',
        observed: result.maxObservedAfterStageRssBytes,
        threshold: OPTION_1_PROMOTION_THRESHOLDS.maxObservedAfterStageRssBytes,
        unit: 'bytes',
      });
    }
  }

  const requiredStoryCounts = OPTION_1_PROMOTION_THRESHOLDS.evaluatedStoryCounts;
  const hasRequiredCorpus = requiredStoryCounts.every((count) =>
    evaluated.some((result) => result.activeStoryCount === count)
  );
  const candidateComparisonRequired = hasRequiredCorpus && breaches.length > 0;
  return {
    baselineSha: BASELINE_SHA,
    evaluatedStoryCounts: evaluated.map((r) => r.activeStoryCount),
    thresholds: {
      composePlusQcP95Ms: OPTION_1_PROMOTION_THRESHOLDS.composePlusQcP95Ms,
      maxObservedAfterStageRssBytes: OPTION_1_PROMOTION_THRESHOLDS.maxObservedAfterStageRssBytes,
      maxObservedAfterStageRssMiB: OPTION_1_PROMOTION_THRESHOLDS.maxObservedAfterStageRssMiB,
      hypotheticalNestedZipRecompressionSharePct:
        OPTION_1_PROMOTION_THRESHOLDS.hypotheticalNestedZipRecompressionSharePct,
    },
    breaches,
    candidateComparisonRequired,
    recommendedOption: !hasRequiredCorpus
      ? 'inconclusive_missing_required_corpus'
      : candidateComparisonRequired
        ? 'candidate_comparison_required'
        : 'no_synthetic_trigger_observed',
  };
}

export function parseCliArgs(argv: readonly string[]): BenchmarkCliOptions {
  let mode: BenchmarkCliOptions['mode'] = 'all';
  let storyCounts: number[] = [...DEFAULT_MULTI_ARTICLE_STORY_COUNTS];
  let warmRuns = WARM_RUNS;

  for (const arg of argv) {
    if (arg.startsWith('--mode=')) {
      const value = arg.slice('--mode='.length);
      if (value !== 'all' && value !== 'multi-article' && value !== 'legacy') {
        throw new Error(`Invalid --mode value "${value}". Expected all|multi-article|legacy.`);
      }
      mode = value;
    } else if (arg === '--multi-article-only') {
      mode = 'multi-article';
    } else if (arg === '--legacy-only') {
      mode = 'legacy';
    } else if (arg.startsWith('--stories=')) {
      const raw = arg.slice('--stories='.length).split(',').filter(Boolean);
      const parsed = raw.map((token) => Number.parseInt(token, 10));
      if (parsed.length === 0 || parsed.some((n) => !Number.isInteger(n) || n < 2 || n % 2 !== 0)) {
        throw new Error(`Invalid --stories value "${arg}". Expected comma-separated even integers >= 2.`);
      }
      storyCounts = parsed;
    } else if (arg.startsWith('--warm-runs=')) {
      const parsed = Number.parseInt(arg.slice('--warm-runs='.length), 10);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`Invalid --warm-runs value "${arg}". Expected a positive integer.`);
      }
      warmRuns = parsed;
    }
  }

  return { mode, storyCounts, warmRuns };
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

export interface BenchmarkStoryFlowCorpusOptions {
  readonly warmupRuns?: number;
  readonly measuredRuns?: number;
}

export async function benchmarkStoryFlowCorpus(
  corpus: StoryFlowSyntheticCorpusSpec,
  options: BenchmarkStoryFlowCorpusOptions = {}
): Promise<StoryFlowPaginationCorpusResult> {
  const warmupRuns = options.warmupRuns ?? STORY_FLOW_BENCHMARK_DEFAULTS.warmupRunsPerTrial;
  const measuredRuns = options.measuredRuns ?? STORY_FLOW_BENCHMARK_DEFAULTS.measuredRunsPerTrial;
  if (!Number.isInteger(warmupRuns) || warmupRuns < 0) {
    throw new Error(`warmupRuns must be an integer >= 0, got ${warmupRuns}`);
  }
  if (!Number.isInteger(measuredRuns) || measuredRuns < 1) {
    throw new Error(`measuredRuns must be an integer >= 1, got ${measuredRuns}`);
  }

  const tBuildStart = performance.now();
  const idmlBuffer = await buildScaledSyntheticIdml(corpus.graphWorkload.pageCount);
  const report = await inspectIdmlBuffer(idmlBuffer, {
    fileId: `bench-sf-idml-${corpus.corpusId}`,
    fileName: `synthetic-${corpus.corpusId}.idml`,
    isSampleData: true,
  });
  const { blocks, actualWordCount } = buildSyntheticTurkishManuscriptBlocks(
    corpus.layoutWorkload.wordCount
  );
  const { reservedRegions, occupiedFrames } = buildSyntheticPageObstacles(
    corpus.layoutWorkload.availablePageCount,
    corpus.layoutWorkload.obstaclesPerPage
  );
  const fixtureBuildMs = round2(performance.now() - tBuildStart);

  // Measure analyzeStoryFlows: 1 cold run + warmupRuns unmeasured + measuredRuns measured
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
      retainedHeapDeltaBytes: Math.max(0, mem.heapUsed - heapBefore),
      analyzedStoryCount: flows.length,
    };
  };

  const coldAnalyze = measureAnalyze();
  for (let i = 0; i < warmupRuns; i++) {
    analyzeStoryFlows(report);
  }

  const warmAnalyzeSamples: number[] = [];
  const analyzeRetainedDeltas: number[] = [];
  let analyzePeakRss = coldAnalyze.rssBytes;
  let analyzePeakHeap = coldAnalyze.heapUsedBytes;
  let analyzePeakRetainedDelta = coldAnalyze.retainedHeapDeltaBytes;

  for (let i = 0; i < measuredRuns; i++) {
    const sample = measureAnalyze();
    warmAnalyzeSamples.push(sample.elapsedMs);
    analyzeRetainedDeltas.push(sample.retainedHeapDeltaBytes);
    if (sample.rssBytes > analyzePeakRss) analyzePeakRss = sample.rssBytes;
    if (sample.heapUsedBytes > analyzePeakHeap) analyzePeakHeap = sample.heapUsedBytes;
    if (sample.retainedHeapDeltaBytes > analyzePeakRetainedDelta) {
      analyzePeakRetainedDelta = sample.retainedHeapDeltaBytes;
    }
  }

  // Configure solveOverflowLayout input for 1 single Turkish manuscript story
  // paginated across availablePageCount pages with obstaclesPerPage obstacles.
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
    maxContinuationFrames: corpus.layoutWorkload.availablePageCount * 2,
    maxContinuationPages: corpus.layoutWorkload.availablePageCount,
    targetPageBudget: corpus.layoutWorkload.availablePageCount + 30,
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
      existingTotalPageCount: corpus.layoutWorkload.availablePageCount,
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
      retainedHeapDeltaBytes: Math.max(0, mem.heapUsed - heapBefore),
      result,
    };
  };

  const coldSolve = measureSolve();
  for (let i = 0; i < warmupRuns; i++) {
    solveOverflowLayout({
      storyId: 'story_p1',
      blocks,
      initialFrames,
      typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
      policy,
      existingTotalPageCount: corpus.layoutWorkload.availablePageCount,
      pageBoundsPt,
      reservedRegions,
      occupiedFrames,
      continuationFrameGapPt: 8,
    });
  }

  const warmSolveSamples: number[] = [];
  const solveRetainedDeltas: number[] = [];
  let solvePeakRss = coldSolve.rssBytes;
  let solvePeakHeap = coldSolve.heapUsedBytes;
  let solvePeakRetainedDelta = coldSolve.retainedHeapDeltaBytes;
  let measuredFidelityExactMatchCount = 0;

  for (let i = 0; i < measuredRuns; i++) {
    const sample = measureSolve();
    warmSolveSamples.push(sample.elapsedMs);
    solveRetainedDeltas.push(sample.retainedHeapDeltaBytes);
    if (sample.result.fidelityCheck.exactMatch) {
      measuredFidelityExactMatchCount += 1;
    }
    if (sample.rssBytes > solvePeakRss) solvePeakRss = sample.rssBytes;
    if (sample.heapUsedBytes > solvePeakHeap) solvePeakHeap = sample.heapUsedBytes;
    if (sample.retainedHeapDeltaBytes > solvePeakRetainedDelta) {
      solvePeakRetainedDelta = sample.retainedHeapDeltaBytes;
    }
  }

  return {
    corpus,
    warmupRuns,
    measuredRuns,
    fixtureBuildMs,
    idmlBytes: idmlBuffer.byteLength,
    blockCount: blocks.length,
    actualWordCount,
    totalObstacles: reservedRegions.length + occupiedFrames.length,
    analyzeStoryFlows: {
      coldMs: round2(coldAnalyze.elapsedMs),
      warmupRuns,
      measuredRuns,
      warm: summarize(warmAnalyzeSamples),
      coldRssBytes: coldAnalyze.rssBytes,
      coldHeapUsedBytes: coldAnalyze.heapUsedBytes,
      peakRssBytes: analyzePeakRss,
      peakHeapUsedBytes: analyzePeakHeap,
      medianRetainedHeapDeltaBytes: medianInteger(analyzeRetainedDeltas),
      peakRetainedHeapDeltaBytes: analyzePeakRetainedDelta,
      analyzedStoryCount: coldAnalyze.analyzedStoryCount,
    },
    solveOverflowLayout: {
      coldMs: round2(coldSolve.elapsedMs),
      warmupRuns,
      measuredRuns,
      warm: summarize(warmSolveSamples),
      coldRssBytes: coldSolve.rssBytes,
      coldHeapUsedBytes: coldSolve.heapUsedBytes,
      peakRssBytes: solvePeakRss,
      peakHeapUsedBytes: solvePeakHeap,
      medianRetainedHeapDeltaBytes: medianInteger(solveRetainedDeltas),
      peakRetainedHeapDeltaBytes: solvePeakRetainedDelta,
      status: coldSolve.result.status,
      fidelityExactMatch:
        coldSolve.result.fidelityCheck.exactMatch &&
        measuredFidelityExactMatchCount === measuredRuns,
      measuredFidelityExactMatchCount,
      totalPagesUsed: coldSolve.result.totalPagesUsed,
      totalFramesUsed: coldSolve.result.totalFramesUsed,
      generatedFramesCount: coldSolve.result.generatedFrames.length,
      generatedPagesCount: coldSolve.result.generatedPages.length,
    },
  };
}

/**
 * Pools measured samples across multiple fresh-process trials into a single
 * cross-trial summary per corpus while preserving exact per-trial counts.
 */
export function aggregateStoryFlowTrials(
  trials: readonly StoryFlowTrialResult[]
): StoryFlowPaginationCorpusResult[] {
  if (trials.length === 0) {
    throw new Error('aggregateStoryFlowTrials requires at least one trial');
  }
  const firstTrial = trials[0]!;
  return firstTrial.corpora.map((templateEntry, corpusIdx) => {
    const entries = trials.map((trial) => {
      const entry = trial.corpora[corpusIdx];
      if (!entry || entry.corpus.corpusId !== templateEntry.corpus.corpusId) {
        throw new Error(
          `Mismatched corpus alignment across trials at index ${corpusIdx} (${templateEntry.corpus.corpusId})`
        );
      }
      return entry;
    });

    const pooledAnalyzeWarm = entries.flatMap((e) => e.analyzeStoryFlows.warm.samplesMs);
    const pooledSolveWarm = entries.flatMap((e) => e.solveOverflowLayout.warm.samplesMs);
    const totalWarmupRuns = entries.reduce((sum, e) => sum + e.warmupRuns, 0);
    const totalMeasuredRuns = entries.reduce((sum, e) => sum + e.measuredRuns, 0);
    const totalFidelityMatches = entries.reduce(
      (sum, e) => sum + e.solveOverflowLayout.measuredFidelityExactMatchCount,
      0
    );

    return {
      corpus: templateEntry.corpus,
      warmupRuns: totalWarmupRuns,
      measuredRuns: totalMeasuredRuns,
      fixtureBuildMs: round2(
        entries.reduce((sum, e) => sum + e.fixtureBuildMs, 0) / entries.length
      ),
      idmlBytes: templateEntry.idmlBytes,
      blockCount: templateEntry.blockCount,
      actualWordCount: templateEntry.actualWordCount,
      totalObstacles: templateEntry.totalObstacles,
      analyzeStoryFlows: {
        coldMs: round2(
          entries.reduce((sum, e) => sum + e.analyzeStoryFlows.coldMs, 0) / entries.length
        ),
        warmupRuns: totalWarmupRuns,
        measuredRuns: totalMeasuredRuns,
        warm: summarize(pooledAnalyzeWarm),
        coldRssBytes: Math.max(...entries.map((e) => e.analyzeStoryFlows.coldRssBytes)),
        coldHeapUsedBytes: Math.max(...entries.map((e) => e.analyzeStoryFlows.coldHeapUsedBytes)),
        peakRssBytes: Math.max(...entries.map((e) => e.analyzeStoryFlows.peakRssBytes)),
        peakHeapUsedBytes: Math.max(...entries.map((e) => e.analyzeStoryFlows.peakHeapUsedBytes)),
        medianRetainedHeapDeltaBytes: medianInteger(
          entries.map((e) => e.analyzeStoryFlows.medianRetainedHeapDeltaBytes)
        ),
        peakRetainedHeapDeltaBytes: Math.max(
          ...entries.map((e) => e.analyzeStoryFlows.peakRetainedHeapDeltaBytes)
        ),
        analyzedStoryCount: templateEntry.analyzeStoryFlows.analyzedStoryCount,
      },
      solveOverflowLayout: {
        coldMs: round2(
          entries.reduce((sum, e) => sum + e.solveOverflowLayout.coldMs, 0) / entries.length
        ),
        warmupRuns: totalWarmupRuns,
        measuredRuns: totalMeasuredRuns,
        warm: summarize(pooledSolveWarm),
        coldRssBytes: Math.max(...entries.map((e) => e.solveOverflowLayout.coldRssBytes)),
        coldHeapUsedBytes: Math.max(...entries.map((e) => e.solveOverflowLayout.coldHeapUsedBytes)),
        peakRssBytes: Math.max(...entries.map((e) => e.solveOverflowLayout.peakRssBytes)),
        peakHeapUsedBytes: Math.max(...entries.map((e) => e.solveOverflowLayout.peakHeapUsedBytes)),
        medianRetainedHeapDeltaBytes: medianInteger(
          entries.map((e) => e.solveOverflowLayout.medianRetainedHeapDeltaBytes)
        ),
        peakRetainedHeapDeltaBytes: Math.max(
          ...entries.map((e) => e.solveOverflowLayout.peakRetainedHeapDeltaBytes)
        ),
        status: entries.every((e) => e.solveOverflowLayout.status === 'fit')
          ? 'fit'
          : 'overflow-refused',
        fidelityExactMatch:
          entries.every((e) => e.solveOverflowLayout.fidelityExactMatch) &&
          totalFidelityMatches === totalMeasuredRuns,
        measuredFidelityExactMatchCount: totalFidelityMatches,
        totalPagesUsed: templateEntry.solveOverflowLayout.totalPagesUsed,
        totalFramesUsed: templateEntry.solveOverflowLayout.totalFramesUsed,
        generatedFramesCount: templateEntry.solveOverflowLayout.generatedFramesCount,
        generatedPagesCount: templateEntry.solveOverflowLayout.generatedPagesCount,
      },
    };
  });
}

function buildWorkerExecArgv(): string[] {
  const filtered: string[] = [];
  for (let i = 0; i < process.execArgv.length; i++) {
    const arg = process.execArgv[i]!;
    if (arg === '-e' || arg === '--eval') {
      i += 1;
      continue;
    }
    if (arg === '--test' || arg.startsWith('--test-')) {
      continue;
    }
    filtered.push(arg);
  }
  return filtered;
}

export function runStoryFlowFreshProcessTrials(options: {
  readonly trials?: number;
  readonly warmupRuns?: number;
  readonly measuredRuns?: number;
} = {}): {
  readonly methodology: StoryFlowMethodologyMetadata;
  readonly trials: readonly StoryFlowTrialResult[];
  readonly pooled: readonly StoryFlowPaginationCorpusResult[];
} {
  const freshProcessTrials = options.trials ?? STORY_FLOW_BENCHMARK_DEFAULTS.freshProcessTrials;
  const warmupRuns = options.warmupRuns ?? STORY_FLOW_BENCHMARK_DEFAULTS.warmupRunsPerTrial;
  const measuredRuns = options.measuredRuns ?? STORY_FLOW_BENCHMARK_DEFAULTS.measuredRunsPerTrial;
  if (!Number.isInteger(freshProcessTrials) || freshProcessTrials < 1) {
    throw new Error(`freshProcessTrials must be an integer >= 1, got ${freshProcessTrials}`);
  }

  const workerExecArgv = buildWorkerExecArgv();
  const trials: StoryFlowTrialResult[] = [];

  for (let trialIndex = 1; trialIndex <= freshProcessTrials; trialIndex++) {
    const raw = execFileSync(
      process.execPath,
      [
        ...workerExecArgv,
        currentFilePath,
        '--story-flow-worker',
        `--story-flow-trial-index=${trialIndex}`,
        `--story-flow-warmup=${warmupRuns}`,
        `--story-flow-runs=${measuredRuns}`,
      ],
      {
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
      }
    );
    const parsed = JSON.parse(raw) as StoryFlowTrialResult;
    trials.push(parsed);
  }

  const pooled = aggregateStoryFlowTrials(trials);
  const totalMeasuredSamplesPerCorpus = freshProcessTrials * measuredRuns;

  const methodology: StoryFlowMethodologyMetadata = {
    warmupRunsPerTrial: warmupRuns,
    measuredRunsPerTrial: measuredRuns,
    freshProcessTrials,
    totalMeasuredSamplesPerCorpus,
    processIsolation: 'fresh-child-process-per-trial',
    p95Method:
      'Nearest-rank p95 (index = ceil(0.95 * n) - 1); strictly distinct from max when n >= 20.',
    memoryMetricNote:
      'retainedHeapDeltaBytes measures post-call max(0, heapUsedAfter - heapUsedBefore) across synchronous calls; it is a retained heap delta subject to V8 GC timing, NOT an observed in-call transient allocation peak.',
    workloadSeparationNote:
      'Each corpus tier runs two separate synthetic dimensions: analyzeStoryFlows over an IDML package with graphWorkload.activeStoryCount stories, and solveOverflowLayout over layoutWorkload.layoutStoryCount (1) single Turkish manuscript story of layoutWorkload.wordCount words.',
    scopeBoundary:
      'Offline Node.js synthetic benchmark of the current packages/story-flow engine only. No native Adobe InDesign renderer, native PDF proof export, private editorial corpus, or Option 1 candidate comparison is performed.',
  };

  return { methodology, trials, pooled };
}

/**
 * Evaluates provisional synthetic telemetry guardrails on the designated
 * medium (50 graph stories; 1x2,500-word layout story) and large (100 graph
 * stories; 1x5,000-word layout story) corpora. These thresholds are provisional
 * synthetic guardrails, not production SLOs or an A/B comparison with Option 1.
 */
export function evaluateOption1PromotionGate(
  corpusResults: readonly StoryFlowPaginationCorpusResult[],
  thresholds = STORY_FLOW_REVISIT_THRESHOLDS
): Option1PromotionGateResult {
  const breaches: Option1PromotionBreach[] = [];
  const evaluatedCorpusIds: string[] = [];

  for (const entry of corpusResults) {
    const isGraphGateTier = entry.corpus.graphWorkload.activeStoryCount >= 50;
    const isLayoutGateTier = entry.corpus.layoutWorkload.wordCount >= 2500;
    const isGateCorpus =
      entry.corpus.isProvisionalGateCorpus || isGraphGateTier || isLayoutGateTier;
    if (!isGateCorpus) continue;

    evaluatedCorpusIds.push(entry.corpus.corpusId);

    if (
      (entry.corpus.isProvisionalGateCorpus || isLayoutGateTier) &&
      entry.solveOverflowLayout.warm.p95Ms > thresholds.solveOverflowLayoutWarmP95Ms
    ) {
      breaches.push({
        corpusId: entry.corpus.corpusId,
        stage: 'solveOverflowLayout',
        workloadDimension: `1 layout story x ${entry.corpus.layoutWorkload.wordCount} words (${entry.corpus.layoutWorkload.obstaclesPerPage} obstacles/page)`,
        metric: 'solveOverflowLayoutWarmP95Ms',
        observed: entry.solveOverflowLayout.warm.p95Ms,
        threshold: thresholds.solveOverflowLayoutWarmP95Ms,
        unit: 'ms',
      });
    }

    if (
      (entry.corpus.isProvisionalGateCorpus || isGraphGateTier) &&
      entry.analyzeStoryFlows.warm.p95Ms > thresholds.analyzeStoryFlowsWarmP95Ms
    ) {
      breaches.push({
        corpusId: entry.corpus.corpusId,
        stage: 'analyzeStoryFlows',
        workloadDimension: `${entry.corpus.graphWorkload.activeStoryCount} active IDML graph stories (${entry.corpus.graphWorkload.spreadCount} spreads)`,
        metric: 'analyzeStoryFlowsWarmP95Ms',
        observed: entry.analyzeStoryFlows.warm.p95Ms,
        threshold: thresholds.analyzeStoryFlowsWarmP95Ms,
        unit: 'ms',
      });
    }

    if (
      (entry.corpus.isProvisionalGateCorpus || isGraphGateTier) &&
      entry.analyzeStoryFlows.peakRetainedHeapDeltaBytes > thresholds.retainedHeapDeltaBytes
    ) {
      breaches.push({
        corpusId: entry.corpus.corpusId,
        stage: 'analyzeStoryFlows',
        workloadDimension: `${entry.corpus.graphWorkload.activeStoryCount} active IDML graph stories (post-call retained heap delta)`,
        metric: 'retainedHeapDeltaBytes',
        observed: entry.analyzeStoryFlows.peakRetainedHeapDeltaBytes,
        threshold: thresholds.retainedHeapDeltaBytes,
        unit: 'bytes',
      });
    }

    if (
      (entry.corpus.isProvisionalGateCorpus || isLayoutGateTier) &&
      entry.solveOverflowLayout.peakRetainedHeapDeltaBytes > thresholds.retainedHeapDeltaBytes
    ) {
      breaches.push({
        corpusId: entry.corpus.corpusId,
        stage: 'solveOverflowLayout',
        workloadDimension: `1 layout story x ${entry.corpus.layoutWorkload.wordCount} words (post-call retained heap delta)`,
        metric: 'retainedHeapDeltaBytes',
        observed: entry.solveOverflowLayout.peakRetainedHeapDeltaBytes,
        threshold: thresholds.retainedHeapDeltaBytes,
        unit: 'bytes',
      });
    }
  }

  return {
    gateClassification: 'provisional-synthetic-telemetry',
    comparesOption1AgainstBaseline: false,
    provisionalRationale:
      'Thresholds (500 ms single-story solveOverflowLayout warm p95, 100 ms multi-story analyzeStoryFlows warm p95, 128 MiB post-call retained heap delta) are provisional synthetic telemetry guardrails, not tied to a measured production distribution or user-facing SLO. This benchmark measures only the current engine and does not compare Option 1 against it.',
    option1Id: OPTION_1_PROMOTION_ID,
    baselineSha: BASELINE_SHA,
    thresholds,
    evaluatedCorpusIds,
    shouldPromoteOption1: breaches.length > 0,
    breaches,
  };
}

function parseIntFlag(args: readonly string[], prefix: string, fallback: number): number {
  const match = args.find((a) => a.startsWith(prefix));
  if (!match) return fallback;
  const parsed = Number.parseInt(match.slice(prefix.length), 10);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid integer flag value for ${prefix}: ${match}`);
  }
  return parsed;
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const args = new Set(rawArgs);
  const warmupRuns = parseIntFlag(
    rawArgs,
    '--story-flow-warmup=',
    STORY_FLOW_BENCHMARK_DEFAULTS.warmupRunsPerTrial
  );
  const measuredRuns = parseIntFlag(
    rawArgs,
    '--story-flow-runs=',
    STORY_FLOW_BENCHMARK_DEFAULTS.measuredRunsPerTrial
  );
  const freshProcessTrials = parseIntFlag(
    rawArgs,
    '--story-flow-trials=',
    STORY_FLOW_BENCHMARK_DEFAULTS.freshProcessTrials
  );

  if (args.has('--story-flow-worker')) {
    const trialIndex = parseIntFlag(rawArgs, '--story-flow-trial-index=', 1);
    const corpora: StoryFlowPaginationCorpusResult[] = [];
    for (const corpus of STORY_FLOW_SYNTHETIC_CORPORA) {
      corpora.push(await benchmarkStoryFlowCorpus(corpus, { warmupRuns, measuredRuns }));
    }
    const trialPayload: StoryFlowTrialResult = {
      trialIndex,
      pid: process.pid,
      warmupRuns,
      measuredRuns,
      corpora,
    };
    console.log(JSON.stringify(trialPayload));
    return;
  }
  const storyFlowOnly = args.has('--story-flow-only');
  const cli = parseCliArgs(rawArgs);
  const runLegacy = !storyFlowOnly && (cli.mode === 'all' || cli.mode === 'legacy');
  const runMultiArticle = !storyFlowOnly && (cli.mode === 'all' || cli.mode === 'multi-article');
  const runStoryFlowPagination = storyFlowOnly || cli.mode === 'all';

  const results: IssueBenchmarkResult[] = [];
  const multiArticleResults: MultiArticleBenchmarkResult[] = [];
  let workspaceSnapshot: WorkspaceSnapshotBenchmarkResult | undefined;

  if (runLegacy) {
    for (const pageCount of [48, 96]) {
      results.push(await benchmarkPageCount(pageCount, cli.warmRuns));
    }
    workspaceSnapshot = await benchmarkWorkspaceSnapshot(cli.warmRuns);
  }

  if (runMultiArticle) {
    for (const storyCount of cli.storyCounts) {
      multiArticleResults.push(
        await benchmarkMultiArticleCorpus(storyCount, { warmRuns: cli.warmRuns })
      );
    }
  }

  const storyFlowGraphBenchmarks: StoryFlowGraphBenchmarkResult[] = [];
  const overflowLayoutBenchmarks: OverflowLayoutBenchmarkResult[] = [];
  if (runStoryFlowPagination) {
    for (const storyCount of [20, 50, 100]) {
      storyFlowGraphBenchmarks.push(await benchmarkStoryFlowGraph(storyCount));
    }

    const obstacleProfiles: Array<{ profile: 'standard-10' | 'dense-40' | 'dense-60'; count: number }> = [
      { profile: 'standard-10', count: 10 },
      { profile: 'dense-40', count: 40 },
      { profile: 'dense-60', count: 60 },
    ];
    for (const { profile, count } of obstacleProfiles) {
      for (const wordCountTarget of [1000, 5000]) {
        overflowLayoutBenchmarks.push(benchmarkOverflowLayout(profile, count, wordCountTarget));
      }
    }
  }

  const option1PromotionDecision =
    multiArticleResults.length > 0
      ? evaluateOption1PromotionTriggers(multiArticleResults)
      : null;

  const storyFlowBenchmarks: StoryFlowBenchmarkResult[] = [];
  if (runLegacy) {
    for (const scenario of STORY_FLOW_SCENARIOS) {
      storyFlowBenchmarks.push(await benchmarkStoryFlowScenario(scenario));
    }
  }

  const storyFlowRun = runStoryFlowPagination
    ? runStoryFlowFreshProcessTrials({
        trials: freshProcessTrials,
        warmupRuns,
        measuredRuns,
      })
    : null;
  const option1PromotionGate = storyFlowRun
    ? evaluateOption1PromotionGate(storyFlowRun.pooled)
    : null;

  const payload = {
    schemaVersion: 3,
    benchmarkId: 'FW-6.5.1-synthetic-multi-article-with-story-flow-pagination',
    baselineSha: BASELINE_SHA,
    mode: storyFlowOnly ? 'story-flow' : cli.mode,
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
      option1CandidateComparison: 'NOT_MEASURED — current engine only; Option 1 not implemented in this PR',
    },
    results,
    multiArticleResults,
    storyFlowGraphBenchmarks,
    overflowLayoutBenchmarks,
    option1PromotionDecision,
    ...(workspaceSnapshot ? { workspaceSnapshot } : {}),
    storyFlowBenchmarks,
    ...(storyFlowRun
      ? {
          storyFlowPaginationMethodology: storyFlowRun.methodology,
          storyFlowPaginationTrials: storyFlowRun.trials,
          storyFlowPagination: storyFlowRun.pooled,
          option1PromotionGate,
        }
      : {}),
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
