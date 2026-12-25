import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BASELINE_SHA,
  OPTION_1_PROMOTION_ID,
  STORY_FLOW_REVISIT_THRESHOLDS,
  STORY_FLOW_SYNTHETIC_CORPORA,
  benchmarkStoryFlowCorpus,
  buildSyntheticPageObstacles,
  buildSyntheticTurkishManuscriptBlocks,
  evaluateOption1PromotionGate,
  type StoryFlowPaginationCorpusResult,
  type StoryFlowSyntheticCorpusSpec,
} from '../scripts/benchmark-synthetic-issue.ts';

function makeMockCorpusResult(
  corpus: StoryFlowSyntheticCorpusSpec,
  overrides: {
    analyzeWarmP95Ms?: number;
    solveWarmP95Ms?: number;
    analyzePeakGrowthBytes?: number;
    solvePeakGrowthBytes?: number;
  } = {}
): StoryFlowPaginationCorpusResult {
  const analyzeP95 = overrides.analyzeWarmP95Ms ?? 12;
  const solveP95 = overrides.solveWarmP95Ms ?? 45;
  return {
    corpus,
    warmRuns: 5,
    fixtureBuildMs: 10,
    idmlBytes: 10_000,
    blockCount: 25,
    actualWordCount: corpus.wordCount,
    totalObstacles: corpus.pageCount * corpus.obstaclesPerPage,
    analyzeStoryFlows: {
      coldMs: analyzeP95 + 5,
      warm: {
        minMs: analyzeP95 - 2,
        medianMs: analyzeP95 - 1,
        p95Ms: analyzeP95,
        maxMs: analyzeP95,
        samplesMs: [analyzeP95],
      },
      coldRssBytes: 100_000_000,
      coldHeapUsedBytes: 30_000_000,
      peakRssBytes: 110_000_000,
      peakHeapUsedBytes: 35_000_000,
      peakTransientHeapGrowthBytes: overrides.analyzePeakGrowthBytes ?? 4 * 1024 * 1024,
      analyzedStoryCount: corpus.storyCount + 2,
    },
    solveOverflowLayout: {
      coldMs: solveP95 + 10,
      warm: {
        minMs: solveP95 - 5,
        medianMs: solveP95 - 2,
        p95Ms: solveP95,
        maxMs: solveP95,
        samplesMs: [solveP95],
      },
      coldRssBytes: 105_000_000,
      coldHeapUsedBytes: 32_000_000,
      peakRssBytes: 115_000_000,
      peakHeapUsedBytes: 40_000_000,
      peakTransientHeapGrowthBytes: overrides.solvePeakGrowthBytes ?? 8 * 1024 * 1024,
      status: 'fit',
      fidelityExactMatch: true,
      totalPagesUsed: 4,
      totalFramesUsed: 6,
      generatedFramesCount: 5,
      generatedPagesCount: 3,
    },
  };
}

test('STORY_FLOW_REVISIT_THRESHOLDS and corpus definitions match Solution 3/3 specification', () => {
  assert.equal(BASELINE_SHA, 'c6e644f');
  assert.equal(OPTION_1_PROMOTION_ID, 'option_1_cached_segmenter_and_indexed_scans');
  assert.equal(STORY_FLOW_REVISIT_THRESHOLDS.solveOverflowLayoutWarmP95Ms, 500);
  assert.equal(STORY_FLOW_REVISIT_THRESHOLDS.analyzeStoryFlowsWarmP95Ms, 100);
  assert.equal(STORY_FLOW_REVISIT_THRESHOLDS.transientHeapGrowthBytes, 128 * 1024 * 1024);

  assert.deepEqual(
    STORY_FLOW_SYNTHETIC_CORPORA.map((c) => c.storyCount),
    [20, 50, 100]
  );
  assert.deepEqual(
    STORY_FLOW_SYNTHETIC_CORPORA.map((c) => c.spreadCount),
    [10, 25, 50]
  );
  assert.deepEqual(
    STORY_FLOW_SYNTHETIC_CORPORA.map((c) => c.wordCount),
    [1000, 2500, 5000]
  );
  assert.deepEqual(
    STORY_FLOW_SYNTHETIC_CORPORA.map((c) => c.obstaclesPerPage),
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

test('evaluateOption1PromotionGate stays closed when trigger corpora are within thresholds', () => {
  const results = STORY_FLOW_SYNTHETIC_CORPORA.map((corpus) =>
    makeMockCorpusResult(corpus, {
      analyzeWarmP95Ms: 25,
      solveWarmP95Ms: 120,
      solvePeakGrowthBytes: 32 * 1024 * 1024,
    })
  );

  const gate = evaluateOption1PromotionGate(results);
  assert.equal(gate.shouldPromoteOption1, false);
  assert.deepEqual(gate.breaches, []);
  assert.deepEqual(gate.evaluatedCorpusIds, [
    '50-stories-2500w-25obs',
    '100-stories-5000w-40obs',
  ]);
});

test('evaluateOption1PromotionGate triggers Option 1 promotion on each individual threshold breach', () => {
  const [c20, c50, c100] = STORY_FLOW_SYNTHETIC_CORPORA;

  // Breach only on 20-story reference corpus must NOT trigger promotion
  const refOnlyBreach = evaluateOption1PromotionGate([
    makeMockCorpusResult(c20!, { solveWarmP95Ms: 600 }),
    makeMockCorpusResult(c50!),
    makeMockCorpusResult(c100!),
  ]);
  assert.equal(refOnlyBreach.shouldPromoteOption1, false);

  // Breach solveOverflowLayout warm p95 (> 500 ms) on 50-story corpus
  const solveBreach = evaluateOption1PromotionGate([
    makeMockCorpusResult(c20!),
    makeMockCorpusResult(c50!, { solveWarmP95Ms: 500.01 }),
    makeMockCorpusResult(c100!),
  ]);
  assert.equal(solveBreach.shouldPromoteOption1, true);
  assert.equal(solveBreach.breaches.length, 1);
  assert.equal(solveBreach.breaches[0]?.metric, 'solveOverflowLayoutWarmP95Ms');

  // Breach analyzeStoryFlows warm p95 (> 100 ms) on 100-story / 5,000-word corpus
  const analyzeBreach = evaluateOption1PromotionGate([
    makeMockCorpusResult(c20!),
    makeMockCorpusResult(c50!),
    makeMockCorpusResult(c100!, { analyzeWarmP95Ms: 100.5 }),
  ]);
  assert.equal(analyzeBreach.shouldPromoteOption1, true);
  assert.equal(analyzeBreach.breaches.length, 1);
  assert.equal(analyzeBreach.breaches[0]?.metric, 'analyzeStoryFlowsWarmP95Ms');

  // Breach transient heap growth (> 128 MiB) on 100-story / 5,000-word corpus
  const heapBreach = evaluateOption1PromotionGate([
    makeMockCorpusResult(c20!),
    makeMockCorpusResult(c50!),
    makeMockCorpusResult(c100!, { solvePeakGrowthBytes: 128 * 1024 * 1024 + 1 }),
  ]);
  assert.equal(heapBreach.shouldPromoteOption1, true);
  assert.equal(heapBreach.breaches.length, 1);
  assert.equal(heapBreach.breaches[0]?.metric, 'transientHeapGrowthBytes');
});

test('benchmarkStoryFlowCorpus runs analyzeStoryFlows and solveOverflowLayout end-to-end with exact Turkish fidelity', async () => {
  const smokeCorpus: StoryFlowSyntheticCorpusSpec = {
    corpusId: 'smoke-4-stories-200w-4obs',
    storyCount: 4,
    spreadCount: 2,
    pageCount: 4,
    wordCount: 200,
    obstaclesPerPage: 4,
    isOption1TriggerCorpus: false,
  };

  const result = await benchmarkStoryFlowCorpus(smokeCorpus, 2);
  assert.equal(result.actualWordCount, 200);
  assert.equal(result.totalObstacles, 16);
  assert.ok(result.analyzeStoryFlows.analyzedStoryCount >= 4);
  assert.equal(result.analyzeStoryFlows.warm.samplesMs.length, 2);
  assert.equal(result.solveOverflowLayout.warm.samplesMs.length, 2);
  assert.equal(result.solveOverflowLayout.status, 'fit');
  assert.equal(result.solveOverflowLayout.fidelityExactMatch, true);
  assert.ok(result.solveOverflowLayout.peakRssBytes > 0);
  assert.ok(result.solveOverflowLayout.peakHeapUsedBytes > 0);
});
