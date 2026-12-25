import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import {
  BASELINE_SHA,
  DEFAULT_MULTI_ARTICLE_STORY_COUNTS,
  OPTION_1_PROMOTION_THRESHOLDS,
  TARGET_INGEST_PLUS_COMPOSE_P95_MS,
  benchmarkMultiArticleCorpus,
  buildScaledSyntheticIdml,
  evaluateOption1PromotionTriggers,
  parseCliArgs,
  type MultiArticleBenchmarkResult,
  type MultiArticleStageName,
  type StageBenchmarkSummary,
} from '../scripts/benchmark-synthetic-issue.ts';

function makeStageSummary(p95Ms: number): StageBenchmarkSummary {
  return {
    coldMs: p95Ms,
    warm: {
      minMs: p95Ms,
      medianMs: p95Ms,
      p95Ms,
      maxMs: p95Ms,
      samplesMs: [p95Ms],
    },
    memory: {
      coldRssBytes: 100 * 1024 * 1024,
      coldHeapUsedBytes: 30 * 1024 * 1024,
      peakRssBytes: 120 * 1024 * 1024,
      peakHeapUsedBytes: 40 * 1024 * 1024,
    },
  };
}

function makeMockCorpusResult(
  activeStoryCount: number,
  overrides: {
    composePlusQcP95Ms?: number;
    peakRssBytes?: number;
    nestedZipShareWarmMedianPct?: number;
  } = {}
): MultiArticleBenchmarkResult {
  const composePlusQcP95Ms = overrides.composePlusQcP95Ms ?? 1000;
  const peakRssBytes = overrides.peakRssBytes ?? 200 * 1024 * 1024;
  const sharePct = overrides.nestedZipShareWarmMedianPct ?? 10;

  const stages: Record<MultiArticleStageName, StageBenchmarkSummary> = {
    idmlInspect: makeStageSummary(50),
    docxParse: makeStageSummary(100),
    docxFidelityCompile: makeStageSummary(200),
    multiArticleCompose: makeStageSummary(composePlusQcP95Ms / 2),
    multiFrameCompose: makeStageSummary(150),
    structuralQc: makeStageSummary(composePlusQcP95Ms / 2),
    multiArticleComposePlusQc: makeStageSummary(composePlusQcP95Ms),
    productionBundle: makeStageSummary(300),
    nestedZipRecompression: makeStageSummary((300 * sharePct) / 100),
    designDna: makeStageSummary(10),
  };

  const composePlusQcP95Exceeded =
    composePlusQcP95Ms > OPTION_1_PROMOTION_THRESHOLDS.composePlusQcP95Ms;
  const peakRssExceeded = peakRssBytes > OPTION_1_PROMOTION_THRESHOLDS.peakRssBytes;
  const nestedZipRecompressionShareExceeded =
    sharePct > OPTION_1_PROMOTION_THRESHOLDS.nestedZipRecompressionSharePct;

  return {
    activeStoryCount,
    pageCount: activeStoryCount,
    spreadCount: activeStoryCount / 2,
    docxArticleCount: activeStoryCount,
    idmlBytes: 50_000,
    singleDocxBytes: 4_288,
    totalDocxBytes: 4_288 * activeStoryCount,
    warmRuns: 5,
    fixtureBuildMs: 10,
    stages,
    nestedZipRecompressionSharePct: {
      coldPct: sharePct,
      warmMedianPct: sharePct,
      warmP95Pct: sharePct,
      samplesPct: [sharePct],
    },
    peakRssBytes,
    peakHeapUsedBytes: 80 * 1024 * 1024,
    thresholds: {
      composePlusQcP95Ms: OPTION_1_PROMOTION_THRESHOLDS.composePlusQcP95Ms,
      peakRssBytes: OPTION_1_PROMOTION_THRESHOLDS.peakRssBytes,
      nestedZipRecompressionSharePct: OPTION_1_PROMOTION_THRESHOLDS.nestedZipRecompressionSharePct,
    },
    thresholdStatus: {
      composePlusQcP95Exceeded,
      peakRssExceeded,
      nestedZipRecompressionShareExceeded,
      anyThresholdExceeded:
        composePlusQcP95Exceeded || peakRssExceeded || nestedZipRecompressionShareExceeded,
    },
  };
}

test('buildScaledSyntheticIdml produces 10 spreads, 20 active editable stories, and uc29 orphan guard', async () => {
  const buffer = await buildScaledSyntheticIdml(20);
  const report = await inspectIdmlBuffer(buffer, {
    fileId: 'test-20s',
    fileName: 'synthetic-20s.idml',
    isSampleData: true,
  });

  assert.equal(report.status, 'parsed');
  const documentSpreads = report.spreads.filter((s) => s.spreadType === 'document-spread');
  const masterSpreads = report.spreads.filter((s) => s.spreadType === 'master-spread');
  assert.equal(documentSpreads.length, 10);
  assert.equal(masterSpreads.length, 1);
  const activeStories = report.stories.filter(
    (s) => s.isActive && s.storyContext === 'document-active' && s.editSafety === 'safe-editable'
  );
  assert.equal(activeStories.length, 20);
  const orphan = report.stories.find((s) => s.storyId === 'uc29');
  assert.ok(orphan, 'orphan story uc29 must be present');
  assert.equal(orphan.isActive, false);
});

test('benchmarkMultiArticleCorpus runs all multi-article pipeline stages end-to-end with per-stage telemetry', async () => {
  const result = await benchmarkMultiArticleCorpus(4, { warmRuns: 1 });

  assert.equal(result.activeStoryCount, 4);
  assert.equal(result.spreadCount, 2);
  assert.equal(result.docxArticleCount, 4);
  assert.equal(result.warmRuns, 1);
  assert.ok(result.idmlBytes > 0);
  assert.ok(result.singleDocxBytes > 0);
  assert.equal(result.totalDocxBytes, result.singleDocxBytes * 4);

  const expectedStages: MultiArticleStageName[] = [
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

  for (const stageName of expectedStages) {
    const stage = result.stages[stageName];
    assert.ok(stage, `stage ${stageName} must be recorded`);
    assert.ok(stage.coldMs >= 0, `${stageName} coldMs >= 0`);
    assert.ok(stage.warm.medianMs >= 0, `${stageName} warm.medianMs >= 0`);
    assert.ok(stage.warm.p95Ms >= 0, `${stageName} warm.p95Ms >= 0`);
    assert.ok(stage.memory.coldRssBytes > 0, `${stageName} coldRssBytes > 0`);
    assert.ok(stage.memory.peakRssBytes >= stage.memory.coldRssBytes);
    assert.ok(stage.memory.coldHeapUsedBytes > 0, `${stageName} coldHeapUsedBytes > 0`);
    assert.ok(stage.memory.peakHeapUsedBytes >= stage.memory.coldHeapUsedBytes);
  }

  assert.ok(result.peakRssBytes > 0);
  assert.ok(result.peakHeapUsedBytes > 0);
  assert.ok(result.nestedZipRecompressionSharePct.coldPct >= 0);
  assert.ok(result.nestedZipRecompressionSharePct.warmMedianPct >= 0);
});

test('evaluateOption1PromotionTriggers evaluates only 50-story and 100-story corpora against all three thresholds', () => {
  assert.equal(BASELINE_SHA, 'c6e644f');
  assert.equal(TARGET_INGEST_PLUS_COMPOSE_P95_MS, 5000);
  assert.deepEqual([...DEFAULT_MULTI_ARTICLE_STORY_COUNTS], [20, 50, 100]);

  // 1. All below threshold (even if 20-story breached, only 50 & 100 trigger Option 1)
  const noTrigger = evaluateOption1PromotionTriggers([
    makeMockCorpusResult(20, { composePlusQcP95Ms: 9000, peakRssBytes: 700 * 1024 * 1024, nestedZipShareWarmMedianPct: 60 }),
    makeMockCorpusResult(50, { composePlusQcP95Ms: 5000, peakRssBytes: 512 * 1024 * 1024, nestedZipShareWarmMedianPct: 25 }),
    makeMockCorpusResult(100, { composePlusQcP95Ms: 4999.99, peakRssBytes: 512 * 1024 * 1024, nestedZipShareWarmMedianPct: 25 }),
  ]);
  assert.equal(noTrigger.shouldPromoteOption1, false);
  assert.equal(noTrigger.recommendedOption, 'keep_current_pipelines');
  assert.deepEqual(noTrigger.evaluatedStoryCounts, [50, 100]);
  assert.equal(noTrigger.breaches.length, 0);

  // 2. Compose + QC p95 breach on 50-story corpus
  const p95Trigger = evaluateOption1PromotionTriggers([
    makeMockCorpusResult(50, { composePlusQcP95Ms: 5000.01 }),
    makeMockCorpusResult(100),
  ]);
  assert.equal(p95Trigger.shouldPromoteOption1, true);
  assert.equal(p95Trigger.recommendedOption, 'option_1_validated_archive_session_reuse');
  assert.equal(p95Trigger.breaches.length, 1);
  assert.equal(p95Trigger.breaches[0]!.metric, 'composePlusQcP95Ms');
  assert.equal(p95Trigger.breaches[0]!.activeStoryCount, 50);

  // 3. Peak RSS breach on 100-story corpus
  const rssTrigger = evaluateOption1PromotionTriggers([
    makeMockCorpusResult(50),
    makeMockCorpusResult(100, { peakRssBytes: 512 * 1024 * 1024 + 1 }),
  ]);
  assert.equal(rssTrigger.shouldPromoteOption1, true);
  assert.equal(rssTrigger.breaches.length, 1);
  assert.equal(rssTrigger.breaches[0]!.metric, 'peakRssBytes');
  assert.equal(rssTrigger.breaches[0]!.activeStoryCount, 100);

  // 4. Nested-ZIP re-compression share breach on 100-story corpus
  const zipTrigger = evaluateOption1PromotionTriggers([
    makeMockCorpusResult(50),
    makeMockCorpusResult(100, { nestedZipShareWarmMedianPct: 25.5 }),
  ]);
  assert.equal(zipTrigger.shouldPromoteOption1, true);
  assert.equal(zipTrigger.breaches.length, 1);
  assert.equal(zipTrigger.breaches[0]!.metric, 'nestedZipRecompressionSharePct');
  assert.equal(zipTrigger.breaches[0]!.activeStoryCount, 100);
});

test('parseCliArgs parses defaults and custom flags and rejects invalid arguments', () => {
  assert.deepEqual(parseCliArgs([]), {
    mode: 'all',
    storyCounts: [20, 50, 100],
    warmRuns: 5,
  });
  assert.deepEqual(parseCliArgs(['--mode=multi-article', '--stories=20,50', '--warm-runs=3']), {
    mode: 'multi-article',
    storyCounts: [20, 50],
    warmRuns: 3,
  });
  assert.throws(() => parseCliArgs(['--mode=invalid']), /Invalid --mode/);
  assert.throws(() => parseCliArgs(['--stories=3']), /Invalid --stories/);
  assert.throws(() => parseCliArgs(['--warm-runs=0']), /Invalid --warm-runs/);
});
