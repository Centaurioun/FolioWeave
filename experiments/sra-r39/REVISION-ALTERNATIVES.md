# SRA-EXP-02 revision and writer model comparison

Scope: synthetic comparison only. The code in `revision.mjs` provides a process-local model and a shared in-memory compare-and-swap model. It does not implement persistent locking, database transactions, or production restore.

## Current repository evidence

`ProjectRepository.persist()` builds a full workspace manifest and writes/fsyncs a temporary file, renames it over `workspace-v1.json`, and fsyncs the data-root directory. A post-rename failure marks persistence uncertain and restores the in-memory committed snapshot. `saveIssuePlan()` validates the plan then mutates a Map and calls that synchronous persistence method. The inspected path has no cross-process generation comparison or writer lock. These operations establish atomic manifest replacement behavior for that path; they do not establish multi-instance lost-update prevention. We did not run competing real repositories or restore user data.

## Alternatives

| Model | Restart | Restore ABA | Concurrent independent writers | Uncertain commit |
| --- | --- | --- | --- | --- |
| Process-local generation | Counter resets unless rebuilt | Not prevented by itself | Instances do not observe each other | Must read authoritative state; local model can only reconcile its own state |
| Persisted project generation | Survives if published with project state | Old snapshot can repeat a generation | Counter alone does not prevent last-writer-wins | Re-read persisted generation and data together |
| Incarnation + generation | Survives when both are persisted | Prevented only if restore durably advances incarnation with restored data | Still needs single-writer enforcement or atomic CAS | Reconcile against the persisted incarnation/generation/data tuple |
| Transaction-bound revision | Survives when the storage transaction includes resource and revision | Can prevent ABA when restore transaction advances incarnation | Shared atomic compare-and-swap rejects stale commits | Read committed state/transaction receipt; do not assume rollback or commit |

These dimensions compose. Incarnation plus generation can be the revision identity inside a transaction-bound publication.

## Topology assessment

- **One process / one repository instance:** current synchronous manifest persist serializes each persistence call in that process. Async work before mutation still requires scrutiny; the prototype does not prove every higher-level mutation is isolated.
- **Multiple processes, one authorized writer:** current code has no explicit cross-process generation publication for project manifests. A read-only peer cannot write, but read-only mode does not itself coordinate a separately running writer.
- **Multiple independent writable instances:** current code does not compare the last persisted generation before replacing the whole manifest; do not claim lost-update protection.
- **Transactional storage:** not currently established. The shared in-memory prototype demonstrates compare-and-swap semantics only, not filesystem atomicity or a database transaction.

## Synthetic transitions exercised

- A stale same-instance revision is rejected.
- A failed-before-mutation outcome keeps the prior revision; reconciliation finds `not-committed`.
- A simulated uncertain-after-mutation outcome leaves the new state visible; reconciliation finds `committed`.
- Two readers of a shared transaction-bound prototype race: the first commits and advances generation, the second is rejected as stale.
- Restore advances the incarnation, so a previously captured token cannot become valid through an old plan version returning.

Remaining work: model an actual durable writer protocol and failure points before any production design selection. No actual restore, process lock, database, or application runtime was exercised.
