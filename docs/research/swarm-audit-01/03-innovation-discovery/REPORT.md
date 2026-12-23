# Domain 03: Innovation Discovery Report (SWARM-AUDIT-01)

- **Baseline Repository**: `Centaurioun/FolioWeave`
- **Pinned Commit**: `843dcdb4798126bd9f04c006ac994943386138be`
- **Tree SHA**: `7ed4b1e2d476e771062e96b6901d6f7252` (verified via `evidence/remote-baseline/BASELINE.json`)
- **Session Date**: `2026-12-23`
- **Author Role**: `pkg03-builder` (v6)

## 1. Scope & Focal Question

**Focal Question**: Which evidence-bounded, reversible, non-speculative innovations across layout intelligence, Design DNA provenance, geometry/archetypes, academic publishing workflows, DOCX fidelity, and native verification can meaningfully strengthen FolioWeave Studio without violating its core invariants (immutable source bytes, honest proof labeling, active/orphan story guards, deterministic validation, and local-only privacy)?

- **In Scope**: Read-only structural analysis of `source/` and reconciliation against `source/docs/` and `evidence/`.
- **Out of Scope**: Executing FolioWeave tests, builds, scripts, or Adobe InDesign; modifying `source/`, `evidence/`, `skills/`, or `report-publisher/`; claiming empirical performance or native compatibility.

## 2. `scientific-brainstorming` Invocation Record

- **Skill Read**: `<USER_SKILL_ROOT>/scientific-brainstorming/SKILL.md` (v1.4, MIT)
- **Claim Labeling Rules Applied**: Every finding separates **located evidence** (`observation`), **inference**, **assumption**, **prediction**, **idea** (`proposedChangeOrAlternative`), and **decision** status.
- **Outputs Treated as**: Candidate hypotheses and design proposals, **never** empirical findings or validated improvements.

## 3. Staged Discovery Method (Stage A vs. Stage B/C)

- **Stage A (Independent Generation — Before Historical Anchoring)**:
  Inspected `source/AGENTS.md`, `source/README.md`, `source/DESIGN.md`, and directory/source slices of `source/packages/`, `source/src/`, and `source/tools/`. Generated candidate innovations across all six domains prior to reading historical roadmaps or review logs.
- **Stage B/C (Evidence Check & Reconciliation)**:
  Inspected `source/docs/roadmap/FolioWeave_Roadmap_2026-11-07.json`, `source/docs/integration/docx-fidelity-2026-11-07.md`, `evidence/remote-baseline/BASELINE.json`, and `evidence/open-pull-requests/OPEN-PRS.json`. Reconciled Stage A ideas against already-merged packages, open PRs (#10, #16, #33, #34, #43, #45, #62), and documented `BLOCKED-NOT-TESTED` boundaries.

## 4. Findings Summary

| ID | Title | Type | Status | Priority | Confidence |
| --- | --- | --- | --- | --- | --- |
| `FW-03-001` | Native-Calibrated Page-Fit Feedback Tuple for Issue Planning | `INNOVATION` | `INFERRED` | `P2` | `MEDIUM` |
| `FW-03-002` | Explicit Drift-Threshold Sensitivity Bands for Design Era Partitioning | `INNOVATION` | `OBSERVED_CURRENT` | `P2` | `MEDIUM` |
| `FW-03-003` | Deterministic Structural-vs-Native Geometry Tolerance Manifest | `RESEARCH_HYPOTHESIS` | `INFERRED` | `P2` | `LOW` |
| `FW-03-004` | Verified Bookmark-Map Sidecar Contract for Academic DOCX Field References | `INNOVATION` | `OBSERVED_CURRENT` | `P1` | `HIGH` |
| `FW-03-005` | Single-Pass Wiring from DOCX Fidelity Compiler IR to Native Placement Ledger | `IMPROVEMENT` | `OBSERVED_CURRENT` | `P1` | `HIGH` |
| `FW-03-006` | Self-Contained Offline Verification Bundle for Native Proof Attestations | `INNOVATION` | `OBSERVED_CURRENT` | `P2` | `MEDIUM` |

## 5. Recommendations & Justified No-Change

- **Priority P1 (Near-Term, Offline-Safe)**: Advance `FW-03-004` (bookmark-map sidecar contract) and `FW-03-005` (single-pass compiler IR wiring). Both eliminate documented ambiguity/duplication purely offline with zero native host dependency.
- **Priority P2 (Medium-Term, Reversible)**: Prototype `FW-03-001`, `FW-03-002`, and `FW-03-006` as optional metadata/manifest extensions behind existing Zod schemas.
- **Justified No-Change on Native Execution**: Do **not** enable unreviewed Adobe InDesign automation, fabricated `.indd`/PDF exports, or automatic AI prose rewrites. Native compatibility remains `BLOCKED-NOT-TESTED`.

## 6. Skill & Independence Disclosures

- `scientific-brainstorming` was read and applied directly.
- **`builder-critic-quality` is NOT installed locally** in this environment; therefore, this package has not undergone automated `builder-critic-quality` linting. Independent adversarial critique is conducted through the swarm's Builder-Critic refinement cycles tracked in [REFINEMENT-LEDGER.md](REFINEMENT-LEDGER.md) (through Cycle 6, v6 final).
- Minority views and uncertainties are preserved in `counterarguments` and `limitations` of [FINDINGS.json](FINDINGS.json).

## 7. Unresolved Hypotheses

1. **Calibration accuracy of `FW-03-001`**: Unverified until authorized native InDesign overset measurements exist.
2. **Real-corpus sensitivity of `FW-03-002`**: Fixed thresholds (`2.0 mm` trim, `1.0 pt` body size, `1.5 pt` leading) have not been tested against multi-year real magazine archives.
3. **Geometry tolerance bounds of `FW-03-003`**: Remains a `RESEARCH_HYPOTHESIS` until golden IDML-to-native pairs are available.
