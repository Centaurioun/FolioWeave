# Domain 02 — Improvement Discovery (v6)

- **Campaign:** `SWARM-AUDIT-01`
- **Role:** `pkg02-builder` (Independent Builder)
- **Baseline:** `Centaurioun/FolioWeave` @ `843dcdb4798126bd9f04c006ac994943386138be` (tree `7ed4b1e2d476e771062e96b6f725266901d6f7252`)
- **Date:** `2026-12-23`
- **Write scope:** `research-output/docs/research/swarm-audit-01/02-improvement-discovery/`

## 1. Scope & Focal Question

**Focal question:** Which concrete, high-leverage workflow improvements—spanning safety, clarity, measurability, maintainability, UX, preflight, MCP, and persistence/recovery—should FolioWeave prioritize on top of commit `843dcdb4798126bd9f04c006ac994943386138be`, without assuming the current architecture is fixed?

Hard boundaries observed: read-only inspection of `source/` and `evidence/`; no modifications outside this directory; no FolioWeave tests, builds, scripts, or InDesign executions.

## 2. Method (Staged Discovery)

- **Stage A (Source-first inspection):** Read `source/AGENTS.md`, `source/README.md`, `source/DESIGN.md`, `source/package.json`, `source/src/server/mcp/server.ts`, `source/src/server/mcp/stdio.ts`, `source/tools/native-inspector/preflight.ts`, `source/src/server/local-backup.ts`, `source/src/server/approval-store.ts`, `source/src/server/issue-composition-qc.ts`, and inspected directory layouts and line/route counts for `source/server.ts`, `source/src/server/repository.ts`, `source/src/App.tsx`, `source/packages/`, `source/tools/`, and `source/tests/`.
- **Stage B/C (Docs & evidence reconciliation):** Read `source/docs/integration/readonly-mcp-2026-11-07.md`, `source/docs/reviews/2026-10-23-improvement-opportunities.md`, `evidence/remote-baseline/BASELINE.json`, and `evidence/open-pull-requests/OPEN-PRS.json` to reconcile historical plans and open PRs against observed current code.

## 3. Findings Summary

| ID | Type | Status | Confidence | Priority | Title |
|---|---|---|---|---|---|
| `FW-02-001` | `IMPROVEMENT` | `OBSERVED_CURRENT` | `HIGH` | `P1` | Decompose monolithic `server.ts` (1,626 lines, 48 routes) and `App.tsx` (1,035 lines) into domain-scoped modules |
| `FW-02-002` | `IMPROVEMENT` | `OBSERVED_CURRENT` | `HIGH` | `P2` | Reconcile stale `AGENTS.md` instructions with current `README.md`, `package.json`, and persistent repository architecture |
| `FW-02-003` | `IMPROVEMENT` | `OBSERVED_CURRENT` | `MEDIUM` | `P2` | Add explicit `FOLIOWEAVE_DATA_DIR` / data-root preflight check to the read-only MCP STDIO entrypoint |
| `FW-02-004` | `IMPROVEMENT` | `OBSERVED_CURRENT` | `MEDIUM` | `P2` | Expose recorded PID and read-only inspection diagnostics when `acquireLocalDataLease` hits `EEXIST` |
| `FW-02-005` | `RESEARCH_HYPOTHESIS` | `HISTORICAL` | `MEDIUM` | `P2` | Reconcile 7 open PRs (mostly on stale bases) and historical `O-01..O-16` opportunities against current code |

## 4. Recommendations & Justified No-Change

1. **Prioritize `FW-02-001` (P1)** as a behavior-preserving refactor of route groups in `server.ts` and view routing/state slices in `App.tsx` to reduce change blast radius. **Cross-domain note (`FW-01-002`):** Before executing large refactors, close the test-glob gap in `package.json` (`tsx --test tests/*.test.ts` skips `packages/design-dna/src/correctness-regression.test.ts`) so regression checks cover `packages/` as well as `tests/`.
2. **Execute `FW-02-002` (P2)** as a low-cost documentation alignment PR updating `AGENTS.md` to reflect `bun@1.4.0`, persistent storage, and all 10 `packages/*` directories. *(Cross-domain deduplication note: overlaps directly with `FW-04-006` in Domain 04; treat as a single action item in final synthesis.)*
3. **Consider `FW-02-003` and `FW-02-004` (P2)** as narrow operational hardening improvements for local MCP operators and backup/restore recovery. For `FW-02-003`, GUI/MCP launcher users may not inspect `stderr`, so pair any `stderr` warning with a structured MCP diagnostic/error payload when `FOLIOWEAVE_DATA_DIR` is missing or uninitialized. For `FW-02-004`, provide clear non-developer recovery steps when `acquireLocalDataLease` hits `EEXIST` (check if the recorded PID is still running, stop all FolioWeave processes, then remove only the exact lock file), and note that `approval-store.ts` partial-write/crash-recovery behavior remains a separate follow-up inspection item.
4. **Defer `FW-02-005` (P2)** to dedicated PR triage/maintainer review before merging or closing stale branches; no speculative changes recommended here.
5. **Justified no-change:** `tools/native-inspector/preflight.ts` is intentionally a minimal 5-line opt-in read-only bundle inventory wrapper that does not launch InDesign. `src/server/mcp/server.ts` is intentionally capped to 2 read-only tools with strict Zod input/output schemas and bounded output limits (`100` projects / `200` files / `100` plans). Neither should be expanded without a separate security review.

## 5. Unresolved Hypotheses

- Whether splitting `server.ts` changes Express middleware ordering or loopback same-origin enforcement edge cases (requires running tests/E2E in an execution-permitted task).
- Whether PR #10 (`fix(security): bind approvals to confirmed plan Story targets`) or PR #43/#45 (DOCX Fidelity Compiler) are already partially superseded on `843dcdb4798126bd9f04c006ac994943386138be`.

## 6. Skill & Independence Disclosures

- **`builder-critic-quality` skill:** NOT installed locally in this environment; manual structured self-checks and Python JSON schema/integrity validation were used instead.
- **Independent execution:** No tests, builds, linters, or InDesign operations were run. Findings are based strictly on static read-only inspection of `source/` and `evidence/`.
- **Iterative review status:** This v6 report incorporates independent Critic reviews from Cycles 1–5 (`w1-critic-1` through `w1-critic-5`); full score and response history is tracked in `REFINEMENT-LEDGER.md`.
