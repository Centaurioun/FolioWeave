# Snapshot Resource Architecture Program

Program: `FW-SNAPSHOT-RESOURCE-ARCH-01`

Authority: FW-STITCH-R27 / FW-STITCH-EXCHANGE-0040

Current target at discovery: `4a0164e119d143be5c049dffcbf6e3c184317f54`

Status: FW-SRA-01 discovery and baseline in progress; no snapshot architecture implementation is accepted.

## Decision record

### Problem statement

The existing project snapshot API returns all files, complete IDML reports, all parsed articles and their ordered content segments, all issue plans and compositions, and the design profile. Client consumers need subsets at different times, but the current `WorkspaceSnapshot` contract and `GET /api/projects/:projectId` return the complete representation. The API call therefore has no response-byte or record-count ceiling.

`ProjectRepository.getWorkspaceSnapshot()` creates project-scoped result arrays by scanning the repository-wide file, article, and plan maps and filtering each by project identity. It does not clone all project object graphs, but it does traverse global maps, allocate intermediate arrays, and retain every matching nested record in the result. The GET handler then synchronously serializes the complete result; the gzip branch also builds a complete JSON string, UTF-8 buffer, and compressed buffer with `gzipSync`. Compression reduces wire bytes and does not bound those transient allocations or event-loop occupancy. The non-gzip branch still serializes the complete object through `res.json()`.

The persistent manifest has a 64 MiB size check on startup read. `persist()` constructs the persisted object and calls `JSON.stringify()` before writing, without an equivalent pre-write size check. This is a separate persistence concern and does not prove a response limit. Per-file upload and ZIP/XML limits are also separate controls and do not bound an aggregate workspace.

### Contract and consumer evidence

Evidence was checked at the exact discovery target above. The repository Trail cache in the owner checkout points at an older local `main` revision (`1af2d370...`), so current-target source statements below were checked directly in the isolated `4a0164e...` worktree after using Trail to locate the owning symbols.

- `src/lib/api.ts` defines `WorkspaceSnapshot`; `getProjectSnapshot()` fetches the legacy full endpoint and types it as that complete snapshot.
- `src/hooks/useFolioWeaveWorkbench.ts` and workbench views consume files, articles, plans, and IDML reports in project-level flows. Layout and IDML inspection views need full report structures for the selected content; the issue planner uses article segments and reports for planning. A summary-only response cannot silently replace this contract.
- `server.ts` exposes the full GET route. `src/server/repository.ts` also uses full snapshot materialization for validation context; `src/server/story-flow-service.ts` uses it for project-scoped story-flow analysis. Native readiness and an execution freshness fence derive smaller project/file/plan information from a full snapshot today. Those route-specific lookups are separate possible narrow-access contributions, but are not production native execution authorization.
- E2E tests and API callers read the full route and inspect arrays or complete report/article details. The required contract inventory must include those consumers before endpoint migration.
- `tests/workspace-snapshot-performance.test.ts` exercises the gzip path and verifies several narrow routes avoid `getWorkspaceSnapshot()`. `scripts/benchmark-synthetic-issue.ts` has an earlier representative synthetic snapshot measurement, but not a broad cardinality, oversized-record, mutation, navigation, or concurrent-response matrix.

### Candidate contributions

The work is staged by invariant and dependency. These names describe work packages, not a required PR count.

| Work package | Scope | Dependency and qualification gate | State |
| --- | --- | --- | --- |
| FW-SRA-01 | Consumer/contract inventory, legitimate workspace-shape discovery, repository read/materialization review, synthetic benchmark baseline, ADR | Establish supported shapes and preserve full-content compatibility | In progress; discovery evidence recorded below |
| FW-SRA-02 | Active-project client retention, session-owned detail cache, cancellation, revision-aware invalidation, stale export completion protection | Can be independently qualified if the API contract is preserved | Authorized; not started |
| FW-SRA-03 | Explicit bounded summary/detail API, stable project/revision/resource/query-bound cursors, byte and item budgets, oversized-record handling, and efficient repository access | Depends on SRA-01 contract decisions; review exact legacy compatibility and complete traversal | Authorized; not started |
| FW-SRA-04 | Encoding negotiation, serialization strategy, compression scheduling, cancellation/backpressure, bounded in-flight response work and overload behavior | May advance independently where current interfaces allow, with cross-stage requalification | Authorized; not started |
| FW-SRA-05 | Integrated qualification across all consumers, complete retrieval, publication fidelity, large-workspace behavior, resource ceilings and revision changes | Requires compatible SRA-02/03/04 contributions and independent final review | Authorized; not started |

### Accepted architectural direction

Use an explicit summary plus detail contract where consumer evidence supports it. Keep a small active-project client slot, and bind details to the active project/session. Avoid keeping unbounded completed detail records for visited projects. Make API cursors unambiguously identify project, revision, resource, and query. Define stable ordering and prove a complete traversal has no duplicate or missing records. Reject invalidated cursors deterministically and cap automatic restart attempts.

Pagination must preserve every source block and all publication-relevant metadata. A single record larger than the nominal page budget needs an explicit lossless continuation or separate detail retrieval; the valid record must remain retrievable. A response-size cap does not prove bounded repository access: the current global-map scan and any whole-graph construction must be measured and addressed at the access path. A per-request budget also does not bound aggregate in-flight buffers or compression work. Do not change full endpoint semantics ambiguously; evolve contracts explicitly and migrate consumers deliberately.

Do not select a numeric product-size ceiling from upload sizes, ZIP limits, current manifest read limits, or a handful of synthetic measurements. Separate enforced limits from measured workload observations. No arbitrary manuscript limit or silent truncation is authorized.

## FW-SRA-01 synthetic baseline

### Method

Local-only synthetic qualification ran on 2026-12-26 against source from the exact `4a0164e...` target. Runtime: Node `v22.23.3`; package manager: Bun `1.4.0`; macOS arm64; Apple M5 Pro; 15 logical CPUs; 24 GiB system memory. The temporary harness used only repository-generated synthetic seed fixtures and schema-shaped clones of those records; it populated an isolated in-memory repository's maps and removed its temporary data root after each process. No user document, private corpus, native application, production data, or live approval operation was used.

Each case had 5 warm-up passes and 15 measured passes; reported latency percentiles use nearest-rank. The harness measured snapshot construction, `JSON.stringify`, UTF-8 buffer creation plus synchronous gzip, raw/compressed response bytes, content counts, process max RSS, heap/RSS watermarks sampled between synchronous stages, and event-loop delay. The client/server route was represented by the repository snapshot and current JSON/gzip behavior, not a network benchmark.

| Synthetic case | Added shape | Raw / gzip bytes | Snapshot p95 | JSON p95 | gzip p95 | Stage-observed heap high-water | Process max RSS |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Typical | 20 articles, 23 files, 2 IDML reports, 735 article segments | 1,053,557 / 27,990 | 0.05 ms | 1.49 ms | 2.29 ms | 52,315,520 B | 163,840 KiB |
| Large | 100 articles, 103 files, 3,935 article segments | 5,526,197 / 108,214 | 0.05 ms | 7.41 ms | 12.01 ms | 182,389,984 B | 345,424 KiB |
| Wide | 1,000 articles, 1,003 files, 1,013 article segments | 2,276,502 / 52,267 | 0.10 ms | 2.52 ms | 5.06 ms | 65,940,136 B | 196,848 KiB |
| Deep | 300 added IDML spreads; 304 total spreads, 307 stories and text frames | 2,046,050 / 45,756 | 0.01 ms | 2.46 ms | 4.49 ms | 61,427,712 B | 175,856 KiB |
| Oversized record | One 2,097,152-byte synthetic editorial segment | 2,146,876 / 12,959 | 0.01 ms | 4.68 ms | 3.80 ms | 68,956,520 B | 192,640 KiB |
| Eight-request burst | Typical case; 8 back-to-back synchronous route-equivalent serializations, compressed outputs retained | 1,053,557 / 27,999 per response | 0.01 ms | 1.66 ms | 2.51 ms | 47,653,816 B | 155,344 KiB |

The eight-request burst took 24.16 ms overall and retained 223,992 compressed bytes; end-of-burst heap and RSS deltas were 2,124,088 B and 2,113,536 B. The current Express route performs synchronous serialization and gzip on one Node event loop; this synthetic burst does not model parallel workers, socket backpressure timing, or a process-wide enforced in-flight bound.

An existing target script, `scripts/benchmark-synthetic-issue.ts` (`FW-6.5.1-synthetic-baseline`), was also run under the same runtime. Its synthetic project had two IDML files with 48 spreads each and 20 DOCX articles with 40 paragraphs each: 1,307,878 raw JSON bytes, 46,660 gzip bytes, warm snapshot median/p95 0.01/0.02 ms, and 3.95 ms synchronous gzip. Its IDML shape is more representative than the compact parsed seed IDML used in the matrix above.

### Interpretation and limits

These values establish that small-looking compressed payloads can be backed by megabyte-scale JSON and synchronous response work. The large case's sampled heap watermark is materially above its 5.5 MiB wire JSON, but that is a measurement of this synthetic fixture and runtime, not a hard system bound. Process max RSS includes repository initialization and fixture construction. Heap and RSS watermarks were sampled only at synchronous stage boundaries, so they are not continuous peak-heap measurements or per-request allocation peaks. The 1 ms event-loop histogram had observed maxima of 1.17–3.55 ms across cases; these numbers are run observations, not a guaranteed latency ceiling.

The harness populated repository maps with clones to isolate response-shape stress. It did not drive 1,000 real uploads, persist a 100-article workspace, measure cold-start manifest parsing at that size, load many projects simultaneously, exercise actual pagination/revision invalidation, measure browser memory/navigation, or benchmark network/backpressure. Generated article/report shapes were Zod-validated, but they are not a substitute for real-world acceptance. The current dataset did not validate an aggregate product limit, server memory ceiling, true concurrent-compression control, or manuscript-size upper bound.

## Open architectural questions and next evidence

1. Define compatibility requirements for existing full snapshot clients and identify exactly which consumer can move to summary/detail first.
2. Establish real workspace distributions without uploading or exposing private manuscripts: record counts and size buckets from authorized local metadata only if separately available; otherwise keep synthetic families explicit and do not invent “typical” values.
3. Benchmark global repository-map scan cost as unrelated projects grow, and distinguish active-project data size from total process data size.
4. Add continuous peak-heap/RSS measurement outside the synchronous benchmark thread, record fixture construction separately, and repeat under documented isolation and warm-up.
5. Test a representative persisted workspace and startup/recovery path without modifying user data; retain the existing read-limit finding until write-side behavior is safely bounded.
6. Define stable pagination revision behavior under concurrent mutations and establish a bounded retry/refresh policy.
7. Define oversized article and IDML record continuation and prove exact ordered source-block completeness across all pages.
8. Measure request bursts with controlled response backpressure and compression scheduling; state enforced queue/byte ceilings separately from empirical results.

FW-SRA-01 remains open until these contract questions and the missing peak-memory/aggregate-access evidence are addressed. The baseline is a starting measurement, not qualification of the successor architecture.

## R31 disposition — SRA-02 integrated (2026-12-26T07:10Z)

SRA-02 is integrated as PR #196 at `1b1486eb7c0910a9e239b9eef73d35384f574a70`, exact candidate head `2f7b40b94fff962df3be5b6b5f6e6b1c1cf153a1`. It qualifies client project-lifecycle isolation through project-owned displayed snapshots, session-owned asynchronous commits, client GET cancellation with session guards, and release of obsolete project references. Its expected/actual integration tree is `54b95f69dd053596f093b8d827f4d30e714fa21f`; candidate CI and independent review passed. Post-merge CI `51913554668` remained pending at the R31 observation.

The AI proposal map is cleared between project sessions, reducing cross-project retention. Its per-project accumulation remains unbounded and is accepted as a tracked residual for this bounded contribution; no automatic eviction was added because pending proposals may represent unsaved user decisions. No quantitative browser memory, heap or RSS ceiling is established. SRA-02 does not qualify bounded snapshot materialization, summary/detail APIs, oversized record continuation, revision-bound cursors or aggregate response concurrency. Those remain SRA-03/04 design and qualification work.
