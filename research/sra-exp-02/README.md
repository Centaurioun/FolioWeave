# SRA-EXP-02 — Synthetic durable writer consistency

**Status:** synthetic protocol experiment; no production storage or endpoint change.
**Source baseline:** main `c29881850ac59e414b9da8e1866c99095c0f6805`; the experiment branch is based on `1d4119915a0b82e037f04ec88ab4d2372f95bf38`, which adds only the subsequent #239 governance documentation merge.
**Runtime:** Node.js `v26.12.1` on macOS.
**Reproduction:** `node --test research/sra-exp-02/writer-model.test.mjs` — **14 passed, 0 failed**.

## Question

Can two independently constructed writers publish one coherent resource and revision state without silently overwriting a committed update, and can publication failures, restart, restore and derived-index damage be observed safely?

## Repository evidence at the baseline

`ProjectRepository` has no workspace generation or incarnation field. `persist()` serializes maps to one `workspace-v1.json`, writes and fsyncs a temporary file, renames it over the manifest, then fsyncs the data-root directory. The post-rename directory-sync failure path sets `persistenceUncertain` and restores the last in-memory committed snapshot. This is a process-local commit path; it does not perform a persisted generation compare-and-swap or acquire a writer lock.

`ingestBuffer()` writes and syncs the source blob before it adds file metadata and calls `persist()`. The manifest reader rejects a file larger than 64 MiB, while `persist()` has no matching serialized-byte admission check before publication. `getFileBuffer()` returns its mutable internal `Buffer`. Current `src/server/mcp/stdio.ts` constructs its repository in read-only mode; that reduces one known writer path but does not establish an exclusive topology for every possible `ProjectRepository` writer.

These are source observations. This experiment does not claim that an actual user workspace has exceeded the manifest limit, that a second production writer currently exists, or that the repository's current write path silently loses a user's update.

## Synthetic protocol under test

The model stores `resources`, a derived ordered index, and revision identity in one JSON document. A revision includes:

- `generation`, incremented for each resource mutation;
- `incarnationId`, replaced by restore;
- SHA-256 over deterministically ordered resources;
- an operation ID used to reconcile uncertain publication, recorded in a durable receipt history so a later writer cannot hide an earlier uncertain commit.

Writers take an exclusive `O_EXCL` lock file, reread persisted state under the lock, and compare both expected generation and incarnation. Initialization also takes the lock. Publication writes and fsyncs a sibling temporary file, atomically renames it, then fsyncs the directory. The same configurable manifest-byte limit is enforced before publication and on reopen. The index is treated as derived from resources and can be rebuilt without advancing resource revision. Previously committed operation IDs cannot be reused.

## Observations

The deterministic tests establish these model behaviors:

1. Two separately constructed writer objects that read the same generation cannot both commit stale snapshots. The second receives an explicit revision conflict; after rereading and retrying, both updates are present.
2. Two actual Node child processes released from the same starting generation result in one commit and one explicit writer-busy or revision-conflict outcome. The loser can retry from the new generation without losing the winner's update.
3. An existing writer lock excludes a second writer and leaves the previously published state intact.
4. An injected failure after temporary-file sync but before rename leaves the old state readable, removes the temporary file and reconciles as not published.
5. An injected failure after rename but before directory sync is returned as uncertain. Reconciliation rereads the operation ID and state, fsyncs the directory and only then reports the visible publication as committed.
6. A new store instance reopens resource bytes with matching generation and digest.
7. Restore to earlier resource bytes increments generation and creates a new incarnation, so a pre-restore cursor remains invalid despite the content digest returning to its former value.
8. A damaged derived index is detected and rebuilt from the resource map without changing resource revision.
9. A resource/digest mismatch fails closed on reopen.
10. The manifest-byte guard accepts the exact byte limit and rejects a larger mutation before creating a temporary publication; the prior state remains readable at the boundary.
11. If uncertain operation A is followed by committed operation B before A is reconciled, A is reported as committed then superseded rather than not published.
12. Concurrent first initialization has one explicit winner, and a previously committed operation ID cannot be reused.
13. Invalid operation IDs are rejected before commit, restore, or reconciliation and do not alter the published state.
14. An uncertain derived-index repair also has a durable receipt and reconciles to its visible outcome.

## Architecture reading

The experiment supports a **generation-fenced atomic bundle with exclusive writer serialization** as a credible candidate protocol. It demonstrates the needed logical outcomes in a small model. It does not select that protocol for production.

The existing single-process whole-manifest rename remains simpler when one writer is guaranteed and the current local lease truly covers every writable entry point. A transactional database could provide multi-writer compare-and-swap and atomic revision/resource updates, but this experiment did not measure or qualify a database migration. The current evidence cannot decide between those operational choices.

Before production design selection, establish the supported writer topology, inventory every writable constructor and restore path, decide stale-lock recovery, qualify actual filesystem durability semantics, and evaluate the shared manifest-admission / orphan-blob cleanup path against the current repository. In particular, the model's small injectable byte limit is not an end-to-end reproduction of the current 64 MiB `ProjectRepository` mismatch.

## Limitations

- The two-process test covers independent OS processes on the local test filesystem, but does not kill a process while it holds the lock or exercise power loss. A stale lock fails closed; no automatic stale-lock reclamation is implemented.
- No NFS, SMB, cloud-synced folder, Windows filesystem or other deployment filesystem was tested.
- The synthetic resource values are strings. This does not validate DOCX/IDML parsing, actual source blobs, buffer ownership, project schemas, or user-data restore behavior.
- The JSON model is not a production Zod contract and has no migration or compatibility policy. Its operation receipt history is unbounded; production needs a bounded retention and idempotency policy that preserves safe uncertainty reconciliation.
- No latency, memory, throughput or contention benchmark was run.
- The manifest boundary test uses a deliberately small injectable test limit in the model, not the repository's actual 64 MiB limit.

Do not treat this evidence as production storage readiness, a real restore qualification, or authorization to change the live storage architecture.

## Evidence preservation note — FW-STITCH-R45

The archived source observation was made against main `c29881850ac59e414b9da8e1866c99095c0f6805`; the original experiment branch was based on `1d4119915a0b82e037f04ec88ab4d2372f95bf38`. This preserved research-only snapshot is rebased as new files onto current main `84a7a97ae5b6a61de5a53496fd80bd6f83e9bc33` (tree `77c300462fcc2b649b96fa14a05be93fa08ce637`). No production file was changed. Independent counterexamples, fixes, and review scope are recorded in `INDEPENDENT-CRITIQUE.md`.
