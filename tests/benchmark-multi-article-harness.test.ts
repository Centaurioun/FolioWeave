import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import {
  BASELINE_SHA,
  DEFAULT_MULTI_ARTICLE_STORY_COUNTS,
  OPTION_1_PROMOTION_THRESHOLDS,
  TARGET_INGEST_PLUS_COMPOSE_P95_MS,
  benchmarkMultiArticleCorpus,
  benchmarkWorkspaceSnapshot,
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
      maxObservedAfterStageRssBytes: 120 * 1024 * 1024,
      maxObservedAfterStageHeapUsedBytes: 40 * 1024 * 1024,
    },
  };
}

function makeMockCorpusResult(
  activeStoryCount: number,
  overrides: {
    composePlusQcP95Ms?: number;
    maxObservedAfterStageRssBytes?: number;
    nestedZipShareWarmMedianPct?: number;
  } = {}
): MultiArticleBenchmarkResult {
  const composePlusQcP95Ms = overrides.composePlusQcP95Ms ?? 1000;
  const maxObservedAfterStageRssBytes = overrides.maxObservedAfterStageRssBytes ?? 200 * 1024 * 1024;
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
  const maxObservedAfterStageRssExceeded =
    maxObservedAfterStageRssBytes > OPTION_1_PROMOTION_THRESHOLDS.maxObservedAfterStageRssBytes;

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
    hypotheticalNestedZipRecompressionSharePct: {
      coldPct: sharePct,
      warmMedianPct: sharePct,
      warmP95Pct: sharePct,
      samplesPct: [sharePct],
    },
    maxObservedAfterStageRssBytes,
    maxObservedAfterStageHeapUsedBytes: 80 * 1024 * 1024,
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
    assert.ok(stage.memory.maxObservedAfterStageRssBytes >= stage.memory.coldRssBytes);
    assert.ok(stage.memory.coldHeapUsedBytes > 0, `${stageName} coldHeapUsedBytes > 0`);
    assert.ok(stage.memory.maxObservedAfterStageHeapUsedBytes >= stage.memory.coldHeapUsedBytes);
  }

  assert.ok(result.maxObservedAfterStageRssBytes > 0);
  assert.ok(result.maxObservedAfterStageHeapUsedBytes > 0);
  assert.ok(result.hypotheticalNestedZipRecompressionSharePct.coldPct >= 0);
  assert.ok(result.hypotheticalNestedZipRecompressionSharePct.warmMedianPct >= 0);
});

test('benchmarkWorkspaceSnapshot runs with the current leased-writer repository contract', async () => {
  const result = await benchmarkWorkspaceSnapshot(1);

  assert.equal(result.idmlCount, 2);
  assert.equal(result.articleCount, 20);
  assert.ok(result.rawJsonBytes > 0);
  assert.ok(result.gzipBytes > 0);
});

test('evaluateOption1PromotionTriggers requires complete tiers and only requests a candidate comparison', () => {
  assert.equal(BASELINE_SHA, 'c6e644f');
  assert.equal(TARGET_INGEST_PLUS_COMPOSE_P95_MS, 5000);
  assert.deepEqual([...DEFAULT_MULTI_ARTICLE_STORY_COUNTS], [20, 50, 100]);

  // 1. All below the provisional latency/RSS triggers; the hypothetical ZIP metric does not validate a design.
  const noTrigger = evaluateOption1PromotionTriggers([
    makeMockCorpusResult(20, { composePlusQcP95Ms: 9000, maxObservedAfterStageRssBytes: 700 * 1024 * 1024, nestedZipShareWarmMedianPct: 60 }),
    makeMockCorpusResult(50, { composePlusQcP95Ms: 5000, maxObservedAfterStageRssBytes: 512 * 1024 * 1024, nestedZipShareWarmMedianPct: 25 }),
    makeMockCorpusResult(100, { composePlusQcP95Ms: 4999.99, maxObservedAfterStageRssBytes: 512 * 1024 * 1024, nestedZipShareWarmMedianPct: 25 }),
  ]);
  assert.equal(noTrigger.candidateComparisonRequired, false);
  assert.equal(noTrigger.recommendedOption, 'no_synthetic_trigger_observed');
  assert.deepEqual(noTrigger.evaluatedStoryCounts, [50, 100]);
  assert.equal(noTrigger.breaches.length, 0);

  // 2. Compose + QC p95 breach on 50-story corpus
  const p95Trigger = evaluateOption1PromotionTriggers([
    makeMockCorpusResult(50, { composePlusQcP95Ms: 5000.01 }),
    makeMockCorpusResult(100),
  ]);
  assert.equal(p95Trigger.candidateComparisonRequired, true);
  assert.equal(p95Trigger.recommendedOption, 'candidate_comparison_required');
  assert.equal(p95Trigger.breaches.length, 1);
  assert.equal(p95Trigger.breaches[0]!.metric, 'composePlusQcP95Ms');
  assert.equal(p95Trigger.breaches[0]!.activeStoryCount, 50);

  // 3. Peak RSS breach on 100-story corpus
  const rssTrigger = evaluateOption1PromotionTriggers([
    makeMockCorpusResult(50),
    makeMockCorpusResult(100, { maxObservedAfterStageRssBytes: 512 * 1024 * 1024 + 1 }),
  ]);
  assert.equal(rssTrigger.candidateComparisonRequired, true);
  assert.equal(rssTrigger.breaches.length, 1);
  assert.equal(rssTrigger.breaches[0]!.metric, 'maxObservedAfterStageRssBytes');
  assert.equal(rssTrigger.breaches[0]!.activeStoryCount, 100);

  // 4. A hypothetical nested-ZIP recompression share is reported but is not an observed pipeline trigger.
  const zipTrigger = evaluateOption1PromotionTriggers([
    makeMockCorpusResult(50),
    makeMockCorpusResult(100, { nestedZipShareWarmMedianPct: 25.5 }),
  ]);
  assert.equal(zipTrigger.candidateComparisonRequired, false);
  assert.equal(zipTrigger.breaches.length, 0);
  assert.equal(zipTrigger.recommendedOption, 'no_synthetic_trigger_observed');
  const zipOnly = makeMockCorpusResult(100, { nestedZipShareWarmMedianPct: 80 });
  assert.equal(zipOnly.thresholdStatus.anyThresholdExceeded, false);
  assert.equal(zipOnly.thresholdStatus.maxObservedAfterStageRssExceeded, false);

  const incomplete = evaluateOption1PromotionTriggers([makeMockCorpusResult(20)]);
  assert.equal(incomplete.candidateComparisonRequired, false);
  assert.equal(incomplete.recommendedOption, 'inconclusive_missing_required_corpus');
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
