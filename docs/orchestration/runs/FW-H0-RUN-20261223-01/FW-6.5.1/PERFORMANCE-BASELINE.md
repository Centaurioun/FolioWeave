# FW-6.5.1 — Measured Synthetic Baseline Performance Telemetry

- **Status:** Measured (synthetic offline Node.js pipeline only)
- **Benchmark Script:** `scripts/benchmark-synthetic-issue.ts`
- **Command Executed:** `./node_modules/.bin/tsx scripts/benchmark-synthetic-issue.ts`
- **Measured At:** `2026-12-23T19:55:21.816Z`
- **Worktree / Branch:** `fw/tw/FW-6.2-6.5-prod-qual` (base `c59762e`)

## Environment

| Property | Observed Value |
| --- | --- |
| Node.js | `v26.12.1` |
| Platform / Arch | `darwin` / `arm64` |
| CPU | `Apple M5 Pro` (15 cores) |
| Total System Memory | `24576 MB` |

## Workload Definition

Each issue size uses a deterministic synthetic facing-page IDML archive (pinned ZIP epoch `2000-01-01T00:00:00.000Z`) plus the `complex-article` synthetic DOCX fixture (`4,288` bytes):

- **48-page issue:** `24` document spreads, `1` master spread, `48` active editable stories, `1` orphan story (`Self="uc29"`), `45,772` bytes compressed IDML.
- **96-page issue:** `48` document spreads, `1` master spread, `96` active editable stories, `1` orphan story (`Self="uc29"`), `87,546` bytes compressed IDML.

Pipeline stages timed per iteration with `performance.now()`:

1. `ingest`: `inspectIdmlBuffer` + `parseDocxBuffer`
2. `compose`: `composeIdmlStory` on active simple story `story_p1`
3. `designDna`: `extractPublicationLayoutFeatures`

In-memory ZIP fixture construction (`fixtureBuildMs`) is measured separately and excluded from the `ingest + compose` target comparison. Each size runs `1` cold iteration followed by `5` warm iterations.

## Target Comparison

- **Owner initial engineering target:** `<= 5000 ms` P95 for `ingest + compose` on 48–96 page synthetic issues.
- **48-page warm P95 (`ingest + compose`):** `46.66 ms` — **PASS** (`0.93%` of budget)
- **96-page warm P95 (`ingest + compose`):** `79.39 ms` — **PASS** (`1.59%` of budget)

## Measured Latency Summary (ms)

### 48-page Synthetic Issue (`fixtureBuildMs`: `16.69 ms`)

| Stage | Cold | Warm Min | Warm Median | Warm P95 | Warm Max |
| --- | ---: | ---: | ---: | ---: | ---: |
| `ingest` | 26.42 | 8.33 | 9.02 | 9.89 | 9.89 |
| `compose` | 46.16 | 34.04 | 34.67 | 36.80 | 36.80 |
| `ingest + compose` | 72.58 | 42.36 | 43.69 | **46.66** | 46.66 |
| `designDna` | 1.82 | 0.47 | 0.49 | 0.50 | 0.50 |

Warm `ingest + compose` samples (ms): `[46.66, 46.36, 43.69, 43.50, 42.36]`

### 96-page Synthetic Issue (`fixtureBuildMs`: `14.08 ms`)

| Stage | Cold | Warm Min | Warm Median | Warm P95 | Warm Max |
| --- | ---: | ---: | ---: | ---: | ---: |
| `ingest` | 18.43 | 14.81 | 15.66 | 16.05 | 16.05 |
| `compose` | 68.14 | 59.97 | 62.43 | 63.73 | 63.73 |
| `ingest + compose` | 86.56 | 76.02 | 77.90 | **79.39** | 79.39 |
| `designDna` | 0.99 | 0.96 | 1.13 | 1.25 | 1.25 |

Warm `ingest + compose` samples (ms): `[79.39, 77.90, 78.47, 76.02, 76.28]`

## Measured Process Memory

| Issue Size | Cold RSS | Cold heapUsed | Warm Peak RSS | Warm Peak heapUsed |
| --- | ---: | ---: | ---: | ---: |
| 48-page | 122,695,440 B (117.01 MiB) | 30,586,696 B (29.17 MiB) | 142,914,568 B (136.29 MiB) | 41,699,008 B (39.77 MiB) |
| 96-page | 189,365,824 B (180.59 MiB) | 49,620,424 B (47.32 MiB) | 215,844,528 B (205.85 MiB) | 50,514,264 B (48.17 MiB) |

*Note:* Both issue sizes ran sequentially in the same Node.js process, so the 96-page RSS reflects cumulative process heap/buffer retention prior to GC alongside the larger IDML archive.

## Unmeasured Native Operations & Limitations

- **Native Adobe InDesign open/place/story composition:** `NOT_MEASURED — awaiting Owner-authorized FW-1.6.1/FW-6.4.2`
- **Native PDF proof export:** `NOT_MEASURED — awaiting Owner-authorized FW-1.6.1/FW-6.4.2`
- Synthetic archives do not contain high-resolution raster links, licensed font binaries, or deeply nested Word tables; real commercial issue timings will be larger and must be re-measured after Owner-authorized native qualification.
