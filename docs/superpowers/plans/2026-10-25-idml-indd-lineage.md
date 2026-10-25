# IDML-to-INDD Lineage Implementation Plan

> **For agentic workers:** Implement the approved user request in this isolated worktree. Use focused red/green test cycles and keep all native actions disabled.

**Goal:** Add an offline-only, immutable IDML-to-INDD lineage record, validator, and durable journal attachment that cannot authorize native work or native proof.

**Architecture:** Add strict lineage schemas and a pure evaluator in the native bridge package. Attach one validated record to an already successful native job through a dedicated hash-journal event, reusing the existing append-only store. No server endpoint or native adapter is added.

**Tech Stack:** TypeScript, Zod, Node test runner, existing `NativeJobStore` journal.

**Spec:** `docs/superpowers/specs/2026-10-25-idml-indd-lineage-design.md`

## Global Constraints

- Never overwrite source IDML; source and materialized IDML before/after hashes, sizes, and filesystem identities must match.
- Output must be a new `.indd` path and artifact ID, absent before the operation, with a unique single-link filesystem identity after it.
- Approval binds every source, derivative, materialization, output, plan, and operation field; stale or expired approval blocks validation.
- Host open/save claims stay explicitly untrusted; a filesystem hash never proves which document InDesign opened.
- Journal write uncertainty and stale writers fail closed; no retry is implied.
- No import, save, export, mutation, ticket, Adobe/UXP load, or proof promotion is implemented or executed.

## Review Focus

- Source bytes or inode drift between snapshots — source preservation regression.
- Existing output, same path/ID, hard link, or reused inode — output uniqueness regression.
- Approval digest, actor, expiry, or current plan mismatch — scope and stale-plan regressions.
- Host claim that conflicts with the authorized materialization/output paths — untrusted observation regression.
- Journal sync failure, replay corruption, duplicate record, or stale writer — durable attachment regressions.

---

### Task 1: Add lineage contract and evaluator

**Files:**
- Modify: `packages/contracts/src/index.ts`
- Create: `packages/native-bridge/src/idml-indd-lineage.ts`
- Create: `tests/idml-indd-lineage-contract.test.ts`

**Steps:**

- [ ] Write strict-schema tests for the full record and unknown-key rejection.
- [ ] Run the focused test and confirm it fails because the contract is absent.
- [ ] Implement bounded schemas and pure evaluation for approval/current-plan binding, monotonic timestamps, source/input immutability, output absence/uniqueness, filesystem identity, and untrusted host observations.
- [ ] Verify evaluator success is always untrusted and returns both live-operation flags as `false`.
- [ ] Run focused contract tests.

### Task 2: Attach one lineage record to the durable job journal

**Files:**
- Modify: `packages/contracts/src/index.ts`
- Modify: `src/server/native-job-store.ts`
- Create: `tests/idml-indd-lineage-journal.test.ts`

**Steps:**

- [ ] Write tests for successful append/replay, successful-job and identity binding, one-time attachment, stale-writer refusal, and injected journal-sync failure.
- [ ] Run focused tests and confirm the new event/API are absent.
- [ ] Add the additive job field and event type, a one-time `recordIdmlInddLineage` method, immutable event validation, and replay validation.
- [ ] Confirm append failure is not reported as durable success and the poisoned store refuses follow-up writes.
- [ ] Run focused journal tests.

### Task 3: Adversarial review and integration verification

**Files:**
- Modify: `tests/idml-indd-lineage-contract.test.ts`
- Modify: `tests/idml-indd-lineage-journal.test.ts`

**Steps:**

- [ ] Add cases for changed source hash/size/device/inode, changed materialized input, pre-existing output, duplicate artifact/path/inode, linked output, approval mismatch/expiry, stale plan, mismatched host path, stale journal projection, and failed persistence.
- [ ] Run the focused tests and review all failures.
- [ ] Run full tests, E2E, lint, build, whitespace and Git privacy checks.
- [ ] Request independent code and security review; fix actionable findings and repeat affected verification.
- [ ] Commit and open one focused PR; do not merge.
