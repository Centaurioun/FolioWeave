# SWARM-AUDIT-01 — Domain 01: Problem Discovery Report (v7 / Final Candidate)

- **Campaign:** `SWARM-AUDIT-01`
- **Domain:** `01-problem-discovery`
- **Author:** `pkg01-builder`
- **Pinned Baseline:** `Centaurioun/FolioWeave` @ `843dcdb4798126bd9f04c006ac994943386138be` (tree `7ed4b1e2d476e771062e96b17f4266901d6f7252`)
- **Accessed Date:** `2026-12-23`
- **Status:** Final Candidate v7 (all 6 Builder-Critic cycles passed; Cycle 6 score 9.400/10; awaiting Final Verifier)

## 1. Scope & Focal Question

**Focal Question:** What concrete, evidence-backed defects, architectural bottlenecks, workflow gaps, and unresolved research hypotheses affect FolioWeave Studio's core problem statement (human-in-the-loop magazine layout analysis, DOCX-to-IDML issue planning, Design DNA learning, and safe native InDesign integration) at pinned baseline `843dcdb4`?

**In Scope (Read-Only):**
- `source/AGENTS.md`, `source/README.md`, `source/DESIGN.md`, `source/package.json`
- `source/packages/` (`idml-core`, `docx-core`, `issue-planner`, `design-dna`, `story-flow`, `native-bridge`, `contracts`, `ai-provider`, `renderer-contracts`, `fixtures`)
- `source/src/` (`App.tsx`, `server/*`, `components/*`), `source/server.ts`, `source/tools/`, `source/tests/`
- `evidence/remote-baseline/BASELINE.json`, `evidence/open-pull-requests/OPEN-PRS.json`, `evidence/reconciliation/`

**Out of Scope:** Modifying `source/`, `evidence/`, `skills/`, or `report-publisher/`; running FolioWeave tests, builds, scripts, or Adobe InDesign; creating `FINAL-VERIFICATION.md`.

## 2. Method (Staged Discovery)

1. **Stage A (Independent Code & Contract Inspection):** Inspected `source/AGENTS.md`, `source/README.md`, `source/DESIGN.md`, `source/package.json`, `source/packages/*`, `source/src/*`, `source/tools/`, and `source/tests/` before consulting historical reconciliation ledgers. Recorded independent problem observations directly from source code and configuration.
2. **Stage B/C (Historical Reconciliation):** Inspected `evidence/remote-baseline/BASELINE.json`, `evidence/open-pull-requests/OPEN-PRS.json`, `evidence/reconciliation/FW-RECON-04-roadmap-ledger-68.md`, and `evidence/reconciliation/FW-RECON-05-branch-register.md`. Reconciled current observed code against the 68-task roadmap ledger, open PR inventory, and local branch register.

## 3. Summary of Findings (6 Total)

| ID | Type | Status | Confidence | Priority | Title |
|---|---|---|---|---|---|
| `FW-01-001` | `CONFIRMED_DEFECT` | `OBSERVED_CURRENT` | `HIGH` | `P1` | Offline IDML Story Composer uses regex-based XML parsing and rejects rich editorial markup |
| `FW-01-002` | `CONFIRMED_DEFECT` | `OBSERVED_CURRENT` | `HIGH` | `P1` | Package test glob (`tests/*.test.ts`) silently excludes in-package regression tests |
| `FW-01-003` | `SUSPECTED_DEFECT` | `HISTORICAL` | `MEDIUM` | `P2` | Native InDesign compatibility, calibration, and live host transport remain unverified in baseline |
| `FW-01-004` | `IMPROVEMENT` | `OBSERVED_CURRENT` | `HIGH` | `P2` | Monolithic `server.ts` (1,626 LOC) and `src/App.tsx` (1,035 LOC) increase change risk |
| `FW-01-005` | `RESEARCH_HYPOTHESIS` | `INFERRED` | `MEDIUM` | `P2` | Lack of authorized real-magazine golden corpus blocks Design DNA calibration and benchmarks |
| `FW-01-006` | `IMPROVEMENT` | `PRIMARY_SOURCE_SUPPORTED` | `HIGH` | `P1` | Seven open PRs and divergent local branches create integration drift against `main` |

## 4. Key Recommendations & Justified No-Change

1. **Prioritize Test Discovery Fix (`FW-01-002`):** Update `package.json` `scripts.test` to include `packages/**/*.test.ts` so in-package regression tests execute automatically.
2. **Replace Regex Story Rewriter Safely (`FW-01-001`):** Plan a DOM/AST-based XML Story rewriter (e.g., preserving untouched XML nodes via structured parser) while keeping the fail-closed security invariants.
3. **Triage Open PRs Before New Feature Work (`FW-01-006`):** Reconcile PRs #10, #34, #43, #45, and #62 (keeping #33 blocked as WIP/draft) before launching further parallel branches.
4. **No-Change Baseline on Real-Corpus Privacy Boundary (`FW-01-005`):** Do **not** relax `.gitignore` or commit real unpublished magazines to Git; pursue an authorized private out-of-Git golden corpus instead.

## 5. Skill & Independence Disclosures

- **External Skill Status:** `builder-critic-quality` is **NOT installed locally** in this workspace. Structured self-checks and JSON schema validation were performed directly in-session.
- **Execution Boundary:** No FolioWeave tests, builds, scripts, or Adobe InDesign processes were executed. Only read-only file inspection and Python JSON syntax/schema validation of `FINDINGS.json` were run.
- **Language Note:** `source/AGENTS.md` specifies Turkish for FolioWeave user-facing agent communication; this audit artifact is authored in English to match the `SWARM-AUDIT-01` campaign prompt and structured JSON schemas.

## 6. Unresolved Hypotheses

- Whether the historical native InDesign artifacts from PR #40/#42 reproduce cleanly under the current baseline (`843dcdb4`) and intended host transport (`FW-01-003`).
- Whether Design DNA era-separation and archetype ranking agree with professional editorial designers on a held-out multi-issue real corpus (`FW-01-005`).
- Exact semantic overlap between `codex/local-main-ticket-10min` / `feat/g1-*` unique patches and current `main` (`FW-01-006`).
