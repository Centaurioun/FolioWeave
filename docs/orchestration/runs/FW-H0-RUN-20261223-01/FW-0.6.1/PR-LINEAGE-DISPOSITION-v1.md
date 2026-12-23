# FW-0.6.1 — Full Legacy PR & Lineage Triage Disposition (`v1`)

- **Task:** `FW-0.6.1` (*Resolve lineage and competing PR work*)
- **Run:** `FW-H0-RUN-20261223-01`
- **Evaluated Date:** `2026-12-23`
- **Verified Product Baseline (`main`):** `9888ea27c6b87924d98a30f2cc9e477c3ed92a1d` (tree `0f3e3c01ca41a998467c8d9aba058f918b30ad0d`)
- **Prior Baselines in Run:** `843dcdb4798126bd9f04c006ac994943386138be` (run start) → `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f` (post-PR `#77` `FW-0.3.2`) → `9888ea27c6b87924d98a30f2cc9e477c3ed92a1d` (post-PR `#87` `FW-INTEGRATION-02`)
- **Governance Pin:** `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f` (PR `#73`, `PROPOSED / NOT_RELEASED`)
- **Machine-Readable Companion:** [PR-LINEAGE-MATRIX-v1.json](PR-LINEAGE-MATRIX-v1.json)
- **Execution Mode:** Read-only `git log`, `git merge-base`, `git diff`, `gh pr view`, and `gh api` inspection. **Zero** production code edits and **zero** remote PR closures, merges, or branch mutations performed.

---

## 1. Executive Summary & Dependency Posture

This disposition evaluates **33 pull requests** against current `main` (`9888ea27`): all **29 currently open PRs** (`#10, #16, #33, #34, #43, #45, #62, #63–#74, #76, #78–#85, #88`) plus **4 recently merged PRs** (`#75, #77, #86, #87`), alongside the **16 historical improvement opportunities** (`O-01..O-16`, `FW-02-005`).

| Disposition Class | Count | PR Numbers | Maintainer Rule |
|---|---:|---|---|
| `ALREADY_SUPERSEDED_BY_MAIN` | 4 | `#16, #34, #43, #45` | Do NOT merge or blindly reapply; close/archive as superseded on `main`. |
| `ACTIVE_CANDIDATE_RECONCILE` | 3 | `#10, #33, #62` | Do NOT merge wholesale; follow per-PR reconciliation & preflight gates below. |
| `DOCUMENTATION_OR_LEDGER_DRAFT` | 22 | `#63–#74, #76, #78–#85, #88` | Retain as research/governance/ledger/receipt evidence; do not merge to `main` as product code. |
| `SUPERSEDED_BY_MERGED_INTEGRATION` | 2 | `#75` (via `#77`), `#86` (via `#87`) | Subsumed by merged integration PRs; GitHub auto-marked both `MERGED`. |
| `MERGED_ON_MAIN` | 2 | `#77, #87` | Already integrated and merged onto `main` (`ae2ef266`, `9888ea27`). |
| **Total** | **33** | — | — |

**Typed Dependency Unblock:** Completing `FW-0.6.1` satisfies the `hard` prerequisite `FW-0.6.1 --hard--> FW-0.7.1` (*Bounded modularity and documentation*) and the `soft` link `FW-0.6.1 --soft--> FW-0.2.1` (*Adjudicate research and historic tasks*), while keeping `FW-0.6.1 --acceptance--> FW-6.6.1` traceable to release governance.

---

## 2. Detailed Triage: Legacy Open PRs (`#10, #16, #33, #34, #43, #45, #62`)

### 2.1 `ALREADY_SUPERSEDED_BY_MAIN`

1. **PR #43 (`feat/docx-fidelity-compiler-goal-d`, head `1c06f774cc12d0aa917bdafc8517f6d4a4dddf76`)**
   - **Git Ancestry:** `git merge-base --is-ancestor 1c06f774 main` is **TRUE**. Merged into `main` via PR `#50` (`fb073d6d` / `9a7c2d1`) and also superseded in its own linear stack (`39 -> 43 -> 45`) by PR `#45` (`5081a84c`).
   - **File Overlap (`6/6` on `main`):** `packages/docx-core/src/compiler/{docx-fidelity-compiler.ts,ir-types.ts,loss-accounting.ts,placement-planner.ts}`, `packages/docx-core/src/index.ts`, `tests/docx-fidelity-compiler.test.ts`.
   - **Disposition:** Do not merge; safe to close as already landed via PR `#50`.

2. **PR #45 (`codex/docx-placement-formatting-review`, head `5081a84c63649dca64069287fcd9f2086ea6533d`)**
   - **Git Ancestry:** `git merge-base --is-ancestor 5081a84c main` is **TRUE**. Merged into `main` via PR `#50` (`fb073d6d` / `9a7c2d1`). Also cited in `FW-03-005` / `FW-09-003` as superseding `#43`.
   - **File Overlap (`4/4` on `main`):** `packages/docx-core/src/compiler/{docx-fidelity-compiler.ts,loss-accounting.ts,placement-planner.ts}`, `tests/docx-fidelity-compiler.test.ts`.
   - **Disposition:** Do not merge; safe to close as already landed via PR `#50`.

3. **PR #34 (`goal/e-article-classification-2026-10-26`, head `08c5b9c7c8b8c77d17ab66fcc417834bb1d05d5a`)**
   - **Git Ancestry:** NOT an ancestor (`merge-base` `1ab5b96a`), **semantically and file-level superseded** by PR `#48` (`f35a2a8e`) and PR `#52` (`205400bd`) + PR `#61` (`843dcdb4`) on `main`.
   - **File Overlap (`3/3` on `main`, diverged):** `packages/issue-planner/src/article-classification.ts`, `packages/issue-planner/src/index.ts`, `tests/issue-planner-article-classification.test.ts` (`216 insertions, 1432 deletions` comparing `#34` back against `main`!). Package 6 retained legacy report projections and deliberately changed `Normal`-body certainty semantics.
   - **Disposition:** Do not merge or reapply (would regress Package 6); safe to close.

4. **PR #16 (`docs/chatgpt-handoff-2026-10-25`, head `9e5b1c2863a2086439ca7be9a882bbe8cb920579`)**
   - **Git Ancestry:** `merge-base` `4603287c` (PR `#14` / `#15` era). Adds 3 files under `docs/handoffs/`.
   - **Disposition:** Historical snapshot superseded by PR `#47`, `docs/integration/pr-consolidation-2026-11-07.md`, `main` (`9888ea27`), and PR `#88`. Retain branch history or close without merging.

### 2.2 `ACTIVE_CANDIDATE_RECONCILE`

5. **PR #62 (`codex/reviewed-section-transitions-20261107`, head `6aa2ea8adf7a0bbc26ce454a747837f4b9b539a5`, base `843dcdb4`)**
   - **Scope:** Implements server-authoritative `preview -> explicit confirmation -> apply` editorial section transitions (`move`, `split`, `merge`, `retire`) atop PR `#61`'s persistent section constraints.
   - **Exact File Inventory (16 files):**
     - **11 overlapping files on `main` (0 commits between `843dcdb4` and `9888ea27` — ZERO textual conflict):**
       `packages/contracts/src/index.ts`, `packages/issue-planner/src/index.ts`, `server.ts`, `src/App.tsx`, `src/components/IssuePlannerView.tsx`, `src/lib/api.ts`, `src/server/repository.ts`, `tests/e2e/editorial.spec.ts`, `tests/editorial-review-navigation.test.ts`, `tests/issue-section-constraints-update.test.ts`, `tests/section-constraints-api.test.ts`.
     - **4 new product/spec/test files:**
       `docs/superpowers/specs/2026-11-07-reviewed-editorial-section-transitions.md`, `packages/issue-planner/src/section-transitions.ts`, `src/components/SectionTransitionPanel.tsx`, `tests/section-transitions.test.ts`.
     - **1 unintended non-product artifact committed on branch:**
       `.trail/learnings/2026-11-07-unlocking-a-section-does-not-authorize-centaurioun.md` (must be stripped before any reconciliation PR).
   - **Remaining Requirements for `FW-4.4.1` (*Preflight: Composition and job lifecycle*):**
     1. **Hygiene & Re-base:** Re-anchor onto `main` `9888ea27` (which added `FW-0.3.2` full test discovery and `FW-5.3.1` report-orphan audit) and drop `.trail/learnings/2026-11-07-unlocking-a-section-does-not-authorize-centaurioun.md`.
     2. **Boundary Separation (`FW-4.4.1` vs `FW-4.4.2`):** Explicitly separate editorial plan-transition persistence (`#62` — versioned `VersionedIssuePlan` manifest save) from durable composition/job lifecycle (`FW-4.4.2` — idempotent composition jobs, crash-recovery reconciliation, XML/IDML QC boundaries).
     3. **Contract & Negative-Case Qualification:** Assemble `FW-4.4.1` preflight receipt covering `C:FW-0.4.2>FW-4.4.2` schema alignment and negative cases: stale `expectedVersion`, retired `sectionId` reuse, compound unlock+constraint edit via ordinary `PATCH` (tested in `tests/issue-section-constraints-update.test.ts`), dirty-draft guard in UI, and composition/Story Flow staleness invalidation after a section transition.
     4. **Post-`FW-0.3.2` Verification & Review:** Re-run full unit + package tests (`npm test`), `npm run lint`, `npm run build`, `tests/e2e/editorial.spec.ts`, and obtain independent Critic review + explicit successor authorization before merging.

6. **PR #10 (`fix/g0-policy-binding-confirmation`, head `21c78913cca3f12286acdccbfc1d970a7645b6a6`, merge-base `9b35a443`)**
   - **Exact File Overlap (`2/2` on `main`):** `server.ts`, `tests/server-approval.test.ts`.
   - **Lineage Status:** Commit `0aec645` (persisted `articleId`/`fileId`/`storyId` target binding check in `buildApprovalScope`) was **already transplanted** to `main` via PR `#54` (`3fe5c7f2` / `3d7ac0c`). Commit `21c7891` (requiring a paired local-identity session cookie on every structural `POST /api/issue-plans` and `PATCH /api/issue-plans/:planId` confirmation) was **deliberately withheld** by PR `#54` because it caused 2 Composer/a11y E2E failures and conflicts with current Composer workflow.
   - **Disposition:** Do NOT merge wholesale. Reconcile only as a narrow security scope decision under `FW-0.8.1` / `FW-1.1.2` / `FW-1.3.1` (confirm whether any `0aec645` target-binding invariant is missing on `9888ea27` and decide explicitly whether structural confirmation needs session auth; otherwise close).

7. **PR #33 (`integration/nutria-mcp-gateway-2026-10-25`, Draft, head `3f81de6b02b3385f372b70e9acb8ef9cd46b9360`, merge-base `1ab5b96a`)**
   - **Exact File Inventory (21 files):** `tools/indesign-mcp/*` (including 11,927-line `tool-inventory.json`), `tests/indesign-mcp-*.test.ts`, `docs/integrations/nutria-indesign-mcp.md`, `docs/roadmap/FolioWeave_Roadmap_2026-10-26.*`, `README.md`, `package.json`.
   - **Overlapping `main` Files (`3/21`, heavily diverged):** `README.md`, `package.json`, `docs/roadmap/FolioWeave_Roadmap_2026-10-26.json`.
   - **Trust-Boundary Distinction:** `main` already ships the **outbound read-only STDIO MCP facade** (`PR #51`, `src/server/mcp/`). PR `#33` is a separate **inbound Nutria InDesign MCP gateway** blocked by external dependencies: authenticated upstream transport, 193/197 unreviewed tool handlers, unresolved `font_list` runtime error, upstream `npm audit` (22 findings), and real Adobe InDesign host authorization (`FW-0.9.1`, `FW-1.2.2`, `FW-1.6.1`).
   - **Disposition:** Keep parked/blocked; never merge wholesale or conflate with `src/server/mcp/`.

---

## 3. Swarm, Orchestration & Recently Merged PRs (`#63–#88`)

### 3.1 `SUPERSEDED_BY_MERGED_INTEGRATION` & `MERGED_ON_MAIN` (`#75, #77, #86, #87`)

- **PR #77 (`ec5c6adc`, `MERGED` into `main` at `ae2ef266` on `2026-12-23T15:17:50Z`)** & **PR #75 (`d21c5f9c`, `FW-0.3.2`)**:
  `#75` was integrated via `#77`; all 3 files (`package.json`, `scripts/run-unit-tests.ts`, `tests/test-discovery-regression.test.ts`) are on `main` (`9888ea27`), remediating `FW-01-002` / `FW-09-001`. GitHub automatically marked `#75` `MERGED` at `15:17:52Z`.
- **PR #87 (`7fed8f01`, `MERGED` into `main` at `9888ea27c6b87924d98a30f2cc9e477c3ed92a1d` on `2026-12-23T19:07:41Z`)** & **PR #86 (`f495bfd9`, `FW-5.3.1` narrow remediation)**:
  Commit `f495bfd9` (`#86`) is the direct parent of integration commit `7fed8f01` (`#87`). When `#87` merged to `main` at `9888ea27`, GitHub automatically marked `#86` `MERGED` (`2026-12-23T19:07:43Z`, `mergeCommit: 7fed8f01`). All 3 files (`src/server/artifact-store.ts`, `tests/artifact-store.test.ts`, `tests/local-application-backup.test.ts`) are on `main`. Note: only the narrow report-orphan audit fix landed; full `FW-5.3.1` H3 exit (hash/provenance/reviewer records & tamper-negative tests) remains open.

### 3.2 `DOCUMENTATION_OR_LEDGER_DRAFT` (`#63–#74, #76, #78–#85, #88`)

- **PR #63 (`416f0995`, 8 files):** `SWARM-AUDIT-01` campaign protocol/manifests (`docs/research/swarm-audit-01/00-campaign-manifest/*`).
- **PRs #64–#72 (6–8 files each under `docs/research/swarm-audit-01/01..09-*`):** Nine Swarm research publication Drafts; recommendations only (not implementation approval). PR `#72` (`d633d228`) carries `FW-09-005` publication validation & provenance.
- **PR #73 (`ed0cf3ec`, 9 files):** Throughput-First Orchestration v2 governance proposal (`.agents/skills/folioweave-orchestrator/SKILL.md` & `docs/orchestration/*`), `PROPOSED / NOT_RELEASED`.
- **PR #74 (`7846cf40`, 30 files):** H0 qualification run ledger (`docs/orchestration/runs/FW-H0-RUN-20261223-01/*`), base branch for `#88`.
- **PR #76 (`cdfb5d7c`, 7 files):** Preliminary `FW-0.4.2` matrix evidence on `843dcdb4`; artifact-group edge re-executed on `ae2ef266` in PR `#83`; full `FW-0.4.2` matrix remains open.
- **PR #78 (`7974df9a`, 1 file):** `FW-5.1.1` static taxonomy qualification receipt (`RUL-104` static acceptance; full H3 pending `FW-0.4.2` & `FW-4.1.2`).
- **PR #79 (`36c3e2b0`, 1 file):** `FW-0.4.1` preflight closure receipt (`RUL-103` accepted; explicitly not to be merged to `main`).
- **PR #80 (`7e4a85d0`, 2 files):** `FW-1.1.1` approval preflight receipt (`RUL-134` accepted).
- **PR #81 (`b460a89d`, 7 files):** `FW-1.1.2` R3 authority lifecycle design, receipts, and 2 isolated fixture test files (`tests/fw-native-authority-design-model.test.ts`, `tests/fw-native-authority-threat-qualification.test.ts`). Component/model evidence accepted under `RUL-173`; `C:FW-0.4.2>FW-1.1.2` (`AC-NATIVE-01..05`) remains open — do not merge until contract edge closes.
- **PR #82 (`8e1bd070`, 1 file):** `FW-4.1.2 -> FW-5.1.1` QC dependency refinement proposal (Alternative B selected under `RUL-132`).
- **PR #83 (`815098b5`, 10 files):** `FW-0.4.2` artifact-group qualification (`artifact-contract.compat.test.ts` under `docs/orchestration/`). Compatibility subset accepted under `RUL-169`; full `FW-0.4.2` remains open.
- **PR #84 (`e5838d40`, 1 file):** `FW-4.1.2` consumed-contract assessment.
- **PR #85 (`4f82f11f`, 2 files):** `FW-5.3.1` remediation proposal (narrow report-orphan remediation was subsequently executed in `#86` and merged via `#87`; retain `#85` as design record only).
- **PR #88 (`fa38b6fe`, 8 files, base `#74`):** Antigravity `/teamwork` administrative handoff snapshot (`docs/project/handoffs/2026-12-23-antigravity-teamwork-handoff/*` + `CHECKPOINT-0018.md`).

---

## 4. Historical Opportunities Reconciliation (`O-01..O-16`, `FW-02-005`)

Referenced in `docs/reviews/2026-10-23-improvement-opportunities.md` and `FW-02-005` (PR `#65` / `SWARM-STATUS.json`), evaluated against `main` (`9888ea27`):

| ID | Opportunity | Status on `main` (`9888ea27`) | Mapped H3(s) | Present Evidence & Remaining Gap |
|---|---|---|---|---|
| `O-01` | Archive Intelligence / multi-file ingestion | `PARTIAL` | `FW-3.1.1, FW-0.8.1` | Manifest/artifact/backup stores exist; 50-issue resumable batch ingestion & linked resource inventory incomplete. |
| `O-02` | Publication lineage and design-era detection | `PARTIAL` | `FW-3.4.1, FW-3.4.2` | `packages/design-dna/src/` on `main` (PR `#55`); real multi-era corpus calibration blocked (`FW-01-005`, `FW-03-002`). |
| `O-03` | Canonical page geometry + transform provenance | `PARTIAL` | `FW-1.2.2, FW-3.2.1` | Synthetic affine/group math verified (`PR #18`); native InDesign ground truth unrun (`FW-01-003`). |
| `O-04` | Style-cascade resolution and overrides | `PARTIAL` | `FW-3.2.1, FW-3.4.2` | Static IDML style extraction present; native typography cascade verification awaits authorized corpus. |
| `O-05` | Page/spread archetype mining | `PARTIAL` | `FW-3.3.1, FW-3.4.2` | Archetype UI/scaffolding exists; real-corpus clustering and approval curation uncalibrated (`FW-01-005`). |
| `O-06` | Grounded visual pairing IDML ↔ PDF | `PLANNED` | `FW-5.4.1, FW-5.4.2` | Contracts only (`packages/renderer-contracts/src/`); no rasterized IDML-vs-PDF diffing or golden pairs on `main`. |
| `O-07` | Manuscript semantic/run graph | `PARTIAL` | `FW-2.1.1..2.4.2` | DOCX Fidelity Compiler (`PR #50`) on `main`; offline Story Composer rejects rich markup & native round-trip unverified (`FW-01-001`, `FW-05-006`). |
| `O-08` | Editorial style mapping assistant | `PARTIAL` | `FW-2.6.1, FW-3.4.2` | Compiler style/role hints exist; interactive Word→InDesign mapping & native Place baseline unverified. |
| `O-09` | Layout pattern retrieval and abstention | `PARTIAL` | `FW-3.5.1, FW-4.3.1` | Strict no-match abstention enforced (`PR #52/#56/#57`); real-spread precision/recall uncalibrated without corpus. |
| `O-10` | Constraint-aware issue planner | `PARTIAL` | `FW-4.4.1, FW-4.4.2, FW-4.5.1` | Persistent section constraints (`PR #61`) & Story Flow (`PR #58/#60`) on `main`; reviewed transitions (`PR #62`) await `FW-4.4.1`; native fit `heuristic-unmeasured`. |
| `O-11` | Copy-fitting trial loop | `BLOCKED_EXTERNAL` | `FW-4.6.1, FW-1.6.1` | Blocked on authorized local Adobe InDesign host for live overset measurement & derivative copy-fit loop. |
| `O-12` | Evidence-based visual QA | `PARTIAL` | `FW-5.1.1, FW-5.4.2` | Audit/proof schemas exist (`PR #21/#49`); visual PDF diffing, PDF/X-6, PDF/UA-2, and CMYK/ICC preflight absent (`FW-05-003/004`, `FW-08-003`). |
| `O-13` | Review and correction capture | `PLANNED` | `FW-6.5.1, FW-7.2.1` | Approval store exists; structured designer correction-learning events & held-out validation unimplemented. |
| `O-14` | Human-controlled agent tools / MCP | `PARTIAL` | `FW-0.9.1, FW-1.2.2` | Outbound read-only STDIO MCP (`PR #51`, `src/server/mcp/`) on `main`; `FW-02-003` preflight & inbound Nutria (`PR #33`) remain open/blocked. |
| `O-15` | Project data privacy and durable storage | `PARTIAL` | `FW-0.8.1, FW-5.3.1` | Backup/restore, AI consent, and report-orphan audit (`PR #53`, `PR #87`) on `main`; pairing rate-limit (`FW-06-002`), PID lease diagnostics (`FW-02-004`), app backup encryption (`FW-06-003`), & multi-process lock (`FW-06-005`) open. |
| `O-16` | Reference UI/design contract | `PARTIAL` | `FW-6.1.1, FW-6.2.1, FW-0.7.1` | `DESIGN.md` & 22+ E2E specs on `main`; `App.tsx` monolith decomposition (`FW-01-004`, `FW-07-001/003`) & WCAG/RTL gaps (`FW-05-001/003`) open. |

*(Full machine-readable matrix in [PR-LINEAGE-MATRIX-v1.json](PR-LINEAGE-MATRIX-v1.json).)*
