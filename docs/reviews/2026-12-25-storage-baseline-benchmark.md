# Storage Baseline Benchmark & Revisit Trigger Report (`c6e644f`)

- **Baseline Commit:** `c6e644f7d07546173fe8bef410967950529b704a` (`c6e644f`)
- **Measured At:** `2026-12-25T09:32:45.745Z`
- **Benchmark Script:** `scripts/benchmark-storage-baseline.ts` (read-only against repository code; runs in isolated `os.tmpdir()` directories cleaned up on exit)
- **Scope & Invariants:** Zero modifications to `src/server/repository.ts`, `server.ts`, `src/server/artifact-store.ts`, `src/server/local-backup.ts`, `packages/contracts/*`, or `bun.lock`. All `AGENTS.md` core invariants (immutable source bytes, SHA-256 verification, atomic `0600` persistence, `local-backup.ts` compatibility, and `FW-1.3.1` crash-window recovery) remain untouched.

---

## 1. Executive Summary & Escalation Decision

The baseline RAM double-buffering and synchronous persistence design at commit `c6e644f` was measured empirically across three synthetic corpora (**50 MB / 10 files**, **200 MB / 20 files**, and **500 MB / 25 files <= 25 MB each**):

- **50 MB single-issue pilot tier:** Stays within all three revisit trigger thresholds during startup and metadata saves (steady-state RSS **297.93 MB** <= 512 MB, save Buffer spike **+200.09 MB** <= 256 MB, `monitorEventLoopDelay` p99 **79.43 ms** <= 100 ms). However, 5 sequential 20 MB uploads push RSS to **804.57 MB** and upload-time event-loop p99 to **361.23 ms**.
- **200 MB multi-issue tier:** **Crosses all 3 revisit triggers** (steady-state RSS **606.41 MB** > 512 MB, save Buffer spike **+400.05 MB** > 256 MB, `monitorEventLoopDelay` p99 **822.61 ms** > 100 ms; concurrent `GET /api/projects` p99 reaches **1,617.62 ms**).
- **500 MB multi-issue tier:** **Crosses all 3 revisit triggers by large margins** (steady-state RSS **1,207.57 MB** > 512 MB, peak RSS during saves **1,922.21 MB**, save Buffer spike **+500.03 MB** > 256 MB, `monitorEventLoopDelay` p99 **1,852.83 ms** > 100 ms; concurrent `GET /api/projects` p99 reaches **3,893.76 ms** and max **4,957.80 ms**; post-upload RSS reaches **2,170.27 MB**).

### Escalation Verdict

Because all three quantitative revisit trigger thresholds are crossed starting at the **200 MB** synthetic corpus tier, the empirical baseline **authorizes escalation** from the status-quo baseline to:
- **Option 1 (`option_1_lazy_blob_reads_and_async_persist`)** as the immediate narrow-scope refactor (eliminating eager `fileBuffers` / `committedFileBuffers` RAM double-buffering and synchronous `fsyncSync` event-loop stalls while preserving `projects-v1` / `local-backup.ts` compatibility), or
- **Option 2 (`option_2_sqlite_metadata_and_content_addressed_blobs`)** if multi-issue workspace scale and concurrent metadata querying require a full transactional store migration.

Until an Owner-authorized implementation task for Option 1 or Option 2 is scheduled, the current baseline remains untouched under the documented operational risks below.

---

## 2. Accepted Operational Risks (Status Quo Baseline)

Keeping commit `c6e644f` unchanged preserves zero-churn storage stability for small single-issue pilots (<= 50 MB), with the following empirically confirmed risks:

1. **~2x steady-state RAM retention (`src/server/repository.ts:L154-L172`, `L821-L824`):** `initializeWorkspace()` reads every `source-bytes/<fileId>.blob` into `this.fileBuffers` and immediately calls `rememberCommittedWorkspace()`, cloning every Buffer into `this.committedFileBuffers`. Measured `arrayBuffers` after startup is **105.19 MB** (50 MB corpus), **405.18 MB** (200 MB corpus), and **1,005.18 MB** (500 MB corpus).
2. **Transient 3x–4x Buffer allocation spikes on metadata saves (`src/server/repository.ts:L778-L824`):** Every `saveIssuePlan()` rewrites `workspace-v1.json` synchronously and deep-copies every entry in `this.fileBuffers` inside `rememberCommittedWorkspace()` before the previous `committedFileBuffers` map is collected, producing measured spikes of **+200.09 MB** (50 MB), **+400.05 MB** (200 MB), and **+500.03 MB** (500 MB) in `arrayBuffers`.
3. **Synchronous event-loop stalls (`src/server/repository.ts:L459-L466`, `L799-L811`):** Synchronous `writeFileSync`, `fsyncSync`, `renameSync`, and directory `fsyncSync` block the Express event loop, driving `monitorEventLoopDelay` p99 to **822.61 ms** at 200 MB and **1,852.83 ms** at 500 MB under 4 concurrent `GET /api/projects` pollers.
4. **Compounded upload buffering and triple-read hashing (`server.ts:L92-L98`, `L838-L855`; `src/server/artifact-store.ts:L213-L271`):** Multipart uploads up to 25 MB are buffered in `multer.memoryStorage()`, ingested synchronously into `ProjectRepository` (with another `Buffer.from` copy and `persist()`), and hashed three times with two disk read-backs in `LocalArtifactStore.put`.

---

## 3. Reproducible Benchmark Environment & Command

```bash
node --import tsx scripts/benchmark-storage-baseline.ts
# Optional single-tier run:
node --import tsx scripts/benchmark-storage-baseline.ts --tier=50mb
```

| Field | Observed Value |
|---|---|
| Git HEAD | `c6e644f7d07546173fe8bef410967950529b704a` |
| Node.js | `v22.23.5` |
| Platform / Arch | `linux` / `x64` |
| CPU | `Intel(R) Xeon(R) CPU @ 2.30GHz` (4 vCPU) |
| Total RAM | `7,959 MB` |
| Isolation | Each tier runs in a dedicated temp `dataRoot` (`os.tmpdir()`) with separate `prepare` and `worker` Node processes so cold-startup RSS and V8/Buffer allocations are uncontaminated across tiers. |

### Synthetic Corpus Composition

Each tier seeds a benchmark project containing synthetic redistributable IDML, DOCX, PDF (`%PDF-1.4`), and PNG fixtures (all <= 25 MB per file). Note that `ProjectRepository.initializeWorkspace()` also seeds the default 5-file demo project (~12.8 KB total), reflected in `Total Persisted Blobs`.

| Tier | Synthetic Files | Breakdown (IDML / DOCX / PDF / PNG) | Synthetic Corpus Size | Total Persisted Blobs (incl. demo seed) |
|---|---|---|---|---|
| `50mb` | 10 | 1 / 1 / 4 / 4 | `50.00 MB` (`52,428,800 B`) | 15 blobs (`50.01 MB`) |
| `200mb` | 20 | 2 / 2 / 8 / 8 | `200.00 MB` (`209,715,200 B`) | 25 blobs (`200.01 MB`) |
| `500mb` | 25 | 2 / 2 / 11 / 10 | `500.00 MB` (`524,288,000 B`) | 30 blobs (`500.01 MB`) |

---

## 4. Empirical Measurements (`c6e644f`)

### 4.1 Cold Startup (`initializeWorkspace`)

| Tier | Cold Startup (ms) | Pre-Init RSS (MB) | Post-Init Steady RSS (MB) | Post-Init `external` (MB) | Post-Init `arrayBuffers` (MB) | Post-Init `heapUsed` (MB) |
|---|---:|---:|---:|---:|---:|---:|
| `50mb` | `296.35` | `214.04` | `297.93` | `108.74` | `105.19` | `60.78` |
| `200mb` | `1,060.66` | `215.10` | **`606.41`** | `408.74` | `405.18` | `60.02` |
| `500mb` | `2,882.47` | `213.18` | **`1,207.57`** | `1,008.73` | `1,005.18` | `58.73` |

### 4.2 50 Sequential `saveIssuePlan` Calls Under 4 Concurrent `GET /api/projects` Pollers

| Tier | Peak RSS (MB) | Peak `external` (MB) | Peak `arrayBuffers` (MB) | Peak Buffer Spike (`arrayBuffers`, MB) | `saveIssuePlan` p50 / p99 / max (ms) | `GET /api/projects` Count (Errors) | `GET /api/projects` p50 / p99 / max (ms) | `monitorEventLoopDelay` p50 / p99 / max (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `50mb` | `509.20` | `325.24` | `305.29` | `+200.09` | `31.03 / 67.24 / 67.24` | `310 (0)` | `34.92 / 120.11 / 139.19` | `43.32 / 79.43 / 80.22` |
| `200mb` | `1,056.18` | `825.19` | `805.24` | **`+400.05`** | `80.97 / 879.86 / 879.86` | `288 (0)` | `80.63 / 1,617.62 / 2,406.38` | `92.01 /` **`822.61`** `/ 894.96` |
| `500mb` | `1,922.21` | `1,525.17` | `1,505.22` | **`+500.03`** | `195.07 / 3,252.78 / 3,252.78` | `228 (0)` | `184.58 / 3,893.76 / 4,957.80` | `205.39 /` **`1,852.83`** `/ 3,269.46` |

### 4.3 5 Sequential 20 MB Uploads (`POST /api/projects/:projectId/files`)

All 15 uploads across the 3 tiers returned HTTP `201`.

| Tier | Per-Upload Wall-Clock Latencies (ms) | Upload p50 / p95 / max / mean (ms) | Peak RSS During Uploads (MB) | Post-Upload `external` / `arrayBuffers` (MB) | Upload `monitorEventLoopDelay` p50 / p99 / max (ms) |
|---|---|---:|---:|---:|---:|
| `50mb` | `818.83, 848.45, 858.67, 826.58, 1530.36` | `848.45 / 1,530.36 / 1,530.36 / 976.58` | `804.57` | `425.18 / 425.22` | `10.22 / 361.23 / 693.11` |
| `200mb` | `831.37, 1487.54, 1508.37, 836.69, 1478.10` | `1,478.10 / 1,508.37 / 1,508.37 / 1,228.41` | `1,284.05` | `725.18 / 725.22` | `10.23 / 874.51 / 1,001.39` |
| `500mb` | `914.38, 1075.95, 1431.82, 950.22, 1734.09` | `1,075.95 / 1,734.09 / 1,734.09 / 1,221.29` | `2,170.27` | `1,325.18 / 1,325.22` | `10.27 / 503.05 / 1,267.73` |

---

## 5. Revisit Trigger Evaluation

| Trigger Threshold | `50mb` Measured | `200mb` Measured | `500mb` Measured | Status |
|---|---:|---:|---:|---|
| Steady-state RSS > **512 MB** | `297.93 MB` (PASS) | `606.41 MB` (**CROSSED**) | `1,207.57 MB` (**CROSSED**) | **TRIGGERED at >= 200 MB** |
| Save Buffer allocation spike > **256 MB** | `+200.09 MB` (PASS) | `+400.05 MB` (**CROSSED**) | `+500.03 MB` (**CROSSED**) | **TRIGGERED at >= 200 MB** |
| `monitorEventLoopDelay` p99 > **100 ms** (concurrent requests) | `79.43 ms` (PASS) | `822.61 ms` (**CROSSED**) | `1,852.83 ms` (**CROSSED**) | **TRIGGERED at >= 200 MB** |

---

## 6. Baseline Regression Verification (`c6e644f`)

- **`bun run lint` (`tsc --noEmit`):** PASS (exit code `0`) with Bun `1.4.0` and `bun install --frozen-lockfile` (`bun.lock` untouched).
- **`bun run build` (`vite build`):** PASS (exit code `0`, built in `1.37s`).
- **Unit & contract test suite (`node --import tsx --test` across all 162 tracked test files):** `1,243` tests executed — `1,239` pass, `3` skipped, `1` environment-specific failure in `tests/test-discovery-regression.test.ts` (and `bun run test` wrapper) caused by `git ls-files --others --ignored --exclude-standard -z` emitting `1,663,671` bytes under `bun@1.4.0`'s isolated `node_modules/.bun/` layout, exceeding Node's default `1 MB` `execFileSync` `maxBuffer` (`ENOBUFS`). All storage, persistence, backup, artifact-store, and contract tests pass.
- **Native Adobe InDesign UI / Playwright E2E:** Not run in this storage-baseline benchmark task.
