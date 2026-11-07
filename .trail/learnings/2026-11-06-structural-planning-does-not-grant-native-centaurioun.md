---
title: Structural planning does not grant native approval
author: Centaurioun
date: 2026-11-06
branch: codex/pr-consolidation-20261107
id: l-1e264460
scope: repo
status: active
src: agent
touches:
  - server.ts
  - tests/server-approval.test.ts
---

## Decided

Keep structural planning and native approval as separate authorities. Native operation approval must match the persisted plan article's confirmed file and Story, in addition to existing paired identity and operation scope. Native mutation remains disabled.

## Tried and ruled out

Transplanting the historical security branch's paired-session gate onto every structural plan confirmation broke the current Composer browser workflow. The old branch predates the source-preserving Composer. Reusing it wholesale would change a broader product boundary; retain only the missing operation-approval binding check in this consolidation.

## Watch out

An approved archetype or a SHA-shaped source declaration is not a confirmed article-to-Story binding. Synthetic library success does not satisfy application/native host acceptance.

In the code: server.ts buildApprovalScope; tests/server-approval.test.ts; packages/issue-planner/src/design-dna-adapter.ts; Issue #46 remains the app/native acceptance gate.
