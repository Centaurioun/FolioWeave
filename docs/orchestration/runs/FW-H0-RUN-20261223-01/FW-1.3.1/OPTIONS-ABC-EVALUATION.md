# Options A, B, and C Comparative Architectural Evaluation (`FW-1.3.1`)

- **Task:** `FW-1.3.1` (`FW-APPROVAL-CONSUMPTION-CONTRACT-01`)
- **Contract Edge:** `C:FW-0.4.2>FW-1.3.1` (`contractVersion: "1.0.0"`)
- **Product Source Baseline:** `main` `9888ea27c6b87924d98a30f2cc9e477c3ed92a1d` (tree `0f3e3c01ca41a998467c8d9aba058f918b30ad0d`)
- **Scope:** Design-only architectural evaluation for downstream implementation in `FW-1.3.2` (zero production files modified).

---

## 1. Current Baseline Facts (Observed in `9888ea27`)

Static inspection of the pinned codebase establishes four structural gaps at the approval-to-job admission boundary:

1. **`LocalApprovalStore` (`src/server/approval-store.ts`):**
   - Persists `approval-records-v1.json` (or `approval-records-restored-<uuid>.json` via `resolveApprovalStorePath` when `application-restore-state-v1.json` is active) via atomic temp-file + `fsync` + `rename` + directory `fsync`.
   - Serializes writes only within a single JS instance via `this.writeQueue`; explicitly documents: *"Writes are serialized within this instance; multi-process access is unsupported."*
   - `consume(approvalId, expectedScope, actorId)` checks actor, scope, expiry, revocation, and prior consumption, writes `consumedAt`, and marks `this.poisoned = true` if post-rename directory `fsync` fails (`approvalStoreStateUncertain`).
   - `ApprovalScope` lacks `sourceArtifactId` and `resolvedTargetDigest`, and `ApprovalRecord` carries no `claimId`, `idempotencyKey`, or `jobId` linkage.
2. **`NativeJobStore` (`src/server/native-job-store.ts`):**
   - Persists a hash-chained append-only JSONL journal (`jobs.journal`) with periodic checkpoints (`jobs.snapshot`), inter-process append lock (`jobs.writer-lock` using `O_CREAT | O_EXCL | O_NOFOLLOW` + live-PID check), pre-append head verification (`assertJournalHeadMatchesMemory`), and torn-tail quarantine (`jobs.recovery-tail.*`).
   - Enforces project-scoped idempotency `(projectId, idempotencyKey) -> requestDigest` (`IdempotencyConflictError` on digest mismatch).
   - `recover()` transitions interrupted `running` / `unknown-outcome` jobs and active `hostChannelSession` / `workerSession` phases to `reconciliation-required`.
   - `recordIdmlInddLineage()` verifies `approvalStore.verifyConsumedLineageApproval()` post-completion, which does **not** make pre-dispatch `approval.consume()` and `job.create()` atomic.
3. **`server.ts` Admission Gap:**
   - `/api/operations/validate` calls read-only `approvalStore.verify()`. No production route calls `approvalStore.consume()` prior to durable job admission.
4. **Native Engine Auxiliary Claims (`packages/native-bridge/src/native-publishing-engine.ts`):**
   - `claimDurableNativeInvocation()` creates separate `O_EXCL` marker files (`native-job-claims/job-*.json`, `approval-*.json`), while `DurableRecoveryStore` stores `job-*.json` separately from `NativeJobStore` and `LocalApprovalStore`.

---

## 2. Candidate Architectures Evaluated

### Option A — Unified Durable Record (Single-Store Atomic Approval + Job Ledger)

**Mechanism:** Consolidate approval lifecycle records (`created`, `revoked`, `consumed`) and job admission/transition records (`queued`, `running`, ..., `reconciliation-required`) into a single durable append-only WAL/SQLite/hash-chained store under one exclusive writer lock. A single atomic append event (`approval-consumed-and-job-admitted`) simultaneously marks `approval.consumedAt` and creates the `queued` job with `(projectId, idempotencyKey, requestDigest, approvalId, bindingDigest)`.

- **Strengths:**
  - Single-commit atomicity: impossible for an approval to be persisted as consumed without its bound job record (or vice versa) in one `fsync`ed append/transaction.
  - Natural serialization between `revoke`, `consume`, and `job.create()` because all mutations serialize on one store lock and one sequence chain.
- **Weaknesses / Risks:**
  - **High Migration & Coupling Blast Radius:** `LocalApprovalStore` is tightly coupled to backup/restore security boundaries (`resolveApprovalStorePath` and `application-restore-state-v1.json` in `server.ts`, tested in `tests/local-application-backup.test.ts`), `approval-gates.test.ts`, `server-approval.test.ts`, and `NativeJobStore.recordIdmlInddLineage()`. Merging the stores forces breaking changes to `approval-records-v1.json`, backup-restore isolation semantics (`authorizationResetRequired` resets approvals while preserving or independently handling jobs/artifacts), and existing store APIs across `src/server/*` and `tests/*`.
  - Violates separation of concerns between human authorization lifecycle (`LocalApprovalStore`) and execution job/worker/host-channel state (`NativeJobStore`).

### Option B — Recoverable Claim Journal (Two-Phase Intent/Commit Saga with Inter-Process Lock Fencing)

**Mechanism:** Preserve `LocalApprovalStore` (`approval-records-v1.json` + restore isolation) and `NativeJobStore` (`jobs.journal`) as distinct modular stores, bridged by a dedicated, hash-chained, `O_EXCL`-locked **Approval Claim Journal** (`approval-claims.journal` + `claims.writer-lock` + `approval.writer-lock` fencing) and deterministic startup reconciliation (`reconcileApprovalClaims()`).

Admission executes under an exclusive inter-process claim/approval lock in deterministic phases:
1. **Preflight & Idempotency Lookup (Under Lock):** Validate `C:FW-0.4.2>FW-1.3.1` contract, `schemaFingerprint`, `bindingDigest`, `LocalPairing` actor provenance, fresh `resolvedTargetDigest`, and check `ApprovalClaimJournal` + `NativeJobStore` for `(projectId, idempotencyKey)`:
   - Existing active/completed/aborted claim with matching `(requestDigest, bindingDigest)` -> return existing durable outcome (or refuse if `unknown_outcome` / `reconciliation_required`).
   - Existing claim/job with different `requestDigest` or `bindingDigest` -> `409 IdempotencyConflictError` without touching approval state.
2. **Phase 1 — Persist Claim Intent (`claim_pending`):** Append hash-chained `claim_pending` record to `approval-claims.journal` (`fsync` + `claims.writer-lock`), binding `(claimId, approvalId, actorId, projectId, idempotencyKey, requestDigest, bindingDigest, expiresAt)`. Approval is still unconsumed; no job exists yet.
3. **Phase 2 — Consume Approval (`approval_consumed`):** Call fenced `LocalApprovalStore.consume(approvalId, scope, actorId, { claimId })` (also guarded by inter-process `approval.writer-lock` shared with `revoke()`), then append `approval_consumed` to `approval-claims.journal`.
4. **Phase 3 — Admit Durable Job (`job_admitted`):** Call `NativeJobStore.create(...)` (creating `queued` job with `approvalId`, `operationDigest`, `requestDigest`, `idempotencyKey`), then append `job_admitted` (`jobId`) to `approval-claims.journal`.
5. **Startup & Fault Reconciliation:** Before admitting any new claim or serving retries, `reconcileApprovalClaims()` quarantines any torn tail on `approval-claims.journal` and reconciles every non-terminal claim (`claim_pending`, `approval_consumed`) against `LocalApprovalStore` and `NativeJobStore` using exact cross-store predicates (see `CRASH-WINDOW-RECOVERY-TABLE.md`).

- **Strengths:**
  - Closes **every** crash window, concurrent duplicate claim, and revocation race without merging `LocalApprovalStore` and `NativeJobStore`.
  - Preserves `application-restore-state-v1.json` restore reset isolation (`resolveApprovalStorePath`) cleanly (a restored workspace resets `approval-records-restored-<uuid>.json` and cleanly invalidates/seals prior claim-journal bindings).
  - Reuses FolioWeave's proven hash-chained JSONL + `O_EXCL` writer-lock + torn-tail quarantine pattern already implemented in `NativeJobStore`.
  - Isolates `FW-1.3.2` implementation changes cleanly behind a new `ApprovalAdmissionCoordinator` / `ApprovalClaimJournal` module plus minimal fencing in `LocalApprovalStore` (`approval.writer-lock` + optional `claimId` check) and route wiring in `server.ts`.
- **Weaknesses / Risks:**
  - Requires strict lock ordering (`claims.writer-lock` -> `approval.writer-lock` -> `jobs.writer-lock`) to prevent deadlocks and requires startup reconciliation to run fail-closed before any admission route accepts traffic.
  - Slightly more state transitions (`claim_pending` -> `approval_consumed` -> `job_admitted`) than Option A's single append, requiring rigorous testing of every crash window (addressed by this specification and `FW-1.3.2`).

### Option C — Existing Separate Stores with Process-Local Coordination Only

**Mechanism:** Call `approvalStore.verify()`, `approvalStore.consume()`, and `jobStore.create()` sequentially inside an Express route handler (`server.ts`) relying solely on `LocalApprovalStore`'s in-memory `writeQueue` and `NativeJobStore`'s `writeQueue`.

- **Strengths:** Minimal code delta.
- **Weaknesses / Fatal Defects:**
  - **Fails Cross-Store Crash Atomicity:** A crash, power loss, disk-full error, or unhandled exception between `approvalStore.consume()` and `jobStore.create()` permanently marks the approval `consumedAt !== null` with **no** durable job record and **no** `(projectId, idempotencyKey)` binding. Retrying fails with `APPROVAL_ALREADY_CONSUMED`, permanently stranding the user's approved operation.
  - **Fails Multi-Process Safety (`FW-06-005`):** `LocalApprovalStore` has no inter-process file lock; two concurrent local server/worker/CLI processes can both read `consumedAt === null` in memory and both pass `consume()`, double-admitting a single-use approval.
  - **Fails Revocation Race Determinism across Processes:** A concurrent `revoke()` in another process can overwrite `approval-records-v1.json` (last-writer-wins rename), silently erasing a `consume()` or racing without ordered fencing.
  - **Verdict:** **DISQUALIFIED** for production qualification (`FW-1.3.2`).

---

## 3. Criterion-by-Criterion Evaluation Matrix

Scores: `1` (Fails / Unacceptable) to `5` (Full Guarantee).

| Evaluation Criterion | Option A: Unified Durable Record | Option B: Recoverable Claim Journal (2-Phase Saga) | Option C: Separate Stores + Process-Local Only |
|---|---|---|---|
| **1. Single-use enforcement** (same & cross-process) | **5** — Single atomic WAL entry enforces unique `approvalId` consumption | **5** — Inter-process `claims.writer-lock` + `approval.writer-lock` + `claim_pending` prevents >1 consume even across crashes | **1** — Fails across processes (`LocalApprovalStore` single-instance only) and crashes |
| **2. Cross-store atomicity** (`consume` + `job.create`) | **5** — Single `fsync`ed record; no cross-store gap exists | **4.5** — Intent-commit saga + deterministic startup reconciler guarantees eventual all-or-compensated-abort; zero silent orphans | **1** — Unrecoverable split-brain between `consume()` and `job.create()` |
| **3. Idempotent retry & conflict** (`same key+digest` vs `different digest -> 409`) | **5** — Atomic lookup in unified index | **5** — Claim Journal + `NativeJobStore` both enforce `(projectId, idempotencyKey) -> (requestDigest, bindingDigest)` before phase 1 | **2** — Only checks `jobStore`; fails after orphan `consume()` or concurrent race |
| **4. Revocation race safety** (`revoke` vs `claim/consume`) | **5** — Serialized in unified WAL order | **5** — `LocalApprovalStore.revoke()` acquires shared `approval.writer-lock` and checks active claims; strict total order | **1** — Cross-process `rename()` race can clobber `revokedAt` or `consumedAt` |
| **5. Concurrent multi-process claim serialization** | **5** — Single exclusive writer lock | **5** — `O_CREAT \| O_EXCL \| O_NOFOLLOW` lock fencing (`claims.writer-lock` + `approval.writer-lock`) + head verification | **1** — Explicitly unsupported by `LocalApprovalStore` |
| **6. Crash durability & torn-tail recovery** | **5** — Single hash-chained journal + torn-tail quarantine | **5** — Hash-chained `approval-claims.journal` + torn-tail sidecar + `LocalApprovalStore` poisoned-state halt + `NativeJobStore` recovery | **1** — No cross-store recovery journal; orphan consumes unrecoverable |
| **7. Unknown-outcome halt** (never blindly redispatch) | **5** — Unified state transition to `unknown-outcome` / `reconciliation-required` | **5** — Claim Journal + `NativeJobStore` both refuse blind retry once `dispatched` / `unknown_outcome` / `reconciliation_required` is reached | **2** — Job store handles `unknown-outcome` only after `job.create()`, missing pre-create/pre-dispatch ambiguity |
| **8. Migration & coupling blast radius** | **2** — Breaks `approval-records-v1.json`, `resolveApprovalStorePath` restore isolation, and existing approval/job store tests | **4.5** — Preserves both existing stores, restore markers, and existing test suites; additive coordinator + lock fencing | **5** — Minimal code change (but unsafe) |
| **Weighted / Qualification Verdict** | **Viable long-term, high migration cost** | **RECOMMENDED FOR `FW-1.3.2`** | **REJECTED / DISQUALIFIED** |

---

## 4. Architectural Selection Recommendation for `FW-1.3.2`

**Selected Architecture:** **Option B — Recoverable Claim Journal (Two-Phase Intent/Commit Saga with Inter-Process Lock Fencing)**.

### Rationale
1. **Meets All Safety & Atomicity Invariants:** Option B provides complete single-use enforcement, cross-store crash recovery, deterministic idempotent retry vs. `409 Conflict`, serialized revocation race safety, multi-process `O_EXCL` lock fencing, and strict `unknown-outcome` / `reconciliation-required` halt — matching Option A's safety guarantees for every crash window (`CW-01` through `CW-12`).
2. **Respects FolioWeave Module & Restore Boundaries:** Option B preserves `LocalApprovalStore` (`approval-records-v1.json` + `application-restore-state-v1.json` restore reset isolation via `resolveApprovalStorePath`) and `NativeJobStore` (`jobs.journal` hash-chain + `DurableHostLockHandle` integration), avoiding a high-risk rewrite of existing backup/restore security contracts (`tests/local-application-backup.test.ts`).
3. **Clean Incremental Path to Option A (Optional Future Consolidation):** Because `ApprovalClaimJournal` encapsulates the admission boundary behind a single coordinator interface (`C:FW-0.4.2>FW-1.3.1`), FolioWeave could later replace the internal backing storage with SQLite/unified WAL (Option A) without changing the `C:FW-0.4.2>FW-1.3.1` contract or caller semantics.

### Mandatory Implementation Requirements for `FW-1.3.2` (Derived from Option B)
1. **Lock Hierarchy (Deadlock-Free):** Always acquire locks in strict total order:
   `claims.writer-lock` -> `approval.writer-lock` -> `jobs.writer-lock`. Never acquire an outer lock while holding an inner lock.
2. **Fenced `LocalApprovalStore` Mutations:** `LocalApprovalStore.create()`, `revoke()`, and `consume()` MUST acquire `approval.writer-lock` (`O_CREAT | O_EXCL | O_NOFOLLOW` with live-PID verification and on-disk reload if `mtime`/head changed) so multi-process revocation and consumption are strictly serialized.
3. **Startup Reconciliation Gate:** `createAppServer()` (and any future CLI/worker admission entrypoint) MUST run `claimJournal.load()` + `reconcileApprovalClaims()` *after* `approvalStore.load()` and `jobStore.load()` / `jobStore.recover()` and *before* accepting any admission HTTP/IPC request.
4. **Restore Isolation Guard:** When `application-restore-state-v1.json` switches the active approval store to `approval-records-restored-<uuid>.json`, any prior claim journal tied to a different `approvalStoreId` must refuse old approval bindings (`RESTORE_AUTHORIZATION_RESET_REQUIRED`).
5. **No Native Dispatch Activation:** `FW-1.3.2` implements atomic approval consumption + durable `queued` job admission and synthetic/fault-injected verification while preserving `nativeMutationEnabled: false` until `FW-1.5.1` / `FW-1.6.1`.
