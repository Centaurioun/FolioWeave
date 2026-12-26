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
| FW-SRA-03 | Explicit bounded summary/detail API, stable project/revision/resource/query-bound cursors, byte and item budgets, oversized-record handling, and efficient repository access | Depends on SRA-01 contract decisions; review exact legacy compatibility and complete traversal | R35 wire-contract candidate independently reviewed; implementation not started; exact schema and bounded access path remain gates |
| FW-SRA-04 | Encoding negotiation, serialization strategy, compression scheduling, cancellation/backpressure, bounded in-flight response work and overload behavior | May advance independently where current interfaces allow, with cross-stage requalification | R35 response-control interface proposed; implementation not started; admission and backpressure parameters remain gates |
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

## R35 design candidate — SRA-03 wire contract and SRA-04 response-control seam (2026-12-26)

Status: **documentation contract candidate independently reviewed; not an implementation authorization**. Two independent review rounds identified and resolved ambiguities in detail bounds, block completeness, descriptor reconstruction, request limits, read consistency, cursor properties and index invariants. It does not change the legacy API, set production capacity values, or claim repository access bounds are implemented.

### Goals and rejected alternatives

The new contract lets a consumer obtain a compact overview, enumerate resource summaries in bounded pages, and fetch complete detail without losing editorial content. A bounded response is not sufficient if producing it still scans every repository map or constructs the full project graph. Traversal is fail-fast across mutations: a client completes against one revision or receives an explicit stale-revision response and restarts. The contract does not promise a retained multi-request database snapshot.

Rejected: changing `GET /api/projects/:projectId` in place; truncating editorial text or dropping table/footnote metadata; partial pages reported as success; choosing product limits from upload/ZIP limits; treating compressed bytes as a memory bound; and treating a cursor as project authorization.

### Versioned response and route proposal

Every new response uses `contractVersion: "sra-03.v1"` and requires `projectId` plus an opaque `revision`. Clients compare revisions for equality and do not parse them. The authoritative repository advances a project revision atomically with each successful mutation affecting a returned field or resource membership. Failed writes do not publish a revision. Revisions must avoid ABA reuse after delete/recreate or restore, even if visible data is identical.

| Endpoint | Response | Purpose |
| --- | --- | --- |
| `GET /api/v2/projects/{projectId}/snapshot/summary` | `ProjectSummaryResponse` | Project identity, revision, collection counts and resource links. Counts must come from project-scoped indexes or another measured bounded access path. |
| `GET /api/v2/projects/{projectId}/snapshot/{resourceType}?cursor=&limitItems=&maxJsonBytes=` | `ResourcePageResponse` | Ordered page of bounded summaries. The first request omits cursor. A continuation sends the cursor and no changed query options. |
| `GET /api/v2/projects/{projectId}/snapshot/{resourceType}/{resourceId}?revision=&cursor=&limitItems=&maxJsonBytes=` | `ResourceDetailPageResponse` | Bounded ordered page of schema-defined detail fields/subresources for one resource. |
| `GET /api/v2/projects/{projectId}/snapshot/{resourceType}/{resourceId}/fields/{fieldToken}?revision=&cursor=&maxJsonBytes=` | `ResourceFieldChunkResponse` | Lossless continuation of one oversized typed field; token is server-issued and schema-bound. |
| `GET /api/v2/projects/{projectId}/snapshot/articles/{articleId}/blocks?revision=&cursor=&limitItems=&maxJsonBytes=` | `ArticleBlockPageResponse` | Complete ordered source blocks, with lossless continuation for an oversized block. |
| `GET /api/v2/projects/{projectId}/snapshot/articles/{articleId}/blocks/{sourceBlockId}?revision=&cursor=&maxJsonBytes=` | `ArticleBlockDetailPageResponse` | Bounded retrieval of one block descriptor and its typed payload continuation. |

The initial closed `resourceType` enum is `files`, `articles`, `issuePlans`, and `idmlReports`. Report summaries/details remain separate from their file resource. Arrays and nested collections (including IDML spreads, stories and frames) are separate, ordered subresources; a detail response never embeds an unbounded collection. Every v2 summary/detail field is enumerated by resource type and schema version before implementation, with a mapping back to the legacy shape. New types are additive only when older v1 clients may ignore them; changed ordering or required-field meaning requires a new contract version.

`ArticleSummary` includes an exact `blockManifest` for the parsed article at that revision: `totalBlockCount`, `firstOrdinal: 1`, and `orderedBlockManifestSha256`. Each `ArticleBlockPageResponse` repeats those fields. The digest is SHA-256 over the versioned canonical JSON array of each block's `[ordinal, sourceBlockId, sourceType, payloadSha256]` in source order. Ordinals are contiguous one-based integers `1..totalBlockCount`; empty articles have count zero and a defined digest of the empty canonical array. `complete: true` is legal only on the terminal page when traversal emitted exactly all ordinals and IDs and the client-computed ordered manifest digest matches the summary commitment. Client qualification must reject missing, duplicate, reordered blocks and premature `complete: true`. This proves transfer completeness relative to the revision-bound parsed article; source-to-parser fidelity remains a separate import qualification and is not claimed by pagination.

Successful summary example:

```json
{
  "contractVersion": "sra-03.v1",
  "projectId": "project-a",
  "revision": "rev_opaque_7f3a",
  "collections": {
    "articles": { "count": 20, "href": "/api/v2/projects/project-a/snapshot/articles" },
    "files": { "count": 23, "href": "/api/v2/projects/project-a/snapshot/files" },
    "issuePlans": { "count": 1, "href": "/api/v2/projects/project-a/snapshot/issuePlans" },
    "idmlReports": { "count": 2, "href": "/api/v2/projects/project-a/snapshot/idmlReports" }
  }
}
```

### Cursor and mutation validity

Collections are ordered by immutable resource ID in a specified bytewise UTF-8 order, never locale collation. Article block collections are the exception: they are ordered by one-based source ordinal. A page carries `resourceType`, `revision`, `orderedBy`, `items`, `complete`, and `nextCursor`. Each item carries its stable ID, documented summary projection, and detail reference. Summary text never substitutes for full detail.

A server-issued opaque cursor binds project ID, revision, resource type, canonical query, ordering version, last emitted ID, applied item/byte budgets, and contract version. The route project/type must match. Cursors must be tamper-evident and unforgeable, have a finite encoded-length limit, and be rejected for malformed shape, invalid integrity, wrong route, stale revision, unsupported key epoch, or expiry before repository lookup. Verification must use a safe constant-time MAC/signature check when a keyed scheme is used. Cursor possession grants no authority; every request still passes the applicable project authorization boundary. Key rotation invalidates older epochs explicitly. Process restart may invalidate cursors only if the error is deterministic and the client is directed to restart. Multi-instance operation requires a shared integrity key/epoch or explicit instance affinity; the choice is blocked on the supported process topology. Cursors are not used as authorization tokens.

If current revision differs from the cursor revision, return HTTP 409 `SNAPSHOT_REVISION_CHANGED`, current revision, and restart-from-summary information. Do not mix revisions. On 409, clients may keep the last complete view explicitly tagged with its old revision while fetching a new traversal; they must not merge records from different revisions. A client may restart a bounded number of times, then reports that the workspace kept changing and waits for an explicit refresh. Qualification must exercise representative mutation traces and show the configured retry policy can complete a traversal without indefinite restart; no retry count is selected here. Malformed, mismatched, oversized or unsupported cursors return HTTP 400 with a stable error code and no resource data.

Every mutation of project metadata, membership, file identity/status, parsed article/report data, plans, design profile/archetypes, or any other v2-visible field advances project revision atomically with the write. All writer paths must be inventoried before rollout. A path that cannot advance revision atomically blocks v2 enablement.

Each page is assembled from one linearizable project state. Index entries and the revision are read from the same committed generation; every writer publishes resource/index changes and the new generation atomically. A before/after check alone is insufficient if writers can be invisible across processes or indexes can lag. The response commit point is when the complete bounded JSON body is ready and revision has been rechecked, before headers/body bytes are sent. If asynchronous compression is used, the immutable logical body and revision are reserved together and the send path either commits that complete body or sends no success response. This contract avoids MVCC/snapshot leases but repeated edits may force restarts; qualify finishability under representative mutation traces before consumers depend on traversal completion.

### Lossless blocks and budgets

Every article block preserves exact `sourceBlockId`, ordinal, source type, parser-produced text value and publication-relevant metadata. Source order is authoritative; pagination boundaries are not editorial boundaries. The wire block descriptor is a fixed schema-bounded envelope: identity, ordinal, type, revision, `payloadSha256`, and one `payload` field descriptor. `payload` is the versioned canonical JSON value containing all block content and publication-relevant metadata, including nested/structured table, footnote, image/caption and extension metadata. This keeps descriptor size bounded by fixed identifiers/enums; no user-controlled map of field descriptors is embedded. If payload fits the page, it is returned whole. Otherwise its single typed field token supports lossless continuation; the first page still returns the complete small block descriptor. If even that fixed descriptor/envelope cannot fit, return deterministic `BUDGET_TOO_SMALL`/`ITEM_REQUIRES_DETAIL` with a bounded recoverable reference; never claim completion or truncate.

A continuation token binds article/block/payload identity and revision. Clients verify the complete payload digest, reconstruct the canonical JSON value, ensure each descriptor's payload is present once, and verify the block ordinal sequence and ordered manifest digest before treating traversal as complete. The complete parser-produced string value is preserved inside the versioned canonical JSON encoding; chunk boundaries operate on encoded bytes, and base64url carries those bytes through JSON without altering them.

`limitItems` and `maxJsonBytes` are request budgets, not product limits. The deployment must configure finite default and maximum accepted values for each, plus maximum cursor and canonical-query lengths; v2 cannot start if those operational safeguards are absent. Budget parsing accepts only canonical positive decimal integers within the configured safe-integer range. Omitted values use the configured default; values above the configured maximum are rejected with 400 `BUDGET_EXCEEDS_SERVER_LIMIT` and the accepted limit, never silently clamped. `maxJsonBytes` is the complete uncompressed UTF-8 JSON body, envelope included; compression does not change its meaning. `appliedBudget` and `itemCount` reveal the effective values and result. A separate fixed, bounded error envelope is not charged against the success-body budget and must never echo unbounded request values or raw source data. The handler determines that the full response fits before success. If even the smallest success envelope cannot fit, return 400 `BUDGET_TOO_SMALL`; the error envelope uses the independent configured error-body limit. If a summary item does not fit, return a `detailOnly` reference only when that reference and envelope fit; otherwise return 413 `ITEM_REQUIRES_DETAIL` with ID and detail URL. Encoding failure, revision change before commitment, or capacity denial discards the page and returns a structured error before success headers. A disconnect after commitment is an incomplete transport failure; resume only from the last fully received cursor.

The detail endpoint uses these same mandatory item/JSON budgets; it is not an exception for large records. A `ResourceDetailPageResponse` contains a bounded ordered page of schema-defined fields or subresource references. Each field/subresource either fits as a whole, is represented by a field token and its type/length/digest, or is paged as an independently identified collection. `ResourceFieldChunkResponse` carries contiguous byte ranges of the canonical typed JSON encoding of one complete field value, with encoding/version, type, field identity, total length and complete-value digest. Clients concatenate and verify bytes before parsing the value; no partial field is presented as valid data. This covers report arrays and structured metadata as well as article prose. The exact field inventory and canonical encoding must be pinned before implementation. The deployment's minimum accepted success budget must fit every fixed descriptor envelope under validated identifier limits; startup fails if that invariant is false. A request below that minimum receives a bounded `BUDGET_TOO_SMALL` or `ITEM_REQUIRES_DETAIL` error with `minimumRequiredJsonBytes` and a recoverable detail reference. The client can retry the referenced resource with that accepted budget; no descriptor is silently lost.

`sra-canonical-json.v1` means: validate the value against its field schema; preserve array order; recursively sort object keys by UTF-16 code-unit order; serialize strings with well-formed JSON escaping without Unicode normalization; serialize finite numbers in the specified ECMAScript JSON number form; and encode as UTF-8. Unsupported values (non-finite numbers, `BigInt`, functions, symbols, or schema-unknown values) fail closed. For editorial text, the canonical value is the exact parser-produced string; a digest covers this canonical representation, not original DOCX bytes. Changes to escaping, number or key ordering require a new encoding identifier.

Stable error envelope:

```json
{
  "contractVersion": "sra-03.v1",
  "projectId": "project-a",
  "revision": "rev_opaque_7f3a",
  "error": {
    "code": "SNAPSHOT_REVISION_CHANGED",
    "retryable": true,
    "currentRevision": "rev_opaque_82b1",
    "restartFrom": "/api/v2/projects/project-a/snapshot/summary"
  }
}
```

Human `message` can be localized and is not machine-stable. Error responses never include a partial `items` array.

### Repository access and migration

The current repository filters project results from repository-wide file, article and plan maps. New pages must use maintained project/resource indexes or another access path whose work is proportional to the selected project/resource and requested page, with index maintenance measured. Returning 20 items after scanning and materializing 20,000 unrelated records does not satisfy SRA-03. Index updates and revision publication share the same mutation boundary. Deterministic counters or query-plan evidence must show no full unrelated-project scan for summary/page reads.

First migration candidate: a read-only, low-frequency panel that renders summaries and fetches bounded detail pages on selection. Main workbench/layout/editorial consumers remain on the legacy snapshot until each is inventoried and shown to recover every article block, report, plan and ordering it uses. Migration is opt-in. Keep `GET /api/projects/:projectId` contract-compatible until a separately reviewed deprecation plan.

Index invariants: create inserts resource and any report membership exactly once; delete removes every corresponding lookup/count entry; project move updates old and new project indexes under one revision boundary; restore rebuilds or validates indexes before publishing the restored generation; and every mutation/rollback leaves counts, ordering and resource identity consistent with authoritative records. This applies to project metadata and every listed resource type, not only files/articles/plans. Index maintenance may scale with the affected resource and documented local index structure, but may not scan unrelated projects; measure write amplification and repair/recovery cost as well as read speed.

### SRA-04 response-control seam

SRA-03 defines one complete bounded response. SRA-04 owns process-level admission and transport. Its future interface accepts an explicit response-byte reservation derived from the v2 applied JSON budget, work class (summary/page/detail/block continuation), and cancellation signal. It must not start serialization/compression when aggregate reservations cannot be admitted. Queue capacity, reserved bytes, active serializers and compression slots are distinct measured/enforced controls. Denial before commitment returns retryable `CAPACITY_UNAVAILABLE` with a bounded retry hint; never partial success. Cancellation releases reservations exactly once. Streaming must not send partial JSON that cannot complete; buffering must fit the admitted reservation plus separately measured encoding/compression overhead.

Example overload before response bytes (the separate bounded error envelope is outside the successful response budget):

```json
{
  "contractVersion": "sra-03.v1",
  "projectId": "project-a",
  "revision": "rev_opaque_7f3a",
  "error": { "code": "CAPACITY_UNAVAILABLE", "retryable": true, "retryAfterMs": 250 }
}
```

The retry hint is illustrative, not a default. Queue/reservation values require synthetic concurrent-load and backpressure measurements. Do not implement an unbounded promise queue, synchronous whole-workspace `gzipSync`, automatic retry loops, or per-request limits that ignore aggregate work. Do not expose filesystem paths/parser internals/raw source text in errors or trust cursor fields without validation.

### Minimal examples

Normal page:

```json
{
  "contractVersion": "sra-03.v1", "projectId": "project-a", "revision": "rev_opaque_7f3a",
  "resourceType": "articles", "orderedBy": "articleId:utf8-bytewise-v1",
  "appliedBudget": { "maxItems": 2, "maxJsonBytes": 8192 },
  "items": [
    { "resourceId": "article-001", "summary": { "title": "Example", "blockManifest": { "totalBlockCount": 18, "firstOrdinal": 1, "orderedBlockManifestSha256": "sha256-of-ordered-block-manifest" } }, "detailRef": "/api/v2/projects/project-a/snapshot/articles/article-001?revision=rev_opaque_7f3a" },
    { "resourceId": "article-002", "summary": { "title": "Second" }, "detailRef": "/api/v2/projects/project-a/snapshot/articles/article-002?revision=rev_opaque_7f3a" }
  ],
  "complete": false, "nextCursor": "opaque-cursor"
}
```

Oversized block payload continuation (the response remains bound to the complete block descriptor from its first page):

```json
{
  "contractVersion": "sra-03.v1", "projectId": "project-a", "revision": "rev_opaque_7f3a",
  "resourceType": "articles", "resourceId": "article-001", "articleId": "article-001",
  "sourceBlockId": "block-18", "ordinal": 18, "sourceType": "paragraph",
  "blockRevision": "rev_opaque_7f3a", "fieldKey": "payload", "fieldType": "canonical-json",
  "encoding": "sra-canonical-json.v1", "byteOffset": 0, "nextByteOffset": 4096,
  "totalEncodedBytes": 9000, "complete": false,
  "sha256": "sha256-of-complete-canonical-payload",
  "canonicalValueChunkBase64url": "eyJmaXJzdCI6InBhcnQifQ", "nextCursor": "opaque-block-cursor"
}
```

The initiating block page supplies the fixed descriptor and either the whole payload or a payload continuation reference. The continuation repeats and binds identity and ordinal so a client cannot attach payload to another block. After concatenating base64url-decoded chunks, the client verifies contiguous byte ranges, total length and payload digest, parses the declared canonical JSON value, and emits a reconstruction receipt `(projectId, revision, articleId, sourceBlockId, ordinal, payloadDigest)`. It assembles the block only after the receipt verifies. Canonical encoding version and per-resource field schema are fixed for a contract version; unknown schema fails closed rather than dropping a field.

The response's `complete` field is true only when the block collection reached its declared terminal ordinal and count. `fieldComplete` means one typed field's byte ranges reached its total encoded length and digest. One complete field does not imply a complete block collection. The initiating block descriptor plus the verified payload receipt reconstructs exactly one block.

Example counts, byte values, revisions, cursors, digests and retry hints above are shape illustrations, not defaults or runtime receipts.

### Six-cycle cumulative review and open gates

1. Preserved the full-snapshot contract and listed resource families; no consumer may silently switch to summaries.
2. Added versioned summary, collection page, bounded detail page, typed field continuation and block continuation routes with stable project/revision identity.
3. Rejected offset-only or locale-sorted cursors because inserts/renames can duplicate or skip records; selected revision-bound stable-key traversal and explicit restart.
4. Rejected character truncation and whole-record omission; added complete block descriptors, typed field references, exact order and reconstruction digest/receipt checks.
5. Identified that pagination still permits global scans and aggregate serializer pressure; added indexed project access, operational request/token/query bounds, a separate SRA-04 admission seam, structured overload and cursor security properties.
6. Independent critics found and then rechecked blocking gaps in unbounded detail, field reconstruction, request bounds, read/commit atomicity, restart starvation, index invariants, block manifest completeness and oversized descriptors. Revised for bounded detail/continuation, strict configured parsing, coherent indexed generations, stale-view behavior, tamper-evident cursors, index mutation invariants, a revision-bound ordered block-manifest digest, and a minimum-budget descriptor path. Final independent contract review passed; exact schema/access-path/capacity gates remain.

Still required before implementation: a machine-readable exact JSON/Zod schema and concrete field mapping; complete revision-writer inventory; bounded current-main access-path evidence; chosen cursor integrity/restart mechanism compatible with deployment topology; operational default/max/error-body configuration; and measured SRA-04 admission, cancellation and backpressure parameters. The current in-memory repository, absent project revision index and unknown cross-process writer topology prevent claiming these requirements are met. Independent contract re-review found no remaining blocking ambiguity; implementation qualification still requires all evidence above. The legacy API remains unchanged until a separately qualified implementation and consumer migration.

## R37 implementation-readiness investigation (2026-12-26)

Target inspected: `dacb22dd18f3afa0521c3ba8cf0660bfef8a2491` (current `origin/main` at inspection). This is current-source review, not a new benchmark or runtime qualification. Earlier FW-SRA-01 measurements were run against `4a0164e...`; do not label them as current-target evidence until repeated.

### Machine-readable contract inventory

No SRA response Zod schemas or runtime endpoints exist at this target. Existing schemas in `packages/contracts/src/index.ts` validate the legacy project, file, article, report, plan and composition records; they do not define an SRA page, cursor, continuation, revision or error envelope. The wire examples above remain design illustrations.

The next isolated schema fixture must be strict and versioned, and cover at least: a `ProjectRevision` claim; summary and collection-page envelopes; detail pages; typed field and block continuation envelopes; stable error envelopes; and cursor claims. Cursor claims must bind contract version, project, revision, resource family, canonical query digest and the complete last sort key. Signature/MAC key custody, rotation and verification belong to a separately identified server-side policy and are still open. Unknown fields, duplicate or noncanonical query parameters, unsafe lengths, and unsupported schema versions must fail closed. Schema tests must prove exact JSON round trips for Unicode editorial values, ordered arrays, nested table/footnote/image metadata, empty values and unknown extension fields (unknown data must be rejected or explicitly versioned, never silently dropped).

### Current writer-path inventory (source review)

`ProjectRepository` currently has no project revision or generation field. The following are the observed persistent mutation paths for fields that a future snapshot contract could expose:

| Path | Visible state affected | Persistence boundary and readiness finding |
| --- | --- | --- |
| `initializeWorkspace()` manifest load | All project, file, IDML report, article, issue-plan, design-profile and composition maps | Loads one persisted manifest and source blobs; no project generation is read. |
| `initializeWorkspace()` empty-store seed through `ingestBuffer()` | Demo project, sample files/reports/articles, plan and profile | Publishes the initialized workspace via `persist()`; do not treat seed-time versions as a user mutation protocol. |
| `createProject()` | Project, empty design profile and initial issue plan | Mutates three maps before one whole-manifest `persist()` call; no shared project revision. |
| `ingestBuffer()` | Immutable source bytes, file metadata, and for supported IDML/DOCX, report or parsed article | Blob is written before metadata; each accepted outcome calls persistence. File/status-only outcomes and parsed-resource outcomes must all invalidate any v2 view that includes them. |
| `saveIssuePlan()` | One issue plan, including its existing per-plan version | Enforces plan-version progression, then persists. Per-plan version cannot detect changes to source files, reports or related project resources. |
| `saveIssueComposition()` | Composition lifecycle and provenance | Validates source and plan identities, then persists. Composition records are currently part of `ProjectWorkspaceSnapshot`. |
| `persist()` failure rollback | Restores maps from last committed in-memory snapshot and invalidates derived archetype cache | Atomic manifest rename is the process-local commit point; any future generation must roll back with the same committed snapshot. |
| `restoreApplicationBackup()` / startup recovery | Replaces the application data root and reconstructs repository state on next initialization | This is an out-of-process data-generation change. A restored older manifest can repeat a prior revision unless restore publishes a fresh incarnation. No revision rewrite exists. |

The app entrypoint holds a local-data lease for the server lifetime, and backup/restore also coordinates through the lease. That supports a single active server process for this path. It does not establish that every other repository constructor or MCP process shares an exclusive writer protocol; `ProjectRepository.persist()` itself has no cross-process generation compare-and-swap. This remains a dependency on `FW-STORAGE-WRITER-CONSISTENCY-01`. Before SRA enablement, trace all production callsites and process topologies for `createProject`, `ingestBuffer`, `saveIssuePlan`, `saveIssueComposition`, startup/import/restore and any administrative mutation; unit-test helpers are not production writer paths.

### Revision and access-path finding

At this target, `getWorkspaceSnapshot()`, `getProjectOverview()`, `getProjectMetadataSummary()`, `getProjectArchetypes()`, `listIssueCompositions()` and composition lookup helpers iterate global maps and filter by project or request identity. `getWorkspaceSnapshot()` then allocates project result arrays and a file-ID set, resolves report entries, derives archetypes, and returns full matching nested records. Therefore current reads are `O(total repository records)` for the scanned maps, even when one project or one page is requested. No positive bounded-project access-path proof exists.

The minimum experiment for a successor index is an isolated synthetic repository with counters on every visited file/article/plan/composition key. Vary unrelated-project cardinality while holding selected-project and requested-page cardinality fixed. A successful indexed path must keep visited records proportional to the selected resource/page, include report and article joins, and retain deterministic source ordering. Separately measure index update work for create, ingest, plan/composition save, rollback and restore. Do not infer access boundedness from response-byte limits or wall-clock timings alone.

### Readiness disposition and next slice

Implementation readiness is active, but production endpoint work is **not ready**. The main blockers are the unclosed writable multi-instance protocol, missing coherent revision generation (including restore incarnation), absence of strict response schemas/field mappings, and no bounded query index. A local single-writer prototype could test the contract, but it cannot establish production validity until its topology claim matches supported deployment.

After the writer protocol and revision owner are resolved, the first candidate vertical slice is a read-only **issue-plan summary and single-plan detail** traversal. It is narrower than article text or IDML reports, reuses existing plan identity and optimistic `version`, and can test page ordering, cursors, target binding and legacy coexistence. This is a candidate for isolated qualification only; plan `version` must not substitute for the project generation because related source and report data can change. Before implementation, demonstrate that plan counts/IDs are maintained by project without scanning unrelated plans and that restore creates a fresh generation.

No new route, consumer migration, storage/index write, production bound or operational activation is authorized by this record. The next readiness receipt must pin exact source/target SHAs, include machine-validated schema fixtures and reconstruction tests, a callsite-complete writer inventory, a topology-backed generation decision, and instrumented access-path evidence. Re-open this record when any of those implementation dependencies changes.
