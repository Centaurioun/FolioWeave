# Working MVP Implementation Plan

## Workstreams

1. Durable project repository: atomic, versioned local state and immutable source blobs; hydrate before serving; restart and hash-integrity tests.
2. IDML structural preview: geometric layout data from inspected pages/frames, visible active Stories and findings; approximate proof classification; focused geometry tests.
3. DOCX and derivative output: source-order ledger; production ZIP with unchanged source bytes, plan, ledger, bindings, warnings, provenance, hashes, and structural validation label; no native rendering.
4. Planning/recommendations: evidence-backed archetype ranking, saved plan, estimate warnings and confirmed binding affordance; focused planner tests.
5. Product integration: persist selected project in UI, connect existing workflow panels, expose production generation/download and warnings without replacing the nine-section layout.
6. Lead integration/security: configure storage root, connect output job/artifact APIs, enforce loopback same-origin mutation policy, validate project/source/story scope, run verification, update PR #14 title/body without merging.

## Integration order

- Parallel implementation on disjoint owned files; interfaces are reported before integration.
- Integrate repository configuration and persistence first.
- Integrate deterministic output helper, then server generation/download endpoints.
- Reconcile UI calls and component props after component work reports.
- Run focused tests for each changed area, then lint, full test suite, build, secret/status/diff checks if local dependencies are available.
- Obtain independent review; fix critical/important findings.
- Create logically separated commits on the PR branch, push only that existing branch, and edit PR #14 title/body. Never merge.

## Boundaries

- No new PR, native InDesign launch/automation, source mutation, GitHub asset upload, dependency install, or merge.
- Work only from the verified PR head `8bb3916e88b8de0e65ebe61dde1ede9236fbd89a`; update its branch ref only with compare-and-swap after local commits.
- Preserve all existing user data and worktree records. The prior linked worktree path was missing; use a separate detached worktree and leave stale metadata untouched.

## Verification checklist

- Repository create/import/restart/snapshot/hash behavior.
- IDML bounds-to-preview geometry and honest preview label.
- DOCX block order/content fidelity and output package source-byte equality/provenance.
- Plan save, scope validation, active Story checks, and user confirmation state.
- Cross-origin mutation rejection and same-origin local operation.
- UI compile/build and workflow API types.
- Full repository tests, lint, build, diff hygiene, secret scan, PR remains open at expected branch.
