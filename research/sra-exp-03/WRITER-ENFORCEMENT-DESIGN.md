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

Keep `LocalDataLease` a generic filesystem-coordination primitive. Put project-writer authority in a small internal `writer-authority` module, not in `local-backup.ts`. The internal module keeps a private `WeakMap` registry with:

- canonical application data root and the lock file's device/inode identity;
- lifecycle state `active | released | invalidated`;
- at most one bound repository identity and its exact expected project-store root.

Only the supported server construction path may turn a generic lease into a project-writer lease. The internal module records that explicit purpose, then binds one uninitialized repository object to that lease and exact project-store root. A backup or restore lease has no project-writer purpose and cannot be converted just because it names the same root. The binding is one-shot and records repository identity; copying fields or constructing a lookalike object does not create authority. A second binding attempt fails deterministically.

The capability exposes no serializable token and no caller-selected root. It is held in the internal registry for that exact repository, cannot be rebound, and cannot authorize a different repository. The filesystem root is compared using the same canonical root derivation as lease acquisition; do not use a broad string-prefix containment test. Do not expose a general capability-minting method from `ProjectRepository`, `LocalDataLease`, the application API, or a package facade.

### Lifecycle

- Acquisition registers `active` only after the lock file is written and synced.
- `release()` and `releaseSync()` transition state to `released` before closing/unlinking the lock. Repeated release remains idempotent.
- A failed lease-integrity check transitions to `invalidated`. The binding never becomes active again; a new lease and a new repository instance are required.
- The capability check also verifies the current lock path still identifies the acquired regular file (device/inode). This is a cooperative integrity check, not an OS security boundary against a hostile same-user filesystem actor.
- Repository initialization and mutation reject both `released` and `invalidated` with stable error codes. A repository that has lost its binding cannot be revived by reacquiring a lease; it must be recreated and reinitialized.

### Check placement and persistent side effects

The repository's internal writer-authority lookup checks read-only mode and then exact repository binding/lifecycle. A writable `ensureInitialized()` fails closed before creating a root or project directory, changing permissions, seeding data, repairing a workspace, cleaning files, creating a temporary manifest, or performing any other persistent side effect. Recheck after each asynchronous boundary before the next mutation. Existing reads from a read-only repository remain unaffected.

For every mutating method, check before in-memory mutation where practical and immediately before each persistent side-effect boundary, including source-blob/temp-file creation, rename, unlink/cleanup, permission change, and manifest publication. Recheck immediately before `renameSync()` and keep the final check, rename and directory `fsync` in one synchronous critical section. There is no `await` in that section. Node's synchronous critical section prevents ordinary same-event-loop interleaving; it does not establish atomicity against external filesystem actors or every possible process-level interruption. Do not make that stronger claim.

If persistence has already renamed the manifest but directory sync fails, preserve the current fail-closed `persistenceUncertain` behavior: restore the last committed in-memory snapshot, reject further writes, report retryability as false, and require restart/reopen under a valid lease. Do not claim that the rename was rolled back. A crash or other ambiguous outcome remains uncertain until the existing recovery/reopen procedure establishes durable state.

The existing lock is cooperative and the supported repository model remains one process and one repository instance. This design does not claim cross-process exclusion for uncooperative writers, network-filesystem correctness, or same-user hostile filesystem resistance.

## Construction and compatibility contract

| Entry point | Required behavior after implementation |
| --- | --- |
| `startServer()` | Acquire the app-root lease, create one repository for `<dataRoot>/projects-v1`, bind that exact instance, then pass it explicitly to `createAppServer()`. Release/invalidate the binding during shutdown and startup-failure cleanup. Remove implicit use of the global writable singleton from this path. |
| `createAppServer()` without writer authority | Explicitly refuse unleased writable construction with a stable error. Keep explicit read-only construction supported through the API read-route allowlist below; prove every registered mutation route rejects before persistent side effects. Do not silently downgrade a requested writable server to read-only. |
| `createAppServer()` with an injected repository | Preserve read-only injection. A writable repository must already carry a valid binding for itself and the same data root; a lease for some other object is insufficient. |
| Direct `new ProjectRepository(root)` | Preserve read access to compatible existing manifests. Writable initialization/publication requires the bound construction path; no implicit lease acquisition in the constructor. |
| STDIO MCP | Keep explicitly read-only behavior; do not acquire or receive a writer capability. |
| Backup and restore | Keep their own existing lease and staged-publish flows. They must not borrow the project's one-repository capability or bind the project repository to a backup/restore operation. |
| Existing workspace manifest | Read without migration. No capability, lease metadata, or authority state is serialized into the manifest. |

This is an intentional runtime API tightening for writable construction. Callers that currently create writable repositories directly must be enumerated and updated in the implementation task; no compatibility fallback may silently restore unleased writes.

### Explicit read-only route inventory

The route inventory below was checked against `createAppServer()` at source target `a747b145b921d04784350eede4d6e37b3fdcd0f5`; #246 changed governance documentation only, so the relevant server and repository source is unchanged from `dad6d80e608f33cfea4598352938695884ff93d2`. These are the supported API reads for an explicitly read-only construction; static frontend `GET` fallback is also read-only. The implementation must preserve this allowlist and reject unlisted API routes unless they are separately proven read-only.

- `GET /api/health`, `/api/projects`, `/api/projects/:projectId`, `/api/files/:fileId/inspection`, `/api/files/:fileId/articles`
- `GET /api/files/:fileId/download`, `/api/artifacts/:artifactId/download`, `/api/compositions/:id`
- `GET /api/issue-plans/:id`, `/api/issue-plans/:id/export`, `/api/render-jobs`, `/api/local-identity/status`
- `GET /api/native-discovery/operator-status`, `/api/native-discovery/sessions`, `/api/native-discovery/sessions/:sessionId`, `/api/native-channel/sessions/:jobId`, `/api/ai/disclosure`

No `POST`, `PATCH`, `PUT` or `DELETE` route is implicitly supported in read-only mode. The implementation task must derive a complete method/path inventory from the mounted routes and exercise every route against a read-only server. For each rejected mutation, assert the refusal occurs before any project manifest, source blob, temp file, artifact, approval/claim receipt, job/session state, lock file, or permission change. Include routes that might otherwise appear analytical or read-like (for example story-flow analysis and validation) in the explicit disposition; do not infer nonmutation from the HTTP verb or route name.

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
5. Deterministic fault hooks exercise invalidation after asynchronous initialization boundaries and before every persistent-side-effect class: project/root creation and permission change, seed/repair writes, source-blob/temp-file creation, unlink/cleanup, rename and manifest publication. Assert each operation refuses before the side effect after invalidation; the final synchronous check prevents rename after invalidation.
6. A post-rename directory-sync fault leaves `persistenceUncertain`, reports uncertain outcome as non-retryable, blocks later writes, and never reports a rollback that did not happen.
7. `startServer()` passes the bound repository; `createAppServer()` without authority cannot write; injected read-only repositories still serve supported reads; STDIO MCP remains read-only.
8. Backup and restore retain their own lease scope and existing staging/verification behavior. No path permits a backup/restore lease to bind a project repository.
9. Existing manifest fixtures load byte-for-byte without migration. The test confirms authority state is absent from persisted JSON.
10. Exercise the complete registered route inventory with an explicitly read-only server: every allowlisted read remains available, and every mutation route rejects before project or auxiliary persistent state changes. Snapshot relevant files, directories and permissions before and after each rejected request.

## R54-resolved design choices

- Independent review confirmed that writable construction refusal, private authority ownership and lease-purpose separation are explicit. It found that read-only route enumeration and per-boundary side-effect tests were still only requirements. This revision adds an explicit read-route inventory and exhaustive mutation-route rejection gate; route registration and filesystem snapshots must be verified again during implementation.

- Unleased writable `createAppServer()` construction explicitly refuses; explicitly read-only construction remains supported.
- A small internal writer-authority module owns the private registry. `local-backup.ts` keeps generic leases and does not own repository binding. Backup/restore lease purpose cannot mint project-writer authority.
- Tests acquire a genuine cooperative lease on a fresh temporary root and bind one repository through the production authority mechanism. Teardown releases it reliably. No environment-variable bypass, unrestricted test token, or production authority-disable flag is permitted.
- The internal module must have one-way dependencies and no ordinary public API that lets callers mint arbitrary writer capabilities.

## Excluded scope

- No production implementation, data migration, receipt-retention redesign, network-filesystem claim, multi-instance support, hostile same-user filesystem defense, or destructive restore scenario.
- External actors that bypass the cooperative writer protocol and crash/process interruption are not made impossible by the in-process check; handling of ambiguous post-publication state must remain explicit.

## Verification status

Design-only analysis was based on source target `dad6d80e608f33cfea4598352938695884ff93d2` and the accepted EXP-02 synthetic reproduction. The current documentation integration target is `a747b145b921d04784350eede4d6e37b3fdcd0f5`, whose #246 changes do not alter product source; the route inventory was rechecked against that target. R54 choices and the persistent-side-effect gate are design amendments; no product source or tests were changed or run for this design artifact. Implementation acceptance tests above are requirements, not completed evidence.
