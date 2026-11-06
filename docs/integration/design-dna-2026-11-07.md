# Package 5 / Design DNA integration record — 2026-11-07

## Scope and baseline

This is the focused completion of the remaining internal correctness work from the 2026-11-07 consolidation checkpoint. It integrates the complete original PR #41 feature commit `6b3d5a0fee3323a2eef61cb0fe9ecc3f8db3670c` onto verified `main@ab938f999c0799dce09c4cb075d7f835bc53569e`, preserving the original commit as an ancestor. PR #52 remains a separate offline-planning candidate. No main merge, PR #49–#54 branch change, native publishing, private corpus access, or Adobe operation occurred.

## Six bounded refinement phases

1. **PR/checkpoint reconciliation — complete.** Re-read the PR #54 consolidation report and roadmap, then re-fetched live main, #41 and #52. The main SHA and original #41/#52 heads matched the recorded checkpoint. The legacy dirty checkout was preserved.
2. **Geometry and measurement correctness — complete for available source evidence.** Unknown, invalid or raw-only page bounds remain unavailable; explicit world bounds retain offsets. Frame geometry is accepted only with resolved transforms, exact page ownership and rectilinear polygon evidence. Page margins are unknown because current inspection records do not carry margin-guide measurements. Occupancy and whitespace clip rectangles to page bounds and union overlaps independently per page; ambiguous ownership, overlapping page bounds and non-rectilinear transformed frames make affected metrics unavailable.
3. **Provenance, typography and chronology — complete for the offline model.** Typography uses only styles explicitly referenced by active visible document stories. Missing family, point size and leading remain absent and are identified by `measurementAvailability`. Synthesized rules require distinct source hashes with complete agreeing observations; source references accompany support counts and confidence remains explicitly uncalibrated. Era partitioning requires a unique caller-supplied chronology and complete measured comparison fields; filenames and input order are never used as chronology.
4. **Adversarial/fail-closed tests — complete.** Regressions cover missing and invalid page bounds, offset world coordinates, rotated geometry, overlapping/out-of-bounds frames, ambiguous page assignment, missing/unapplied typography, zero or contradictory support, duplicate sources, missing/duplicate chronology, explicit unknown measurements, and non-promotion of unverified archetypes. Four checkpoint examples first failed on the unmodified #41 candidate (A4 fallback, one-point clamp, Minion Pro fallback, chronology-less change-point access), then passed after correction.
5. **Cross-package compatibility and full verification — local verification complete; combined CI pending.** The corrected public archetype fields remain structurally compatible with PR #52's optional duck-typed adapter: unknown numeric fields are omitted and explicit measurement-availability metadata is additive. Planning page counts remain structural counts, not native fit. The dedicated temporary combined-result check and hosted PR checks are recorded in the final status update after publication.
6. **Independent final review and release readiness — pending.** A non-implementing reviewer must inspect the exact final source head. Real IDML/PDF corpus calibration remains `BLOCKED-NOT-TESTED`.

## Correctness changes

- Removed the fabricated A4 page fallback, one-point clamping, content-derived margins, array-order page parity and default grid dimensions. Unavailable values remain explicitly unknown.
- Preserved IDML page/frame world bounds, page/frame IDs, resolved polygons and page assignment. Rectilinear frames are clipped to their assigned physical page before aggregation. Non-rectilinear or ambiguous geometry is not converted into a rectangle-based measurement.
- Removed Minion Pro, 10/14 pt, inferred heading multiples and missing-leading defaults. Only actually applied paragraph/character style definitions are reported; unobserved typography fields remain absent.
- Removed virtual frame provenance, invented relative slot rectangles and constant confidence values. Title/image slots carry observed relative bounds and actual source frame/page identity. Unknown geometry and capacity have explicit availability states.
- Rule support is deduplicated by source SHA-256, requires observed agreement across every counted source, and keeps source references. Zero-support and conflicting rules are omitted; confidence is marked uncalibrated.
- Era changes require explicit unique chronology and complete comparable source measurements. No filename digit parsing or caller-array order is used.
- Retrieval retains deterministic scoring and no-match diagnostics. Unknown measurements, inferred candidates, missing word capacity and unsupported table/footnote capability cannot become a match, including when a caller sets the numeric confidence threshold to zero. A human-reviewed approved candidate can still be scored.
- Schema changes widen existing v1 fields without changing `schemaVersion`; legacy populated provenance remains accepted. New availability and geometry evidence fields are optional for old stored reports.

## Evidence boundary and bounded follow-up

All verification uses synthetic fixtures. No authentic publication corpus, renderer, native InDesign measurement, design-era calibration or designer workflow was tested. Package 5 is an offline structural analysis foundation with conservative unknowns, not production-calibrated Design DNA. Package 6 remains the independent offline planner in PR #52; neither its heuristic page estimate nor this PR's geometry is native page fit.

Bounded P2 follow-up: expand source capture for actual margin guides and style application frequency, preserve transformed polygons beyond rectilinear cases, and collect owner-authorized corpus evidence before calibrating confidence or promoting any inferred archetype. Issue #46 remains open for native application and real-host acceptance.
