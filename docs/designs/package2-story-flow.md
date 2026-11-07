# Package 2 Story Flow Design

## Decision

Add `packages/story-flow` as an additive, read-only structural authority. It consumes validated `IdmlInspectionReport`, approved/proposed issue-plan data and article identity, then emits graph diagnostics and bounded hypothetical continuation alternatives. Existing Design DNA extraction remains heuristic and unchanged; the new module never creates `EditOperation`s, mutates IDML, approves plans, or claims native fit.

## Baseline evidence

The clean `main` baseline is `970350a2cddac625cd00db3eb684899b6c5467c0`. The IDML inspector already exposes Story/frame ownership, previous/next links, visibility, spread type, page assignment and geometry resolution in `packages/contracts/src/index.ts`, and detects several malformed thread references. `extractStoryThreading()` in `packages/design-dna/src/extractor/threading.ts` still chooses a first frame when no head exists, appends disconnected frames, and derives capacity heuristically. This output remains for compatibility and is never consumed as proof by the new analyzer.

The existing planner has `heuristic-unmeasured` page estimates, `planWholeIssue`, page-fit evidence classes and budget optimization. Story Flow should reuse the planner's existing issue-plan and budget interfaces, report heuristic risk separately from structural validity, and reject hard-lock conflicts. DOCX fidelity and composition QC remain authoritative for actual composition; Story Flow only indicates when those gates/native verification would be needed.

## Alternatives considered

1. **Extend `extractStoryThreading()` directly.** Smallest code change, but its heuristic ordering and estimated capacity are compatibility output used by Design DNA consumers. Tightening it risks changing consumers and conflating diagnostic heuristics with authoritative chain evidence.
2. **Dedicated Story Flow module (selected).** Adds strict graph states and proposal provenance without changing existing extraction semantics. Slightly more code and an explicit adapter, with a clear evidence boundary.
3. **Implement native InDesign reflow now.** Cannot be justified by this offline baseline: it requires authorized native mutation, actual layout measurement and a real proof. Excluded from this package's implementation.

## Graph contract

Analysis is per Story and deterministically sorts diagnostics and IDs. A structurally verified chain requires an active visible document Story, unique frame IDs, same-Story frame ownership, resolvable reciprocal links, exactly one head, one connected acyclic path, and no unresolved page/transform condition needed for the requested claim. Outcomes distinguish verified structural chain, ambiguous, disconnected, cyclic, and unsupported. “Verified” means IDML graph evidence only. Geometry and page assignment uncertainty remain explicit.

## Continuation contract

Proposals have stable identities derived from canonical proposal data and include source IDML SHA-256, article identity, issue-plan version, Story binding, observed frame/page IDs, hypothetical additions, budget effect, constraints, unknown measurements, rationale, review requirement, and native-verification requirement. Hypothetical frames never receive source IDs. Alternatives are bounded and deterministically ranked; no alternative is called optimal. Infeasible hard locks or unsupported content return a refusal/review-required result.

## Scope and non-goals

The initial integration is a package API, tests and roadmap assessment. No new server route, UI action, persistence, approval path or native execution is added. This keeps the feature inspectable while avoiding another authority for plan approval, source identity, job lifecycle, artifacts or proof classification.
