# FW-STORAGE-WRITER-ENFORCEMENT-FEASIBILITY-01

**Status:** Research decision; no production implementation or data migration.
**Base:** `dad6d80e608f33cfea4598352938695884ff93d2` (post-#162 integration).
**Purpose:** Resolve whether the lease-backed architecture can enforce one writer without changing the persisted project format or disrupting supported read-only, backup, and restore paths.

## Decision

The lease-backed topology remains feasible and is the preferred implementation path, with one required boundary change: writer authority must be bound to a specific `ProjectRepository` instance and checked by the repository before initialization and every durable publication. The process-level data-root lease by itself does not establish that boundary.

Do not select a database migration or generation-fenced manifest redesign for this scope. The current repository already performs atomic manifest publication and fails closed after an uncertain publication; those semantics can remain unchanged. The feasibility work is about who may publish, not replacing storage format or concurrency semantics.

## Current evidence

- `startServer()` acquires `LocalDataLease` before `createAppServer()` and releases it on listener shutdown. This protects the supported HTTP server lifecycle against a second lease acquisition.
- `createAppServer()` is exported and does not acquire a lease. The repository is an injected option and otherwise comes from a module-level singleton.
- `ProjectRepository` defaults to `read-write`. Its private `assertWritable()` rejects only `read-only`; the constructor and write methods do not bind or inspect a `LocalDataLease`.
- `createProject`, both ingest layers, `saveIssueComposition`, `saveIssuePlan`, and `persist` call `assertWritable()`. `ensureInitialized()` can also initialize a writable repository without an authority check.
- The stdio MCP repository explicitly uses `read-only`. Backup and restore acquire their own data-root lease and operate on isolated backup/restore paths rather than requiring a project repository writer.
- The module-level production repository is constructed before `startServer()` acquires its lease. Startup currently relies on sequencing: it does not prove repository ownership of the lease.
- There are many direct constructor uses in tests and research. Those are not production HTTP writer entrypoints, but a default-read-only constructor would require explicit test fixtures for synthetic writes. `createAppServer()` test harnesses also need a test-only lease-bound factory if the server begins rejecting unbound writable repositories.

## Synthetic reproduction

`lease-boundary-repro.ts` uses a fresh temporary data root and the actual `ProjectRepository` and `acquireLocalDataLease` implementations. It establishes that:

1. A second lease acquisition for the same root is rejected while the first lease is held.
2. Two writable repository instances in the same process still both publish under that one lease; reopening observes the second writer's manifest and loses the first writer's project.
3. A repository instance can still publish after the lease object has been released because the repository never consults it.

Run with:

```sh
./node_modules/.bin/tsx research/sra-exp-02/lease-boundary-repro.ts
```

These are synthetic local filesystem results. They do not show loss through the normal single-instance `startServer()` path, nor do they qualify network filesystems or crash recovery.

## Feasible enforcement shape

1. Make an unbound `ProjectRepository` read-only by default. A writable repository must be constructed or activated through an internal factory that receives a live lease.
2. Bind the lease to one repository object. Reject a second writable repository binding under the same lease, including in the same process.
3. Check the bound lease identity at `ensureInitialized()` and at the repository's durable publication boundary. A released, replaced, or stale lock fails closed. Do not attempt stale-lock recovery from the repository.
4. Have `startServer()` acquire the lease, create/bind its repository, and pass that repository into `createAppServer()`. Reject a writable repository without a valid binding at the server boundary.
5. Keep the stdio MCP repository read-only. Keep backup and restore on their existing independent lease and staging flows. Preserve current atomic manifest and uncertain-publication behavior.
6. Give tests a deliberately named internal test authority for temporary roots. Do not make a public boolean such as `allowMultipleWriters` or a path string act as writer authority.

This changes the authority plumbing, not the manifest schema. The test migration is bounded to shared repository/server fixtures, though the raw constructor is used broadly and needs an exhaustive inventory before implementation. The original `startServer()` write flow, read-only MCP path, and backup/restore should remain compatible under this shape.

## Remaining feasibility limits

- A same-user process that ignores FolioWeave's writer protocol can still mutate files directly; the lease is coordination, not an OS security boundary.
- The lease currently protects an application root, while one `ProjectRepository` persists beneath its `projects-v1` child. The implementation must verify canonical root mapping before binding.
- The proposed capability cannot solve unbounded `issueCompositions` or append-only job/claim journal retention. Those require a separate bounded-retention design and evidence-preservation policy.
- This phase does not change live execution, real restore destinations, native InDesign, approval authority, or protected contracts.

## Disposition

**FEASIBLE_WITH_REPOSITORY_BOUND_LEASE_CAPABILITY**. The current outer lease is not sufficient. Implement the capability boundary as a narrow follow-on after focused test-harness and entrypoint inventory; retain current persistence format, atomic publication, and read-only/backup/restore contracts.
