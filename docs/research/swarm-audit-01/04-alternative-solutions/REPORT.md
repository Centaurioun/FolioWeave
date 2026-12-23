# SWARM-AUDIT-01 — Domain 04: Alternative Solutions Report (v6)

- **Campaign:** `SWARM-AUDIT-01`
- **Domain:** `04` — Alternative Solutions
- **Author:** `pkg04-builder`
- **Date:** `2026-12-23`
- **Pinned baseline:** `Centaurioun/FolioWeave` @ `843dcdb4798126bd9f04c006ac994943386138be`
- **Status:** Final v6 (All 6 Builder-Critic cycles complete; Cycle 6 score: 9.275/10 PASS; ready for Final Verification)

## 1. Scope & Focal Question

**Focal question:** Should FolioWeave Studio remain a local React + Express + IDML/DOCX workbench with a planned Adobe InDesign UXP bridge, or would a simpler, established, competing, or complementary architecture (e.g., InDesign UXP-first, Typst/LaTeX/Paged.js/Vivliostyle/Scribus, JATS/XML-first academic pipeline, headless server, or explicit no-change baseline) deliver better editorial fidelity, lower maintenance cost, and smaller security/authority surface?

**Out of scope:** Running FolioWeave tests, builds, scripts, or Adobe InDesign; modifying `source/`, `evidence/`, `skills/`, or `report-publisher/`; fabricating runtime measurements or press-ready PDF proofs.

## 2. Method (Staged Discovery)

1. **Stage A (code/architecture first):** Read `source/AGENTS.md`, `source/README.md`, `source/DESIGN.md`, `source/package.json`, `source/packages/renderer-contracts/src/index.ts`, and directory listings of `source/packages/`, `source/src/server/`, and `source/tools/native-inspector/`.
2. **Stage B/C (prior reviews & reconciliation second):** Read `source/docs/reviews/2026-10-25-native-adapter-comparison.md` and `source/docs/reviews/2026-10-23-integration-evaluation/README.md`, reconciling prior evaluation baselines (`2cc7a43…`, `ab1cde5`) against the current commit (`843dcdb4798126bd9f04c006ac994943386138be`).

## 3. Summary of Findings

| ID | Type | Status | Priority | Confidence | Title |
|---|---|---|---|---|---|
| `FW-04-001` | `IMPROVEMENT` | `OBSERVED_CURRENT` | `P1` | `HIGH` | Explicit No-Change Baseline Is Viable for Structural Pre-Flight, Not Native Typesetting |
| `FW-04-002` | `IMPROVEMENT` | `PRIMARY_SOURCE_SUPPORTED` | `P1` | `MEDIUM` | Minimal FolioWeave-Owned Adapter vs. Nutria/Zach MCP Remains Unresolved Without Native Measurements |
| `FW-04-003` | `INNOVATION` | `INFERRED` | `P2` | `MEDIUM` | InDesign UXP-First Plugin Could Eliminate Local Express Server for Single-User Shops |
| `FW-04-004` | `RESEARCH_HYPOTHESIS` | `UNVERIFIED` | `P2` | `LOW` | Typesetting Engine Alternatives (Typst, LaTeX, Paged.js, Vivliostyle, Scribus) Trade Native `.indd` Fidelity for Reproducibility |
| `FW-04-005` | `IMPROVEMENT` | `INFERRED` | `P2` | `MEDIUM` | JATS/XML-First Intermediate Representation Is a Stronger Long-Term Contract Than Direct DOCX-to-IDML Mapping |
| `FW-04-006` | `CONFIRMED_DEFECT` | `OBSERVED_CURRENT` | `P2` | `HIGH` | `AGENTS.md` Module Boundary Inventory Drifts From Current `source/packages/` Layout (cross-ref: `FW-02-002`) |

## 4. Recommendations & Justified No-Change

1. **Retain current local workbench architecture for Phase A/A.5** (`FW-04-001`) while treating Adobe InDesign compatibility as `NOT TESTED` and keeping honest proof labels (`approximate-structural-idml`, `source-proof-pdf`, `not-configured`).
2. **Do not select Nutria or Zach MCP over a minimal FolioWeave-owned adapter yet** (`FW-04-002`). Execute the comparable measurement protocol from `2026-10-25-native-adapter-comparison.md` on a single exclusive InDesign host lock using a disposable synthetic derivative.
3. **Evaluate an InDesign UXP-first thin client** (`FW-04-003`) before building a multi-process local daemon, especially if single-user editorial teams do not need browser-only access.
4. **Update `AGENTS.md` module boundaries** (`FW-04-006`) to document `design-dna`, `native-bridge`, and `story-flow` alongside the existing 7 packages.

## 5. Skill, Tool & Independence Disclosures

- **Independence:** Single-agent initial draft (`pkg04-builder`). No edits were made to `source/`, `evidence/`, `skills/`, or `report-publisher/`.
- **Missing local skill:** `builder-critic-quality` is **NOT installed locally** in this environment; refinement cycles will be tracked explicitly in `REFINEMENT-LEDGER.md`.
- **Execution boundary:** Only read-only file inspection, directory listing, `git rev-parse HEAD`, and Python JSON schema validation of `FINDINGS.json` were performed.

## 6. Unresolved Hypotheses

- Native InDesign field accuracy, exact-target refusal counts, and source-immutability behavior for Nutria MCP vs. Zach Adobe MCP vs. FolioWeave-owned adapter remain unmeasured (`FW-04-002`).
- Designer acceptance of Typst/LaTeX/Paged.js/Vivliostyle/Scribus for non-`.indd` workflows has not been empirically tested (`FW-04-004`).
- Whether JATS/XML conversion preserves all Turkish editorial typography nuances (e.g., `İ/ı`, soft hyphens, inline overrides) better than the current DOCX subset is unverified (`FW-04-005`).
