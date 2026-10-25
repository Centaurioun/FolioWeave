# Goal F — Native Preflight and Proof Integrity Design

**Status:** Goal-specific implementation design, synthetic-only. It does not authorize an InDesign session or native export.

## Goal and boundaries

Add strict renderer-contract package schemas and deterministic evaluators for coverage-aware native preflight and proof attestation. The new contracts sit beside the existing native-inspection and artifact contracts. They do not modify `packages/contracts/src/index.ts`, server/repository/CI code, UI files, IDML/DOCX parsers, or native renderer behavior. Existing `RenderStatus`, artifact validation labels, and structural QC dispositions remain unchanged.

## Audit model

Use six check states (`pass`, `finding`, `skipped`, `disabled`, `not-measured`, `error`), ten required preflight categories, profile and inspection versions, identity-bound evidence, bounded measured values/units, severity/blocking policy, occurrence IDs/counts, and observed/expected coverage. Every unavailable result carries a reason. A report must bind source and derivative IDs and SHA-256 values plus document identity. Synthetic contract checks and structural checks remain distinguishable from actual native observations and human review.

The evaluator requires exactly one required check for each category, rejects count/coverage/identity contradictions, and may report `preflight-clear` only after a trusted verifier authenticates the native evidence. That label means the audit checks are complete and clean; it is not press readiness and is not a proof classification. Synthetic, structural, absent, skipped, disabled, not-measured, and timed-out evidence cannot produce `preflight-clear`.

## Proof model

Proof labels are `source-proof`, `structural-approximation`, `native-produced-unreviewed`, and `native-app-verified`. Every record binds source, derivative, output, project/document, job, renderer, inspection profile, preset, and review state. Parsing a record is not proof of host authentication. Promotion is a separate evaluator operation requiring trusted verification callbacks for host evidence, audit evidence, artifact provenance, and human reviewer identity, a `preflight-clear` native audit, and approval tied to the exact output SHA. The default evaluator has no trust callbacks and therefore cannot elevate a record. No trusted verifier implementation is included in this Goal F slice.

## Refinement cycles

Eight evidence cycles are recorded in the companion plan. Each cycle must cite an observed test/review result and the specific contract correction or invariant retained. Planned cycles are not counted as completed evidence.

## Alternatives considered

1. Extend shared `packages/contracts`: rejected because the Goal F ownership boundary explicitly forbids editing that file without an exclusive integrator grant.
2. Add one broad audit-and-proof module: rejected because proof promotion has a different trust boundary and can otherwise inherit synthetic audit semantics accidentally.
3. Add isolated strict audit and proof modules with a shared evaluator seam: selected because it preserves the ownership boundary, existing status compatibility, and makes authentication an injected trust decision rather than a persisted self-claim.

## Non-goals

No live InDesign renderer, host authentication implementation, artifact-store migration, PDF/INDD production, UI, private source use, or claim of actual native measurements. DPI, native overset, font resolution, link state, print profile, unsupported constructs, PDF export provenance, and human visual review remain dependent on suitable native evidence.
