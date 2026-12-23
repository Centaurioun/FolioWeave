# FolioWeave controlled execution handoff

**Directive:** `FW-HANDOFF-ANTIGRAVITY-01`
**Controller run:** `FW-H0-RUN-20261223-01`
**Prepared:** 2026-12-23
**Governance:** Throughput-First Orchestration v2 proposal `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f` (tree `e4646b76735e373e04616b8d93b577a0cd86c105`), proposed / NOT_RELEASED

## Purpose and product vision

FolioWeave Studio is a human-in-the-loop magazine layout analysis and issue-planning workbench. It is intended to help editorial teams inspect source material, plan issue structure, analyze IDML/layout evidence, and prepare safe publishing work while preserving authored prose and original bytes. Human review remains central. The project does not claim that structural previews are native InDesign rendering or that an unverified adapter can create native `.indd`/PDF proofs.

## Product architecture and maturity

The baseline is `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f` (tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`). It includes versioned contracts, deterministic IDML and DOCX packages, issue planning, renderer contracts, artifact storage, and a local Express/Vite workbench. Existing source and historical passing tests do not establish production/native acceptance. The run's initial clean baseline was `843dcdb4798126bd9f04c006ac994943386138be`; the first authorized release advanced `main` to the current baseline above.

The second report-orphan audit correction is accepted at its narrow implementation scope, and isolated integration `7fed8f013b3b92f4c73f01f2086d3766405e09be` (tree `0f3e3c01ca41a998467c8d9aba058f918b30ad0d`) is accepted at integration scope. Both remain unreleased. The main-release decision is pending explicit authorization. No PR is merged by this handoff.

## Current release evidence (RR10)

Read-only GitHub observations from the existing authorized session:

- `main`: `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f`, tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`; branch endpoint reported `protected=false`.
- `GET /repos/Centaurioun/FolioWeave/rules/branches/main`: `[]`.
- `GET /repos/Centaurioun/FolioWeave/rulesets?includes_parents=true`: `[]`.
- PR #87: base `main` at the exact current baseline, head `7fed8f013b3b92f4c73f01f2086d3766405e09be`, Draft, unmerged, GitHub state CLEAN/MERGEABLE. Its exact-head workflow 51391129957 and the listed CI rollup checks report success.
- Repository metadata reports merge-commit, squash, and rebase enabled; auto-merge disabled. PR #87 has no review submissions or review requests in the read-only query.
- The branch-protection detail endpoint returned HTTP 403. Its inaccessible detailed payload remains unknown. The accessible branch flag, effective-rules endpoint, rulesets endpoint, PR metadata and repository merge-method settings are recorded separately; `mergeable=true` is not itself release authorization.

The second release remains **AWAITING EXPLICIT RELEASE AUTHORIZATION**. Do not merge PR #87 or change its Draft state absent a separate successor directive.

## PRs and preserved candidates

Live open-PR inventory at handoff time is recorded in the ledger and GitHub. Key current work:

| PR | Exact purpose / state |
|---|---|
| #87 | Accepted isolated integration candidate, Draft/open/unmerged, head `7fed8f0…`; no merge authorized. |
| #86 | Narrow FW-5.3.1 report-orphan implementation, Draft/open/unmerged, head `f495bfd…`; accepted at scoped implementation evidence. |
| #81 | FW-1.1.2 R3 fixtures and receipts, Draft/open/unmerged, head `b460a89…`; component/design-model evidence accepted, shared-contract edge pending. |
| #83 | FW-0.4.2 artifact-contract qualification, Draft/open/unmerged, head `815098b…`; accepted compatibility subset only. |
| #74 | H0 orchestration ledger, Draft/open/unmerged, current pre-handoff head `7846cf4…`; this handoff branch is based on that ledger line. |
| #73 | Throughput-First Orchestration v2 proposal, Draft/open/unmerged, pinned proposal commit above. |
| #82, #84–85, #78–80, #76 | Existing Draft research/preflight/contract candidates; retain and inspect their exact PR records and scope before continuation. |
| #64–72 | Nine Swarm research publication Drafts; recommendations are conditional and are not implementation approval. |

Other historical open PRs include #10, #16, #33, #34, #43, #45 and #62. Do not assume their status, dependencies, or eligibility from this summary; the live PR inventory and owning branches are authoritative for current state. Preserve all branches and historical commits.

## Active and unfinished work

Authoritative per-task status for all 67 pinned H3 IDs is in [TASK-STATUS.json](TASK-STATUS.json). Its allowed status vocabulary is `ACCEPTED`, `IMPLEMENTED_NOT_RELEASED`, `PARTIALLY_QUALIFIED`, `DESIGN_IN_PROGRESS`, `PREFLIGHT_ONLY`, `READY`, `BLOCKED`, `PROPOSED`, `OPTIONAL`, and `UNKNOWN_OR_UNRECONCILED`; this is a transfer snapshot and does not change catalog state. The existing finding-level recommendations and mapped tasks are in [SWARM-STATUS.json](SWARM-STATUS.json). The successor frontier is [SUCCESSOR-FRONTIER.md](SUCCESSOR-FRONTIER.md).

- **FW-1.1.2:** R3 component tests (16/16) and synthetic design-model tests (6/6) have Builder and independent Critic evidence accepted at those scopes. `C:FW-0.4.2>FW-1.1.2` still needs a frozen exact contract, producer/consumer independently computed fingerprints and compatibility evidence. Contract Group 01 is authorized but unfinished.
- **FW-1.3.1:** read-only preflight findings are accepted as preliminary. `C:FW-0.4.2>FW-1.3.1` contract qualification and alternatives A/B/C with crash-window/recovery analysis are unfinished. No production implementation is authorized.
- **FW-0.4.2:** a narrow artifact audit compatibility subset has been accepted; complete contract matrix, other contract edges and this H3 exit remain open.
- **FW-5.3.1:** the narrow report-orphan correction and its isolated integration are accepted at scoped evidence. Full H3 exit remains open; release decision is separate.
- **FW-PARALLEL-FRONTIER-13:** A (FW-1.1.2 contract freeze), B (FW-1.3.1 contract/recovery design), H0 release coordination, and independent review were authorized. Stop/resume from their exact branch and ledger receipts; do not infer that the contract packages were completed.

## Accepted architectural decisions and safety boundaries

Preserve the root [AGENTS.md](../../../../AGENTS.md) invariants: never silently rewrite editorial prose; immutable source bytes and SHA-256; active-story validation before mutation; honest proof classification; Zod and fingerprint/version validation; archive/XML protections; private manuscript/font/credential Git hygiene. The governance proposal files are under `docs/orchestration/` at the pinned PR #73 commit. Preserve its typed dependency DAG and distinguish proposal status from accepted implementation.

No native InDesign launch, manipulation, or document write occurred in this handoff. Antigravity was not operated. No native dispatch, production approval implementation, protected-branch change, main merge, destructive cleanup, reset, clean, force-push, or worktree deletion is authorized. Originals and derivative/source artifacts remain protected. Unknown native-operation outcome must never be treated as safely stopped.

## Workspaces, incidents, and recovery restrictions

The controller used the isolated orchestration lab and dedicated task worktrees. Do not touch the canonical checkout `/Users/yusuf/Repos/FolioWeave` or quarantined shared clone root `/Users/yusuf/Repos/FolioWeave-Orchestration-Lab/FW-H0-RUN-20261223-01/repo`. The latter remains pinned to the initial baseline. Preserve pre-existing untracked `.trail` and `.fw-qualification` material.

The worktree inventory showed staged or dirty contents in older execution areas (including `clean-execution`, `fw-0.3.2-execution`, `fw-artifact-audit-remediation`, and preserved worktree-local trail data). These were not modified, reset, cleaned, or discarded. Consult the exact checkout `git status` before resuming. Current native Codex worker registry recorded completed workers; no active writer was reported. The Owner handoff did not authorize terminating processes or releasing uncertain resource leases. Confirm process quiescence and a fresh worker registry before any resumed write-capable work.

Previously recorded routing/publication uncertainty and recovery constraints remain in the append-only ledger and Problem Register. Do not infer remote facts from stale observations; verify live refs when the successor resumes. Do not overwrite a candidate or force-update any branch.

## Successor entry point

1. Read this handoff, `TASK-STATUS.json`, `SWARM-STATUS.json`, `SUCCESSOR-FRONTIER.md`, and final checkpoint `CHECKPOINT-0018.md`.
2. Verify this Draft PR and its exact head. Preserve the separate existing PRs and all candidate histories.
3. Obtain the Owner/Co-Owner's separate decision on the second main release. This document and RR10 evidence are not merge authorization.
4. Resume only the unfinished, already-authorized design packages after checking their current exact worktree/branch/dirty state, writer ownership, and the latest Co-Owner rulings.
5. Preserve substantive safeguards, typed dependencies, evidence-class distinctions, independent review, and explicit acceptance. Antigravity need not reproduce Codex-specific orchestration mechanics.

## Authoritative references

- Governance: PR #73 commit `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f`; `docs/orchestration/{ARCHITECTURE.md,OPERATIONS.md,TASK-CATALOG.json,TRACEABILITY.md,BASELINE.md,VIP-ADAPTATION.md,REFINEMENT-LEDGER.md,FINAL-VERIFICATION.md}` and `.agents/skills/folioweave-orchestrator/SKILL.md`.
- Run ledger: `docs/orchestration/runs/FW-H0-RUN-20261223-01/`, especially `CHECKPOINT-0017.md`, `CURRENT-STATE.json`, `DECISION-REGISTER.md`, `EVENT-LEDGER.jsonl`, `WORKER-REGISTER.json`, `PROBLEM-REGISTER.md`, and `H3-ADJUDICATION-RECEIPTS-01.md`.
- Native evidence: `FW-1.1.2/{AUTHORITY-LIFECYCLE-THREAT-DESIGN.md,THREAT-REQUIREMENT-CROSSWALK-v1.md,EXECUTION-RECEIPT-v1.md,EXECUTION-RECEIPT-v2.md,CONTRACT-RECEIPT-v1.md}` at the published PR #81 head.
- FW-1.3.1 preliminary findings: `FW-1.3.1-APPROVAL-CONSUMPTION-PREFLIGHT-01.md` in the ledger.
- Swarm original reports and consolidated assessment: PRs #64–72; the technical recommendation register is in the Audit Lab at `research-output/technical-adjudication/FINDING-DISPOSITION-REGISTER.json`.
- Root repository guidance: `AGENTS.md`, `README.md`, `DESIGN.md`, and `docs/workflows/local-research-workspace.md`.
