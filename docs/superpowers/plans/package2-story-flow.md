# Package 2 Story Flow Implementation Plan

Base: `970350a2cddac625cd00db3eb684899b6c5467c0`
Branch: `codex/package2-story-flow-offline-20261107`

1. **Contracts and graph RED/GREEN:** Add synthetic tests for unique path, duplicate IDs, multiple heads, disconnected components, missing/nonreciprocal/cross-Story links, cycles, inactive/master/orphan Stories, and ambiguous page/geometry evidence. Implement `analyzeStoryFlows(report)` under `packages/story-flow/src/graph.ts`; never choose or append a frame to force ordering.
2. **Proposal RED/GREEN:** Add tests for deterministic bounded alternatives, stale plan/source identity, no invented observed IDs, hard budget/lock refusals, and unknown/native-verification evidence. Implement `planStoryContinuation(input)` using existing issue-plan and budget APIs; include observed versus hypothetical structure and stable digests.
3. **Evidence and compatibility:** Add tests for unknown capacity, measured-versus-heuristic status, unsupported DOCX structures and deterministic IDs. Keep Design DNA extraction untouched; ensure Story Flow imports no native write adapter or composition mutation API.
4. **Roadmap assessment:** Update Goal E items #35–38 in the existing roadmap as offline structural/proposal scope only; retain live native acceptance as blocked/not observed.
5. **Verification:** Run focused Story Flow, IDML, Design DNA, whole-issue planner, DOCX fidelity, composition QC and native approval/recovery suites; full tests, lint/typecheck, build, browser E2E if configured, `git diff --check`, `trail check`. Report each unavailable suite as blocked-not-tested.
6. **Independent review and delivery:** Request a non-implementing code review; fix genuine P0/P1 findings, record P2 issues. Inspect final diff, commit only reviewed project files, push without force, open one PR to `main`, inspect exact head and hosted CI/GitGuardian. Do not merge.

## Interfaces

- Graph entry point: `analyzeStoryFlows(report: IdmlInspectionReport): StoryFlowAnalysis[]`.
- Proposal entry point: `planStoryContinuation(input: StoryContinuationPlanningInput): StoryContinuationPlanningResult`.
- Plan inputs use the repository's existing plan/article/archetype contracts; the module introduces no plan approval, native operation, persistence or job lifecycle authority.
- Any hypothetical continuation frame is typed as a proposal slot and cannot be mistaken for an `IdmlTextFrameRecord`.

## Review focus

- Duplicate IDs must not be silently overwritten by a map.
- Links crossing Story ownership invalidate the chain.
- Missing or ambiguous page/geometry evidence cannot be filled with inferred coordinates.
- A plan/article with only an inferred Story binding cannot yield an applicable mutation proposal.
- Page estimates remain heuristic-unmeasured; structural validation never implies fit.
