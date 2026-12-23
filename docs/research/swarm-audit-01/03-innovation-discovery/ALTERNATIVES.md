# Domain 03: Alternatives Comparison (`ALTERNATIVES.md`)

Shared qualitative criteria (no invented numeric scores):
- **Invariant Fidelity**: Preserves immutable bytes, honest labels, and active-story guards.
- **Offline Safety**: Works without Adobe InDesign or external network calls.
- **Reversibility**: Easy to adopt incrementally behind optional Zod fields.
- **Editorial Value**: Reduces ambiguity or manual triage for magazine/academic editors.

| Finding | Option A: Proposed Innovation | Option B: Explicit No-Change Baseline | Relative Assessment |
| --- | --- | --- | --- |
| `FW-03-001` | Optional `NativePageFitCalibrationTuple` | Keep `heuristic-unmeasured` only | Option A adds future-ready calibration with safe fallback; Option B is simpler until native runs exist. |
| `FW-03-002` | Emit strict/nominal/relaxed drift sensitivity bands | Keep single fixed scalar thresholds | Option A surfaces borderline redesign shifts; Option B avoids extra UI noise. |
| `FW-03-003` | Declarative `GeometryToleranceManifest` | Rely on ad-hoc visual inspection during pilots | Option A pre-registers falsifiable geometry criteria; Option B has zero upfront cost. |
| `FW-03-004` | Hash-bound `BookmarkMapSidecar` contract for `REF` | Keep all `REF` fields permanently `review-required` | Option A reduces triage for academic manuscripts with strict SHA-256 gating; Option B maximizes conservatism. |
| `FW-03-005` | Single-pass archive/IR wiring into `buildDocxContentLedger` | Keep compiler standalone and dual-parsed | Option A eliminates drift and redundant decompression; Option B keeps PR blast radius smaller short-term. |
| `FW-03-006` | Portable offline `ProofVerificationBundle` manifest | Rely solely on live local `ProofTrustContext` callbacks | Option A enables independent offline audits; Option B is sufficient for single-user local sessions. |
