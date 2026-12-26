# EXP-02 writer architecture decision package

**Campaign:** `FW-STITCH-PR-PORTFOLIO-01`
**Authority:** FW-STITCH-R51 / EXCHANGE-0086
**Prepared:** 2026-12-26
**Qualification target:** `d33890f53825a2e92938c5b576e31cd5042d415a`
**Target tree:** `63b3b00bf109db5414779f023ad5b62e3edd9bb2`

## Decision in brief

This package completes the current research comparison; it does **not** authorize a production architecture change or data migration.

For the documented single-user local workstation deployment on a supported local POSIX filesystem, retaining the current file layout and whole-process data-root lease is the lowest-migration-risk direction. That direction is conditional. The lease is acquired by the normal `startServer()` entrypoint, but writer authority is not enforced by `ProjectRepository` or by exported `createAppServer()`. The two-instance synthetic reproduction below confirms last-writer-wins loss when independent writable repository instances bypass the outer lease. Until the supported production entrypoint contract is explicit and every supported mutating path either holds the lease or refuses to write, the product must not claim a general single-writer guarantee.

If supported deployment must allow independent application instances to write one workspace, the generation-fenced filesystem model is the next candidate to qualify on real repository state. It has stronger synthetic protocol evidence than the database alternative, but no production implementation or filesystem qualification. Transactional metadata storage is not recommended without a demonstrated multi-instance requirement and a separate blob, backup, and restore design.

This is a **conditional research recommendation**, not selection of an architecture ready for implementation. The exact remaining evidence is listed below.

## Scope and evidence classes

The comparison uses the R45 criteria and weights: correctness and recovery semantics (30%), writer authority and isolation (20%), compatibility and migration risk (20%), resource and operational costs (15%), and maintainability and evidence quality (15%). Each criterion is assessed separately, and the R45 ordinal weighted totals are reproduced below with their unresolved properties visible. The totals remain triage, not a substitute for deciding the writer-topology and deployment-filesystem unknowns.

Evidence used:

- Source inspection on current main `d33890f53825a2e92938c5b576e31cd5042d415a`.
- The integrated EXP-02 model and its 14 deterministic tests, including two independent Node processes on the local test filesystem.
- A separate synthetic same-process reproduction using two actual `ProjectRepository` instances against one temporary root. The state was reopened after both writes. Project A was absent and project B remained. The same behavior was previously observed at main `62c131c…` and the target-based #155 tree. This is evidence about bypassing the outer lease, not an observed loss through the supported `startServer()` path.
- Existing local backup and restore wrappers, which acquire the local data-root lease.
- Existing CI and package tests where cited in the qualification register. No production document, private workspace, or user data was used.

The R45 qualification register preserves criterion-level ordinal scores and the weighted totals (73/100, 48/100, 41/100). This package retains those scores as triage and makes the evidence and unknowns visible beside each criterion. They are not independently validated production-readiness or performance ratings, and the totals must not conceal unresolved correctness properties.

## Supported writer-entrypoint matrix

| Entry point | Persistent mutation capability | Authority observed in source | Status and limit |
| --- | --- | --- | --- |
| `server.ts` `startServer()` | Yes: starts the HTTP application and its workspace, job, artifact, approval, and discovery stores. | Acquires `acquireLocalDataLease(dataRoot, { createRoot: true })` before `createAppServer()` and holds it until listener shutdown. | This is the built-in application startup path. The lease is process-wide and local-POSIX-only; network filesystems and writers that ignore it are outside the documented contract. |
| Exported `createAppServer(options)` | Yes: initializes persistent stores and exposes mutation routes. It can also receive a caller-supplied `projectRepository`. | Does not acquire a data-root lease itself. | Used by tests and callable by importing code. Repository evidence does not classify it as a supported multi-process production entrypoint. Treat its support status as unresolved; do not let an embedding use imply coordinated writes. |
| `new ProjectRepository(root, ..., limits)` | Yes by default: `accessMode` defaults to `read-write`; methods persist to the workspace manifest. | No lease is acquired by the constructor or repository mutation methods. `accessMode: 'read-only'` refuses writes. | Exported and widely used by tests. Independent writable instances are the observed stale-writer counterexample. This constructor is not an exclusive-writer boundary. |
| STDIO MCP repository | Read-only workspace inspection. | Constructs `ProjectRepository(..., { accessMode: 'read-only' })`. | Writes are refused by repository access mode; this path is not a competing workspace writer. |
| `createLocalBackup()` / `createApplicationBackup()` | Reads authoritative state and writes a separate backup destination. | Acquires the data-root lease while copying and verifying. | Coordinated with the normal application lease; backup source must remain outside the data root for application backup. |
| `restoreLocalBackup()` / `restoreApplicationBackup()` | Publishes a restored tree. | Acquires the destination data-root lease and stages/validates before publication. | The existing operation is a new-location restore. It is not evidence for recovery from arbitrary external writers or network filesystems. |
| Native job, artifact, approval, claim, and discovery stores | Yes through the application; several stores also have local queues, journal checks, or per-store lock files. | Constructed by `createAppServer()` under the normal `startServer()` outer lease. Their store-level protections are not a replacement for the application-wide lease. | Independently constructed instances are used in tests. The supported production entrypoint inventory does not establish safe multi-process access to these stores. |

Source anchors: `server.ts:328-395` (`createAppServer`) and `server.ts:2631-2696` (`startServer`); `src/server/repository.ts:157-211` (constructor), `:1024-1080` (`saveIssueComposition`), and `:1114-1145` (`persist`); `src/server/mcp/stdio.ts:292`; `src/server/local-backup.ts:220-279` (lease), `:401-406`, `:482-494`, `:513-588`, and `:591-641` (backup/restore wrappers); `src/server/native-job-store.ts:66-82, 337-376, 435-450`; `src/server/approval-claim-journal.ts:291-330, 1135-1178`.

## Current persistence and failure semantics

`ProjectRepository.persist()` builds the complete workspace manifest in memory, checks its serialized UTF-8 byte length against a 64 MiB limit, writes and fsyncs a sibling temporary file, renames it over `workspace-v1.json`, then fsyncs the data-root directory. A post-rename error marks persistence uncertain and restores the last in-memory committed snapshot. This is a sound single-writer publication shape; it is not compare-and-swap and does not serialize independently constructed repository objects. Source blobs are written before workspace metadata is published, so orphan-blob accounting and cleanup remain separate concerns.

`saveIssueComposition()` stores records in the workspace manifest. No application-level retention policy for those records was found. The hard manifest cap therefore causes later writes to fail closed when the aggregate serialized state crosses the limit; it does not provide a retention policy.

The native-job and approval-claim stores maintain append-oriented journals and periodic/checkpoint state. Snapshot creation is not, by itself, proof that old journal history is compacted. Retention, idempotency, unresolved-outcome reconciliation, and backup compatibility must be designed together. The EXP-02 synthetic model also has unbounded operation receipts and explicitly leaves retention unresolved.

## Comparative assessment against the weighted criteria

The scores below preserve the R45 1–5 ordinal assessments. For each cell, the text states what evidence supports the score and what remains unknown. The index is calculated as `weighted mean = Σ(score × weight)/100`, then `triage index = weighted mean/5 × 100`; for example, `(3×30 + 2×20 + 5×20 + 5×15 + 4×15)/100 = 3.65`, or 73 on the 0–100 ordinal triage index. These ordinal weights and totals are useful only for structured comparison; they are not calibrated measurements, probabilities, performance results, or readiness ratings.

| Criterion (weight) | Current lease + manifest | Generation-fenced filesystem | Transactional metadata store |
| --- | --- | --- | --- |
| Correctness and recovery (30%) | **3/5.** Whole-manifest temp write, file fsync, rename, directory fsync, and explicit uncertain post-rename state exist. Backup/restore wrappers serialize on the local lease. Independent writable repository instances can overwrite a stale snapshot; restore incarnation is not part of the workspace revision. | **2/5.** The model's 14 tests cover stale conflict, two local processes, uncertain rename, restore incarnation, and index rebuild. No production repository/blob publication, crash/power-loss, or supported-filesystem behavior is qualified. | **2/5.** Transactions could improve metadata consistency, but no schema, isolation experiment, blob protocol, or recovery implementation exists. |
| Writer authority and isolation (20%) | **2/5.** `startServer()` holds the outer lease, but `createAppServer()` and default writable `ProjectRepository` construction do not acquire or require it. | **3/5.** Lock plus generation/incarnation compare is enforced in the model. Supported production routes do not use it; cross-process production behavior is unqualified. | **4/5.** A database could serialize metadata writers, but this score does not cover filesystem blobs, restore, or application authority, and no implementation exists. |
| Compatibility and migration risk (20%) | **5/5.** Retains current manifest and backup formats. The unresolved work is enforcing the write boundary at entrypoints, not migrating persisted data. | **3/5.** Requires generation/incarnation state, stale-lock/receipt rules, schema and restore compatibility, and actual repository integration. | **1/5.** Requires a schema and data migration, service/storage operations, and a coordinated durable-blob design. |
| Resource and operational costs (15%) | **5/5.** Lowest added operational surface for the documented one-server local POSIX case. A second process is excluded; contention, startup recovery, and throughput have not been benchmarked. | **2/5.** Adds per-operation locking, reread, hashes/index work and receipt bookkeeping. No resource or throughput measurements exist. | **1/5.** Adds a database lifecycle and cross-store backup/restore operations; no cost model or prototype exists. |
| Maintainability and evidence quality (15%) | **4/5.** Existing production path and persistence tests are substantial, but the exclusive-writer boundary is external to the writable class/factory. | **2/5.** The model has an independent critique and deterministic coverage, but is separate from production code and leaves retention and deployment limits open. | **2/5.** The option is plausible but has no design, prototype, migration exercise, or independent technical evidence. |

| Architecture | R45 weighted ordinal result | Interpretation |
| --- | ---: | --- |
| Current lease + manifest | **3.65/5 → 73/100** | Best compatibility/cost profile; authority gap prevents a general single-writer claim. |
| Generation-fenced filesystem | **2.40/5 → 48/100** | Credible model, but production and filesystem qualification are absent. |
| Transactional metadata store | **2.05/5 → 41/100** | Highest migration/operations burden and least implementation evidence. |

The scores encode comparative engineering judgment; they do not compensate for the current lease authority gap. A supported-writer inventory and explicit API support contract are prerequisites to treating the current option as an enforceable single-writer design.

## Conditional recommendation and rejected alternatives

1. **Keep the current storage format and local lease for the single-user workstation deployment**, provided that the supported write contract is narrowed to the leased `startServer()` path plus the leased backup/restore wrappers. Programmatic `createAppServer()` and writable repository construction must either be documented as test-only/uncoordinated, or a future implementation must make write authority mandatory and fail closed when it is absent. This package does not choose which API change to make.
2. **Do not treat the current implementation as a general single-writer system yet.** The direct-instance counterexample is real for the public writable class. If product support includes independent writers to the same workspace, the first engineering gate is to establish a mandatory authority boundary and a production-repository stale-writer regression. The proposed boundary must cover the workspace manifest and every associated durable store, not just route handlers.
3. **Retain generation-fenced filesystem publication as the fallback research candidate** if independent same-workspace writers are a product requirement. Before selection, implement only in an isolated prototype and qualify actual workspace/blob publication, lock ownership and stale recovery, generation/incarnation through restore, post-rename uncertainty, manifest limit, and supported filesystems. Reuse EXP-02 as a model, not as proof of production behavior.
4. **Defer a database** unless product requirements establish multi-instance service operation or filesystem coordination cannot meet the supported topology. Any future proposal must include content-addressed or staged blobs, transactional metadata references, restore/backup interoperability, migration rollback, and receipt retention.

## Receipt and retention decision requirement

Do not delete receipts or journal events merely to stay below a manifest limit. A bounded policy must preserve (a) unresolved or uncertain operation outcomes, (b) idempotency guarantees for the supported retry window, (c) audit provenance required by existing contracts, and (d) a recoverable checkpoint before old history is compacted. The retention horizon, archived form, compaction proof, backup inclusion, restore behavior, and user-visible status must be specified before implementation. `workspace-v1.json` currently fails closed at 64 MiB; EXP-02 keeps an unbounded receipt list; the native-job and approval-claim journals need explicit current-size and compaction review. No receipt deletion or compaction is authorized here.

## Evidence required to resolve the condition

- A written deployment contract: whether `createAppServer()` and standalone writable `ProjectRepository` construction are supported production APIs, and whether more than one process may open the same data root.
- A complete writer-path test matrix that proves each supported mutating route either holds one shared lease/capability or refuses writes, including every durable store and backup/restore entrypoint.
- A durable current-repository stale-writer regression against two independent repository instances, plus separate cross-process tests for each architecture actually proposed.
- Fault-injection across blob write, manifest temp write, fsync, rename, directory fsync, journal append/snapshot, uncertain reply, process restart, and restore incarnation. Use synthetic temporary roots only.
- A supported local filesystem matrix and stale-lock policy. NFS, SMB, cloud-synced roots, and external writers must remain unsupported unless independently qualified.
- Receipt inventory and size measurements from synthetic workloads, then a retention policy that preserves uncertainty, idempotency, audit, and backup/restore semantics. No user-data inspection is authorized or needed.
- Independent architecture review of the updated package and a separate final gate before any production source change or migration proposal.

## Explicit boundaries

This package changes no production storage code, authority contract, backup behavior, native execution, or user data. It does not claim database suitability, network-filesystem safety, crash/power-loss qualification, bounded receipts, production throughput, or a selected implementation. The next allowed work is research and isolated synthetic qualification only.

## Durable current-repository counterexample

`repository-stale-writer-repro.ts` reproduces the observed direct-instance loss with a fresh temporary workspace and synthetic project names. Run it with `bun x tsx research/sra-exp-02/repository-stale-writer-repro.ts`. On the qualification target recorded above it printed `STALE_WRITER_LAST_PUBLICATION_WINS`, with `firstProjectPresent: false` and `secondProjectPresent: true`. The script deliberately characterizes the current bypass behavior; it is not a production regression contract and is not part of the application test suite. If a later supported writer-boundary change makes it fail, reassess and replace this research observation rather than preserving a failure expectation.
