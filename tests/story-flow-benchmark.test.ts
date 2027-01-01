import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BASELINE_SHA,
  OPTION_1_PROMOTION_ID,
  STORY_FLOW_BENCHMARK_DEFAULTS,
  STORY_FLOW_REVISIT_THRESHOLDS,
  STORY_FLOW_SYNTHETIC_CORPORA,
  aggregateStoryFlowTrials,
  benchmarkStoryFlowCorpus,
  buildSyntheticPageObstacles,
  buildSyntheticTurkishManuscriptBlocks,
  evaluateOption1PromotionGate,
  summarize,
  type StoryFlowPaginationCorpusResult,
  type StoryFlowSyntheticCorpusSpec,
  type StoryFlowTrialResult,
} from '../scripts/benchmark-synthetic-issue.ts';

function makeMockCorpusResult(
  corpus: StoryFlowSyntheticCorpusSpec,
  overrides: {
    analyzeWarmP95Ms?: number;
    solveWarmP95Ms?: number;
    analyzePeakRetainedDeltaBytes?: number;
    solvePeakRetainedDeltaBytes?: number;
    warmupRuns?: number;
    measuredRuns?: number;
  } = {}
): StoryFlowPaginationCorpusResult {
  const analyzeP95 = overrides.analyzeWarmP95Ms ?? 12;
  const analyzeMax = analyzeP95 + 1;
  const solveP95 = overrides.solveWarmP95Ms ?? 45;
  const solveMax = solveP95 + 2;
  const warmupRuns = overrides.warmupRuns ?? 3;
  const measuredRuns = overrides.measuredRuns ?? 20;
  const buildWarmSamples = (minMs: number, medianMs: number, p95Ms: number, maxMs: number) =>
    Array.from({ length: measuredRuns }, (_, index) =>
      index === 0
        ? minMs
        : index === measuredRuns - 1
          ? maxMs
          : index <= Math.floor(measuredRuns / 2)
            ? medianMs
            : p95Ms
    );
  return {
    corpus,
    warmupRuns,
    measuredRuns,
    fixtureBuildMs: 10,
    idmlBytes: 10_000,
    blockCount: 25,
    actualWordCount: corpus.layoutWorkload.wordCount,
    totalObstacles:
      corpus.layoutWorkload.availablePageCount * corpus.layoutWorkload.obstaclesPerPage,
    analyzeStoryFlows: {
      coldMs: analyzeP95 + 5,
      warmupRuns,
      measuredRuns,
      warm: {
        sampleCount: measuredRuns,
        minMs: analyzeP95 - 2,
        medianMs: analyzeP95 - 1,
        p95Ms: analyzeP95,
        maxMs: analyzeMax,
        p95DistinctFromMax: analyzeP95 !== analyzeMax,
        samplesMs: buildWarmSamples(analyzeP95 - 2, analyzeP95 - 1, analyzeP95, analyzeMax),
      },
      coldRssBytes: 100_000_000,
      coldHeapUsedBytes: 30_000_000,
      peakRssBytes: 110_000_000,
      peakHeapUsedBytes: 35_000_000,
      medianRetainedHeapDeltaBytes: 2 * 1024 * 1024,
      peakRetainedHeapDeltaBytes: overrides.analyzePeakRetainedDeltaBytes ?? 4 * 1024 * 1024,
      analyzedStoryCount: corpus.graphWorkload.activeStoryCount + 2,
    },
    solveOverflowLayout: {
      coldMs: solveP95 + 10,
      warmupRuns,
      measuredRuns,
      warm: {
        sampleCount: measuredRuns,
        minMs: solveP95 - 5,
        medianMs: solveP95 - 2,
        p95Ms: solveP95,
        maxMs: solveMax,
        p95DistinctFromMax: solveP95 !== solveMax,
        samplesMs: buildWarmSamples(solveP95 - 5, solveP95 - 2, solveP95, solveMax),
      },
      coldRssBytes: 105_000_000,
      coldHeapUsedBytes: 32_000_000,
      peakRssBytes: 115_000_000,
      peakHeapUsedBytes: 40_000_000,
      medianRetainedHeapDeltaBytes: 4 * 1024 * 1024,
      peakRetainedHeapDeltaBytes: overrides.solvePeakRetainedDeltaBytes ?? 8 * 1024 * 1024,
      status: 'fit',
      fidelityExactMatch: true,
      measuredFidelityExactMatchCount: measuredRuns,
      totalPagesUsed: 4,
      totalFramesUsed: 6,
      generatedFramesCount: 5,
      generatedPagesCount: 3,
    },
  };
}

test('summarize reports p95/max numeric-value distinctness at reported precision', () => {
  const fiveSamples = summarize([10, 20, 30, 40, 50]);
  assert.equal(fiveSamples.sampleCount, 5);
  assert.equal(fiveSamples.p95DistinctFromMax, false);
  assert.equal(fiveSamples.p95Ms, fiveSamples.maxMs);

  const oneSample = summarize([7]);
  assert.equal(oneSample.p95Ms, oneSample.maxMs);
  assert.equal(oneSample.p95DistinctFromMax, false);

  const equalSamples = summarize(Array.from({ length: 20 }, () => 7));
  assert.equal(equalSamples.p95Ms, 7);
  assert.equal(equalSamples.maxMs, 7);
  assert.equal(equalSamples.p95DistinctFromMax, false);

  const tiedUpperTail = summarize([...Array.from({ length: 18 }, (_, i) => i + 1), 20, 20]);
  assert.equal(tiedUpperTail.p95Ms, 20);
  assert.equal(tiedUpperTail.maxMs, 20);
  assert.equal(tiedUpperTail.p95DistinctFromMax, false);

  const roundedTogether = summarize([...Array.from({ length: 18 }, () => 0), 7.001, 7.004]);
  assert.equal(roundedTogether.p95Ms, 7);
  assert.equal(roundedTogether.maxMs, 7);
  assert.equal(roundedTogether.p95DistinctFromMax, false);

  const twentySamples = summarize(Array.from({ length: 20 }, (_, i) => i + 1));
  assert.equal(twentySamples.sampleCount, 20);
  assert.equal(twentySamples.p95DistinctFromMax, true);
  assert.equal(twentySamples.p95Ms, 19);
  assert.equal(twentySamples.maxMs, 20);
  assert.ok(twentySamples.p95Ms < twentySamples.maxMs);

  const sixtySamples = summarize(Array.from({ length: 60 }, (_, i) => i + 1));
  assert.equal(sixtySamples.sampleCount, 60);
  assert.equal(sixtySamples.p95DistinctFromMax, true);
  assert.equal(sixtySamples.p95Ms, 57);
  assert.equal(sixtySamples.maxMs, 60);
});

test('STORY_FLOW_REVISIT_THRESHOLDS, methodology defaults, and separated workload corpora match specification', () => {
  assert.equal(BASELINE_SHA, 'c6e644f');
  assert.equal(OPTION_1_PROMOTION_ID, 'option_1_cached_segmenter_and_indexed_scans');
  assert.equal(STORY_FLOW_REVISIT_THRESHOLDS.solveOverflowLayoutWarmP95Ms, 500);
  assert.equal(STORY_FLOW_REVISIT_THRESHOLDS.analyzeStoryFlowsWarmP95Ms, 100);
  assert.equal(STORY_FLOW_REVISIT_THRESHOLDS.retainedHeapDeltaBytes, 128 * 1024 * 1024);

  assert.ok(STORY_FLOW_BENCHMARK_DEFAULTS.warmupRunsPerTrial >= 3);
  assert.ok(STORY_FLOW_BENCHMARK_DEFAULTS.measuredRunsPerTrial >= 20);
  assert.ok(STORY_FLOW_BENCHMARK_DEFAULTS.freshProcessTrials >= 3);

  assert.deepEqual(
    STORY_FLOW_SYNTHETIC_CORPORA.map((c) => c.graphWorkload.activeStoryCount),
    [20, 50, 100]
  );
  assert.deepEqual(
    STORY_FLOW_SYNTHETIC_CORPORA.map((c) => c.graphWorkload.spreadCount),
    [10, 25, 50]
  );
  assert.deepEqual(
    STORY_FLOW_SYNTHETIC_CORPORA.map((c) => c.layoutWorkload.layoutStoryCount),
    [1, 1, 1]
  );
  assert.deepEqual(
    STORY_FLOW_SYNTHETIC_CORPORA.map((c) => c.layoutWorkload.wordCount),
    [1000, 2500, 5000]
  );
  assert.deepEqual(
    STORY_FLOW_SYNTHETIC_CORPORA.map((c) => c.layoutWorkload.obstaclesPerPage),
    [10, 25, 40]
  );
});

test('buildSyntheticTurkishManuscriptBlocks generates deterministic Turkish prose with combining marks and pull quotes', () => {
  const { blocks, actualWordCount } = buildSyntheticTurkishManuscriptBlocks(1000);
  assert.equal(actualWordCount, 1000);
  assert.ok(blocks.length >= 10);

  const roles = new Set(blocks.map((b) => b.role));
  assert.ok(roles.has('headline'));
  assert.ok(roles.has('byline'));
  assert.ok(roles.has('body'));
  assert.ok(roles.has('pullQuote'));
  assert.ok(roles.has('heading'));

  const combinedText = blocks.map((b) => b.text).join(' ');
  assert.match(combinedText, /\p{M}/u, 'Expected Unicode combining marks for Turkish grapheme segmentation');
  assert.match(combinedText, /[ığşçöüİĞŞÇÖÜ]/u, 'Expected Turkish diacritic characters');

  // Determinism check
  const second = buildSyntheticTurkishManuscriptBlocks(1000);
  assert.deepEqual(second, { blocks, actualWordCount });
});

test('buildSyntheticPageObstacles generates requested obstacle counts per page split across reserved and occupied', () => {
  const { reservedRegions, occupiedFrames } = buildSyntheticPageObstacles(4, 10);
  assert.equal(reservedRegions.length + occupiedFrames.length, 40);
  assert.equal(reservedRegions.length, 20);
  assert.equal(occupiedFrames.length, 20);
});

test('evaluateOption1PromotionGate labels gate as provisional synthetic telemetry and stays closed within guardrails', () => {
  const results = STORY_FLOW_SYNTHETIC_CORPORA.map((corpus) =>
    makeMockCorpusResult(corpus, {
      analyzeWarmP95Ms: 25,
      solveWarmP95Ms: 120,
      solvePeakRetainedDeltaBytes: 32 * 1024 * 1024,
    })
  );

  const gate = evaluateOption1PromotionGate(results);
  assert.equal(gate.gateClassification, 'provisional-synthetic-telemetry');
  assert.equal(gate.comparesOption1AgainstBaseline, false);
  assert.match(gate.provisionalRationale, /provisional/i);
  assert.equal(gate.shouldPromoteOption1, false);
  assert.deepEqual(gate.breaches, []);
  assert.deepEqual(gate.evaluatedCorpusIds, [
    'graph-50s__layout-1x2500w-25obs',
    'graph-100s__layout-1x5000w-40obs',
  ]);
});

test('evaluateOption1PromotionGate triggers provisional breaches per stage and workload dimension', () => {
  const [c20, c50, c100] = STORY_FLOW_SYNTHETIC_CORPORA;

  // Breach only on 20-story scaling reference corpus must NOT trigger provisional gate
  const refOnlyBreach = evaluateOption1PromotionGate([
    makeMockCorpusResult(c20!, { solveWarmP95Ms: 600 }),
    makeMockCorpusResult(c50!),
    makeMockCorpusResult(c100!),
  ]);
  assert.equal(refOnlyBreach.shouldPromoteOption1, false);

  // Breach solveOverflowLayout warm p95 (> 500 ms) on medium 1x2,500-word layout corpus
  const solveBreach = evaluateOption1PromotionGate([
    makeMockCorpusResult(c20!),
    makeMockCorpusResult(c50!, { solveWarmP95Ms: 500.01 }),
    makeMockCorpusResult(c100!),
  ]);
  assert.equal(solveBreach.shouldPromoteOption1, true);
  assert.equal(solveBreach.breaches.length, 1);
  assert.equal(solveBreach.breaches[0]?.stage, 'solveOverflowLayout');
  assert.equal(solveBreach.breaches[0]?.metric, 'solveOverflowLayoutWarmP95Ms');

  // Breach analyzeStoryFlows warm p95 (> 100 ms) on large 100-story graph corpus
  const analyzeBreach = evaluateOption1PromotionGate([
    makeMockCorpusResult(c20!),
    makeMockCorpusResult(c50!),
    makeMockCorpusResult(c100!, { analyzeWarmP95Ms: 100.5 }),
  ]);
  assert.equal(analyzeBreach.shouldPromoteOption1, true);
  assert.equal(analyzeBreach.breaches.length, 1);
  assert.equal(analyzeBreach.breaches[0]?.stage, 'analyzeStoryFlows');
  assert.equal(analyzeBreach.breaches[0]?.metric, 'analyzeStoryFlowsWarmP95Ms');

  // Breach post-call retained heap delta (> 128 MiB) on solveOverflowLayout
  const heapBreach = evaluateOption1PromotionGate([
    makeMockCorpusResult(c20!),
    makeMockCorpusResult(c50!),
    makeMockCorpusResult(c100!, { solvePeakRetainedDeltaBytes: 128 * 1024 * 1024 + 1 }),
  ]);
  assert.equal(heapBreach.shouldPromoteOption1, true);
  assert.equal(heapBreach.breaches.length, 1);
  assert.equal(heapBreach.breaches[0]?.stage, 'solveOverflowLayout');
  assert.equal(heapBreach.breaches[0]?.metric, 'retainedHeapDeltaBytes');
});

test('aggregateStoryFlowTrials pools measured samples across fresh-process trials', () => {
  const [c20, c50] = STORY_FLOW_SYNTHETIC_CORPORA;
  const trials: StoryFlowTrialResult[] = [1, 2, 3].map((trialIndex) => ({
    trialIndex,
    pid: 1000 + trialIndex,
    warmupRuns: 3,
    measuredRuns: 20,
    corpora: [
      makeMockCorpusResult(c20!, { analyzeWarmP95Ms: 5 + trialIndex, solveWarmP95Ms: 30 + trialIndex }),
      makeMockCorpusResult(c50!, { analyzeWarmP95Ms: 10 + trialIndex, solveWarmP95Ms: 80 + trialIndex }),
    ],
  }));

  const pooled = aggregateStoryFlowTrials(trials);
  assert.equal(pooled.length, 2);
  assert.equal(pooled[0]?.warmupRuns, 9);
  assert.equal(pooled[0]?.measuredRuns, 60);
  assert.equal(pooled[0]?.analyzeStoryFlows.warm.sampleCount, 60);
  assert.equal(pooled[0]?.analyzeStoryFlows.warm.p95DistinctFromMax, true);
  assert.equal(pooled[0]?.solveOverflowLayout.warm.sampleCount, 60);
  assert.equal(pooled[0]?.solveOverflowLayout.measuredFidelityExactMatchCount, 60);
  assert.equal(pooled[0]?.solveOverflowLayout.fidelityExactMatch, true);
});

test('benchmarkStoryFlowCorpus runs warm-up and measured repetitions end-to-end with exact Turkish fidelity', async () => {
  const smokeCorpus: StoryFlowSyntheticCorpusSpec = {
    corpusId: 'smoke-graph-4s__layout-1x200w-4obs',
    description: 'Smoke test: 4 graph stories + 1 single 200-word layout story with 4 obstacles/page.',
    graphWorkload: {
      activeStoryCount: 4,
      spreadCount: 2,
      pageCount: 4,
    },
    layoutWorkload: {
      layoutStoryCount: 1,
      wordCount: 200,
      availablePageCount: 4,
      obstaclesPerPage: 4,
    },
    isProvisionalGateCorpus: false,
  };

  const result = await benchmarkStoryFlowCorpus(smokeCorpus, {
    warmupRuns: 2,
    measuredRuns: 20,
  });
  assert.equal(result.warmupRuns, 2);
  assert.equal(result.measuredRuns, 20);
  assert.equal(result.actualWordCount, 200);
  assert.equal(result.totalObstacles, 16);
  assert.ok(result.analyzeStoryFlows.analyzedStoryCount >= 4);
  assert.equal(result.analyzeStoryFlows.warm.sampleCount, 20);
  assert.equal(
    result.analyzeStoryFlows.warm.p95DistinctFromMax,
    result.analyzeStoryFlows.warm.p95Ms !== result.analyzeStoryFlows.warm.maxMs
  );
  assert.equal(result.solveOverflowLayout.warm.sampleCount, 20);
  assert.equal(
    result.solveOverflowLayout.warm.p95DistinctFromMax,
    result.solveOverflowLayout.warm.p95Ms !== result.solveOverflowLayout.warm.maxMs
  );
  assert.equal(result.solveOverflowLayout.status, 'fit');
  assert.equal(result.solveOverflowLayout.fidelityExactMatch, true);
  assert.equal(result.solveOverflowLayout.measuredFidelityExactMatchCount, 20);
  assert.ok(result.solveOverflowLayout.peakRssBytes > 0);
  assert.ok(result.solveOverflowLayout.peakHeapUsedBytes > 0);
  assert.ok(result.solveOverflowLayout.peakRetainedHeapDeltaBytes >= 0);
});
