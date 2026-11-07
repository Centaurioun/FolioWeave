# Persistent Editorial Section Constraints

## Intent

Persist the editor's section membership and hard planning constraints as part of the versioned issue plan, then carry those exact values through API updates, repository snapshots/exports, planner validation, Story Flow, and the Issue Planner editor. Legacy plans remain readable and gain no inferred editorial constraints.

## Goals and boundaries

- Give every constrained section a stable ID independent of its display label.
- Associate plan articles with sections by explicit ID and validate references and membership.
- Preserve the existing `IssueSectionConstraintSchema`, `VersionedIssuePlan` versioning, repository manifest, planner, and approval authority.
- Keep heuristic page estimates explicitly unmeasured; do not claim native InDesign fit or authorize native edits.
- Reject invalid constraints and refuse infeasible or stale planning evidence.

Out of scope: native layout mutation, a separate constraint/approval database, rewriting the Whole-Issue Planner or Story Flow engine, and automatically assigning constraints to ambiguous legacy sections.

## Approaches

1. **Persist labels only.** Small schema change, but label reuse, rename, split, or merge can reassign constraints. Rejected because labels are not identity.
2. **Stable section identity in the existing plan (chosen).** Add optional `sectionId` to article items and optional `sectionConstraints` to `VersionedIssuePlan`, reusing `IssueSectionConstraintSchema`. IDs persist through renames; constraints remain in the same versioned, digested, serialized plan. This is additive and compatible with legacy plans.
3. **Separate section database.** Creates a second versioning and synchronization authority, so it is rejected.

## Identity and transition policy

Existing planner-generated `sec-*` IDs depend on role or label normalization and are not safe persisted identities. Newly persisted constrained membership therefore uses explicit section IDs; IDs are not derived from labels. A safe rename updates labels while retaining the ID. Duplicate IDs, unknown references, conflicting section metadata, and invalid budgets/parity fail validation. Removing, reusing, splitting, merging, or moving membership for a constrained/locked section is rejected unless the submitted plan explicitly represents a valid reviewed transition; this change will not infer the transition. Legacy plans with no `sectionConstraints` continue to use the current unconstrained structural analysis and do not receive generated locks or budgets.

## Versioning, persistence, and approval

Section fields are stored within the existing `VersionedIssuePlan`; the schemaVersion 1 workspace manifest needs no version bump because each plan is already parsed and serialized as a complete object. PATCH omission preserves stored constraints; explicit changes require `expectedVersion`, full-plan validation, a single version increment, and atomic repository persistence. The plan's existing canonical digest must include all new plan fields. A material constraint edit moves an approved plan back to the existing proposed/review-required state and invalidates version-bound Story Flow/composition evidence. No separate approval authority is introduced.

## Planner, API, and UI behavior

POST/PATCH explicitly accept and validate section fields, reject unsupported fields rather than silently dropping them, and retain project scoping. The Issue Planner exposes section name/order/lock/start/parity/fixed/min/max values, includes them in dirty-state and save flows, and preserves unsaved drafts across background refreshes. Story Flow reads the saved plan's explicit constraints and IDs and passes them to existing whole-issue scheduling and continuation validation; legacy plans remain visibly unproven where constraints are needed.

## Verification expectations

Use synthetic test data and the pinned Bun toolchain. Add tests before behavior changes for contract identity/reference validation, update concurrency and approval invalidation, persistence/manifest/export round trips and failed writes, API omission/rejection behavior, planner/Story Flow constraint fidelity, and UI dirty-state/accessibility. Run focused suites, full tests, lint, build, Chromium E2E, security checks, diff checks, Trail checks, and a separate read-only review before opening one PR. Report unavailable checks as `BLOCKED-NOT-TESTED`.

## Scope coverage audit

| Mission requirement | Coverage | Design / plan location | Required clarification |
|---|---|---|---|
| 1. Stable section IDs and article membership | COVERED | Identity and transition policy; Task 1 | Keep IDs explicit on constrained article membership. |
| 2. Rename, split, merge, deletion invariants | PARTIAL | Identity and transition policy; Review Focus | A rename preserves ID; deleting last member or changing membership of a constrained/locked section must fail absent an explicit validated transition. No transition workflow is being added, so split/merge/reassignment/reuse fail closed. |
| 3. Existing contract reuse | COVERED | Approaches, option 2; Task 1 | Reuse `IssueSectionConstraintSchema`; do not fork the shape. |
| 4. Legacy compatibility without fabricated constraints | COVERED | Intent; identity policy; Task 1 | Missing optional fields remain missing/unconstrained on read; no migration invents IDs, locks, or budgets. |
| 5. Lock/order/start/parity/fixed/min/max validation | PARTIAL | Identity policy; Task 1; Task 4 | Validate positive/range constraints, fixed-vs-min/max contradictions, issue-budget bounds, recto/verso against the existing logical page convention, and schedule infeasibility. Infeasible means no successful proposal. |
| 6. Optimistic versioning and plan digests | PARTIAL | Versioning, persistence, and approval; Task 2; Task 3 | Constraint edits require `expectedVersion`, increment version exactly once, and change the same full-plan digest used by Story Flow and exports. Add tests for stale digest and attempts to alter constraints without version advancement. |
| 7. Approval invalidation and stale-authority rejection | PARTIAL | Versioning, persistence, and approval; Task 2 | Material edits cannot remain `approved`; bind/reject continuation and composition evidence against plan ID, version, and digest. Preserve existing approval/recovery semantics; do not broaden invalidation beyond affected plan-bound evidence. |
| 8. Atomic persistence, restart, backup/restore | PARTIAL | Versioning, persistence, and approval; Task 3 | Verify disk reload in a fresh repository instance plus the actual backup/restore route. Atomic writer behavior alone is not feature evidence; test injected failure and no partial visibility. |
| 9. API create, read, update, export | PARTIAL | Planner, API, and UI behavior; Task 2; Task 3 | Explicitly cover POST, GET, PATCH omission vs empty, strict unknown-field rejection, project scope, and versioned export round-trip. |
| 10. Issue Planner UI and unsaved drafts | COVERED | Planner, API, and UI behavior; Task 5 | Include conflict-aware refresh behavior, all section controls, dirty-state guard, error display, keyboard/screen-reader labels and responsive behavior. |
| 11. Whole-Issue Planner and Story Flow | COVERED | Planner, API, and UI behavior; Task 4 | Pass exact saved IDs/constraints to the existing schedule and continuation check; legacy analysis must not fabricate constraints. |
| 12. Adversarial tests and independent review | PARTIAL | Verification expectations; Review Focus; Tasks 1–6 | Run six bounded cycles; separate final reviewer must be non-implementing, read-only, and report P0/P1/P2 distinctly. |
| 13. Native read-only/authorization boundaries | COVERED | Goals and boundaries; Global Constraints; Task 6 | No native writes, no fabricated fit evidence, no authority gain from structural planning. |
| 14. PR and hosted verification | COVERED | Verification expectations; Global Constraints; Task 6 | One PR to current `main`, verify exact base/head and changed files; report CI/GitGuardian pending or failed honestly; do not merge. |

### Decisions closing partial items

- This feature has no implicit split, merge, final-member deletion, or constrained article reassignment operation. Such changes are rejected until an explicit transition contract and UI are separately designed.
- A rename is safe only when the same `sectionId` remains attached to the same article membership and both the constraint and member labels are updated consistently. A locked section may be renamed only as that identity-preserving change; unlocking is required for other membership/order transitions, and those still require validation.
- Constraint validation is deterministic and uses logical issue pages. It cannot establish physical sheet parity or native text fit.
- Existing repository backup/restore surfaces must be located and tested before deciding whether repository code changes are needed. If no supported restore path exists, report it as a limitation rather than inventing a second persistence mechanism.
- Work proceeds in six bounded cycles: baseline audit; contract/identity; update, digest, approval and persistence; planner/Story Flow; API/UI and adversarial regression; independent review and delivery. Each cycle records evidence and only fixes in-scope findings.
