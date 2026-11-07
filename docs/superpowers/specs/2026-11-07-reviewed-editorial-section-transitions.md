# Reviewed editorial section transitions

## Decision

Use a dedicated server-authoritative preview and apply workflow (approach B). Keep `applyIssuePlanUpdate()` and its ordinary PATCH fail-closed checks unchanged. The independent transition database (C) is unnecessary: the versioned plan and the repository's atomic workspace manifest already provide the mutation boundary. Relaxing PATCH (A) would erase the distinction between a routine plan edit and an explicitly reviewed identity or membership transition.

## Contract and identity

Requests carry a plan ID, expected version, canonical source digest, and one strict operation: move, split, merge, or retire. The server derives the candidate plan from persisted state. Split allocation must partition all source members; the original ID remains on the explicitly selected surviving group and the new ID must be fresh. Merge requires a selected surviving ID and records the rest as retired. Retirement explicitly reassigns every current member. Labels are display values, never identity keys. Plans without explicit persisted IDs are refused.

Transition evidence is appended to the resulting plan and therefore travels in the existing manifest, backup and plan export. It records only identifiers, versions, digests, affected membership and operator-confirmation level; no manuscript content or actor identity is fabricated. Retired IDs in this history cannot become active again. This is durable operational lineage, not tamper-resistant audit storage.

## Preview, confirmation and commit

Preview is deterministic with respect to the source plan and normalized operation; its semantic digest omits the volatile display timestamp and transition history (which is append-only through this API). Preview does not mutate storage. The UI requires an explicit checkbox confirmation bound to the exact operation and source version/digest. Apply re-reads and synchronously validates the source, recomputes the candidate, checks the reviewed preview digest, appends evidence and persists the new plan with one existing manifest write. Plan version increments once, status returns to `proposed`, and native verification remains false. Existing composition and Story Flow records are left untouched and become stale by version/digest checks.

The persisted plan's section IDs remain the join key for Whole-Issue Planner and Story Flow. Hard constraint or page-budget infeasibility is rejected by existing plan validation. Page estimates remain `heuristic-unmeasured`. Editorial confirmation is not authenticated identity, institutional authorization, or native InDesign approval.

## Six bounded refinement cycles

1. Audited PR #61 contracts, ordinary PATCH validation, repository manifest writes, plan API, Story Flow, and planner UI.
2. Added strict operation contracts and a deterministic server-side candidate derivation path with explicit allocation and ID checks.
3. Bound confirmation to source version/digest and semantic preview digest; append lineage in the same plan save; preserve normal PATCH guards.
4. Added a panel to Issue Planner and API wrappers; it blocks on dirty drafts and refreshes after commit.
5. Added focused adversarial tests and ran the pinned project checks where available; results are reported in the PR and final report.
6. Requested independent review, addressed reproduced P0/P1 issues, and documented remaining limitations.

## Boundaries and limitations

No native document mutation, reflow, overset check or PDF proof is performed. Actor authentication is unavailable in this application path, so evidence records only local explicit confirmation. Repository atomicity is a single-process workspace-manifest guarantee; it does not provide a cross-process transaction lock. Page feasibility is limited to existing deterministic plan validation and does not claim a measured native layout.
