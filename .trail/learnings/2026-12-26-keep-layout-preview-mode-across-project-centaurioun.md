---
title: Keep layout preview mode across project changes
author: Centaurioun
date: 2026-12-26
branch: codex/sra-02-client-resource-ownership
id: l-b5800bc0
scope: repo
status: active
src: agent
touches:
  - src/components/LayoutWorkspaceView.tsx
  - src/hooks/useFolioWeaveWorkbench.ts
  - src/lib/api.ts
  - tests/e2e/editorial.spec.ts
  - tests/workbench-file-selection.test.ts
---

## Decided
Keep LayoutWorkspaceView mounted across project changes so its preview-mode preference survives. Scope large project-derived records such as the last composed record to the project ID, clear them on the existing project-context effect, and let the workbench hide old snapshots immediately.

## Tried and ruled out
Adding the project ID as a React key to LayoutWorkspaceView isolated internal state but reset the user-selected preview mode. Three existing project-switch tests failed until the key was removed.

## Watch out
Project-scoped data and presentation preferences have different lifetimes. Do not use a broad remount to enforce data isolation unless the affected preferences are intentionally reset.
