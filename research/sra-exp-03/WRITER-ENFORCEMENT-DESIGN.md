# FW-STORAGE-WRITER-ENFORCEMENT-DESIGN-01

Status: design proposal; no production implementation or manifest migration is included.

## Decision requested

Adopt an in-process, single-repository binding for the existing cooperative local data lease. A lease may authorize exactly one writable `ProjectRepository` instance at one project-store root. The repository must check that binding before initialization side effects and again at each durable publication boundary. Unbound repositories fail closed for writes. Read-only repositories, backup/restore's separately scoped leases, and current on-disk workspace data remain supported.

This design addresses the reproduced cases from `research/sra-exp-02/WRITER-ENFORCEMENT-FEASIBILITY.md`: two writable repositories under one lease can overwrite one another, and an unbound repository can continue publishing after the outer lease has been released.

## Verified current structure

- `acquireLocalDataLease()` in `src/server/local-backup.ts` obtains a cooperative `O_EXCL` lock and returns `release()` / `releaseSync()`. The returned object currently has no repository binding or active-state query.
- `startServer()` in `server.ts` acquires a lease for the application data root, then calls `createAppServer()` without passing it. `createAppServer()` selects `options.projectRepository ?? projectRepository` and initializes the repository before routes are registered.
- `projectRepository` is an exported writable singleton. `ProjectRepository` accepts a direct writable constructor with no lease. Its `assertWritable()` checks only read-only mode; `persist()` provides atomic temp-file/rename/directory-fsync behavior and enters `persistenceUncertain` when a post-rename failure occurs.
- Read-only MCP repository construction explicitly uses `{ accessMode: 'read-only' }`. Backup and restore acquire their own leases around their separate file-transfer operations.
- The workspace manifest schema does not need a new persisted field to enforce this runtime binding.

Relevant source anchors at target `dad6d80e608f33cfea4598352938695884ff93d2`: `src/server/local-backup.ts:97-100,220-279,403,491-522,640`; `server.ts:201-203,328-340,2631-2650`; `src/server/repository.ts:141-220,231-240,326-360,513-516,1432-1479`.

## Proposed authority model

### Lease and binding state

Keep the filesystem lease's current public purpose and diagnostics. Internally, register each returned lease object in a module-private `WeakMap` with:

- canonical application data root and the lock file's device/inode identity;
- lifecycle state `active | released | invalidated`;
- at most one bound repository identity and its exact expected project-store root.

Add a one-shot `bindProjectRepository(repository, projectStoreRoot)` operation to the lease. It verifies the lease is active, the repository is not initialized, the root is the expected `projects-v1` store under the leased app root, and the lease has not already bound another repository. It records the repository by object identity and returns a capability object whose authority is recognized only through a private `WeakMap`; copying fields or constructing a lookalike object does not create authority. A second bind attempt fails deterministically.

The capability exposes no serializable token and no caller-selected root. It is consumed by that exact repository, cannot be rebound, and cannot authorize a different repository. The filesystem root is compared using the same canonical root derivation as lease acquisition; do not use a broad string-prefix containment test.

### Lifecycle

- Acquisition registers `active` only after the lock file is written and synced.
- `release()` and `releaseSync()` transition state to `released` before closing/unlinking the lock. Repeated release remains idempotent.
- A failed lease-integrity check transitions to `invalidated`. The binding never becomes active again; a new lease and a new repository instance are required.
- The capability check also verifies the current lock path still identifies the acquired regular file (device/inode). This is a cooperative integrity check, not an OS security boundary against a hostile same-user filesystem actor.
- Repository initialization and mutation reject both `released` and `invalidated` with stable error codes. A repository that has lost its binding cannot be revived by reacquiring a lease; it must be recreated and reinitialized.

### Check placement and publication race

The repository stores the capability in a private field. `assertWritable()` checks read-only mode and then exact repository binding/lifecycle. Call it before any directory creation, permission repair, cleanup, sample seeding, or manifest load path that may write. Recheck after awaited initialization work before the first mutation. Existing reads from an initialized read-only repository remain unaffected.

For each write, check before mutating in-memory state where practical and always at the synchronous durable commit boundary. In `persist()`, make the final active-binding check immediately before `renameSync()`, with no `await` between check, rename, and directory `fsync`. Node's synchronous critical section prevents another event-loop task from releasing the lease between the check and rename. If persistence has already renamed the manifest but directory sync fails, preserve the current fail-closed `persistenceUncertain` behavior: restore the last committed in-memory snapshot, reject further writes, report retryability as false, and require restart/reopen under a valid lease. Do not claim that the rename was rolled back.

The existing lock is cooperative and the supported repository model remains one process and one repository instance. This design does not claim cross-process exclusion for uncooperative writers, network-filesystem correctness, or same-user hostile filesystem resistance.

## Construction and compatibility contract

| Entry point | Required behavior after implementation |
| --- | --- |
| `startServer()` | Acquire the app-root lease, create one repository for `<dataRoot>/projects-v1`, bind that exact instance, then pass it explicitly to `createAppServer()`. Release/invalidate the binding during shutdown and startup-failure cleanup. Remove implicit use of the global writable singleton from this path. |
| `createAppServer()` without a repository or lease | Do not silently gain write authority. Use the existing exported singleton only as read-only, or return a clear construction error if the caller requests writable operation. This choice must be fixed in the API contract before implementation. |
| `createAppServer()` with an injected repository | Preserve read-only injection. A writable repository must already carry a valid binding for itself and the same data root; a lease for some other object is insufficient. |
| Direct `new ProjectRepository(root)` | Preserve read access to compatible existing manifests. Writable initialization/publication requires the bound construction path; no implicit lease acquisition in the constructor. |
| STDIO MCP | Keep explicitly read-only behavior; do not acquire or receive a writer capability. |
| Backup and restore | Keep their own existing lease and staged-publish flows. They must not borrow the project's one-repository capability or bind the project repository to a backup/restore operation. |
| Existing workspace manifest | Read without migration. No capability, lease metadata, or authority state is serialized into the manifest. |

This is an intentional runtime API tightening for writable construction. Callers that currently create writable repositories directly must be enumerated and updated in the implementation task; no compatibility fallback may silently restore unleased writes.

## Alternatives considered

1. **Opaque token passed to `ProjectRepository`: rejected alone.** A reusable token does not establish one-repository ownership; a forgeable object can authorize a repository; a token checked only at startup survives release; a check separated from publication leaves a lifecycle race.
2. **Check the lock file only at process startup: rejected.** It does not bind the lease to a repository and does not stop post-release writes.
3. **Acquire another lease inside every repository constructor: rejected.** It hides lifecycle ownership, can deadlock/reject the intended server path, and makes read-only construction and backup/restore harder to distinguish.
4. **Cross-process lock on every repository write: deferred.** That would change the supported concurrency and recovery model and requires a separate protocol, stale-lock policy, atomicity analysis, and platform qualification. It is outside the reproduced single-process binding defect.

## Implementation acceptance tests

All tests use isolated temporary roots and synthetic workspaces. No test restores over user data.

1. One active lease binds one uninitialized repository for the matching `projects-v1` path; the same lease cannot bind a second repository, and a capability cannot authorize another repository or root.
2. A lookalike/forged capability and an unbound writable constructor both fail closed before directory creation, seed writes, or manifest publication.
3. A bound repository can read an existing manifest with unchanged schema and perform ordinary writes while its lease is active.
4. Releasing before initialization or before a mutation prevents publication. Releasing after a repository is initialized prevents a subsequent mutation. Reacquisition does not revive the old repository/capability.
5. Deterministic fault hooks exercise invalidation between asynchronous initialization steps and immediately before publication. The final synchronous check prevents rename after invalidation.
6. A post-rename directory-sync fault leaves `persistenceUncertain`, reports uncertain outcome as non-retryable, blocks later writes, and never reports a rollback that did not happen.
7. `startServer()` passes the bound repository; `createAppServer()` without authority cannot write; injected read-only repositories still serve supported reads; STDIO MCP remains read-only.
8. Backup and restore retain their own lease scope and existing staging/verification behavior. No path permits a backup/restore lease to bind a project repository.
9. Existing manifest fixtures load byte-for-byte without migration. The test confirms authority state is absent from persisted JSON.

## Excluded scope and open decisions

- No implementation, data migration, receipt-retention redesign, network-filesystem claim, multi-instance support, hostile same-user filesystem defense, or destructive restore scenario.
- Confirm whether the lease binding API belongs in `local-backup.ts` or a small internal authority module. Avoid a circular dependency between `ProjectRepository` and backup utilities.
- Decide whether unleased `createAppServer()` is read-only or rejects construction. Either option must be explicit, tested, and must not result in an unleased writable repository.
- Confirm supported test construction helpers so existing unit tests remain isolated without introducing a production bypass.

## Verification status

Design-only analysis was based on current `main` `dad6d80e608f33cfea4598352938695884ff93d2` and the accepted EXP-02 synthetic reproduction. No product source or tests were changed or run for this design artifact. Implementation acceptance tests above are requirements, not completed evidence.
