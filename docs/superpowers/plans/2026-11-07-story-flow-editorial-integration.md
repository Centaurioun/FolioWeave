# Story Flow Editorial Integration Implementation Plan

> **For agentic workers:** Execute this plan task-by-task. Each task ends with its focused test and review.

**Goal:** Expose server-validated Story Flow diagnostics and hypothetical continuation alternatives in FolioWeave Studio's existing Issue Planner and Layout Workspace.

**Architecture:** Keep graph analysis and continuation logic in `packages/story-flow`. Add a small project-scoped read-only API that resolves all evidence from `ProjectRepository`, verifies source hashes, recomputes a schedule through the public Whole-Issue Planner, and refuses when the recomputed schedule does not match the current saved plan. Add the review workflow to existing UI screens, with per-selection invalidation and late-response protection.

**Tech Stack:** TypeScript, Zod, Express 4, React 19, Bun 1.4.0, tsx test runner, Playwright Chromium.

**Spec:** `docs/superpowers/specs/2026-11-07-story-flow-editorial-integration.md`

## Global Constraints

- Use `origin/main` base `a93e403e595108b620d5b1a224acabf429324944`.
- No native mutation, approval creation, manuscript rewrite, source archive mutation, or private source data in fixtures.
- Never accept client inspection reports, schedules, articles, hashes as proof, or source bytes as authoritative input.
- Use the persisted exact plan and current project-scoped source records; compare expected version/digest/hash as freshness preconditions.
- Preserve `nativeLayoutVerified: false`; page fit remains heuristic/unmeasured and actual overset unknown.
- Do not add dependencies or persist new schedule state.
- Only stage reviewed project changes; do not clean/remove worktrees or generated/untracked local cache.

## Review Focus

- Cross-project selector mixing must fail before data is returned: cover with mixed project, plan, article, DOCX and IDML IDs in Task 1/2 tests.
- A repository report/source hash mismatch must fail closed: cover changed-byte and stale-report tests in Task 1.
- A recomputed schedule that differs from the persisted plan must not yield proposals: cover in Task 1.
- A stale UI response must not replace a newer selection's state: cover in Task 3.
- The workflow must never imply native fit or provide apply/approve actions: cover in Task 3 and E2E.

---

### Task 1: Read-only API and evidence resolution

**Files:**
- Modify: `server.ts`
- Create: `src/server/story-flow-service.ts`
- Modify: `src/lib/api.ts`
- Test: `tests/story-flow-server.test.ts`

**Interfaces:**
- Add project-scoped selected-Story analysis and continuation API methods. Requests carry only selector IDs and expected plan version/digest and source hashes.
- Resolve project snapshot, plan, article, DOCX, IDML, report, stored bytes and Story exclusively on the server.
- Recompute a schedule with `planWholeIssue` using validated snapshot data; pass it to `planStoryContinuation` only when all recomputed placements and summaries remain consistent with the exact persisted plan.
- Return explicit engine refusal/unavailability when schedule recomputation is infeasible or inconsistent.

- [ ] Write HTTP regression tests for valid graph retrieval, cross-project mixed IDs, unconfirmed binding, missing article/source/IDML, changed bytes/report, stale plan preconditions, schedule mismatch, and read-only/no manuscript exposure.
- [ ] Run the new test file and verify the expected failing route behavior.
- [ ] Implement strict bounded request validation and project-scoped evidence resolution.
- [ ] Run the focused tests and verify expected results.

### Task 2: Issue Planner handoff

**Files:**
- Modify: `src/components/IssuePlannerView.tsx`
- Test: `tests/editorial-review-navigation.test.ts`

**Interfaces:**
- Reuse `onOpenLayoutSelection` and its existing `DesignerWorkspaceSelection` contract.
- Add a clear per-article action for opening the article's selected IDML Story in Layout Workspace; unassigned/orphan/master/unsupported references remain unavailable or explicitly review-required.

- [ ] Add tests for confirmed, inferred, missing and unsupported bindings and exact selected article/Story navigation.
- [ ] Implement the minimal handoff in the existing article row.
- [ ] Run focused UI tests.

### Task 3: Layout Workspace Story Flow review

**Files:**
- Create: `src/components/StoryFlowReviewPanel.tsx`
- Modify: `src/components/LayoutWorkspaceView.tsx`
- Modify: `src/lib/api.ts`
- Test: `tests/editorial-review-navigation.test.ts` and `tests/e2e/editorial.spec.ts`

**Interfaces:**
- Add graph inspection and continuation review controls to the selected article/Story context.
- Display only observed structural evidence, diagnostics, geometry status, heuristic risk, budget effects and native-verification requirement.
- Invalidate prior results whenever project, source file/hash, article, Story, plan ID/version/digest changes; use a request generation/identity guard against late responses.
- Disable continuation when binding is unconfirmed, the plan is not current, source provenance fails, or graph/schedule is ineligible.

- [ ] Add failing tests for loading, successful diagnostics, refusal, unknown geometry/overset labels, unconfirmed binding, and late response rejection.
- [ ] Implement the focused review panel and stale-response guard.
- [ ] Run focused UI tests.

### Task 4: End-to-end editorial journey

**Files:**
- Modify: `tests/e2e/editorial.spec.ts` (or the existing most relevant E2E spec)

- [ ] Add synthetic project journey: Issue Plan → article/Story → Layout Workspace → structural diagnostics → continuation result or explicit schedule refusal.
- [ ] Assert no source mutation and no native apply/approve action.
- [ ] Assert Turkish uncertainty/native labels and mobile viewport usability.
- [ ] Run the focused Chromium E2E.

### Task 5: Full verification and independent review

**Files:** all above.

- [ ] Run focused Story Flow, Issue Planner, IDML/DOCX, composition, approval/recovery tests.
- [ ] Run `npm test`, `npm run lint`, `npm run build`, Chromium E2E and `git diff --check` using the pinned Bun-created dependency tree.
- [ ] Run `trail check` and inspect all staged paths and the final diff.
- [ ] Request read-only independent review; fix reproduced P0/P1 issues and document P2 items.
- [ ] Commit only reviewed files, push the dedicated branch, open one PR against current main, and verify exact PR head plus hosted Actions/GitGuardian.
- [ ] Leave the application integration PR unmerged.
