# SWARM-AUDIT-01 — Domain 07: Simplification & Technical Debt (v6)

- **Baseline:** `Centaurioun/FolioWeave` @ `843dcdb4798126bd9f04c006ac994943386138be`
- **Accessed Date:** `2026-12-23`
- **Quality Tooling Disclosure:** `builder-critic-quality` is **NOT installed locally** in this environment. Validation is performed via read-only source inspection and Python `json` schema/referential-integrity checks.

## Executive Summary

A read-only structural inspection of `source/packages/*`, `source/src/server/*`, `source/src/components/*`, `source/tools/native-inspector/*`, `source/server.ts`, `source/package.json`, `source/docs/`, and `evidence/` shows **35,889 lines** across the core code directories plus **1,626 lines** in `source/server.ts` and **114 files** under `source/docs/`.

The repository is rich in tests (`109` files in `source/tests/`) and safety-minded tooling, but carries clear, addressable simplification and technical-debt pressures:

1. **FW-07-001 (High):** Monolithic `source/server.ts` (1,626 lines, 48 Express registrations) mixes transport, dev-server hosting, uploads, and domain orchestration.
2. **FW-07-002 (High):** Inconsistent package boundaries — only **2 of 10** `source/packages/*` directories (`design-dna`, `story-flow`) declare a `package.json`; the other 8 are imported via deep relative paths.
3. **FW-07-003 (Medium):** Oversized monolithic files (`packages/contracts/src/index.ts` at 2,842 lines; `idml-core/src/index.ts` at 1,505 lines; `docx-core/src/index.ts` at 1,128 lines; `fixtures/src/index.ts` at 977 lines; four React views at 706–923 lines; `repository.ts` at 848 lines).
4. **FW-07-004 (Medium):** Five side-by-side UXP plugin bundles under `source/tools/native-inspector/` (`a4-read-only-candidate`, `channel-candidate`, `discovery-candidate`, `pilot`, `synthetic-fixture-creator`) alongside a 1,133-line `extendscript/folioweave-host-runtime.jsx` and 4 CLI scripts.
5. **FW-07-005 (Low):** Documentation sprawl (`114` files in `source/docs/`) mixing active specs with dated point-in-time reviews/plans without a single authoritative status index.

## Decomposition Failure Modes, Rollback Risks & Stakeholders

| Finding | Key Failure Mode During Refactor | Rollback / Mitigation | Primary Stakeholder |
| :--- | :--- | :--- | :--- |
| **FW-07-001** (`server.ts`) | Middleware ordering regressions (e.g., CORS/origin checks, `multer`, or Vite catch-all mounted out of order) when splitting the 48 Express registrations. | Keep one-router-per-PR, assert exact middleware registration order via route tests before merging. | Contributors & local server operators |
| **FW-07-002** (`packages/*`) | Path/workspace alias breakage or broken `tsx`/Vite resolution when adding `package.json` manifests to the remaining 8 packages. | Add `private: true` + `exports` incrementally without removing existing relative entrypoints until all callers migrate. | Contributors & build/CI maintainers |
| **FW-07-003** (god modules) | Circular imports or lost re-exports when splitting `contracts/src/index.ts` or large React views. | Preserve top-level barrel re-exports and split only under active churn. | Contributors & AI coding agents |
| **FW-07-004** (UXP bundles) | Removing a `*-candidate` directory still referenced by a pilot script or operator runbook. | Classify first (`active` vs `superseded`), verify zero `package.json`/doc references, archive before deleting. | Native InDesign operators & auditors |

## Prioritized Direction

*Note: `P1`/`P2`/`P3` prioritization reflects engineering judgment based on coupling and surface area rather than measured git churn or defect frequency.*

Prefer **small, reversible containment and boundary work** over rewrites:
- Keep Express `4.21.2`, Vite `8.3.0`, React `19.0.1`, and Zod `4.6.7`.
- Do **not** delete historical docs or `*-candidate` bundles blindly; classify and index first.
- Decompose `source/server.ts` into routers (`FW-07-001`) **first**, *before* introducing uniform `source/packages/*/package.json` manifests (`FW-07-002`), to avoid concurrent import churn across the same entrypoints.

See [FINDINGS.json](FINDINGS.json), [EVIDENCE.md](EVIDENCE.md), [ALTERNATIVES.md](ALTERNATIVES.md), and [REFINEMENT-LEDGER.md](REFINEMENT-LEDGER.md).
