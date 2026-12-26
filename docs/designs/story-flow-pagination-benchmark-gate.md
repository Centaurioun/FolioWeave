# Story-Flow Pagination Benchmark Decision Gate (Solution 3/3)

- **Insight ID:** `48e5350c-c5a8-403d-8bc3-8784adae3541`
- **Assessment ID:** `640f4dec-9f94-4137-ad01-3622c03a0b61`
- **Baseline SHA:** `c6e644f`
- **Solution Rank:** `Solution 3/3` — Keep current story-flow engine and benchmark pagination first
- **Deferred Optimization Candidate:** `option_1_cached_segmenter_and_indexed_scans` (Option 1)
- **Gate Classification:** `provisional-synthetic-telemetry` (synthetic probe of the current engine only; not a production SLO and not an A/B comparison against Option 1)

## 1. Scope and Engine Invariant

Under Solution 3/3, **no production source files under `packages/story-flow/` are modified**. Both `packages/story-flow/src/overflow-layout.ts` and `packages/story-flow/src/graph.ts` remain untouched so existing Turkish (`tr-TR`) grapheme-cluster wrapping, slot placement coordinates, `validateStoryTarget` (`uc29`), and story-flow graph diagnostics remain preserved by construction.

## 2. Separated Synthetic Workload Dimensions (`scripts/benchmark-synthetic-issue.ts`)

`scripts/benchmark-synthetic-issue.ts` exercises **two separate synthetic workload dimensions** per tier rather than conflating them into a single multi-article layout shape:

1. **IDML Story-Flow Graph Analysis (`analyzeStoryFlows`)**: Parses and analyzes a synthetic IDML archive containing `graphWorkload.activeStoryCount` active stories across `graphWorkload.spreadCount` spreads (`graphWorkload.pageCount` pages), plus one master folio story and one orphan `uc29` story.
2. **Single-Story Overflow Pagination (`solveOverflowLayout`)**: Paginates **one** (`layoutWorkload.layoutStoryCount = 1`) synthetic Turkish manuscript (`story_p1`) of `layoutWorkload.wordCount` words across `layoutWorkload.availablePageCount` available pages containing `layoutWorkload.obstaclesPerPage` obstacles per page. For example, the medium tier tests **50 graph stories** in `analyzeStoryFlows` and separately **1 single 2,500-word manuscript story** in `solveOverflowLayout` (not 50 articles totaling 2,500 words).

| Corpus ID | Graph Dimension (`analyzeStoryFlows`) | Layout Dimension (`solveOverflowLayout`) | Provisional Gate Tier |
| --- | --- | --- | :---: |
| `graph-20s__layout-1x1000w-10obs` | 20 active stories / 10 spreads / 20 pages | 1 story × 1,000 Turkish words, 20 pages, 10 obstacles/page | No (scaling reference) |
| `graph-50s__layout-1x2500w-25obs` | 50 active stories / 25 spreads / 50 pages | 1 story × 2,500 Turkish words, 50 pages, 25 obstacles/page | **Yes** (medium tier) |
| `graph-100s__layout-1x5000w-40obs` | 100 active stories / 50 spreads / 100 pages | 1 story × 5,000 Turkish words, 100 pages, 40 obstacles/page | **Yes** (large tier) |

Each synthetic Turkish manuscript includes:
- Precomposed and decomposed Unicode combining marks (e.g., `I\u0307stanbul`, `g\u0306`, `s\u0327`, `c\u0327`, `o\u0308`, `u\u0308`) to exercise `Intl.Segmenter('tr-TR', { granularity: 'grapheme' })`.
- Structured editorial roles: `headline`, `byline`, `heading`, `body`, and `pullQuote`.
- Both `reservedRegions` and `occupiedFrames` obstacles per page (`10` to `40` per page) to exercise `findNonOverlappingSlotOnPage`, `getObstaclesOnPage`, and `getOccupiedPageIndices`.

## 3. Sampling, Warm-Up, and Memory Semantics

- **Fresh-process isolation & warm-up:** By default, the benchmark spawns **`3` fresh child Node.js processes** (`STORY_FLOW_BENCHMARK_DEFAULTS.freshProcessTrials = 3`). Within each fresh process and for each stage, it executes:
  - `1` cold invocation (recorded separately as `coldMs`),
  - `3` unmeasured warm-up invocations (`warmupRunsPerTrial = 3`) so V8 JIT/IC settles before timed collection,
  - `20` measured repetitions (`measuredRunsPerTrial = 20`).
- **Meaningful nearest-rank p95:** Nearest-rank p95 selects index `ceil(0.95 * n) - 1`. With `n = 20` per trial (index `18` of `19`) and `n = 60` pooled across 3 trials (index `56` of `59`), `p95Ms` is strictly distinct from `maxMs` (`p95DistinctFromMax: true`). Both per-trial (`storyFlowPaginationTrials`) and pooled (`storyFlowPagination`) results are emitted.
- **Deterministic fidelity check:** `solveOverflowLayout` verifies `fidelityCheck.exactMatch === true` on the cold run and on every single measured repetition (`measuredFidelityExactMatchCount === measuredRuns`).
- **Post-call retained heap delta (not in-call transient peak):** `retainedHeapDeltaBytes` computes `max(0, heapUsedAfter - heapUsedBefore)` around each synchronous call and reports `medianRetainedHeapDeltaBytes` and `peakRetainedHeapDeltaBytes` alongside cold/peak RSS and `heapUsed`. Because synchronous before/after `heapUsed` readings do not observe in-call allocation spikes and can be influenced by V8 garbage collection, this metric is labeled **retained heap delta**, not transient peak memory. If a true in-call peak allocation gate is ever needed, it should be collected in a separate isolated heap-sampling pass rather than inside latency runs.

## 4. Provisional Synthetic Telemetry Guardrails (`option_1_cached_segmenter_and_indexed_scans`)

The thresholds below remain **provisional synthetic telemetry guardrails**. They are **not** derived from a measured production workload distribution or formal user-facing SLO, and this PR does **not** implement or benchmark Option 1 against the current engine. A breach signals that maintainers should open a targeted profiling and A/B comparison task for Option 1 rather than indicating a production SLO failure.

| Metric | Provisional Threshold | Evaluated Workload Dimension |
| --- | ---: | --- |
| `solveOverflowLayout` pooled warm p95 latency | `> 500 ms` | Single-story layout workload (`1 × 2,500` or `1 × 5,000` words) |
| `analyzeStoryFlows` pooled warm p95 latency | `> 100 ms` | Multi-story IDML graph workload (`50` or `100` active stories) |
| Post-call `peakRetainedHeapDeltaBytes` | `> 128 MiB` (`134,217,728 B`) | Either stage on the medium or large provisional gate tier |

## 5. Reproducible Commands

```bash
# Run the multi-trial fresh-process story-flow benchmark (default: 3 trials x [1 cold + 3 warmup + 20 measured])
./node_modules/.bin/tsx scripts/benchmark-synthetic-issue.ts --story-flow-only

# Override trial/warmup/measured counts if needed
./node_modules/.bin/tsx scripts/benchmark-synthetic-issue.ts --story-flow-only --story-flow-trials=3 --story-flow-warmup=3 --story-flow-runs=20

# Run the full synthetic issue baseline + story-flow pagination suite
./node_modules/.bin/tsx scripts/benchmark-synthetic-issue.ts
```

## 6. Honest Scope Disclosure

- Offline Node.js synthetic benchmark of the current `packages/story-flow` engine only.
- **Native Adobe InDesign execution, native PDF proof export, private editorial corpora, and Option 1 A/B comparisons are not measured or tested.**
