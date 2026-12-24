# R59 authority evidence and decision record

Baseline: `08209301ba95c978c1864b69927285d1a81d6aa0`, tree `629ec458e36c2a25a6d4f179899194e4505f2a1f`. Ruling: FW-ORCH-EXCHANGE-0139. R57/R58 experiments remain in their original worktree; the verified preservation archive has SHA-256 `a7686e82e81c023dedb3706d5371c19a42f90d21bd3c120a071ecb69a72bd268`. It contains the tracked patch, untracked implementation and tests, Trail cache, and local evidence. No historical candidate was promoted.

## Source inventory

| Surface | Prior authority or side effect | R59 treatment |
| --- | --- | --- |
| `server.ts` approval, revoke and admit routes | Paired actor, approval store, claim journal and job store have separate transitions | Legacy native approval and admission refuse; new authenticated routes resolve application-owned source and plan identities |
| `src/server/approval-store.ts`, `approval-claim-journal.ts`, `native-job-store.ts` | Separate snapshots/journal, locks and reconciliation | Historical records retained; new authority owns new run, approval, admission, reservation and outcome |
| `src/server/native-admission-verifier.ts` | Legacy consumed approval and claim verification | No legacy authorization for coordinated dispatch; server revalidates immutable source, producer, plan and scope |
| `tools/native-inspector/run-native-publishing-engine.ts` | Previously independent native execution | Direct dispatch refuses; the coordinator client uses authenticated loopback requests |
| `packages/native-bridge/src/native-publishing-engine.ts` and `appleevent-runner.ts` | Host preflight and native commands, injected runner seams | Coordinated intent commits while the host lease is held before the first host event; test runner is isolated to the test harness |
| `packages/native-bridge/src/durable-host-lock.ts` and `recovery-engine.ts` | OS-local lease, durable recovery transitions, reconciliation and separate release | Fixed coordinated lease domain; historical default paths remain distinct. Recovery must bind exact job, lock, run and fresh proof |
| `src/server/repository.ts`, `artifact-store.ts`, overflow composition profile | Independent immutable source and derivative persistence | Re-resolve and hash source bytes and frozen producer binding; materialize new private copies without replacement |
| `src/server/mcp/stdio.ts`, native discovery/channel services, local backup | Transport, discovery and cooperative backup are not production authority | No MCP implementation or live migration; backup and old processes require an explicit cutover plan |

## Alternatives and trust boundary

A shared fence over old stores would require every writer to participate and recover partial writes. A service alone centralizes callers but does not make multiple stores atomic. A transactional ledger alone leaves independent entrypoints unless they are routed through it. A privileged worker could strengthen OS isolation but introduces permissions and deployment obligations. The selected combination is the existing local service plus a SQLite authority for future runs. Transactions serialize transitions and audit entries; native effects remain outside the transaction and can be unknown. The server derives the stable production identity from composition, source article and target story and binds the canonical authority workspace. The database binds its canonical root and file identity; copies and older versions fail closed.

The new authority does not import historical grants. Old binaries and already running processes are not fenced by new code. Deployment requires separately authorized offline quiescence and protected ownership of the authority and host domain. Same-user arbitrary code and rollback of an entire private workspace remain outside the cooperative trust model. No live migration or activation is authorized. The explicit provisioner only creates a new empty authority in an existing private directory.

## Persistence and recovery

SQLite uses immediate transactions, WAL, full synchronization, unique identities, immutable audit and retirement records. A reservation is fenced against expiry and retirement before intent. A successor must bind its exact retirement digest. Dispatch intent persists the job, lock, run directory, authority generation, actor, admission, reservation and scope. A post-intent interruption retains the host slot; it cannot be retired as unstarted. Recovery requires a server-installed verifier for a fresh sealed proof and separately verified release of the fixed host lock. Without that verifier, recovery fails closed. The protocol does not claim exactly-once native effects.

Before acquiring the host lock, the worker persists its intended lock ID and owner PID. A pre-intent recovery first fences the reservation, then requires a signed receipt for a stopped owner and the exact reserved lock (or its absence). A live or reused PID blocks recovery. The operator CLI supports separate completion of already sealed receipts; stale or unprovable evidence requires manual escalation. A crash during a lock write or before a receipt is sealed can leave an orphaned guard or corrupt lock. Never steal either automatically. The fixed-domain lock mutations share an exclusive sidecar guard; a stopped-writer inspection is required to recover an orphan. Legacy binaries remain outside this guarantee.

Application state is snapshotted before asynchronous resolution, compared after resolution, at intent, and immediately before the first document process spawn. This is a cooperative single-server repository fence; it does not prevent another process or same-user code from modifying the repository. Read-only host preflight can precede the final check. A rejected spawn after durable intent remains conservatively uncertain and requires recovery.

## Independent refinement receipts

| Cycle | Nonimplementing Critics | Findings and correction |
| --- | --- | --- |
| 1 | r59_c1_arch, r59_c1_persistence | Require canonical root and host identity, rollback and commit ambiguity, shared scope and revocation. Added explicit identity and transition design. |
| 2 | r59_c2_store | Database-local host slot and request digest were insufficient alone. Bound stable production identity, request digest and the fixed host lease. |
| 3 | r59_c3 | Missing revocation and stranded expired approvals. Added transactional revocation, expiry and causal retirement. |
| 4 | r59_c4 | Lifecycle methods were absent from authenticated routes. Added bounded routes and negative tests. |
| 5 | r59_c5 | Missing provisioner, pre-intent invocation claim and recovery path mismatch. Added offline provisioning, removed coordinated legacy claims and bound recovery to the fixed domain. |
| 6 | r59_c6_authority, r59_c6_recovery | Found dispatch freshness, lost-response discovery, pre-intent lock and recovery crash gaps. Added synchronous source fences, prebinding, owned status, signed recovery and completion paths. Follow-up independent reviewers r59_final_authority_review and r59_final_recovery_review found a check/unlink race and a first-spawn freshness gap; the coordinated mutation guard and spawn fence address these. The latter reviewer checked the corrected paths and identified a case alias, subsequently routed through the same guard. |

All reviewers used GPT-6 Luna Medium. These are static reviews, not native qualification. The lock guard review covers cooperative writers; the synthetic guard tests do not exercise a live host lock. The recovery CLI requires a binding-specific operator attestation for post-dispatch reconciliation. Historical generation 3 stores are rejected rather than migrated; no live generation was initialized.

## Verification boundaries

Synthetic subprocess tests cover competing reservations and dispatch, retirement races, killed processes, audit-trigger rollback, aliases, replay, expiry and successor causality. The uncommitted-writer crash test kills a separate SQLite writer; it does not prove a kill inside the production method. Synthetic recovery tests use a trusted test verifier; they do not establish a real host release or native qualification. No live store, native operation, credential, lock, or frozen input was used.
