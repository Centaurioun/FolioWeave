# R59 execution authority design

Status: proposed implementation design under Ruling 59. Baseline 08209301ba95c978c1864b69927285d1a81d6aa0. R57/R58 experiments are preserved separately. No live migration or native dispatch is authorized.

## Approaches

A. Shared fences over current stores reuse the claim saga but require every writer to participate and still need interruption recovery. Existing independent writers make this difficult to demonstrate.
B. A local service centralizes clients and lifecycle but an IPC boundary alone does not make persistence transactional. Reuse the existing server as the service.
C. A transactional authority store gives new approval, admission and reservation transitions one durable transaction. Native calls and artifact files remain external effects. Choose B+C for the new authority generation, with no automatic import of legacy admissions. Existing stores remain historical evidence; any compatibility projections must never authorize execution.
D. A privileged worker adds deployment and OS authority requirements. No evidence justifies privilege escalation.

## Ownership and trust

The coordinator owns new run, approval, admission, reservation, retirement and outcome records. Stable run identity and frozen scope are immutable. UI/CLI clients authenticate to the existing local service; future MCP consumes that same API. Direct native CLI execution is prohibited in the upgraded supported runtime. Historical approvals and jobs cannot authorize new dispatch. A single native worker owns the host lease. Persist dispatch intent before the first native operation; a crash after intent is unknown, never a retry. An interrupted reservation before intent can be retired only by a transaction that invalidates the old reservation; a resumed worker must CAS before dispatch. A successor binds the exact retirement digest and unchanged scope. The transaction does not make external native effects exactly once.

## Persistence and migration

Use Node 22.23.3 built-in SQLite, private canonical root, WAL and synchronous FULL, BEGIN IMMEDIATE transactions, immutable audit records and unique keys. No second authority for the same run. A legacy record is never silently adopted. Old running processes and later launches of old binaries cannot be fenced by new code alone. Supported upgraded entrypoints must refuse legacy authority. An operational cutover needs independently verified quiescence and protected destination ownership; same-user arbitrary code is outside cooperative protection. No live cutover is authorized. Preserve source bytes, legacy signatures and records; backup exclusions require separate inventory and verified restore.

## Source inventory

- server.ts:1450–1499 approval issuance, :1508 revoke, :1673 admission, :2078–2121 server lease; exported createAppServer :273–300 can initialize stores without it.
- src/server/approval-store.ts:270–374 lifecycle, :376–444 writer lock, :487–554 snapshot persistence.
- src/server/approval-claim-journal.ts:416–576 reconcile, :579–725 transitions, :730–1098 admission saga, :1119–1280 hash chain, :1326–1392 writer lock.
- src/server/native-job-store.ts:152–312 transitions/recovery, :341–382 durable append, :435–477 snapshot, :577–603 lock.
- src/server/native-admission-verifier.ts:99–449 binding and lifecycle hooks; tools/native-inspector/run-native-publishing-engine.ts:263–395 CLI and injection seams.
- packages/native-bridge/src/native-publishing-engine.ts:637–810 output and invocation claims, :1151–2104 dispatch pipeline; durable-host-lock.ts:310–354 release, :457–468 path overrides, :480–730 acquisition and uncertain retention.
- packages/native-bridge/src/recovery-engine.ts:168–286 recovery writes, :351–401 reconciliation, :645–810 release; appleevent-runner.ts:388–420,519–563 runner injection and process launch.
- src/server/repository.ts:763–804 and artifact-store.ts:213–314 persist independently. native-discovery-session.ts:38–264 and native-channel-service.ts:55–268 transport evidence cannot authorize native mutation. local-backup.ts:186–245,329–514 cooperative leases and exclusions; MCP stdio :285–295 initializes filesystem. These are not proof of universal exclusion.

## Required evidence

Use isolated synthetic roots and subprocess barriers for competing reservations, retirement versus dispatch, crash at actual transaction boundaries, stale workers and replay. Check unknown outcome, path aliases, immutable history, causal successor binding and legacy refusal. Check all supported entrypoints and preserve native modal/host checks. A future-only candidate requires independently verified safety; no native operations, live stores, MCP implementation, migration or merge.

## Transition contract and review changes

Cycle 1 found the initial design incomplete on identity, rollback and dispatch ordering. The new store must bind its database to the canonical private data root and database identity, refuse foreign/aliased copies and incompatible schemas, and require explicit initialization. A restored or rolled-back database is not automatically trusted: offline restore requires a new authority generation and quiescence. Same-user tampering or rollback cannot be prevented by SQLite alone. The supported service uses one configured root; caller paths and environment cannot choose an authority or host lock. Host exclusion remains a separate OS-local cooperative lease. No new authority is activated against an unverified legacy deployment.

Transitions: create run with server-generated ID and immutable scope; issue approval with actor, expiry and optional exact retirement digest; admit once with idempotency key and request digest; reserve once before external work; atomically compare active reservation and expiry to record dispatch intent; finish with explicit outcome. Expired queued admissions and pre-intent reservations may be retired only in a transaction that invalidates the prior reservation. A stale worker must successfully commit intent before dispatch. After intent, crash or uncertainty is unknown and blocks replay and retirement. A successor must name the exact retirement digest and preserve scope. Revocation before intent invalidates dispatch; after intent cannot cancel external effects. All transitions and audit entries commit together; no native calls or network I/O occur inside a database transaction. Commit uncertainty requires reread, never blind replay.

Service boundaries: authenticated local identity supplies actor, never request JSON. Legacy native approval/admission and direct CLI execution must not authorize the new generation. Existing non-native workflows remain available. Exported app factories and startup paths must not silently initialize authority. Backup, restore, pilot and recovery paths require explicit compatibility review. Native source bytes, composed bytes, scope and plan versions are bound by immutable digests and rechecked at dispatch. Legacy binaries already running or subsequently launched are not constrained by this code; deployment requires verified offline cutover and an independently protected destination where enforcement is needed.
