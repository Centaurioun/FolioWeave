# FolioWeave Studio — Phase 1 Succession Specification & Consolidated Execution Plan (`FW-TEAMWORK-MASTER-01`)

**Role:** Stage-1 `teamwork_spec_miner`
**Baseline Date:** 2026-12-23
**Authoritative Directive:** `FW-TEAMWORK-MASTER-01` (consolidated via `ORIGINAL_REQUEST.md`)
**Handoff Source:** Draft PR #88 (`fa38b6fef149d587b4b233fc43ba9bcb256d9344`), Pinned Governance PR #73 (`ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f`), `origin/main` (`ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f`)
**Integrity Mode:** `development` — Phase 1 strictly read-only in repository (`0` source edits, `0` installs/builds/tests executed, `0` PR merges or Draft status changes, Adobe InDesign untouched).

---

## 1. Verified Identities, Workspace/Process State & Teamwork Capabilities

### 1.1 Exact Git Commit & Tree Identities (Verified Read-Only)

| Ref / PR / Artifact | Exact Commit SHA | Exact Tree SHA | Scope & Status |
|---|---|---|---|
| `origin/main` (`HEAD` baseline) | `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f` | `22e5184b7b4050c44fa3399fd584ad46e877cb4e` | Accepted baseline (`Merge FW-0.3.2 test discovery integration`, PR #77). |
| PR #88 (Handoff Draft) | `fa38b6fef149d587b4b233fc43ba9bcb256d9344` | `ac57470eba799b8db48dc06739bf051bd9c4482b` | `OPEN / Draft`; base `fw/v2/orchestration-ledger/FW-H0-RUN-20261223-01`; contains `HANDOFF.md`, `TASK-STATUS.json`, `SWARM-STATUS.json`, `SUCCESSOR-FRONTIER.md`, `CHECKPOINT-0004..0018`, ledgers. |
| PR #73 (Pinned Governance v2) | `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f` | `e4646b76735e373e04616b8d93b577a0cd86c105` | `OPEN / Draft` (`NOT_RELEASED`); `TASK-CATALOG.json` blob `4b3198db82134bd52ecb6a82852c67a923fc024d`, `ARCHITECTURE.md`, `OPERATIONS.md`, `TRACEABILITY.md`, `BASELINE.md`, `FINAL-VERIFICATION.md`. |
| PR #86 (`FW-5.3.1` narrow candidate) | `f495bfd9ac6d094f809021c4bc9d45c622361422` | `0f3e3c01ca41a998467c8d9aba058f918b30ad0d` | `OPEN / Draft`; scoped report-orphan fix (`src/server/artifact-store.ts`, `tests/artifact-store.test.ts`, `tests/local-application-backup.test.ts`); accepted at scoped implementation evidence (RUL-168), unreleased. |
| PR #87 (`FW-INTEGRATION-02`) | `7fed8f013b3b92f4c73f01f2086d3766405e09be` | `0f3e3c01ca41a998467c8d9aba058f918b30ad0d` | `OPEN / Draft / CLEAN / MERGEABLE`; parents `[ae2ef266..., f495bfd9...]`; accepted at integration scope (RUL-170), **awaiting Owner release authorization**. |
| PR #81 (`FW-1.1.2` R3 receipt head) | `b460a89d030603cd4be4d4ee1ec6c9439912e229` | `483d09378fde950d5731c40f94b199db0bac0bb4` | `OPEN / Draft`; records `EXECUTION-RECEIPT-v2.md` & `CONTRACT-RECEIPT-v1.md` (proposed); component/model evidence accepted (RUL-173); `C:FW-0.4.2>FW-1.1.2` pending. |
| PR #81 R3 test-source commit | `b4f26ee3ce30c9686fdd0f29db0fb3ed9cbdf525` | `76e8b4ed56fb004c227fff5234152a0e94b9c5b4` | Parent of `b460a89d...`; exact source for 16/16 production-component + 6/6 synthetic design-model PASS. |
| PR #83 (`FW-0.4.2` artifact group) | `815098b5acb6832c773215e5859b18d5bb858bc5` | `b76ae4954275bbf2063cd6115dc96f0fae8faff6` | `OPEN / Draft`; binds `C:FW-0.4.2>FW-5.3.1` `v1.0.0-draft.2` + Alternative B policy `v1.0.0-draft.1`; bounded subset accepted (RUL-169). |
| PR #79 (`FW-0.4.1` closure receipt) | `36c3e2b04d9f65f6da5f1dc6a9cc1fdc5cb158bf` | `f1da776e87bb6d6d57a41bbc9f8fab099059a618` | `OPEN / Draft`; preflight accepted (RUL-103); `FW-0.4.1 -> FW-0.4.2` HARD edge discharged; PR not to be merged. |
| PR #80 (`FW-1.1.1` preflight receipt) | `7e4a85d08683509374f789027cbaa4faa4dc2c0c` | `926220eabac63e240a97e755b29ac8079d6263f1` | `OPEN / Draft`; preflight accepted (RUL-134); `FW-1.1.1 -> FW-1.1.2` HARD edge discharged; PR not to be merged. |
| Local worktree `folioweave_teamwork_succession` | `1af2d370c1a67e3c92b360988269557c480e2490` | `89e7b441302e45e5d4945cfdf60ca7942f28bf90` | Older pre-baseline checkout (`#3`). **CRITICAL:** Phase 2 worktrees MUST branch from `origin/main` (`ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f`) or authorized candidate heads, NEVER from `1af2d370`. |

Additional preserved open Draft PRs observed on GitHub (note: PR `#75` is **not** open — it is `MERGED` into `main` via `#77` at `2026-12-23T15:17:52Z`, merge commit `ec5c6adcbfc6d9bd2f024c503c303807fa0892a4`, per `D-034`):
- `#74` (`fw/v2/orchestration-ledger/FW-H0-RUN-20261223-01`), `#76` (`cdfb5d7c83209e6b13668187af0a55471b3d8d83` — `FW-0.4.2` matrix), `#78` (`7974df9af18487e7260d84127a234991ace97338` — `FW-5.1.1`), `#82` (`8e1bd070cfff44b3d785479f52bd3373ce4e3f52` — `FW-QC-DEPENDENCY-REFINEMENT-01`), `#84` (`e5838d409da4174c762c5103696af9facdb11b6d` — `FW-4.1.2` assessment), `#85` (`4f82f11f7253cf05e02d098fb8909f3593295fd3` — `FW-5.3.1` proposal), `#63–#72` (SWARM-AUDIT-01 docs), and legacy `#10, #16, #33, #34, #43, #45, #62`.

### 1.2 Preserved Historical Worktrees & Runtime Environment

**Preserved Worktrees (Untouched):**
1. Canonical checkout `<CANONICAL_REPO_ROOT>` (`1af2d37`): dirty (`M AGENTS.md`, `M packages/contracts/src/index.ts`, `M packages/fixtures/src/index.ts`, untracked `.agents/`, `.trail/`, `opencode.json`, `src/server/issue-composition-qc.ts`, `src/server/issue-composition-service.ts`, `tests/issue-composition-contracts.test.ts`, `tests/issue-composition-qc.test.ts`, `tests/issue-composition-service.test.ts`). **Preserved read-only; never write or reset.**
2. Antigravity worktrees `folioweave_teamwork_succession` & `product_completion_campaign`: both at `1af2d37`, clean working trees. **Verified via read-only `git rev-parse --git-common-dir`:** `folioweave_teamwork_succession` shares `--git-common-dir = <CANONICAL_REPO_ROOT>/.git`. Running `git worktree add` inside `folioweave_teamwork_succession` would mutate `<CANONICAL_REPO_ROOT>/.git` (violating `D-024` / `RUL-032` / `RUL-065`), so it MUST remain read-only; Phase 2+ task worktrees MUST originate from a separate dedicated clean clone.
3. Orchestration Lab `<CANONICAL_REPO_ROOT>-Orchestration-Lab/FW-H0-RUN-20261223-01/`: 24 directories preserved untouched (`repo` [quarantined shared root with 385 staged deletions per `D-021`/`RUL-031`], `clean-execution`, `fw-0.3.2-execution`, `fw-artifact-audit-remediation`, `fw-integration-02`, `fw-native-authority-threat-qualification`, `fw-native-authority-threat-qualification-r2`, `builder-a`, `builder-b`, `nested-child-a`, `verifier`, `ledger`, etc. containing `.fw-qualification/`, `.trail/cache/`, `.trail/.gitignore`, staged artifacts per `CHECKPOINT-0018.md`).
4. Legacy Codex/goal worktrees under `<USER_HOME>/.codex/worktrees/*` and `<CANONICAL_REPO_ROOT>-*` and `/private/tmp/folioweave-*` (prunable): preserved untouched.

**Runtime Environment Facts (Live Observed):**
- **OS / Arch:** macOS `Darwin 27.0.0` (`RELEASE_ARM64_T6050`), `arm64`.
- **CPU / RAM:** `15` logical CPUs; `25,769,803,776` bytes (`24 GiB`) physical RAM.
- **Disk (`/System/Volumes/Data`):** `926 GiB` total, `850 GiB` used, **`39 GiB` available (`96%` capacity)**.
- **Toolchains:** `bun 1.4.0`, `node v26.12.1` (CI uses `oven-sh/setup-bun@1.4.0` + `actions/setup-node@22.23.3`), `gh` CLI authenticated to `Centaurioun/FolioWeave`.
- **Running Native App:** Adobe InDesign 2027 (`PID 13399`, plus `AdobeCrashReporter 13416`, `AdobeIPCBroker 13447`, `CEPHtmlEngine 13454/13460/13464/13465/13466/13467`) is actively running on host — **strictly untouched**.

### 1.3 Available Antigravity Teamwork Capabilities vs. Unavailable/Unverified Controls

- **Available & Verified:**
  - Persistent orchestration state in Teamwork state directory (`SPEC.md`, `PEERS.md`, `GATE_RESULT.md`, `messages/`), plus durable repository-backed ledgers on authorized branches.
  - Subagent orchestration via `invoke_subagent` (`self`), `send_message`, and `manage_subagents` (`list`, `kill`, `kill_all`), supporting independent implementation Workers and separate isolated Critic/Verifier subagents.
  - Background task scheduling/timers (`run_command`, `manage_task`, `schedule`), `read_file`/`write_file`/`edit_file`, `search_web`.
  - Git worktree isolation (`git worktree add` rooted from `origin/main` `ae2ef266`) paired with `Workspace: 'inherit'` so killing or ending a subagent does not destroy recoverable Git worktree commits/artifacts, enforcing exclusive path leases per worker.
- **Unavailable / Unverified (Explicitly Not Fabricated):**
  - No platform-level per-agent RAM/CPU quota introspection API (resource governance relies on host OS telemetry `sysctl`/`df`/`ps` and concurrency caps).
  - No automated GitHub branch-protection admin introspection beyond read-only REST (`protected: false`, `/branches/main/protection` HTTP `404` on live check vs `403` to H0's earlier token; `/rules/branches/main` `[]`; `/rulesets` `[]`). Merge authority remains strictly human-gated regardless of `protected: false`.
  - No automatic Adobe InDesign host lock or native authorization token (`FW-1.6.1` / `FW-6.4.2` remain Owner-gated).

---

## 2. Bounded Reconciliation of 67 H3 Tasks, 168 Edges & 52 Swarm Findings

### 2.1 Reconciliation Rulings (`FW-0.1.2`, `FW-0.3.1`, `FW-0.4.1`, `FW-0.3.2`, `FW-5.1.1`, `FW-0.5.2`)

`TASK-STATUS.json` in PR #88 used conservative `PROPOSED` snapshots for several tasks whose underlying receipts or downstream integrations were already discharged by Co-Owner rulings and `origin/main` Git history. We preserve the `TASK-STATUS.json` snapshot verbatim alongside the authoritative reconciled ruling without repeating accepted work:

1. **`FW-0.1.2` (Preserve and qualify baseline):** `TASK-STATUS.json` = `PROPOSED`. **Reconciled: `ACCEPTED` (historical baseline preservation & discovery gate discharged).** `FOUNDATION-GATE-RECEIPTS-01.md` established canonical preservation and clean-clone discovery (`704/704` + `15/15`); `CHECKPOINT-0007` explicitly records *"FW-0.1.2 is accepted"*, discharging its `HARD` edge to `FW-0.3.2` (`EXCHANGE-0010`), `FW-1.1.1` (`RUL-134`), `FW-0.4.1` (`RUL-103`), and `FW-1.1.2`. Do not re-run.
2. **`FW-0.3.1` (Preflight: Correct collection blind spots):** `TASK-STATUS.json` = `PROPOSED`. **Reconciled: `ACCEPTED` (read-only preflight discharged via `EXCHANGE-0010` and `FW-0.3.2` acceptance/merge).** Its `HARD` edge to `FW-0.3.2` was satisfied prior to `FW-0.3.2` implementation (`PR #75` -> `PR #77`). Do not repeat.
3. **`FW-0.3.2` (Correct collection blind spots):** `TASK-STATUS.json` = `ACCEPTED`. **Reconciled: `ACCEPTED` & `RELEASED` on `origin/main` (`ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f`).** `RUL-058` accepted `d21c5f9cd6a036a6f048659b80e2a928dd6b98ac`; PR #77 merged into `main`, placing `scripts/run-unit-tests.ts` (`^tests/[^/]+\.test\.ts$` and `^packages/[^/]+\/src/.+\.test\.ts$`) and `tests/test-discovery-regression.test.ts` on `main`.
4. **`FW-0.4.1` (Preflight: Freeze producer-consumer contracts):** `TASK-STATUS.json` = `PROPOSED`. **Reconciled: `ACCEPTED` (read-only preflight under `RUL-103`).** `DECISION-REGISTER.md` `RUL-103` (`EXCHANGE-0022`) explicitly rules: *"FW-0.4.1 read-only preflight accepted at `36c3e2b04d9f65f6da5f1dc6a9cc1fdc5cb158bf`; its HARD predecessor for FW-0.4.2 is discharged. PR #79 is not to be merged."*
5. **`FW-5.1.1` (QC rule taxonomy):** `TASK-STATUS.json` = `PROPOSED`. **Reconciled: `PARTIALLY_QUALIFIED` (static taxonomy accepted under `RUL-104`, PR #78 `7974df9a`; Alternative B subset selected under `RUL-132`; full H3 & `C:FW-4.1.2>FW-5.1.1` contract edge remain `OPEN` under `RUL-105`/`RUL-132`).**
6. **`FW-0.5.2` (Qualify orchestration runtime):** `TASK-STATUS.json` = `PARTIALLY_QUALIFIED`. Bounded local write admission (`ACCEPTED_FOR_BOUNDED_LOCAL_PRODUCT_WRITES`) recorded; under Antigravity Teamwork succession, Codex-specific Q08/Q09 gaps map to Teamwork's native subagent/worktree isolation + durable checkpoint rules, while machine-wide host lock & crash recovery remain open until Phase 2+ verification.

### 2.2 Complete 67-H3 Task Reconciliation Matrix (61 Core + 6 Optional)

| # | H3 ID | H2 | Scope | Opt | `TASK-STATUS.json` | Reconciled Status | Authoritative Ruling / Git Evidence & Next Action |
|---|---|---|---|---|---|---|---|
| 1 | `FW-0.1.1` | `FW-0.1` | `read-only` | No | `PROPOSED` | `CLOSED_EQUIVALENT` | Superseded/covered by `FW-0.1.2` + Phase 1 identity verification (`ae2ef266`). Close administratively in Phase 2 ledger. |
| 2 | `FW-0.1.2` | `FW-0.1` | `read-only` | No | `PROPOSED` | `ACCEPTED` | `FOUNDATION-GATE-RECEIPTS-01.md` + `CHECKPOINT-0007` ("FW-0.1.2 is accepted"); canonical/lab quarantine preserved. |
| 3 | `FW-0.2.1` | `FW-0.2` | `read-only` | No | `PROPOSED` | `PARTIALLY_QUALIFIED` | 52/52 findings + 68/68 rows inventoried (`961983ca`/`fa15c320`); all 7 outgoing edges (`FW-0.3.1`, `FW-0.3.2`, `FW-0.4.1`, `FW-0.4.2`, `FW-0.7.1`, `FW-0.8.1`, `FW-0.9.1`) are `acceptance` edges (discharged for `FW-0.3.2`/`FW-0.4.1` via rulings, NOT `hard` edges); formal closure awaits Phase 2/Final Audit disposition. |
| 4 | `FW-0.3.1` | `FW-0.3` | `read-only` | No | `PROPOSED` | `ACCEPTED` | Preflight discharged via `EXCHANGE-0010` and `FW-0.3.2` merge into `main`. |
| 5 | `FW-0.3.2` | `FW-0.3` | `test-discovery` | No | `ACCEPTED` | `ACCEPTED` (`RELEASED`) | `RUL-058`; merged via PR #77 to `origin/main` (`ae2ef266`); CI passed. |
| 6 | `FW-0.4.1` | `FW-0.4` | `read-only` | No | `PROPOSED` | `ACCEPTED` | `RUL-103` at PR #79 (`36c3e2b0`); `HARD` edge to `FW-0.4.2` discharged; unmerged docs receipt. |
| 7 | `FW-0.4.2` | `FW-0.4` | `shared-contracts` | No | `PARTIALLY_QUALIFIED` | `PARTIALLY_QUALIFIED` | PR #76 (16-edge matrix: 13 open, 2 partial, 1 static) + PR #83 (`C:FW-0.4.2>FW-5.3.1` subset accepted `RUL-169`). Remaining 15 edges (starting `FW-1.1.2`, `FW-1.3.1`) open. |
| 8 | `FW-0.5.1` | `FW-0.5` | `read-only` | No | `PROPOSED` | `CLOSED_EQUIVALENT` | Superseded by `FW-0.5.2` + Phase 1 Teamwork capability audit (Section 1.3). |
| 9 | `FW-0.5.2` | `FW-0.5` | `orchestration-control` | No | `PARTIALLY_QUALIFIED` | `PARTIALLY_QUALIFIED` | Bounded write canary accepted; Teamwork worktree/subagent governance active; crash/recovery & lock checks continue. |
| 10 | `FW-0.6.1` | `FW-0.6` | `read-only` | No | `PROPOSED` | `PARTIALLY_QUALIFIED` | Targeted clearance for `FW-0.3.2` (`RUL-030`) & `FW-5.3.1`; full reconciliation of legacy PRs (`#10,#16,#33,#34,#43,#45,#62,#63–88`) open in Milestone A. |
| 11 | `FW-0.7.1` | `FW-0.7` | `platform-modularity` | No | `PROPOSED` | `BLOCKED` (`FW-0.6.1`) | Requires `FW-0.6.1` (`hard`) + `FW-0.3.2` (`hard`, met) + `FW-0.2.1` (`acceptance`). Do not start modularity edits (`server.ts`/`App.tsx`/`packages/*`/`AGENTS.md`) until `FW-0.6.1` discharges. |
| 12 | `FW-0.8.1` | `FW-0.8` | `platform-security` | No | `PROPOSED` | `BLOCKED` (`FW-0.4.2`) | Gated on `C:FW-0.4.2>FW-0.8.1`; covers `LocalPairing` rate-limit/sweep, lease PID diagnostics, backup hardening (`FW-06-002/003/005/006`, `FW-02-004`). |
| 13 | `FW-0.9.1` | `FW-0.9` | `platform-mcp` | No | `PROPOSED` | `READY` (core pre-req met) | Hard edge `FW-0.3.2` met; `FOLIOWEAVE_DATA_DIR` preflight in `src/server/mcp/stdio.ts` (`FW-02-003`) & toolchain checks. |
| 14 | `FW-1.1.1` | `FW-1.1` | `read-only` | No | `ACCEPTED` | `ACCEPTED` | `RUL-134` at PR #80 (`7e4a85d0`); `HARD` edge to `FW-1.1.2` discharged; unmerged docs receipt. |
| 15 | `FW-1.1.2` | `FW-1.1` | `native-security` | No | `DESIGN_IN_PROGRESS` | `DESIGN_IN_PROGRESS` | R3 component (16/16) + model (6/6) PASS (`PR #81` `b460a89d`/`b4f26ee3`, `RUL-173`); Phase 2 priority: resolve `AC-NATIVE-01..05`, `NC01–NC10`, `C:FW-0.4.2>FW-1.1.2`. |
| 16 | `FW-1.2.1` | `FW-1.2` | `read-only` | No | `PROPOSED` | `BLOCKED` (`C:FW-0.4.2>FW-1.2.1`, `C:FW-1.1.2>FW-1.2.1`) | Read-only preflight for `appleevent-runner.ts` & sandbox boundaries; gated on two `contract` edges (`C:FW-0.4.2>FW-1.2.1` and `C:FW-1.1.2>FW-1.2.1`). |
| 17 | `FW-1.2.2` | `FW-1.2` | `native-runner` | No | `PROPOSED` | `BLOCKED` (`FW-1.2.1`, `FW-0.4.2`, `FW-1.1.2`) | Synthetic executable/timeout/path sandbox tests; no native dispatch. |
| 18 | `FW-1.3.1` | `FW-1.3` | `read-only` | No | `PREFLIGHT_ONLY` | `PREFLIGHT_ONLY` | Preliminary preflight recognized (`RUL-176`); incoming edges: `FW-1.1.2` (`hard`) + `C:FW-0.4.2>FW-1.3.1` (`contract`). Design-only `FW-1.3.1` executes concurrently with `FW-1.1.2` per `FW-PARALLEL-FRONTIER-13` / `ORIGINAL_REQUEST.md` R2; exit closure & `FW-1.3.2` unblocking require `FW-1.1.2` + `C:FW-0.4.2>FW-1.3.1`. |
| 19 | `FW-1.3.2` | `FW-1.3` | `native-security` | No | `PROPOSED` | `BLOCKED` (`FW-1.3.1`, `FW-1.1.2`, `FW-0.4.2`) | Production cross-store atomic consume+job admission, revocation race, replay regressions. |
| 20 | `FW-1.4.1` | `FW-1.4` | `read-only` | No | `PROPOSED` | `BLOCKED` (`FW-1.2.2`, `FW-1.3.2`) | Host compatibility & lock/recovery preflight. |
| 21 | `FW-1.4.2` | `FW-1.4` | `native-runner` | No | `PROPOSED` | `BLOCKED` (`FW-1.4.1`, `FW-1.2.2`, `FW-1.3.2`) | Approved host version detection, crash/timeout/double-run quarantine; shares `native-runner writer` resource with `FW-1.2.2`. |
| 22 | `FW-1.5.1` | `FW-1.5` | `native-dispatch` | No | `PROPOSED` | `BLOCKED` (`FW-1.2.2`, `FW-1.3.2`, `FW-1.4.2`) | Fail-closed synthetic end-to-end approval -> runner -> artifact evidence (`native-publishing-engine.ts`). |
| 23 | `FW-1.6.1` | `FW-1.6` | `native-host` | No | `PROPOSED` | `BLOCKED_EXTERNAL` (`Owner grant` + `FW-1.5.1`) | Controlled native pilot (disposable Owner-approved INDD/PDF, hash receipts & recovery); exclusive `exclusive-native-host` lock. |
| 24 | `FW-2.1.1` | `FW-2.1` | `academic-contracts` | No | `PROPOSED` | `BLOCKED` (`C:FW-0.4.2>FW-2.1.1`) | Manuscript preservation contract (exact text hashes & unsupported policy); ready for immediate `FW-0.4.2` edge qualification in Milestone C. |
| 25 | `FW-2.2.1` | `FW-2.2` | `academic-import` | No | `PROPOSED` | `BLOCKED` (`FW-2.1.1`) | DOCX structural fidelity + IDML XML AST composer upgrade (`FW-01-001`, preserving fail-closed boundaries). |
| 26 | `FW-2.3.1` | `FW-2.3` | `read-only` | No | `PROPOSED` | `BLOCKED` (`FW-2.1.1`) | Preflight: tables, figures, equations. |
| 27 | `FW-2.3.2` | `FW-2.3` | `academic-rich` | No | `PROPOSED` | `BLOCKED` (`FW-2.3.1`, `FW-2.2.1`) | Representative positive & fail-closed unsupported fixtures (`FW-05-006`). |
| 28 | `FW-2.4.1` | `FW-2.4` | `read-only` | No | `PROPOSED` | `BLOCKED` (`FW-2.1.1`) | Preflight: references, citations, notes. |
| 29 | `FW-2.4.2` | `FW-2.4` | `academic-citations` | No | `PROPOSED` | `BLOCKED` (`FW-2.4.1`, `FW-2.2.1`) | Unique linkage, ordering, bookmark-map sidecar (`FW-03-004`), round-trip negative cases. |
| 30 | `FW-2.5.1` | `FW-2.5` | `academic-editorial` | No | `PROPOSED` | `BLOCKED` (`FW-2.2.1`) | Preserved originals, tracked changes/conflict fixtures. |
| 31 | `FW-2.6.1` | `FW-2.6` | `academic-integration` | No | `PROPOSED` | `BLOCKED` (`FW-2.3.2..2.5.1`, `FW-6.1.1`) | Academic integrated round trip (single-pass IR->ledger `FW-03-005`, sanctioned corpus). |
| 32 | `FW-3.1.1` | `FW-3.1` | `read-only` | No | `PROPOSED` | `BLOCKED` (`C:FW-0.4.2>FW-3.1.1`) | Preflight: Design DNA corpus consent and lineage. |
| 33 | `FW-3.1.2` | `FW-3.1` | `dna-corpus` | No | `PROPOSED` | `BLOCKED` (`FW-3.1.1`, `FW-0.4.2`) | Source provenance, rights/identity, era, admission fixture plan. |
| 34 | `FW-3.2.1` | `FW-3.2` | `dna-extract` | No | `PROPOSED` | `BLOCKED` (`FW-3.1.2`) | Grammar extraction (`packages/design-dna/src/extractor/*`), era barrier/change-point. |
| 35 | `FW-3.3.1` | `FW-3.3` | `dna-contracts` | No | `PROPOSED` | `BLOCKED` (`FW-3.1.2`, `FW-0.4.2`) | Versioned DNA constraints & deterministic consumers (`planning-compat.ts`). |
| 36 | `FW-3.4.1` | `FW-3.4` | `read-only` | No | `PROPOSED` | `BLOCKED` (`FW-3.2.1`, `FW-3.3.1`) | Preflight: calibration & holdout. |
| 37 | `FW-3.4.2` | `FW-3.4` | `dna-calibration` | No | `PROPOSED` | `BLOCKED` (`FW-3.4.1`, `FW-6.1.1`) | Drift sensitivity (`FW-03-002`), structural-vs-native tolerance (`FW-03-003`), holdout metrics. |
| 38 | `FW-3.5.1` | `FW-3.5` | `dna-recommend` | No | `PROPOSED` | `BLOCKED` (`FW-3.3.1`, `FW-3.2.1`) | Explainable recommendations (`retrieval/*`, confidence & editorial override traces). |
| 39 | `FW-3.6.1` | `FW-3.6` | `dna-integration` | No | `PROPOSED` | `BLOCKED` (`FW-3.4.2`, `FW-3.5.1`) | DNA acceptance integration (era leakage/geometry regression & real calibration). |
| 40 | `FW-4.1.1` | `FW-4.1` | `read-only` | No | `PROPOSED` | `BLOCKED` (`C:FW-0.4.2>FW-4.1.1`, `C:FW-2.1.1>FW-4.1.1`, `C:FW-3.3.1>FW-4.1.1`) | Preflight: canonical layout model; requires all three `contract` predecessors (`FW-0.4.2`, `FW-2.1.1`, `FW-3.3.1`). |
| 41 | `FW-4.1.2` | `FW-4.1` | `layout-contracts` | No | `PROPOSED` | `BLOCKED` (`FW-4.1.1`, `FW-0.4.2`) | Immutable geometry, story & constraint fixture contract (PR #84 confirmed edge open). |
| 42 | `FW-4.2.1` | `FW-4.2` | `layout-flow` | No | `PROPOSED` | `BLOCKED` (`FW-4.1.2`, `FW-2.1.1`) | Text flow and fit (`packages/story-flow`, `page-fit.ts`): deterministic pagination/overset, zero prose loss. |
| 43 | `FW-4.3.1` | `FW-4.3` | `layout-grid` | No | `PROPOSED` | `BLOCKED` (`FW-4.1.2`, `FW-3.3.1`) | Grid, typography, direction (`FW-05-001` BiDi/RTL metadata, `FW-05-002` Turkish hyphenation/diacritics). |
| 44 | `FW-4.4.1` | `FW-4.4` | `read-only` | No | `PROPOSED` | `BLOCKED` (`FW-4.1.2`) | Preflight: composition & job lifecycle (reconcile PR #62 section transitions). |
| 45 | `FW-4.4.2` | `FW-4.4` | `layout-compose` | No | `PROPOSED` | `BLOCKED` (`FW-4.4.1`, `FW-4.2.1`, `FW-4.3.1`, `FW-1.3.2`) | Durable idempotent composition, reconciliation & QC boundaries. |
| 46 | `FW-4.5.1` | `FW-4.5` | `layout-rank` | No | `PROPOSED` | `BLOCKED` (`FW-4.4.2`, `FW-3.3.1`) | Alternative ranking (`budget-optimizer.ts`, `whole-issue-planner.ts`) & traceable editorial choices. |
| 47 | `FW-4.6.1` | `FW-4.6` | `layout-integration` | No | `PROPOSED` | `BLOCKED` (`FW-4.5.1`, `FW-3.6.1`, `FW-2.6.1`) | Integrated calibrated layout (`FW-03-001` native-calibrated page-fit tuple, native-vs-heuristic measurement). |
| 48 | `FW-5.1.1` | `FW-5.1` | `qc-contracts` | No | `PROPOSED` | `PARTIALLY_QUALIFIED` | Static taxonomy accepted (`RUL-104`, PR #78); Alt B subset selected (`RUL-132`); full H3 & `C:FW-4.1.2>FW-5.1.1` open (`RUL-105`). |
| 49 | `FW-5.2.1` | `FW-5.2` | `qc-structural` | No | `PROPOSED` | `BLOCKED` (`FW-5.1.1`, `FW-4.1.2`) | Structural lint checks (`issue-composition-qc.ts`): overset/geometry/source fidelity fixtures, `nativeLayoutVerified: false`. |
| 50 | `FW-5.3.1` | `FW-5.3` | `qc-artifacts` | No | `IMPLEMENTED_NOT_RELEASED` | `IMPLEMENTED_NOT_RELEASED` (narrow) | Narrow report-orphan fix accepted at PR #86 (`f495bfd9`) / PR #87 (`7fed8f01`) pending release; full H3 (hash/provenance/offline proof bundle `FW-03-006`) open. |
| 51 | `FW-5.4.1` | `FW-5.4` | `read-only` | No | `PROPOSED` | `BLOCKED` (`FW-5.1.1`, `FW-1.5.1`) | Preflight: print & visual verification. |
| 52 | `FW-5.4.2` | `FW-5.4` | `qc-print` | No | `PROPOSED` | `BLOCKED` (`FW-5.4.1`, `FW-1.5.1`) | Fonts/bleed/CMYK/PDF/UA checks (`FW-05-003..005`, `FW-08-003`), native receipt or `NOT_TESTED`. |
| 53 | `FW-5.5.1` | `FW-5.5` | `qc-review` | No | `PROPOSED` | `BLOCKED` (`FW-5.2.1`, `FW-5.3.1`) | Human editorial review workflow & explicit reviewer acceptance. |
| 54 | `FW-5.6.1` | `FW-5.6` | `qc-integration` | No | `PROPOSED` | `BLOCKED` (`FW-5.2.1..5.5.1`) | QC integrated acceptance with negative controls & real proof review. |
| 55 | `FW-6.1.1` | `FW-6.1` | `production-fixtures` | No | `PROPOSED` | `BLOCKED` (`FW-0.4.2`, `FW-2.1.1`, `Owner corpus`) | Production corpus & protocol (`FW-01-005`, #12/#51); corpus admission/test design can start early in parallel. |
| 56 | `FW-6.2.1` | `FW-6.2` | `production-e2e` | No | `PROPOSED` | `BLOCKED` (`FW-0.3.2`, `FW-1.5.1`, `FW-2.6.1`, `FW-4.4.2`, `FW-5.2.1`) | E2E synthetic workflow (ingest -> composition -> QC; faults & recovery). |
| 57 | `FW-6.3.1` | `FW-6.3` | `production-security` | No | `PROPOSED` | `BLOCKED` (`FW-0.5.2`, `FW-1.5.1`, `FW-5.3.1`) | Security & reliability qualification (threat/replay/lock/cancel regressions). |
| 58 | `FW-6.4.1` | `FW-6.4` | `read-only` | No | `PROPOSED` | `BLOCKED` (`FW-6.1.1`, `H1.1–H1.5`) | Preflight: real controlled journal pilot. |
| 59 | `FW-6.4.2` | `FW-6.4` | `native-host` | No | `PROPOSED` | `BLOCKED_EXTERNAL` (`FW-6.4.1`, `FW-6.1.1`, `Owner grant`) | Real controlled journal pilot; `hard` predecessors `FW-6.4.1` + `FW-6.1.1`, 5 `acceptance` edges (`FW-1.6.1..5.6.1`), and `exclusive-native-host` resource lock shared with `FW-1.6.1`. |
| 60 | `FW-6.5.1` | `FW-6.5` | `production-perf` | No | `PROPOSED` | `BLOCKED` (`FW-6.2.1`, `FW-6.3.1`) | Performance & operational bounds (latency/backlog/recovery telemetry). |
| 61 | `FW-6.6.1` | `FW-6.6` | `release` | No | `PROPOSED` | `BLOCKED` (Core join) | Final release & human acceptance (all core outputs + signed editorial proof + gap register). |
| 62 | `FW-7.1.1` | `FW-7.1` | `read-only` | **Yes** | `OPTIONAL` | `OPTIONAL` (`QUARANTINED`) | Interoperability research (`JATS/XML`, `Typst/Paged.js`, UXP-first plugin `FW-04-003..005`, `FW-08-002/004/005`). |
| 63 | `FW-7.2.1` | `FW-7.2` | `read-only` | **Yes** | `OPTIONAL` | `OPTIONAL` (`QUARANTINED`) | Adaptive editorial assistance proposal (#52–57, #65). |
| 64 | `FW-7.3.1` | `FW-7.3` | `read-only` | **Yes** | `OPTIONAL` | `OPTIONAL` (`QUARANTINED`) | Cross-publication style reuse proposal. |
| 65 | `FW-7.4.1` | `FW-7.4` | `read-only` | **Yes** | `OPTIONAL` | `OPTIONAL` (`QUARANTINED`) | Advanced typography & accessibility proposals. |
| 66 | `FW-7.5.1` | `FW-7.5` | `read-only` | **Yes** | `OPTIONAL` | `OPTIONAL` (`QUARANTINED`) | Multi-channel publishing (`EPUB/HTML5/JATS/LaTeX`, `FW-05-007`). |
| 67 | `FW-7.6.1` | `FW-7.6` | `read-only` | **Yes** | `OPTIONAL` | `OPTIONAL` (`QUARANTINED`) | Optional implementation gate (requires separate Owner business/scope release). |

### 2.3 Structural Verification of All 168 Typed Dependency Edges

Verified programmatically against both `TASK-STATUS.json` (`typedDependencyEdges`) and `TASK-CATALOG.json` (`edges`) — **100% byte-identical match**:
- **Total Edges:** `168` (`0` dangling references; all endpoints belong to the `67` H3 IDs).
- **Breakdown by Type:**
  - `hard`: `69`
  - `contract`: `59` (59 unique `contract_id` strings `C:<producer>><consumer>`)
  - `acceptance`: `36`
  - `soft`: `2` (`FW-0.6.1 -> FW-0.2.1`, `FW-3.5.1 -> FW-4.5.1`)
  - `resource`: `2` (`FW-1.6.1 <-> FW-6.4.2` [`exclusive-native-host`], `FW-1.2.2 <-> FW-1.4.2` [`native-runner writer`])
- **DAG Acyclicity:** Kahn's topological sort visits `67 / 67` nodes across both precedence-only edges (`hard`, `contract`, `acceptance` = 164 edges) and all `168` edges.
- **Core Critical Path (18 H3 Nodes):** `FW-0.1.1 -> FW-0.1.2 -> FW-0.2.1 -> FW-0.4.1 -> FW-0.4.2 -> FW-1.1.1 -> FW-1.1.2 -> FW-1.2.1 -> FW-1.2.2 -> FW-1.4.1 -> FW-1.4.2 -> FW-1.5.1 -> FW-5.4.1 -> FW-5.4.2 -> FW-5.6.1 -> FW-6.4.1 -> FW-6.4.2 -> FW-6.6.1`.
  *(With `FW-0.1.1`, `FW-0.1.2`, `FW-0.4.1`, and `FW-1.1.1` already discharged/accepted, the live critical-chain bottleneck starts at `FW-0.4.2 -> FW-1.1.2`.)*
- **Optional Scope Isolation:** `0` edges point from `FW-7.x` into core `FW-0.x..FW-6.x` tasks.

### 2.4 Complete Reconciliation of All 52 Swarm Findings (`FW-01-001`..`FW-09-005`)

**Technical Adjudication Breakdown (`SWARM-STATUS.json`):** `OBSERVED_CURRENT` (`34`), `INFERRED` (`5`), `PRIMARY_SOURCE_SUPPORTED` (`5`), `VERIFIED_CROSS_DOMAIN` (`3`), `HISTORICAL` (`2`), `UNVERIFIED` (`1`), `NOT_TESTED` (`1`), `PENDING_VERIFICATION` (`1`) — **Total: 52**.
**Unmapped-to-Roadmap Findings (`20` of `52`):** `FW-01-002`, `FW-01-004`, `FW-01-006`, `FW-02-001`, `FW-02-004`, `FW-02-005`, `FW-04-004`, `FW-05-001`, `FW-05-007`, `FW-06-001`, `FW-06-002`, `FW-07-001`, `FW-07-002`, `FW-07-003`, `FW-07-004`, `FW-08-004`, `FW-09-001`, `FW-09-003`, `FW-09-004`, `FW-09-005`. All 52 have an accountable H2/H3 owner in `TRACEABILITY.md`:

| Swarm ID | Adj. Class | Mapped? | Accountable H2 / H3 | Baseline & Disposition Summary |
|---|---|---|---|---|
| `FW-01-001` | `OBSERVED_CURRENT` | Yes (7) | `FW-2.2 / FW-2.2.1` | Regex IDML story rewrite & rich-markup refusals (`idml-core/composer`). Address in `FW-2.2.1`. |
| `FW-01-002` | `OBSERVED_CURRENT` | **No** | `FW-0.3 / FW-0.3.2` | **Code resolved on `origin/main` via PR #77 (`scripts/run-unit-tests.ts`)**; close in Final Audit. |
| `FW-01-003` | `HISTORICAL` | Yes (9) | `FW-1.6 / FW-1.6.1` | Native InDesign compatibility/transport unverified; gated on `FW-1.6.1`. |
| `FW-01-004` | `OBSERVED_CURRENT` | **No** | `FW-0.7 / FW-0.7.1` | Monolithic `server.ts` & `App.tsx`; bounded refactoring in `FW-0.7.1`. |
| `FW-01-005` | `INFERRED` | Yes (6) | `FW-6.1 / FW-6.1.1` | Missing golden real-magazine corpus; Owner resource request + `FW-6.1.1`. |
| `FW-01-006` | `PRIMARY_SOURCE_SUPPORTED` | **No** | `FW-0.6 / FW-0.6.1` | Open PRs & branch divergence; full triage in `FW-0.6.1`. |
| `FW-02-001` | `OBSERVED_CURRENT` | **No** | `FW-0.7 / FW-0.7.1` | Decompose `server.ts` (historical Swarm note cites "48 routes"; `origin/main` `server.ts` has 43 `app.<http-method>(` handlers + 5 `app.use(` registrations = 48 `app.*(` calls) & `App.tsx`; `FW-0.7.1`. |
| `FW-02-002` | `OBSERVED_CURRENT` | Yes (1) | `FW-0.7 / FW-0.7.1` | Sync `AGENTS.md` with `README.md`/`package.json`/persistence; `FW-0.7.1`. |
| `FW-02-003` | `OBSERVED_CURRENT` | Yes (2) | `FW-0.9 / FW-0.9.1` | `FOLIOWEAVE_DATA_DIR` preflight in `src/server/mcp/stdio.ts`; `FW-0.9.1`. |
| `FW-02-004` | `OBSERVED_CURRENT` | **No** | `FW-0.8 / FW-0.8.1` | Expose PID/inspection diagnostics on `acquireLocalDataLease` `EEXIST`; `FW-0.8.1`. |
| `FW-02-005` | `HISTORICAL` | **No** | `FW-0.6 / FW-0.6.1` | Reconcile open PRs & historical `O-01..O-16` opportunities; `FW-0.6.1`. |
| `FW-03-001` | `INFERRED` | Yes (7) | `FW-4.6 / FW-4.6.1` | Native-calibrated page-fit feedback tuple; `FW-4.6.1`. |
| `FW-03-002` | `OBSERVED_CURRENT` | Yes (4) | `FW-3.4 / FW-3.4.2` | Drift-threshold sensitivity bands for design eras; `FW-3.4.2`. |
| `FW-03-003` | `INFERRED` | Yes (4) | `FW-3.4 / FW-3.4.2` | Deterministic structural-vs-native geometry tolerance manifest; `FW-3.4.2`. |
| `FW-03-004` | `OBSERVED_CURRENT` | Yes (2) | `FW-2.4 / FW-2.4.2` | Verified bookmark-map sidecar contract for DOCX fields; `FW-2.4.2`. |
| `FW-03-005` | `OBSERVED_CURRENT` | Yes (3) | `FW-2.6 / FW-2.6.1` | Single-pass wiring DOCX Fidelity IR -> Native Placement Ledger; `FW-2.6.1`. |
| `FW-03-006` | `OBSERVED_CURRENT` | Yes (5) | `FW-5.3 / FW-5.3.1` | Self-contained offline verification bundle for proof attestations; `FW-5.3.1`. |
| `FW-04-001` | `OBSERVED_CURRENT` | Yes (1) | `FW-1.1 / FW-1.1.2` | No-change baseline viable for pre-flight only, not typesetting; `FW-1.1.2`. |
| `FW-04-002` | `PRIMARY_SOURCE_SUPPORTED` | Yes (3) | `FW-1.1 / FW-1.1.2` | Minimal FolioWeave adapter vs Nutria/Zach MCP comparative basis; `FW-1.1.2`/`FW-1.6.1`. |
| `FW-04-003` | `INFERRED` | Yes (1) | `FW-7.1 / FW-7.1.1` | UXP-first plugin eliminating Express (optional); quarantined `FW-7.1.1`. |
| `FW-04-004` | `UNVERIFIED` | **No** | `FW-7.1 / FW-7.1.1` | Alt typesetting engines (Typst/LaTeX/Paged.js/Scribus); quarantined `FW-7.1.1`. |
| `FW-04-005` | `INFERRED` | Yes (2) | `FW-7.1 / FW-7.1.1` | JATS/XML-first IR long-term research; quarantined `FW-7.1.1`. |
| `FW-04-006` | `OBSERVED_CURRENT` | Yes (1) | `FW-0.7 / FW-0.7.1` | `AGENTS.md` module boundary drift from `packages/*` layout; merge with `FW-02-002` in `FW-0.7.1`. |
| `FW-05-001` | `OBSERVED_CURRENT` | **No** | `FW-4.3 / FW-4.3.1` | RTL/BiDi script & directionality metadata gap; `FW-4.3.1`. |
| `FW-05-002` | `OBSERVED_CURRENT` | Yes (1) | `FW-4.3 / FW-4.3.1` | Turkish hyphenation, justification & diacritic-glyph verification; `FW-4.3.1`. |
| `FW-05-003` | `OBSERVED_CURRENT` | Yes (2) | `FW-5.4 / FW-5.4.2` | PDF/UA, Tagged PDF, Alt-Text & WCAG contrast verification; `FW-5.4.2`. |
| `FW-05-004` | `OBSERVED_CURRENT` | Yes (2) | `FW-5.4 / FW-5.4.2` | CMYK/Pantone/ICC, bleed, slug, overprint preflight; `FW-5.4.2`. |
| `FW-05-005` | `OBSERVED_CURRENT` | Yes (1) | `FW-5.4 / FW-5.4.2` | Font licensing, EULA & `fsType` embedding governance; `FW-5.4.2`. |
| `FW-05-006` | `OBSERVED_CURRENT` | Yes (11) | `FW-2.3 / FW-2.3.2` | Composer fail-closed on tables/footnotes/hyperlinks/nested objects/partial runs; `FW-2.3.2`. |
| `FW-05-007` | `OBSERVED_CURRENT` | **No** | `FW-7.5 / FW-7.5.1` | Multi-format export (`EPUB/HTML5/JATS/LaTeX`) & DOI/ORCID; quarantined `FW-7.5.1`. |
| `FW-05-008` | `OBSERVED_CURRENT` | Yes (4) | `FW-0.8 / FW-0.8.1` | Single-user local trust boundary without encryption/RBAC; explicit scope boundary in `FW-0.8.1`. |
| `FW-06-001` | `OBSERVED_CURRENT` | **No** | `FW-5.3 / FW-5.3.1` | **`LocalArtifactStore.audit()` omits `report` dir — fixed in PR #86/#87 (pending release).** |
| `FW-06-002` | `OBSERVED_CURRENT` | **No** | `FW-0.8 / FW-0.8.1` | `LocalPairing.pair()` rate-limiting, expired-session sweep & input type guard; `FW-0.8.1`. |
| `FW-06-003` | `PRIMARY_SOURCE_SUPPORTED` | Yes (1) | `FW-0.8 / FW-0.8.1` | Application-layer backup encryption & manifest signing; `FW-0.8.1`. |
| `FW-06-004` | `PRIMARY_SOURCE_SUPPORTED` | Yes (9) | `FW-1.4 / FW-1.4.2` | Host identity & same-host write exclusion; `FW-1.4.2`. |
| `FW-06-005` | `OBSERVED_CURRENT` | Yes (3) | `FW-0.8 / FW-0.8.1` | Single-process filesystem locking excludes multi-process/network writers; `FW-0.8.1`. |
| `FW-06-006` | `OBSERVED_CURRENT` | Yes (4) | `FW-0.8 / FW-0.8.1` | Gemini AI consent same-origin assertion vs strong auth; `FW-0.8.1`. |
| `FW-07-001` | `OBSERVED_CURRENT` | **No** | `FW-0.7 / FW-0.7.1` | Monolithic `server.ts` composition root; `FW-0.7.1`. |
| `FW-07-002` | `OBSERVED_CURRENT` | **No** | `FW-0.7 / FW-0.7.1` | Only 2 of 10 `packages/*` declare `package.json`; `FW-0.7.1`. |
| `FW-07-003` | `OBSERVED_CURRENT` | **No** | `FW-0.7 / FW-0.7.1` | Oversized god modules / monolithic barrels; `FW-0.7.1`. |
| `FW-07-004` | `OBSERVED_CURRENT` | **No** | `FW-1.1 / FW-1.1.2` | 5 side-by-side UXP inspector bundles + 1,133-line ExtendScript runtime; `FW-1.1.2`/`FW-1.2.2`. |
| `FW-07-005` | `OBSERVED_CURRENT` | Yes (1) | `FW-0.7 / FW-0.7.1` | 114 files under `docs/` mixing active specs & point-in-time reviews; `FW-0.7.1`. |
| `FW-08-001` | `OBSERVED_CURRENT` | Yes (2) | `FW-1.1 / FW-1.1.2` | IDML proprietary XML without non-InDesign PDF/INDD rendering; architectural invariant. |
| `FW-08-002` | `OBSERVED_CURRENT` | Yes (1) | `FW-7.1 / FW-7.1.1` | UXP DOM superseding ExtendScript/CEP; optional `FW-7.1.1` (+ `FW-1.2` awareness). |
| `FW-08-003` | `OBSERVED_CURRENT` | Yes (2) | `FW-5.4 / FW-5.4.2` | PDF 2.0 (`PDF/X-6`, `PDF/UA-2`); `FW-5.4.2`. |
| `FW-08-004` | `OBSERVED_CURRENT` | **No** | `FW-7.1 / FW-7.1.1` | JATS 1.4 vs OOXML; quarantined `FW-7.1.1`. |
| `FW-08-005` | `PRIMARY_SOURCE_SUPPORTED` | Yes (4) | `FW-7.1 / FW-7.1.1` | Open typesetting alternatives; quarantined `FW-7.1.1` (must not replace InDesign in core). |
| `FW-09-001` | `VERIFIED_CROSS_DOMAIN` | **No** | `FW-0.3 / FW-0.3.2` | **Prerequisite (`FW-01-002`) fixed on `origin/main` via PR #77** before `FW-0.7.1` refactoring. |
| `FW-09-002` | `NOT_TESTED` | Yes (9) | `FW-1.6 / FW-1.6.1` | Native Adobe InDesign compatibility/calibration untested; gated on `FW-1.6.1`. |
| `FW-09-003` | `VERIFIED_CROSS_DOMAIN` | **No** | `FW-0.6 / FW-0.6.1` | Merge `FW-02-002`/`FW-04-006`, track PR #45 superseding #43; `FW-0.6.1` + `FW-0.7.1`. |
| `FW-09-004` | `VERIFIED_CROSS_DOMAIN` | **No** | `FW-0.8 / FW-0.8.1` | Fix bounded bugs (`FW-06-001` in PR #86/#87, `FW-06-002` in `FW-0.8.1`) before encryption/RBAC. |
| `FW-09-005` | `PENDING_VERIFICATION` | **No** | `FW-0.2 / FW-0.2.1` | Swarm Domain 09 chronology (`REPORT.md` `PENDING` vs `FINAL-VERIFICATION.md` `PASS`); resolve in `FW-0.2.1`/Final Audit. |

---

## 3. Contract Evidence Audit, Refreshed RR10 & PR #87 Release Proposal

### 3.1 Existing Contract Evidence Audit

1. **`FW-0.4.2` (PR #76 & PR #83):**
   - **PR #76** (`cdfb5d7c`) inventoried all 16 direct `C:FW-0.4.2>*` catalog edges: `13 NOT_QUALIFIED`, `2 PARTIALLY_QUALIFIED` (`C:FW-0.4.2>FW-5.3.1`, `C:FW-0.4.2>FW-1.1.2`), `1 STATICALLY_INSPECTED` (`C:FW-0.4.2>FW-5.1.1`). Only 6 synthetic fixtures were executed.
   - **PR #83** (`815098b5`) qualified `C:FW-0.4.2>FW-5.3.1` (`v1.0.0-draft.2`, SHA-256 `646d49943c18b1a2524ce167ce6caf335d87b94a2105496ab9cb3b3ed90e00ce`) + Alternative B artifact-integrity policy (`v1.0.0-draft.1`). Accepted under **`RUL-169` ONLY for the narrow `FW-5.3.1` compatibility subset**. Full `FW-0.4.2` H3 and the other 15 edges remain OPEN — `C:FW-0.4.2>FW-5.3.1` **cannot** substitute for `C:FW-0.4.2>FW-1.1.2` or `C:FW-0.4.2>FW-1.3.1`.
2. **`FW-1.1.2` (PR #81 R3 `b460a89d` / `b4f26ee3`):**
   - **Accepted component/model evidence (`RUL-173`):** `tests/fw-native-authority-threat-qualification.test.ts` (**16/16** PASS on production components `LocalPairing`, `LocalApprovalStore`, `NativeJobStore`, `consumeTrustedResolvedNativeTarget`) and `tests/fw-native-authority-design-model.test.ts` (**6/6** PASS on synthetic in-memory binding/claim model), plus preserved TN01/TN02 crosswalk (`THREAT-REQUIREMENT-CROSSWALK-v1.md`).
   - **Open Gaps:** Proposed `CONTRACT-RECEIPT-v1.md` is `PROPOSED / NOT ACCEPTED`; no independent producer vs consumer receipt pair or canonical test vectors exist for `C:FW-0.4.2>FW-1.1.2`; `ApprovalScope` on `origin/main` lacks `sourceArtifactId` and `resolvedTargetDigest`; `server.ts` has no production `approvalStore.consume()` call; `local-inspector.ts` rejects claimed host-observed output (no authenticated worker verifier); **5 open semantic findings (`AC-NATIVE-01..05`, `RUL-175`)** and **predicates `NC01–NC10`** remain unresolved.
3. **`FW-1.3.1` (`FW-1.3.1-APPROVAL-CONSUMPTION-PREFLIGHT-01.md`):**
   - **Accepted preflight (`RUL-176`):** Static audit confirmed `LocalApprovalStore.consume()` is single-instance serialized (multi-process unsupported), `server.ts` `/api/operations/validate` calls read-only `verify()` only, `NativeJobStore.create()` checks idempotency per `requestDigest` separately from approval consumption, and `C:FW-0.4.2>FW-1.3.1` has **undefined** `schemaFingerprint` and `bindingDigest`.
   - **Open Gaps (`RUL-178`):** Must evaluate **Options A, B, and C** and produce a complete **crash-window recovery table** for every durable state transition, with zero production edits and separate contract IDs/receipts from `FW-1.1.2`.
4. **`FW-4.1.2` / `FW-5.1.1` (PR #78, PR #82, PR #84):**
   - PR #78 (`7974df9a`) accepted at static taxonomy scope (`RUL-104`); PR #82 (`8e1bd070`) proposed narrow QC dependency refinement (`Alternative B` selected under `RUL-132`); PR #84 (`e5838d40`) proved `C:FW-4.1.2>FW-5.1.1` has no paired digest/fixture oracle and remains **OPEN / not discharged** (`RUL-105`, `RUL-117`).
5. **`FW-5.3.1` (PR #85, PR #86, PR #87):**
   - PR #86 (`f495bfd9`) adds `'report'` to `LocalArtifactStore.audit()` (`src/server/artifact-store.ts`) + comprehensive restore/orphan/corrupt/missing/preservation tests (`tests/artifact-store.test.ts`, `tests/local-application-backup.test.ts`). Accepted at narrow scope (`RUL-168`); full `FW-5.3.1` H3 (complete hash/provenance/reviewer records & offline proof bundle `FW-03-006`) remains OPEN.

### 3.2 Refreshed Live RR10 Policy & CI Evidence (Verified 2026-12-23)

Live read-only queries against `Centaurioun/FolioWeave` confirmed:
- `GET /repos/Centaurioun/FolioWeave`: `default_branch: "main"`, `allow_merge_commit: true`, `allow_squash_merge: true`, `allow_rebase_merge: true`, `allow_auto_merge: false`, `delete_branch_on_merge: false`.
- `GET /repos/Centaurioun/FolioWeave/branches/main`: `name: "main"`, `commit.sha: "ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f"`, **`protected: false`**.
- `GET /repos/Centaurioun/FolioWeave/branches/main/protection`: **HTTP `404` (`"Branch not protected"`)** *(note: earlier H0 restricted token received `403`; live token observes `404` consistent with `protected: false`)*.
- `GET /repos/Centaurioun/FolioWeave/rules/branches/main`: **`[]`**.
- `GET /repos/Centaurioun/FolioWeave/rulesets`: **`[]`**.
- `gh pr view 87`: `state: "OPEN"`, `isDraft: true`, `baseRefName: "main"`, `headRefName: "fw/v2/FW-H0-RUN-20261223-01/FW-INTEGRATION-02"`, `headRefOid: "7fed8f013b3b92f4c73f01f2086d3766405e09be"`, `mergeable: "MERGEABLE"`, `mergeStateStatus: "CLEAN"`, `reviews: []`.
- CheckRuns on `7fed8f013b3b92f4c73f01f2086d3766405e09be`:
  - Run `51391129957` / Job `158785748767` (`Typecheck, Unit/Contract Tests & Production Build`): `COMPLETED / SUCCESS` (`2026-12-23T17:15:26Z`).
  - Run `51391031909` / Job `158785399496` (`Typecheck, Unit/Contract Tests & Production Build`): `COMPLETED / SUCCESS` (`2026-12-23T17:14:43Z`).

### 3.3 Exact-Identity Release Proposal for PR #87 (Pending Owner Decision)

- **Target PR:** [#87](https://github.com/Centaurioun/FolioWeave/pull/87) — `[FW-INTEGRATION-02] Prepare report audit correction integration`
- **Exact Base (`main`):** `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f` (tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`)
- **Exact Head:** `7fed8f013b3b92f4c73f01f2086d3766405e09be` (tree `0f3e3c01ca41a998467c8d9aba058f918b30ad0d`, parents `ae2ef266...` & `f495bfd9...`)
- **Exact Diff Scope (3 files, +181 / -2 lines):** `src/server/artifact-store.ts` (`'report'` added to `audit()` kinds), `tests/artifact-store.test.ts` (+61 lines), `tests/local-application-backup.test.ts` (+119/-1 lines).
- **Recommended Action (Subject to Explicit Owner Release Authorization):**
  1. Owner authorizes converting PR #87 from `Draft` to `Ready for review` and merging via **standard merge commit** (`--merge`, preserving exact two-parent history and candidate tree `0f3e3c01...` per `RUL-092` parity; no squash/rebase/force-push).
  2. Close or mark PR #86 (`f495bfd9`) superseded once #87 merges (its commit is parent #2 of #87).
  3. Record merged `main` SHA as new baseline for Phase 2+ worktrees. *(Note: Phase 2 design-only contract work on `FW-1.1.2` and `FW-1.3.1` is independent of PR #87 and is not blocked while Owner reviews this release proposal. See §4.5 for the required Section 24 Turkish/English Owner First-Response presentation format.)*

---

## 4. Consolidated Phase 2 & Milestones A–G Execution Plan

### 4.1 Phase 2 Immediate Design-Only Contract Tasks (Zero Production Implementation)

1. **`FW-1.1.2` — `FW-NATIVE-AUTHORITY-CONTRACT-GROUP-01` (`C:FW-0.4.2>FW-1.1.2`, Design-Only):**
   - **Workspace Base & Exclusive Write Paths:** Branch from PR #81 head `b460a89d030603cd4be4d4ee1ec6c9439912e229` (or `origin/main` `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f` with immutable R3 test-source/receipt provenance preserved unchanged). Exclusive write paths strictly under `docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-1.1.2/` (e.g., `C-FW-0.4.2-FW-1.1.2-v1.json`, `CANONICALIZATION-AND-VECTORS.json`, `PRODUCER-RECEIPT-v1.json`, `CONSUMER-RECEIPT-v1.json`, `CONTRACT-RECEIPT-v2.md`, `NC01-NC10-VERIFICATION.md`, `EDGE-ACCEPTANCE-DISPOSITION.md`). Zero overlap with `FW-1.3.1/`.
   - **Deliverables:** Versioned machine-readable contract descriptor JSON + canonicalization spec (`RFC 8785` / recursive key-sorted UTF-8 JSON + SHA-256), canonical positive/negative test vectors, **two independently computed** producer (`FW-0.4.2`) and consumer (`FW-1.1.2`) receipts verifying identical `schemaFingerprint` and per-instance `bindingDigest`, independent Critic verification, and an explicit **scoped edge-acceptance disposition** for `C:FW-0.4.2>FW-1.1.2` (confirming `AC-NATIVE-01..05` closure and `NC01–NC10` compliance while withholding production enforcement/native acceptance until `FW-1.3.2`/`FW-1.5.1`/`FW-1.6.1`).
   - **Resolve all 5 semantic findings (`AC-NATIVE-01..05`, `RUL-175`):**
     - `AC-NATIVE-01`: Exact deterministic canonicalization rules (key sorting, array ordering, Unicode normalization/whitespace preservation, forbidden `undefined`/non-finite numbers, strict unknown-field rejection).
     - `AC-NATIVE-02`: Strict separation between immutable authorization binding (`schemaFingerprint` + initial `bindingDigest`) vs. mutable lifecycle state transitions (`revokedAt`, `consumedAt`, `jobId` linkage emitting state-transition receipts without mutating original approval digest).
     - `AC-NATIVE-03`: Acyclic digest input graph (no circular self-references between `operationDigest`, `resolvedTargetDigest`, `bindingDigest`, and receipt metadata like `validatedAt`).
     - `AC-NATIVE-04`: Explicit distinction between static user *intent* (`operationDigest` + requested target IDs) vs. *fresh/current target resolution predicates* (`resolvedTargetDigest` recomputed at admission against current `documentFingerprint`, `planVersion`, confirmed article-to-story binding, and `validateStoryTarget` active/visible/non-orphan/non-master/non-hidden invariants).
     - `AC-NATIVE-05`: Digest equality is **necessary but never sufficient** for authentication — must pair with server-owned `LocalPairing` session actor provenance (`actorId` never caller-supplied), live freshness/non-revoked/unconsumed checks, and authenticated host/worker verification (never trusting self-claimed `host-observed` JSON).
   - **Verify Predicates `NC01–NC10` with Canonical Test Vectors:**
     - `NC01` Missing/unknown `contractId` or unsupported `contractVersion` -> fail closed.
     - `NC02` `schemaFingerprint` mismatch between producer and consumer -> fail closed.
     - `NC03` Extra/unrecognized authority field or missing required field -> fail closed.
     - `NC04` `bindingDigest` mismatch / tampered payload or canonicalization violation -> fail closed.
     - `NC05` Caller-supplied `actorId` override / unauthenticated or expired session -> fail closed.
     - `NC06` `sourceSha256` / `sourceArtifactId` / `documentFingerprint` mismatch or stale `planVersion` -> fail closed.
     - `NC07` Unconfirmed article-to-story binding or orphan/master/hidden/mismatched `frameId`/`storyId` (`resolvedTargetDigest` mismatch) -> fail closed.
     - `NC08` Expired, revoked, or already-consumed approval at admission -> fail closed.
     - `NC09` Same job `idempotencyKey` with different `requestDigest` -> `IdempotencyConflictError` / fail closed.
     - `NC10` Unauthenticated / synthetic `host-observed` claim or ambiguous `unknown-outcome` blind retry -> fail closed (`reconciliation-required`).
   - **Constraint:** Zero production schema/source implementation (`packages/contracts`, `src/server/*`, `packages/native-bridge/*` untouched).

2. **`FW-1.3.1` — `FW-APPROVAL-CONSUMPTION-CONTRACT-01` (`C:FW-0.4.2>FW-1.3.1`, Design-Only):**
   - **Concurrency & Workspace Base / Exclusive Write Paths:** Per `FW-PARALLEL-FRONTIER-13` and `ORIGINAL_REQUEST.md` R2, design-only `FW-1.3.1` executes **concurrently** with `FW-1.1.2` (while `FW-1.3.1` exit closure and `FW-1.3.2` unblocking still require `FW-1.1.2` + `C:FW-0.4.2>FW-1.3.1` per catalog edges). Branch from `origin/main` (`ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f`) or ledger head (preserving `FW-1.3.1-APPROVAL-CONSUMPTION-PREFLIGHT-01.md` read-only). Exclusive write paths strictly under `docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-1.3.1/` (e.g., `APPROVAL-CONSUMPTION-CONTRACT-01.md`, `OPTIONS-A-B-C-EVALUATION.md`, `CRASH-WINDOW-RECOVERY-TABLE.md`, `C-FW-0.4.2-FW-1.3.1-v1.json`, `PRODUCER-RECEIPT-v1.json`, `CONSUMER-RECEIPT-v1.json`, `CONTRACT-RECEIPT-v1.md`). Zero overlap with `FW-1.1.2/`.
   - **Deliverables:** Separate contract ID (`C:FW-0.4.2>FW-1.3.1`), separate `schemaFingerprint` and `bindingDigest` rules (never reusing `FW-1.1.2` fingerprints), independent producer/consumer receipts, comparative evaluation of **Options A, B, and C**, complete **crash-window recovery table**, and independent Critic verification.
   - **Options Evaluation Matrix (against single-use, cross-store atomicity, idempotency, revocation race, conflict, unknown-outcome, and multi-process safety):**
     - **Option A — Unified Durable Record:** Single atomic append/snapshot record combining approval consumption + job admission (`NativeJobStore` + `LocalApprovalStore` merged into one WAL/SQLite/atomic-file store). Pros: eliminates cross-store split-brain; Cons: highest migration/coupling impact on existing separate stores.
     - **Option B — Recoverable Claim Journal (Two-Phase Intent/Commit Saga):** Dedicated durable write-ahead claim journal (`claim_pending -> approval_consumed -> job_created -> dispatched -> reconciled`) bridging existing `LocalApprovalStore` and `NativeJobStore` with deterministic startup recovery & file-lock fencing. Pros: preserves modular store boundaries while closing every crash window; Cons: requires strict journal reconciliation before admission/retry.
     - **Option C — Existing Separate Stores with Process-Local Coordination:** `LocalApprovalStore.consume()` + `NativeJobStore.create()` coordinated only in-memory inside Express `server.ts`. Pros: minimal code; Cons: **fails** crash-window atomicity between `consume()` and `create()`, **fails** cross-process races (`FW-06-005`), and leaves orphan consumed approvals on crash. *(Expected verdict: Option C insufficient for production qualification; select between Option A vs Option B with explicit migration/complexity trade-off.)*
   - **Mandatory Crash-Window Recovery Table (Every Durable Transition):**
     1. *Before approval persistence (`consume` not written):* Approval remains unconsumed; job absent -> safe to fail/retry cleanly.
     2. *Crash after `approval.consume()` persisted, before `job.create()` appended:* Reconciler detects consumed approval with bound `claimId`/`idempotencyKey` and missing job -> either complete idempotent `job` creation in `reconciling` / `failed-before-dispatch` (if within TTL and unrevoked) or mark `reconciled-aborted` without blind host dispatch; never allow second approval use.
     3. *Crash after `job.create()` appended, before caller HTTP ACK:* Retry with identical `(projectId, idempotencyKey, requestDigest)` returns existing durable `jobId` deterministically; different `requestDigest` raises `409 Conflict`.
     4. *Revocation races concurrent `consume` / admission:* Serialized lock/journal order wins: if revoke commits first, admission fails closed; if claim commits first, revoke after dispatch flags `revoked-post-admission` without re-consuming.
     5. *Crash during `queued -> dispatched` or host timeout (`unknown-outcome`):* Host lock held / state transitions to `unknown-outcome` / `reconciliation-required`; **blind retry strictly forbidden** until authenticated host inspection confirms whether mutation occurred.
     6. *Corrupt/torn journal tail on startup:* Fail closed on affected record, quarantine/surface `reconciliation-required`, preserve source/derivative bytes.
   - **Constraint:** Zero production store/server/bridge edits.

3. **Downstream Readiness Reconciliation (Phase 2 -> Phase 3+):**
   - Completing `FW-1.1.2` + `C:FW-1.1.2>FW-1.2.1` + `C:FW-0.4.2>FW-1.2.1` unblocks `FW-1.2.1` (runner preflight).
   - Completing `FW-1.3.1` + `FW-1.1.2` + `C:FW-0.4.2>FW-1.3.2` unblocks `FW-1.3.2` (production approval-to-job atomicity).
   - Completing `C:FW-0.4.2>FW-2.1.1`, `C:FW-0.4.2>FW-3.1.1`, `C:FW-0.4.2>FW-0.8.1`, `FW-0.6.1` (which unblocks `FW-0.7.1`), and `FW-0.9.1` can advance **in parallel** on disjoint file boundaries (`FW-4.1.1` additionally waits for `C:FW-2.1.1>FW-4.1.1` and `C:FW-3.3.1>FW-4.1.1`).

---

### 4.2 Milestone-by-Milestone Execution Roadmap (Milestones A–G Mapped to `H1.0`–`H1.6`)

> **Early Controlled Publishing Pilot Policy:** Pilot preflight/protocol readiness (`FW-1.5.1` synthetic E2E, `FW-6.1.1` corpus protocol, `FW-1.6.1`/`FW-6.4.1`) is prioritized **as soon as** its real dependencies (`FW-1.1.2 -> FW-1.2.2 -> FW-1.4.2 -> FW-1.5.1` and `FW-1.3.2`) and separate Owner native pilot authorization are satisfied — without waiting for unrelated optional features (`H1.7`) or non-blocking polish tasks.

#### Milestone A — Reliable Foundation & Contract Baseline (`H1.0`: `FW-0.1`..`FW-0.9`)
- **Current Codebase State (`origin/main` `ae2ef266`):** `scripts/run-unit-tests.ts` (PR #77) fixes test discovery across `tests/*.test.ts` and `packages/*/src/**/*.test.ts`; `.github/workflows/ci.yml` runs `bun install --frozen-lockfile`, `lint`, `test`, `build`, `e2e`. `server.ts` (~1,626 LOC), `src/App.tsx` (~1,035 LOC), `src/server/local-pairing.ts`, `src/server/local-backup.ts`, `src/server/mcp/stdio.ts`, `AGENTS.md` have open modularity/security/sync items.
- **Open H3s & Dependencies:** `FW-0.4.2` (remaining 15 contract edges), `FW-0.5.2` (Teamwork lifecycle/recovery receipts), `FW-0.6.1` (full PR lineage triage), `FW-0.7.1` (modularity + `AGENTS.md` sync — **blocked on `FW-0.6.1` [`hard`]**, plus `FW-0.2.1` [`acceptance`]), `FW-0.8.1` (pairing rate limit, PID lease diagnostics, local security hardening — needs `C:FW-0.4.2>FW-0.8.1` + `FW-0.2.1` [`acceptance`]), `FW-0.9.1` (`FOLIOWEAVE_DATA_DIR` preflight in `stdio.ts` — `hard` `FW-0.3.2` met, `acceptance` `FW-0.2.1`), plus formal administrative closure of `FW-0.1.1`, `FW-0.2.1`, `FW-0.5.1`.
- **Disjoint File Ownership:**
  - `TOOLCHAIN/DOCS`: `AGENTS.md`, `README.md`, `docs/orchestration/*`, `scripts/*`
  - `PLATFORM_CORE`: `server.ts`, `src/server/local-pairing.ts`, `src/server/local-backup.ts`, `src/server/request-origin.ts`
  - `MCP`: `src/server/mcp/server.ts`, `src/server/mcp/stdio.ts`
  - `UI_SHELL`: `src/App.tsx`, `src/lib/api.ts`
- **Proposed Quantitative Thresholds:** `100%` of `packages/*/src/**/*.test.ts` & `tests/*.test.ts` discovered (`0` silent omissions); `0` TypeScript errors (`tsc --noEmit`); `100%` negative security cases pass (`local-pairing` rate-limit/type guard, `EEXIST` PID diagnostics, path traversal/XML entity rejection); `<= 1` responsibility per extracted server route domain without breaking existing API routes.

#### Milestone B — Fail-Closed Native Authority, Runner, Recovery & Controlled Pilot (`H1.1`: `FW-1.1`..`FW-1.6`)
- **Current Codebase State:** `src/server/approval-store.ts`, `src/server/native-job-store.ts`, `src/server/native-channel-*.ts`, `src/server/native-discovery-session.ts`, `src/server/native-derivative-materializer.ts`, `src/server/trusted-native-catalog.ts`, `packages/native-bridge/src/*` (**19 `.ts` modules** including `appleevent-runner.ts`, `durable-host-lock.ts`, `recovery-engine.ts`, `native-publishing-engine.ts`, `local-inspector.ts`, `target-resolver.ts`, `synthetic-readiness-worker.ts`), `tools/native-inspector/*` (5 plugin bundles + 1,133-line ExtendScript). **Untested against live Adobe InDesign 2027.**
- **Open H3s & Dependencies:** Phase 2 design-only `FW-1.1.2` & `FW-1.3.1` -> `FW-1.2.1` -> `FW-1.2.2` -> `FW-1.3.2` -> `FW-1.4.1` -> `FW-1.4.2` (`resource: native-runner writer` shared with `FW-1.2.2`) -> `FW-1.5.1` (synthetic E2E) -> `FW-1.6.1` (Owner-authorized live InDesign pilot, `exclusive-native-host` lock).
- **Disjoint File Ownership:** `packages/native-bridge/src/*`, `src/server/approval-store.ts`, `src/server/native-job-store.ts`, `src/server/native-*.ts`, `tools/native-inspector/*` (must serialize `native-runner writer` and `exclusive-native-host`).
- **Proposed Quantitative Thresholds:** `100%` pass on `NC01–NC10` and all crash-window fault-injection matrices (single-use approval, `0` duplicate host dispatches across crash/concurrent races, `100%` unknown-outcome halt); `0` unauthenticated `host-observed` promotions; `0` byte modifications to immutable source files (`sha256_before === sha256_after`) during `FW-1.5.1` & `FW-1.6.1`; bounded runner timeout enforcement (`100%` fail-closed on timeout/path-escape).
- **Owner-Held Resource Needed for `FW-1.6.1`:** Explicit written Owner native-pilot authorization + disposable test `.indd`/`.idml` & `.docx` sample (Adobe InDesign 2027 is already present on host).

#### Milestone C — Academic & Editorial Content Fidelity (`H1.2`: `FW-2.1`..`FW-2.6`)
- **Current Codebase State:** `packages/docx-core/src/*` (`content-ledger.ts`, `fidelity.ts`, `media-preparation.ts`, `note-preparation.ts`, `reference-preparation.ts`, `run-fidelity.ts`, `table-preparation.ts`, `compiler/*`), `packages/idml-core/src/composer/index.ts` (currently regex-based XML rewriter, `FW-01-001`, fails closed on tables/footnotes/hyperlinks/partial runs, `FW-05-006`).
- **Open H3s & Dependencies:** `C:FW-0.4.2>FW-2.1.1` -> `FW-2.1.1` -> `FW-2.2.1`, `FW-2.3.1 -> FW-2.3.2`, `FW-2.4.1 -> FW-2.4.2`, `FW-2.5.1` -> `FW-2.6.1` (needs `FW-6.1.1` sanctioned corpus).
- **Disjoint File Ownership:** `packages/docx-core/src/**`, `packages/idml-core/src/composer/**`.
- **Proposed Quantitative Thresholds:** `100.0%` character-for-character and `sourceBlockId` ordering preservation across supported prose blocks (`0` silent prose rewrites); `100%` explicit fail-closed rejection/loss-accounting on unsupported constructs (`0` silent drops); `100%` XML AST round-trip well-formedness & order preservation in `rewriteStoryXml` (`fast-xml-parser` `preserveOrder`) replacing regex; `100%` unique citation/bookmark/note linkage fidelity on synthetic & authorized academic fixtures.
- **Owner-Held Resource Needed for `FW-2.6.1`:** Authorized representative academic `.docx` manuscripts (with tables, footnotes, citations, Unicode/Turkish diacritics, tracked changes).

#### Milestone D — Design DNA Extraction, Calibration & Explainable Retrieval (`H1.3`: `FW-3.1`..`FW-3.6`)
- **Current Codebase State:** `packages/design-dna/src/*` (`extractor/*`, `archetypes/*`, `eras/*`, `retrieval/*`, `planning-compat.ts`, `correctness-regression.test.ts` — 15 unit tests passing historically). Lacks real golden corpus rights/lineage (`FW-01-005`), held-out calibration, drift sensitivity bands (`FW-03-002`), and structural-vs-native tolerance manifest (`FW-03-003`).
- **Open H3s & Dependencies:** `C:FW-0.4.2>FW-3.1.1` -> `FW-3.1.1 -> FW-3.1.2` -> `FW-3.2.1` & `FW-3.3.1` -> `FW-3.4.1 -> FW-3.4.2` (needs `FW-6.1.1` corpus) & `FW-3.5.1` -> `FW-3.6.1`.
- **Disjoint File Ownership:** `packages/design-dna/src/**`, `packages/issue-planner/src/design-dna-adapter.ts`, `src/components/DesignDnaAndQualityViews.tsx`.
- **Proposed Quantitative Thresholds:** `0` cross-era leakage on selected-era constraint fixtures (`100%` era barrier enforcement); `100%` deterministic reproducibility of extracted geometry/typography/grid vectors (`sha256` identical across runs); held-out top-k archetype retrieval accuracy / MRR & calibrated uncertainty bands defined once Owner corpus is admitted (synthetic baseline vs real holdout clearly separated).
- **Owner-Held Resource Needed for `FW-3.4.2`:** Authorized real-magazine historical `.idml`/`.pdf` corpus with explicit era/publication metadata & usage rights.

#### Milestone E — Intelligent Layout, Pagination, Composition & Editorial Overrides (`H1.4`: `FW-4.1`..`FW-4.6`)
- **Current Codebase State:** `packages/issue-planner/src/*` (`article-classification.ts`, `budget-optimizer.ts`, `page-fit.ts`, `whole-issue-planner.ts`), `packages/story-flow/src/*` (`graph.ts`, `planning.ts`), `src/server/issue-composition-service.ts`, `src/server/story-flow-service.ts`, `src/components/{IssuePlannerView,LayoutWorkspaceView,EditableIssueComposerPanel,StoryFlowReviewPanel,StructuralGeometryInspector}.tsx`. Open PR #62 (`reviewed-section-transitions-20261107`) requires reconciliation before `FW-4.4.1`.
- **Open H3s & Dependencies:** (`C:FW-0.4.2>FW-4.1.1`, `C:FW-2.1.1>FW-4.1.1`, `C:FW-3.3.1>FW-4.1.1`) -> `FW-4.1.1 -> FW-4.1.2` -> `FW-4.2.1` (+ `FW-2.1.1`), `FW-4.3.1` (+ `FW-3.3.1`), `FW-4.4.1 -> FW-4.4.2` (+ `FW-1.3.2`) -> `FW-4.5.1` -> `FW-4.6.1` (+ `FW-3.6.1`, `FW-2.6.1`).
- **Disjoint File Ownership:** `packages/issue-planner/src/**`, `packages/story-flow/src/**`, `src/server/issue-composition-service.ts`, `src/server/story-flow-service.ts`, layout UI components.
- **Proposed Quantitative Thresholds:** `100%` `expectedVersion` optimistic-concurrency enforcement (`0` lost updates); `0` unapproved prose mutations; `100%` deterministic pagination/overset detection & active-Story (`Self="uc29"`) guard compliance; Turkish diacritics & hyphenation/BiDi metadata explicit verification (`FW-05-001/002`); measurable page-fit error reduction once native feedback (`FW-03-001`) is calibrated against real InDesign renders.

#### Milestone F — Publishing Quality Engine, Artifact Provenance & Human Review (`H1.5`: `FW-5.1`..`FW-5.6`)
- **Current Codebase State:** `packages/renderer-contracts/src/*` (`native-audit.ts`, `native-inspection.ts`, `proof-attestation.ts`), `src/server/artifact-store.ts` (narrow fix in PR #86/#87), `src/server/issue-composition-qc.ts` (`nativeLayoutVerified: false`), `src/server/production-output.ts`.
- **Open H3s & Dependencies:** `FW-5.1.1` (close `C:FW-4.1.2>FW-5.1.1` under `FW-4.1.2`), `FW-5.2.1`, `FW-5.3.1` (full provenance + offline verification bundle `FW-03-006` beyond PR #86/#87), `FW-5.4.1 -> FW-5.4.2` (print/visual/PDF/UA/CMYK/font-EULA checks, + `FW-1.5.1`), `FW-5.5.1` (human editorial review) -> `FW-5.6.1`.
- **Disjoint File Ownership:** `packages/renderer-contracts/src/**`, `src/server/artifact-store.ts`, `src/server/issue-composition-qc.ts`, `src/server/production-output.ts`.
- **Proposed Quantitative Thresholds:** `100%` tamper/corruption/orphan detection across `source`, `derivative`, and `report` objects (`0` silent pass on missing/corrupt SHA-256); `0` false `native-app-verified` labels on structural/mock outputs; `100%` explicit `NOT_TESTED` or blocking failure on missing CMYK/bleed/font-embedding (`fsType`)/PDF-UA checks until native proof verifies them.

#### Milestone G — Integrated Production Qualification, E2E & Final Release Acceptance (`H1.6`: `FW-6.1`..`FW-6.6`)
- **Current Codebase State:** `tests/e2e/{editorial,goal-g-workflows,job-progress,native-discovery-console}.spec.ts` + `tests/e2e/run.mjs`, `tests/local-corpus.test.ts` (local private corpus harness). Lacks sanctioned corpus (`FW-6.1.1`), fault-injected E2E (`FW-6.2.1`), security/recovery qualification (`FW-6.3.1`), real controlled journal pilot (`FW-6.4.2`), performance telemetry (`FW-6.5.1`), and Final Success Audit (`FW-6.6.1`).
- **Open H3s & Dependencies:** `FW-6.1.1` (corpus protocol — design can start early) -> `FW-6.2.1` & `FW-6.3.1` -> `FW-6.5.1`; (`FW-6.4.1` [`hard`], `FW-6.1.1` [`hard`], `FW-1.6.1..5.6.1` [`acceptance`], `exclusive-native-host` [`resource`]) -> `FW-6.4.2` (Owner-granted live journal pilot) -> `FW-6.6.1` (joins all `H1.0–H1.5` + `H1.6` acceptance edges).
- **Proposed Quantitative Thresholds (for Owner Approval):**
  - E2E reliability: `100%` pass across all Playwright E2E + accessibility (`@axe-core/playwright`, `0` critical/serious WCAG violations) + crash/fault-recovery scenarios.
  - Practical performance: baseline latency/memory telemetry established (proposed targets: deterministic DOCX+IDML ingest & structural composition `<= 5s` P95 on standard 48–96 page issue fixtures; `0` unbounded memory leaks across 20 sequential jobs).
  - Designer effort reduction: measured time/correction-count delta on controlled pilot (`FW-6.4.2`, proposed target `>= 30%` reduction in manual Story/style placement setup actions vs unassisted baseline, evaluated honestly by human designer without fabrication).
  - Final Success Audit (`FW-6.6.1`): `67/67` H3s, `168/168` edges, and `52/52` Swarm findings explicitly dispositioned, with separate truthful status reports for Engineering, Verification, Release, Native Publishing Qualification, and Representative Production Readiness.
- **Owner-Held Resources Needed:** Sanctioned representative magazine issue (`.indd`/`.idml`/`.pdf`), unpublished/representative manuscripts, and professional designer review availability for `FW-6.4.2` / `FW-6.6.1`.

#### Quarantined Optional Scope (`H1.7`: `FW-7.1`..`FW-7.6`)
- Strictly non-blocking (`0` edges into core `H1.0–H1.6`). Includes `FW-7.1.1` (JATS/Typst/Paged.js/UXP-first research), `FW-7.2.1` (adaptive editorial assistance), `FW-7.3.1` (cross-publication style reuse), `FW-7.4.1` (advanced typography/accessibility), `FW-7.5.1` (multi-channel EPUB/HTML5/JATS/LaTeX), `FW-7.6.1` (optional gate). **Not implemented unless Owner explicitly promotes scope.**

---

### 4.3 Repository-Native Verification Commands, Workspace Isolation & Disk-Aware Concurrency

**Repository-Native Commands (Verified from `origin/main` `package.json`, `bun.lock`, `.github/workflows/ci.yml`, `scripts/run-unit-tests.ts`):**
- **Package Manager & Install:** `bun install --frozen-lockfile` (Bun `1.4.0`; `bun.lock` authoritative; `--ignore-scripts` during untrusted/isolated baseline checks when appropriate; never assume `npm`).
- **Typecheck (`lint` script):** `bun run lint` -> runs `tsc --noEmit` *(Note: in this repo, `lint` is strictly TypeScript typechecking; do not conflate with ESLint or claim formatting/lint rules beyond `tsc --noEmit` + `git diff --check`)*.
- **Unit, Security & Contract Tests:** `bun run test` -> runs `tsx scripts/run-unit-tests.ts`, which via `git ls-files` discovers **all** `tests/*.test.ts` and `packages/*/src/**/*.test.ts` (including `packages/design-dna/src/correctness-regression.test.ts`), failing closed on ignored/missing/symlinked tests.
- **Focused Development Test:** `./node_modules/.bin/tsx --test <specific-test-file.ts>` during iterative development; full `bun run test` + `bun run lint` + `bun run build` at integration boundaries.
- **Production Build:** `bun run build` -> `vite build`.
- **Browser E2E (`@playwright/test` + `@axe-core/playwright`):** `bun run e2e` -> `node tests/e2e/run.mjs` (dynamically binds an ephemeral localhost `E2E_PORT` and runs Playwright; requires Chromium installed via `bunx playwright install chromium`).

**Isolated Git Workspace & Disk-Aware Concurrency Strategy (`~39 GiB` Free / `96%` Volume Used):**
1. **Reserve Floor:** Maintain a hard **`>= 20 GiB` free-space reserve** on `/System/Volumes/Data` at all times (matching `RUL-022`/`D-025`). Measure `df -k .` before every `bun install` or parallel worktree creation; pause heavy expansion if free space approaches `22 GiB`.
2. **Worktree Root & Isolation (`--git-common-dir` Guard):** Because `folioweave_teamwork_succession` shares `--git-common-dir = <CANONICAL_REPO_ROOT>/.git`, NEVER run `git worktree add` inside `folioweave_teamwork_succession` (doing so would mutate the preserved canonical `.git`, violating `D-024`/`RUL-032`/`RUL-065`). Instead, Phase 2+ MUST initialize a **separate dedicated clean clone** (e.g., `<LAB_ROOT>/repo`, outside `<CANONICAL_REPO_ROOT>` and `<CANONICAL_REPO_ROOT>-Orchestration-Lab/FW-H0-RUN-20261223-01/repo`), verify its `--git-common-dir` is independent, verify `origin` points to `Centaurioun/FolioWeave`, and spawn all linked task worktrees from that separate clone rooted at `origin/main` (`ae2ef266...`, or updated `main` after PR #87 if merged) or an explicitly authorized candidate commit (such as `b460a89d` for `FW-1.1.2`) — never from `1af2d370`.
3. **Exclusive Writer Ownership & Dependency Reuse:** Each active Worker holds an exclusive write-path lease (disjoint files) inside its own linked worktree. To avoid multiplying `~274 MiB` `node_modules` copies across `N` worktrees unnecessarily, limit concurrent *build/test-installed* worktrees to **`2–3` active `node_modules` trees** (keeping doc/contract-only worktrees dependency-free at `~20 MiB` each), and clean up *only* Teamwork's own newly created merged task worktrees after integration (never touching historical Codex/H0 worktrees!).
4. **Concurrency Envelope:** Scale dynamically based on actual task independence, exclusive path locks, disk headroom (`>= 20 GiB`), and independent Critic capacity: up to `3–4` parallel Workers on disjoint design/docs/package tasks, capped at `2` simultaneous `bun install`/`bun run test`/`e2e` executions to preserve RAM (`24 GiB`) and disk reserve, with `1+` independent Critic subagent reviewing sealed commits separately from Builders.

### 4.4 Explicit Owner Escalation & Delegated Authority Boundaries

- **Teamwork Autonomously Executes (Once Owner Approves Consolidated Plan):**
  - Phase 2 design-only contract tasks (`FW-1.1.2`, `FW-1.3.1`), downstream `FW-0.4.2` contract edges, Milestone A–G software engineering, synthetic fixtures, unit/contract/security/integration/E2E tests, isolated worktree integration candidates, and independent Critic reviews, advancing the dependency-ready frontier continuously without pausing for routine engineering choices or single-task completions.
- **Must Escalate to Owner (Hard Stops):**
  1. **Merging into `main`** or changing Draft PR status/visibility for release (e.g., PR #87 release decision).
  2. **Changing GitHub branch protections, rulesets, or repo permissions.**
  3. **Launching, dispatching to, or mutating native Adobe InDesign documents** (`FW-1.6.1`, `FW-6.4.2`) outside an explicit, separately scoped native pilot authorization.
  4. **Accessing new private corpora** (`tests/fixtures/local-private/`, `.local/test-corpus/`, unpublished manuscripts/magazines) or sending any private/editorial data to external APIs (`@google/genai`).
  5. **Installing material external infrastructure** (mandatory cloud/SaaS, InDesign Server, new privileged daemons) or changing fundamental architecture/non-negotiable invariants in `AGENTS.md`.
  6. **Destructive Git/filesystem operations** (`reset --hard`, `clean -fd`, `push --force`, modifying/deleting pre-existing dirty/quarantined worktrees).
  7. **Waiving acceptance criteria** or **activating optional `H1.7` scope**.

### 4.5 Phase 1 Owner Approval Gate & Section 24 First-Response Deliverable Format

Per `ORIGINAL_REQUEST.md` R1 & R3 and root `AGENTS.md` (Agent Communication Language), the Phase 1 Orchestrator's **First Response** to the Owner MUST pause before any source modification, Draft PR status change, merge, or native execution, and present:

1. **Concise Turkish (`Türkiye Türkçesi`) Executive Summary (Owner-Facing):**
   - Verified repository/PR identities & strict Phase 1 read-only compliance (all historical worktrees & InDesign 2027 untouched).
   - Bounded reconciliation outcome (`67` H3 tasks, `168` acyclic DAG edges, `52` Swarm findings; explicit resolution of `FW-0.1.2`, `FW-0.3.1`, `FW-0.4.1`, `FW-0.3.2`, `FW-5.1.1`).
   - Refreshed RR10 status & exact-identity PR #87 release proposal (`7fed8f01` / tree `0f3e3c01`, Draft -> Ready -> standard merge commit upon Owner approval).
   - Consolidated Phase 2 (`FW-1.1.2` + `FW-1.3.1` design-only contract work) and Milestones A–G execution plan (with `H1.7` quarantined, early controlled pilot prioritization, disk-aware concurrency, and repo-native verification).
   - Proposed binding quantitative evaluation thresholds across Milestones A–G and advance schedule of Owner-held resource requests (disposable editable INDD/IDML, golden magazine corpus, academic DOCX corpus, human designer review).
   - Explicit request for Owner approval of: (a) PR #87 release decision (independent of Phase 2 start), and (b) Consolidated Phase 1 plan + delegated Phase 2–G autonomous execution authority (within §4.4 hard-stop escalation boundaries).
2. **English Technical Reference Artifacts:**
   - Complete `SPEC.md` (reconciliation matrices, contract audit, RR10, DAG verification, Phase 2 specs, Milestones A–G contracts) and exact machine-readable verification evidence.
