# Story Flow synthetic benchmark evidence (R47)

This record preserves the local synthetic benchmark evidence used to qualify the Story Flow changes in #168. It measures `analyzeStoryFlows` and `solveOverflowLayout`; it does not measure application publication throughput or native InDesign work.

## Exact identities

| Role | Commit | Meaning |
| --- | --- | --- |
| Baseline | `126512c987d80e3bb64da0cf248e09226f5a1606` | Integrated `main` immediately before #168 |
| Candidate | `7dabcf904462c2e3063f43b6795d76f4b59302bb` | Exact #168 head |
| Integrated | `78480088f318e2e8d208bd73a6d75c3fdc88b902` | #168 merge commit; contains the accepted candidate changes |

The benchmark driver was `scripts/benchmark-synthetic-issue.ts`, blob `b112b306399805c4d63051a81c39c3433799bd7b` at the candidate and integrated revision. The baseline runs used that same driver copied into an isolated baseline worktree so driver changes could not bias the comparison.

`observations.json` SHA-256: `2f417289a7db4a8ce65a4b2c9a62b30e20a16c7c6d9d865c9a7068cb26193375`.

## Method

- Runtime: Bun 1.4.0 launching Node `v26.3.0`; macOS `darwin/arm64`, Apple M5 Pro.
- Three interleaved paired process runs. Within each pair the candidate ran before the baseline. Each invocation included one cold sample and five warm samples per scenario, yielding 15 warm solver observations per revision and scenario.
- Fixed scenarios: 20/50/100 stories; 10/25/50 spreads; 20/50/100 pages; 1,000/2,500/5,000 words; 10/25/40 obstacles. The benchmark driver generates the exact synthetic source fixtures and workload.
- Reproduction from either exact source worktree: `bun x tsx scripts/benchmark-synthetic-issue.ts > observations.json`. Run it three times on the baseline and three times on the candidate using the same runtime and machine. The script runs additional workspace and issue scenarios too; only its `storyFlowBenchmarks` records are retained here.
- `observations.json` contains all six run timestamps, the relevant runtime/hardware identity, each scenario’s cold values, all warm timing samples, outcome counts, and peak RSS/heap measurements. It omits unrelated workspace benchmark records, machine memory capacity, CPU count, paths, and other environment data.

## Warm solver comparison

Medians and nearest-rank p95 below are calculated over all 15 warm solver samples per revision and scenario from `observations.json`. With only 15 samples, nearest-rank p95 is the largest observation and should be read as descriptive.

| Stories | Baseline median | Candidate median | Baseline p95 | Candidate p95 | Median reduction | Outcome |
| ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 20 | 11.73 ms | 2.36 ms | 16.68 ms | 3.99 ms | 79.9% | Both `fit`, 23 frames / 3 pages |
| 50 | 29.10 ms | 5.91 ms | 30.76 ms | 7.77 ms | 79.7% | Both `fit`, 58 frames / 7 pages |
| 100 | 56.72 ms | 11.46 ms | 60.76 ms | 18.88 ms | 79.8% | Both `fit`, 117 frames / 15 pages |

In the recorded scenarios, baseline and candidate returned the same status and generated frame/page counts. The benchmark JSON does not contain full frame-coordinate snapshots, so these counts alone do not establish coordinate-by-coordinate geometry equivalence. The fixed dense-obstacle golden test in `tests/story-flow-perf-regression.test.ts` asserts exact wrapped lines and coordinates against its baseline fixture; it passes on the integrated target.

## Other correctness evidence

- On the exact current-target candidate tree, 36 Story Flow tests passed, lint and build passed, and an independent reviewer found no blocking semantic regression in graph indexing or overflow obstacle filtering.
- A local baseline/candidate harness compared empty and whitespace-only input, Turkish/punctuation, combining Unicode, 20,000-character text, identical text with distinct source IDs, duplicate-ID refusal, and replacing `Intl.Segmenter` after first use. The harness matched output across revisions; it was temporary and is not part of this durable package.
- The test-only follow-up in #242 adds durable source-ID/segment-index assertions, duplicate paragraph identity/refusal coverage, and a constructor-replacement cache test. It was integrated as `095e6870d0b2ac28c283191e51b4c500dba5d975` after exact-head CI passed; the current-target local suite passed 1,381/1,381 with lint and build.

## Limits

- These results support a synthetic warm solver benefit for the listed workloads and this exact runtime/machine. They do not support a product-wide speedup claim.
- Node v22 performance, native InDesign execution, cold-path improvement, production publication speed, and stable memory reduction were not established.
- RSS and heap peaks are preserved as raw observations but are noisy process-level measurements; no memory-improvement claim is made.
- The independent reviewer inspected the exact candidate diff and benchmark methodology but did not independently rerun the benchmark.
- No private manuscript, IDML/INDD file, credential, or production data was used.
