# Story Flow Editorial Application Integration

## Intent

Let FolioWeave editors inspect the current structural Story/TextFrame chain and review continuation alternatives in the existing Issue Planner → Layout Workspace workflow. The UI is a read-only review surface: no source, plan, approval, job, artifact, or native InDesign state is changed by Story Flow requests.

## Approaches considered

- **A — Client-side Story Flow execution:** rejected. A browser can supply stale or fabricated inspection reports and schedules, and would duplicate server validation.
- **B — Server-authoritative read-only API:** selected. The server resolves project-scoped plan, article, DOCX and IDML records; verifies current stored bytes and hashes; runs the existing graph and continuation modules; returns only bounded structural evidence and proposals. This keeps the existing Story Flow engine and separates it from approval/native mutation routes.
- **C — Standalone Story Flow workspace:** rejected. IssuePlannerView already routes article/Story selections into LayoutWorkspaceView; a new top-level area would duplicate selection and issue state.

## Current-state constraints

The repository persists `VersionedIssuePlan`, IDML reports, source file metadata/bytes, articles and design profile. The application does not persist `WholeIssuePlanningResult` or section rhythm constraints separately. Continuation must therefore recompute a schedule with the existing public `planWholeIssue` function from current project data, then require the recomputed placements to match the persisted plan through Story Flow's existing schedule consistency checks. If exact consistency cannot be established, show structural analysis and an explicit refusal; never synthesize or trust a client schedule.

`VersionedIssuePlan` does not persist per-section locks, start-page parity, locked start pages, or fixed/minimum/maximum section budgets. The current application therefore cannot recover those constraints from a prior schedule; it derives only deterministic role/label/order inputs from the saved plan and refuses when the saved grouping cannot be reconstructed unambiguously. Future application support for those section constraints must persist them before Story Flow can claim to preserve them.

## Boundaries

- The API accepts IDs and expected version/digest/hash values as selectors and freshness preconditions only. It never accepts a client report, article, schedule, or source bytes as evidence.
- Every selected plan, article, DOCX, IDML file and report must resolve inside the same project snapshot. Re-hash stored source bytes and match the current metadata, article, and report before analysis.
- Graph inspection may be returned for an observed Story even when its binding is inferred; continuation requires the current plan's confirmed binding to the exact selected Story and IDML source.
- Response DTOs contain one bounded Story analysis and, when schedule consistency permits, the existing engine's continuation result. No manuscript text, archive bytes, local paths, or unrelated project data are returned.
- The client clears old results on selection/provenance changes and ignores late responses whose request identity no longer matches current project/file/article/Story/plan state.
- All observations remain structural IDML evidence. Page ranges remain heuristic-unmeasured. Actual overset and InDesign composition are unknown; native verification remains false/required. No apply/approve controls are added.

## Workflow

1. In Issue Planner, an editor opens an article's bound IDML Story in the existing Layout Workspace.
2. Layout Workspace requests a fresh selected-Story graph from the server and shows status, frame/page/spread relationships, geometry evidence and diagnostics.
3. If the plan binding is confirmed and source identities/current plan preconditions match, the editor may request continuation review.
4. The server recomputes the whole-issue schedule from current project state. A mismatched or infeasible result yields a review/refusal diagnostic rather than alternatives.
5. Eligible results show the existing threading and hypothetical continuation alternatives, budget effects and mandatory native-verification status. Nothing is applied.
