# FolioWeave — 2026-10-23 Independent Review & Research Index

**Review baseline:** `2cc7a4310b423a43cf208dbba2dd69a55dec2259` (Phase A.5).  
**Research date:** 2026-10-23.  
**Scope:** Documentation-only assessment; no production code, uploads, font assets or native InDesign outputs modified.

## Read in order

1. **[Defects, gaps and risk register](./2026-10-23-defects-gaps-risk-register.md)** — Confirmed CI and code issues first; potential vulnerabilities, unsupported semantics and real-document validation gaps separately graded. Entry IDs D-01…D-18, evidence, impact and acceptance gates.
2. **[Improvement opportunities](./2026-10-23-improvement-opportunities.md)** — Product roadmap and opportunities O-01…O-16: archival import, era-aware Design DNA, transforms, typography, style mapping, archetype retrieval, native renderer, proof QA, feedback and secure agent APIs.
3. **[External repositories, commercial tools, DESIGN.md and Reddit research](./2026-10-23-external-projects-and-design-md-research.md)** — Exact project addresses, maintainer-stated capabilities, confirmed source-licensing distinctions, realistic reuse options, reader/user community signals, reverse-engineering limits and evaluation protocol.
4. **[Six-cycle refinement and architecture decisions](./2026-10-23-six-cycle-refinement-and-decisions.md)** — Six analytical refinement passes, option comparisons, staged engineering gates and explicit decisions/non-decisions.
5. **[Root UI DESIGN.md](../../DESIGN.md)** — Google Labs-compatible draft visual design contract for the FolioWeave application (not imported publications).

## Existing reports deliberately preserved

- [Editable Issue Composer six-cycle implementation review (2026-10-25)](./2026-10-25-editable-issue-composer-six-cycle-review.md) — implementation evidence, refinement decisions, final test/build results and native-rendering limits for PR #15.
- [Phase A six-cycle review](./phase-a-six-cycle.md).
- [Phase A.5 agent-produced verification report](./phase-a5-verification-report.md).

These originals are historically useful but **do not supersede** the independently observed [red CI run](https://github.com/Centaurioun/FolioWeave/actions/runs/39959875307).

## Evidence rules

- **Verified:** Direct GitHub code behavior or CI execution.
- **Code-based risk:** Reasonable, traceable hazard requiring a negative test or real-file reproduction.
- **Validation gap:** No measured real magazine/InDesign outcome yet.
- **Maintainer claims:** Third-party product features and benchmarks that FolioWeave has not independently validated.
- **Proposal:** Research recommendations, not implemented product functionality.

## Recommended next step

**First stabilize CI and change safety**, then obtain a small authorized corpus of real IDML+PDF pairs and test page/frame geometry before Phase B Design DNA clustering. Separately compare [idmlkit](https://github.com/jimprivate/idmlkit), [DesignCraft](https://github.com/storytold/designcraft) and native Adobe InDesign using the same real input.

**No direct edits to main or automatic merge are intended by this package.**
