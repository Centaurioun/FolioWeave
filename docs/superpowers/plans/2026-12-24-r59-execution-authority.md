# R59 Execution Authority Implementation Plan

> **For agentic workers:** Use the assigned isolated worktree and report exact commits to the lead.

**Goal:** Consolidate future native execution authority and preserve legacy evidence.
**Architecture:** Existing local server owns authenticated service access; a transactional authority store serializes lifecycle transitions. Native effects require a durable dispatch intent and remain unknown after interruption.
**Tech Stack:** TypeScript, Node 22 built-in SQLite, existing Express and test runner.
**Spec:** docs/superpowers/specs/2026-12-24-r59-execution-authority-design.md

## Global Constraints

No live stores, migration, native dispatch, host lock reclamation, frozen input changes or merge. No MCP implementation.

## Review Focus

Concurrent processes; crash after dispatch intent; stale reservation; successor replay; legacy or alternate-root bypass.

### Task 1: Transactional authority

Create src/server/execution-authority-store.ts with transactional run, approval, admission, reservation, retirement and audit state. Test with synthetic roots and child processes. Lead reviews exact candidate before integration.

### Task 2: Service boundary

Route supported native authorization and dispatch through the coordinator; restrict legacy direct execution and injected paths. Preserve historical read access. Wire CLI through authenticated local transport. Verify source and scope bindings.

### Task 3: Qualification and publication

Run deterministic crash and race tests, full regression, lint, build and Chromium E2E. Conduct six sequential independent Critic cycles, document limitations and publish a draft only after a coherent candidate exists. Verify exact-head hosted CI; no merge.
