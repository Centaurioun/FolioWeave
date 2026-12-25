# Story-Flow Pagination Benchmark Decision Gate (Solution 3/3)

- **Insight ID:** `48e5350c-c5a8-403d-8bc3-8784adae3541`
- **Assessment ID:** `640f4dec-9f94-4137-ad01-3622c03a0b61`
- **Baseline SHA:** `c6e644f`
- **Solution Rank:** `Solution 3/3` — Keep current story-flow engine and benchmark pagination first
- **Deferred Optimization Candidate:** `option_1_cached_segmenter_and_indexed_scans` (Option 1)

## 1. Scope and Engine Invariant

Under Solution 3/3, **no production source files under `packages/story-flow/` are modified**. Both `packages/story-flow/src/overflow-layout.ts` and `packages/story-flow/src/graph.ts` remain untouched so existing Turkish (`tr-TR`) grapheme-cluster wrapping, slot placement coordinates, `validateStoryTarget` (`uc29`), and story-flow graph diagnostics remain preserved by construction.

## 2. Extended Benchmark Design (`scripts/benchmark-synthetic-issue.ts`)

`scripts/benchmark-synthetic-issue.ts` extends the synthetic offline Node.js benchmark suite against baseline SHA `c6e644f` to measure both `analyzeStoryFlows` and `solveOverflowLayout` across three deterministic synthetic corpora:

| Corpus ID | Stories | Spreads | Pages | Turkish Manuscript Words | Obstacles / Page | Trigger Corpus for Option 1 Gate |
| --- | ---: | ---: | ---: | ---: | ---: | :---: |
| `20-stories-1000w-10obs` | 20 | 10 | 20 | 1,000 | 10 | No (scaling reference) |
| `50-stories-2500w-25obs` | 50 | 25 | 50 | 2,500 | 25 | **Yes** (50-story threshold corpus) |
| `100-stories-5000w-40obs` | 100 | 50 | 100 | 5,000 | 40 | **Yes** (5,000-word threshold corpus) |

Each Turkish synthetic manuscript includes:
- Precomposed and decomposed Unicode combining marks (e.g., `I\u0307stanbul`, `g\u0306`, `s\u0327`, `c\u0327`, `o\u0308`, `u\u0308`) to exercise `Intl.Segmenter('tr-TR', { granularity: 'grapheme' })`.
- Structured editorial roles: `headline`, `byline`, `heading`, `body`, and `pullQuote`.
- Both `reservedRegions` and `occupiedFrames` obstacles per page (`10` to `40` per page) to exercise `findNonOverlappingSlotOnPage`, `getObstaclesOnPage`, and `getOccupiedPageIndices`.

Recorded metrics per stage (`analyzeStoryFlows` and `solveOverflowLayout`):
- Cold latency (`ms`)
- Warm `min`, `median`, `p95`, and `max` latency (`ms`)
- Cold & peak RSS (`bytes`)
- Cold & peak `heapUsed` (`bytes`)
- Peak transient heap growth during execution (`bytes`)

## 3. Promotion Thresholds for Option 1 (`option_1_cached_segmenter_and_indexed_scans`)

Promotion to Option 1 is triggered if **any** of the following thresholds are breached on the 50-story or 5,000-word synthetic corpus:

| Metric | Threshold | Scope |
| --- | ---: | --- |
| `solveOverflowLayout` warm p95 latency | `> 500 ms` | 50-story or 5,000-word corpus |
| `analyzeStoryFlows` warm p95 latency | `> 100 ms` | 50-story or 5,000-word corpus |
| Transient heap growth during pagination | `> 128 MiB` (`134,217,728 B`) | 50-story or 5,000-word corpus |

## 4. Reproducible Commands

```bash
# Run only the story-flow pagination benchmark and Option 1 promotion gate
./node_modules/.bin/tsx scripts/benchmark-synthetic-issue.ts --story-flow-only

# Run the full synthetic issue baseline + story-flow pagination suite
./node_modules/.bin/tsx scripts/benchmark-synthetic-issue.ts
```

## 5. Honest Scope Disclosure & Stakeholder Sign-Off

- Offline Node.js synthetic benchmark only; **native Adobe InDesign execution and native PDF proof export are not measured or tested**.
- Stakeholders review observed benchmark telemetry against the thresholds above before deciding whether to keep the current `packages/story-flow` engine or promote Option 1 (`option_1_cached_segmenter_and_indexed_scans`).
