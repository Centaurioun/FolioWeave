# Persistent Section Constraints Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Preserve validated editorial section identity and constraints across versioned plans, API updates, storage/export, planning, and Story Flow.

**Architecture:** Add optional stable section references to the existing article and issue-plan contracts, validate complete plan membership, and persist through the current repository manifest. API, planner, Story Flow, and UI consume that same versioned plan; legacy absence means unconstrained.

**Tech Stack:** TypeScript, Zod, React, Express, Bun 1.4.0, `bun.lock`.

**Spec:** `docs/superpowers/specs/2026-11-07-persistent-editorial-section-constraints-design.md`

## Global Constraints

- Use only synthetic test fixtures; do not access or upload private publications.
- Do not enable native InDesign writes or run `native:publish`.
- Preserve exact editorial source text and immutable source bytes.
- Never derive stable section IDs from display labels.
- Do not add a second constraint or approval authority.
- Keep page estimates classified as `heuristic-unmeasured` where applicable.
- Do not change dependency manifests or lockfiles for unrelated reasons.
- Create one PR targeting `main`; do not merge it.

## Review Focus

- Ambiguous or duplicate IDs/labels must never rebind constraints to another section; add duplicate-ID, safe-rename, membership-change, and split/merge rejection tests with the contracts and planner tests.
- PATCH omission and malformed payloads must not silently erase constraints; add API tests for omission preservation, explicit edits, unsupported fields, and stale versions.
- Failed persistence must not expose partially saved plan state; add manifest round-trip, restart, atomic-write failure, and version conflict cases.
- Old plans and approvals must not gain authority from migration or survive a material constraint edit; add legacy parse, digest, and approval lifecycle tests.
- Story Flow and optimizer must reject contradictory schedules while distinguishing heuristic planning from native fit; add adversarial planner/continuation cases.

---

### Task 1: Contract identity, schema, and validation

**Files:** `packages/contracts/src/index.ts`; `packages/issue-planner/src/index.ts`; focused contract and planner tests.

**Interfaces:** Add optional `IssuePlanArticleItem.sectionId` and `VersionedIssuePlan.sectionConstraints?: IssueSectionConstraint[]`. Reuse existing constraint schema. Validate IDs, article references, label/role consistency, positive budgets, fixed/min/max relations, issue bounds, starts, logical parity, and feasibility. Since no explicit transition workflow is in scope, reject constrained membership moves, section ID reuse, split/merge, and deletion of the final member.

- [ ] Write failing tests for legacy plans, valid stable IDs, duplicates, unknown/missing references, duplicate labels, rename preserving identity, locked membership edits, and unsafe split/merge.
- [ ] Run focused tests and confirm failures are caused by missing contract behavior.
- [ ] Implement the minimal additive contract and deterministic validation.
- [ ] Run focused contract/planner tests.

### Task 2: Plan updates, API transport, and approval invalidation

**Files:** `packages/issue-planner/src/index.ts`; `server.ts`; `src/lib/api.ts`; `src/App.tsx`; relevant API tests.

**Interfaces:** Extend `applyIssuePlanUpdate` with optional section constraints and previous-plan validation; omitted patch fields preserve existing data. Strictly validate POST/PATCH fields; all material changes require current `expectedVersion` and produce one version increment. Material constraint edits transition previously approved plans to the existing proposed/review-required state. Cover POST, GET, PATCH, export, cross-project denial, and stale-plan digest rejection.

- [ ] Add failing tests for POST/PATCH round trip, omission preservation, invalid/unknown fields, stale versions, and approved-plan downgrade.
- [ ] Run the focused API tests and confirm expected failures.
- [ ] Implement the validated transport and update behavior.
- [ ] Run focused API, update, and approval tests.

### Task 3: Durable persistence, export, and digest coverage

**Files:** `src/server/repository.ts`; plan digest/export code; repository and backup/export tests.

**Interfaces:** Keep workspace manifest schemaVersion 1; whole-plan serialization carries optional fields. Ensure full plan digest/export serialization includes constraints. Exercise a fresh repository instance and the existing backup/restore surfaces if present; retain and test existing atomic failure rollback. Do not invent a new restore API if none exists; report that gap.

- [ ] Add failing save/reload/restart/export/restore and injected write-failure tests using temporary synthetic storage.
- [ ] Run focused persistence tests and confirm failures.
- [ ] Implement only required persistence/digest changes; retain repository failure semantics.
- [ ] Run persistence, export, and digest tests.

### Task 4: Whole-Issue Planner and Story Flow integration

**Files:** `packages/issue-planner/src/whole-issue-planner.ts`; `packages/issue-planner/src/budget-optimizer.ts`; `src/server/story-flow-service.ts`; planner and Story Flow tests.

**Interfaces:** Feed saved section IDs and exact constraints into the existing planner and continuation schedule. Keep legacy label-based structural analysis only when no persisted constraints exist; never synthesize hard constraints. Reject stale digest, stale version, changed membership, contradictory or infeasible schedule evidence. Keep page parity explicitly logical, not physical.

- [ ] Add failing tests proving exact locked start/parity/budgets and IDs reach summaries/continuation, stale digest or changed membership refuses, and legacy analysis does not fabricate constraints.
- [ ] Run focused planner and Story Flow tests to observe failures.
- [ ] Implement minimum integration and identity-safe matching.
- [ ] Run focused planner, optimizer, Story Flow, composition, and approval regression tests.

### Task 5: Issue Planner section editor

**Files:** `src/components/IssuePlannerView.tsx`; UI/browser tests.

**Interfaces:** Draft state includes section IDs and all persisted constraint fields, participates in dirty detection/save, preserves drafts on background refresh/conflict, and gates all Story Flow navigation while unsaved. Controls must expose lock/order/start/parity/fixed/min/max with accessible names and responsive layout.

- [ ] Add failing UI/E2E coverage for editing, validation display, accessible labels/keyboard controls, dirty refresh preservation, and Story Flow gating.
- [ ] Run focused UI checks and confirm failures.
- [ ] Implement the focused editor using current visual patterns.
- [ ] Run UI checks and Chromium E2E.

### Task 6: Adversarial verification, independent review, and PR

**Files:** only scoped tests, review report if already customary, and any minimal reproduced fixes.

- [ ] Run focused section tests, full repository tests, lint, build, Chromium E2E, security checks, `git diff --check`, and relevant Trail checks; record exact results.
- [ ] Request an independent read-only review of the completed branch; classify findings and fix reproduced P0/P1 issues.
- [ ] Re-run checks affected by review fixes and inspect staged/committed changed-file list for privacy.
- [ ] Run `trail check`, verify the exact pushed head/base and hosted CI/GitGuardian, then open one PR to `main`; do not merge.

## Six-cycle evidence log

1. **Audit:** Verified `origin/main` at `5ac857a73036b9eba2edd6d4819f345ce193e4a7`, PR #60 merged, isolated worktree created, and three read-only domain audits completed. Source findings are reflected in the coverage audit table in the design document.
2. **Identity/contracts:** Added strict optional stable IDs and section constraints, cross-field validation, and stable membership transitions. Focused contract/update tests pass; legacy plans remain valid and digestable without materialized undefined fields.
3. **Versioning/persistence:** API PATCH/POST validation, expectedVersion, omission preservation, approval invalidation, manifest restart/backup restore, and atomic failure rollback are covered. Focused persistence/API and whole suite pass.
4. **Planner/Story Flow:** Persisted IDs and constraints reach whole-issue and continuation planning, optimizer alternatives preserve IDs, stale/infeasible inputs refuse, and legacy plans retain unconstrained structural analysis. Focused planner/Story Flow and composition E2E pass.
5. **API/UI/adversarial:** API tests pass; section editor supports accessible constraint fields, dirty-state navigation gating, validation, and immutable saved membership until a reviewed transition exists. Focused Axe/Playwright section E2E passes.
6. **Independent review/delivery:** Read-only review found a client/server membership-edit mismatch; the UI now disables edits to saved memberships and E2E asserts the restriction. Review confirmed the fix; it also caught and prompted translation of a tooltip to Turkish. Final: unit suite 702/702, lint/typecheck pass, production build pass, Chromium E2E 23/23, diff check and `trail check` pass. PR/head, hosted CI and GitGuardian results are recorded after publication below.

## Self-review

The six tasks cover contract identity/migration, validation, optimistic updates, approval lifecycle, storage/export/digests, planner/Story Flow, UI, adversarial tests, independent review, hosted CI, and PR delivery. Legacy absence remains unconstrained. No task authorizes native mutation or claims actual InDesign fit.
