---
title: Story Flow budget alternatives must retain section identities
author: Centaurioun
date: 2026-11-07
branch: codex/persistent-section-constraints-20261107
id: l-139ba476
scope: repo
status: active
src: agent
touches:
  - packages/contracts/src/index.ts
  - packages/issue-planner/src/budget-optimizer.ts
  - packages/issue-planner/src/index.ts
  - packages/issue-planner/src/whole-issue-planner.ts
  - packages/story-flow/src/planning.ts
  - server.ts
  - src/App.tsx
  - src/components/IssuePlannerView.tsx
  - src/lib/api.ts
  - src/server/repository.ts
---

## Decided
When a persisted issue plan uses stable section IDs, the planner and Story Flow budget optimizer must carry those IDs into every generated alternative and enforce constraint matching by ID. Label fallback is only for legacy runs without stable membership. If deferring articles would leave a persisted section without members, omit that alternative instead of silently dropping its constraint.

## Tried and ruled out
The initial change passed the saved constraints to whole-issue planning, but the continuation path's second budget optimization still generated a compact alternative without article section IDs. Versioned plan validation then failed with SECTION_ID_REQUIRED_FOR_CONSTRAINED_LABEL and SECTION_WITHOUT_MEMBERS. Forwarding IDs through alternatives and gating orphaning defer alternatives fixed the failure.

## Watch out
Story Flow also selects the continuation's section by label and passes the schedule through a second optimizer call. Both paths must remain ID-aware whenever the saved plan has section constraints. This remains heuristic page budgeting and does not validate native InDesign fit.

## In the code:
`packages/issue-planner/src/whole-issue-planner.ts` bridges saved article membership into planner inputs. `packages/issue-planner/src/budget-optimizer.ts` enforces exact IDs in stable mode and preserves them in alternatives. `packages/story-flow/src/planning.ts` compares schedule identity with the saved plan and enables stable-ID optimization.
