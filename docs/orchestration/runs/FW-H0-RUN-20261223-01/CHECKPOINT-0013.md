# Checkpoint 0013 — Contract Evidence and Proposal Frontier

Run: FW-H0-RUN-20261223-01  
Authority: Co-Owner EXCHANGE-0022 / RUL-101–113 (including RUL-102 baseline recognition)  
Drafted: 2026-12-23 15:44 UTC
Updated: 2026-12-23 15:51 UTC

## Applied rulings and current baseline

- RUL-101 confirms released main baseline `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f`, tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`.
- RUL-103 accepts FW-0.4.1 preflight at `36c3e2b04d9f65f6da5f1dc6a9cc1fdc5cb158bf` and discharges its HARD edge to FW-0.4.2. PR #79 remains unmerged.
- RUL-104 accepts FW-5.1.1 static taxonomy design at original commit `06828f3cdbef32b210d4a8a8e83569f624640b3a`; RUL-105 keeps dependency-qualified H3 acceptance pending the FW-0.4.2 and FW-4.1.2 contracts.
- RUL-106–113 govern contract prioritization, bounded proposal/preflight work, rolling frontier, metadata reconciliation and no extra product/native/destructive work. RUL-102 explicitly recognizes the new product baseline/tree.

## Exact task receipts

1. **FW-0.4.2 artifact contract group** — worker commit `8cbd40a57a7380314584abeb6c6b16a8b59b3a3e`, tree `b2e1cd294235cf051c9e1c3c5aa751210d1d6f73`, one docs-only receipt atop exact main. Independent Critic PASS as preliminary evidence only. Existing v1 metadata/manifest/audit shapes are mapped; exact frozen matrix/digest and applicable baseline-bound compatibility/tamper receipts are missing. `C:FW-0.4.2>FW-5.3.1` remains OPEN.
2. **FW-1.1.1** — worker commit `e15fb1de851961985430c7d36447f6091337daf2`, tree `3205e120ecb9afc7a088882f8fd9b0a8734a3bc5`, one docs-only preflight receipt atop exact main. Independent Critic PASS as read-only preflight, not task acceptance. It distinguishes local pairing/store evidence from missing end-to-end consume/dispatch enforcement. FW-1.1.2 remains separate and has no implementation or native dispatch.
3. **FW-4.1.2 → FW-5.1.1 consumed contract** — H0 read-only assessment, Critic PASS as bounded assessment only (not task acceptance). Existing native inspection envelope carries geometry/story records; native audit report carries QC categories/severity/evidence; proof-attestation consumes the audit report. No paired FW-4.1.2 producer/consumer receipt or shared digest/fixture oracle was found. `C:FW-4.1.2>FW-5.1.1` remains OPEN. RUL-104 static acceptance stands; RUL-105 H3 acceptance remains pending.
4. **FW-5.3.1 proposal** — H0 docs-only proposal, Critic PASS after correcting one source-path description. It identifies conditional report-owner boundaries, exact source/test candidates and negative verification criteria. Product implementation remains unauthorized and blocked on both CONTRACT edges and paired fingerprints.

## Evidence class and preservation

All three H0/worker artifacts are local worktree evidence; none has been pushed or opened as a PR at this checkpoint. Worker branches are exact-baseline and their task worktrees retain untracked `.trail/.gitignore` entries. The shared root and canonical dirty checkout remain untouched. No product edits, dependency installs, tests, builds, native InDesign, Antigravity or destructive operations were performed for these receipts. No test pass is claimed.

## Frontier

- Complete: current exact FW-0.4.1 prerequisite disposition; read-only FW-4.1.2 consumed-contract assessment; FW-0.4.2 and FW-1.1.1 receipt drafts; FW-5.3.1 implementation-ready proposal; independent Critic review.
- Blocked: freeze paired FW-0.4.2/FW-5.1.1 producer-consumer contract fingerprints and compatibility fixtures; dependency-qualified FW-5.1.1 acceptance; FW-5.3.1 implementation.
- At the time this checkpoint was drafted, the next action was EXCHANGE-0023. EXCHANGE-0024 has since authorized executable edge qualification, dependency-refinement design, FW-1.1.2 threat fixtures and durable publication. Reconcile PR #74 after the current ledger delta receives a final independent review; preserve all reviewed candidate commits.

## EXCHANGE-0024 continuation

The Co-Owner recognized the preliminary FW-0.4.2 evidence and authorized executable edge qualification for `C:FW-0.4.2>FW-5.3.1`; exact frozen contract serialization/fingerprint, named AC01–AC10 fixture evidence and paired same-digest consumer receipt are now the target. One task-local frozen dependency install may be used only after checking exact baseline/lockfile, explicit worktree, disk headroom and protected 20 GiB reserve. Fixtures must state current behavior separately from expected future behavior. No product code may be changed to make qualification fixtures pass.

RUL-117 leaves `C:FW-4.1.2>FW-5.1.1` open for complete taxonomy acceptance; RUL-118 authorizes a narrow dependency refinement proposal comparing alternatives A/B/C, with B as the preferred starting point. No catalog edit is authorized. RUL-119 recognizes FW-5.3.1 proposal as preliminary; narrow report enumeration is separate from full task exit, and product write authorization remains withheld.

RUL-120 releases the exact FW-1.1.1 receipt for publication and direct review. RUL-121 authorizes an isolated FW-1.1.2 lifecycle design and executable TN01–TN12/positive-control fixture package; the package work is active, not yet completed. Production approval/API/native writes and InDesign remain forbidden. RUL-123 authorizes durable publication of independently reviewed exact evidence.

The ledger Critic found three first-pass reconciliation issues (missing RUL-102, stale D-039 proposal review state, and no final-review event); these were corrected. A second pass found the RUL-102 event-array omission and stale checkpoint/current-state timestamps; both were then corrected and the checkpoint update time refreshed.


EXCHANGE-0024 was received after the initial 15:44 UTC draft. The current-state timestamp is 15:51:43 UTC and the checkpoint update timestamp is 15:51 UTC; subsequent work must append a new event/checkpoint timestamp rather than silently changing these recorded observations.


Ledger successor review follow-up: RUL-102 event entry and timestamp consistency are corrected. FW-1.1.2 authorization is recorded as active work, not a completed package.
