import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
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

export interface SummaryStats {
  sampleCount: number;
  minMs: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
  p95DistinctFromMax: boolean;
  samplesMs: number[];
}

export interface StoryFlowGraphBenchmarkResult {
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

export interface OverflowLayoutBenchmarkResult {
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

export interface StoryFlowSpatialBenchmarkDeps {
  buildScaledSyntheticIdml: (pageCount: number) => Promise<Buffer>;
  summarize: (samples: number[]) => SummaryStats;
  warmRuns: number;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

const TURKISH_EDITORIAL_SENTENCES = [
  'İstanbul’un eski matbaalarında çağdaş tipografi anlayışı, harflerin soluk alan aralığıyla şekillenir.',
  'Iğdır, İzmir ve Eskişehir’den derlenen gözlemler, ğ, ş, ı, İ, ö, ü ve ç harflerinin ölçülü dizgisini sınar.',
  'Çok sütunlu dergi sayfalarında görsel kesitler, dipnotlar ve alıntı kutuları çakışmadan yerleştirilmelidir.',
  'Okur\u00A0deneyimi için noktalama işaretleri — tırnaklar, tireler ve yumuşak\u00ADtireler — eksiksiz korunur.',
  'I\u0307stanbul ve i\u0307nsanlık örneğindeki birleşik işaretler normalize edilmeden özgün kod noktalarıyla saklanır.',
  'Hiçbir paragraf sessizce kırpılmaz; taşma halinde yeni çerçeve veya devam sayfası deterministik kurallarla açılır.',
] as const;

export function buildTurkishSyntheticBlocks(targetWordCount: number): {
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

export function buildSyntheticObstaclesForPage(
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

export async function benchmarkStoryFlowGraph(
  storyCount: number,
  deps: StoryFlowSpatialBenchmarkDeps
): Promise<StoryFlowGraphBenchmarkResult> {
  const idmlBuffer = await deps.buildScaledSyntheticIdml(storyCount);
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

  for (let i = 0; i < deps.warmRuns; i++) {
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
    warmRuns: deps.warmRuns,
    coldMs: round2(coldMs),
    warm: deps.summarize(warmSamples),
    peakRssBytes,
    peakHeapUsedBytes,
    verifiedChainCount: coldFlows.filter((f) => f.status === 'verified-structural-chain').length,
  };
}

export function benchmarkOverflowLayout(
  profile: 'standard-10' | 'dense-40' | 'dense-60',
  obstaclesPerPage: number,
  wordCountTarget: number,
  deps: Pick<StoryFlowSpatialBenchmarkDeps, 'summarize' | 'warmRuns'>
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

  for (let i = 0; i < deps.warmRuns; i++) {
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
    warmRuns: deps.warmRuns,
    coldMs: round2(coldMs),
    warm: deps.summarize(warmSamples),
    peakRssBytes,
    peakHeapUsedBytes,
    status: coldResult.status,
    totalFramesUsed: coldResult.totalFramesUsed,
    totalPagesUsed: coldResult.totalPagesUsed,
    fidelityExactMatch: coldResult.fidelityCheck.exactMatch,
  };
}

export async function runStoryFlowSpatialBenchmarks(
  deps: StoryFlowSpatialBenchmarkDeps
): Promise<{
  storyFlowGraphBenchmarks: StoryFlowGraphBenchmarkResult[];
  overflowLayoutBenchmarks: OverflowLayoutBenchmarkResult[];
}> {
  const storyFlowGraphBenchmarks: StoryFlowGraphBenchmarkResult[] = [];
  for (const storyCount of [20, 50, 100]) {
    storyFlowGraphBenchmarks.push(await benchmarkStoryFlowGraph(storyCount, deps));
  }

  const overflowLayoutBenchmarks: OverflowLayoutBenchmarkResult[] = [];
  const obstacleProfiles: Array<{ profile: 'standard-10' | 'dense-40' | 'dense-60'; count: number }> = [
    { profile: 'standard-10', count: 10 },
    { profile: 'dense-40', count: 40 },
    { profile: 'dense-60', count: 60 },
  ];
  for (const { profile, count } of obstacleProfiles) {
    for (const wordCountTarget of [1000, 5000]) {
      overflowLayoutBenchmarks.push(benchmarkOverflowLayout(profile, count, wordCountTarget, deps));
    }
  }

  return { storyFlowGraphBenchmarks, overflowLayoutBenchmarks };
}

export async function runOptionalStoryFlowSpatialBenchmarks(
  enabled: boolean,
  deps: StoryFlowSpatialBenchmarkDeps
): Promise<{
  storyFlowGraphBenchmarks: StoryFlowGraphBenchmarkResult[];
  overflowLayoutBenchmarks: OverflowLayoutBenchmarkResult[];
}> {
  if (!enabled) {
    return { storyFlowGraphBenchmarks: [], overflowLayoutBenchmarks: [] };
  }
  return runStoryFlowSpatialBenchmarks(deps);
}

export interface StoryFlowFlagDefaults {
  readonly warmupRunsPerTrial: number;
  readonly measuredRunsPerTrial: number;
  readonly freshProcessTrials: number;
}

export interface ResolvedStoryFlowFlags {
  readonly isWorker: boolean;
  readonly storyFlowOnly: boolean;
  readonly trialIndex: number;
  readonly warmupRuns: number;
  readonly measuredRuns: number;
  readonly freshProcessTrials: number;
}

export interface ResolvedBenchmarkModes {
  readonly runLegacy: boolean;
  readonly runMultiArticle: boolean;
  readonly runStoryFlowPagination: boolean;
  readonly outputMode: 'story-flow' | 'all' | 'multi-article' | 'legacy';
}

export interface BenchmarkReportPayloadInput {
  readonly baselineSha: string;
  readonly mode: 'story-flow' | 'all' | 'multi-article' | 'legacy';
  readonly results: readonly unknown[];
  readonly multiArticleResults: readonly unknown[];
  readonly spatialBenchmarks: {
    readonly storyFlowGraphBenchmarks: readonly StoryFlowGraphBenchmarkResult[];
    readonly overflowLayoutBenchmarks: readonly OverflowLayoutBenchmarkResult[];
  };
  readonly option1PromotionDecision: unknown;
  readonly workspaceSnapshot?: unknown;
  readonly storyFlowBenchmarks: readonly unknown[];
  readonly storyFlowRun: {
    readonly methodology: unknown;
    readonly trials: readonly unknown[];
    readonly pooled: readonly unknown[];
  } | null;
  readonly option1PromotionGate: unknown;
}

function parseNonNegativeIntFlag(
  args: readonly string[],
  prefix: string,
  fallback: number
): number {
  const match = args.find((arg) => arg.startsWith(prefix));
  if (!match) return fallback;
  const parsed = Number.parseInt(match.slice(prefix.length), 10);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid integer flag value for ${prefix}: ${match}`);
  }
  return parsed;
}

export function resolveStoryFlowFlags(
  rawArgs: readonly string[],
  defaults: StoryFlowFlagDefaults
): ResolvedStoryFlowFlags {
  const args = new Set(rawArgs);
  return {
    isWorker: args.has('--story-flow-worker'),
    storyFlowOnly: args.has('--story-flow-only'),
    trialIndex: parseNonNegativeIntFlag(rawArgs, '--story-flow-trial-index=', 1),
    warmupRuns: parseNonNegativeIntFlag(rawArgs, '--story-flow-warmup=', defaults.warmupRunsPerTrial),
    measuredRuns: parseNonNegativeIntFlag(rawArgs, '--story-flow-runs=', defaults.measuredRunsPerTrial),
    freshProcessTrials: parseNonNegativeIntFlag(
      rawArgs,
      '--story-flow-trials=',
      defaults.freshProcessTrials
    ),
  };
}

export function resolveBenchmarkModes(
  storyFlowOnly: boolean,
  cliMode: 'all' | 'multi-article' | 'legacy'
): ResolvedBenchmarkModes {
  if (storyFlowOnly) {
    return {
      runLegacy: false,
      runMultiArticle: false,
      runStoryFlowPagination: true,
      outputMode: 'story-flow',
    };
  }
  return {
    runLegacy: cliMode === 'all' || cliMode === 'legacy',
    runMultiArticle: cliMode === 'all' || cliMode === 'multi-article',
    runStoryFlowPagination: cliMode === 'all',
    outputMode: cliMode,
  };
}

function buildBenchmarkEnvironment() {
  const cpus = os.cpus();
  return {
    nodeVersion: process.version,
    platform: os.platform(),
    arch: os.arch(),
    cpuModel: cpus[0]?.model ?? 'unknown',
    cpuCount: cpus.length,
    totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
  };
}

export function buildBenchmarkReportPayload(input: BenchmarkReportPayloadInput) {
  const storyFlowFields = input.storyFlowRun
    ? {
        storyFlowPaginationMethodology: input.storyFlowRun.methodology,
        storyFlowPaginationTrials: input.storyFlowRun.trials,
        storyFlowPagination: input.storyFlowRun.pooled,
        option1PromotionGate: input.option1PromotionGate,
      }
    : {};
  const workspaceSnapshotField = input.workspaceSnapshot
    ? { workspaceSnapshot: input.workspaceSnapshot }
    : {};

  return {
    schemaVersion: 3,
    benchmarkId: 'FW-6.5.1-synthetic-multi-article-with-story-flow-pagination',
    baselineSha: input.baselineSha,
    mode: input.mode,
    measuredAt: new Date().toISOString(),
    environment: buildBenchmarkEnvironment(),
    unmeasuredOperations: {
      nativeInDesignOpenAndPlace: 'NOT_MEASURED — awaiting Owner-authorized FW-1.6.1/FW-6.4.2',
      nativePdfProofExport: 'NOT_MEASURED — awaiting Owner-authorized FW-1.6.1/FW-6.4.2',
      option1CandidateComparison: 'NOT_MEASURED — current engine only; Option 1 not implemented in this PR',
    },
    results: input.results,
    multiArticleResults: input.multiArticleResults,
    ...input.spatialBenchmarks,
    option1PromotionDecision: input.option1PromotionDecision,
    ...workspaceSnapshotField,
    storyFlowBenchmarks: input.storyFlowBenchmarks,
    ...storyFlowFields,
  };
}
