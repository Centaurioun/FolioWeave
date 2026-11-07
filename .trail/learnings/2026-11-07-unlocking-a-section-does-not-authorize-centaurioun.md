---
title: Unlocking a section does not authorize same-request constraint changes
author: Centaurioun
date: 2026-11-07
branch: codex/reviewed-section-transitions-20261107
id: l-5bd8cc8f
scope: repo
status: active
src: agent
touches:
  - packages/contracts/src/index.ts
  - packages/issue-planner/src/index.ts
  - server.ts
  - src/App.tsx
  - src/components/IssuePlannerView.tsx
  - src/lib/api.ts
  - src/server/repository.ts
  - tests/e2e/editorial.spec.ts
  - tests/editorial-review-navigation.test.ts
  - tests/issue-section-constraints-update.test.ts
---

## Decided
An ordinary issue-plan PATCH may explicitly unlock a locked section as its own step, but it must reject changing any other section constraint in that same request. Membership or identity changes, and compound unlock-plus-restructure actions, go through the reviewed transition path.

## Tried and ruled out
The old guard only compared constraints when the next section remained locked. A request setting `locked: false` alongside changed page order, parity, or budgets therefore bypassed the reviewed transition preview and confirmation. Rejecting same-request constraint edits closes that bypass while retaining a clear standalone unlock action.

## Watch out
A later PATCH may edit a section after a separate unlock-only PATCH. This is intentional: the first request is the explicit unlock step. For multi-field constraint changes that require one reviewable action, use the transition workflow and bind confirmation to its preview.

## In the code:
`packages/issue-planner/src/index.ts` checks the old and new lock state in `validateSectionConstraintTransition`; `tests/issue-section-constraints-update.test.ts` covers both the rejected compound request and accepted unlock-only request.
