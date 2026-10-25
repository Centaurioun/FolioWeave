# Goal A3 Controlled InDesign Pilot Readiness Implementation Plan

> **For agentic workers:** Execute the following tasks serially in the isolated Goal A3 worktree. Lead agent owns implementation and associated test; code review is read-only.

**Goal:** Produce an evidence-backed, synthetic-only readiness report and close the one-use changed-payload replay test gap without enabling Adobe execution.

**Architecture:** Reuse the existing native bridge, server channel, renderer contracts, UXP candidate, and pilot CLI. Add only a regression assertion to the current channel integration test, then add a consolidated review/runbook covering capability boundaries, local metadata, Adobe documentation, six refinement cycles, and the future owner tuple.

**Tech Stack:** TypeScript, Node test runner via `tsx`, Markdown, shell read-only metadata tools, official Adobe developer documentation.

**Spec:** `docs/superpowers/specs/2026-10-25-goal-a3-controlled-pilot-readiness-design.md`

## Global Constraints

- Never launch InDesign or UXP, load/install plugins, read/open native documents, send a live host request, or execute JSX/ExtendScript/MCP bridges.
- Keep the candidate permission at `http://127.0.0.1:3000`; do not broaden destinations or CORS.
- Preserve immutable source bytes and keep credentials, local paths, and document contents private.
- Target only synthetic test fixtures and focused read-only metadata inspection.
- Do not merge; commit/push the scoped branch and open one PR against `main`.

## Review Focus

- Same one-use ticket replayed with a conflicting body must not change its consumed outcome or accepted response digest.
- A transport response remains an untrusted claim and never becomes authenticated Adobe process evidence.
- Bundle metadata disagreement is disclosed and does not get silently normalized.
- Adobe documentation statements are not runtime compatibility proof.
- The runbook contains enough identification, hashing, stop, revoke, timeout, and reconciliation detail without exposing secrets or private files.

---

### Task 1: Pin the changed-payload replay behavior

**Files:**
- Modify: `tests/native-channel-server.test.ts`

**Interfaces:** Existing loopback HTTP fixture and ticket/report helpers; no production interface changes.

- [x] Add an assertion that resubmitting the consumed ticket with a changed document ID returns refusal and does not change the already accepted `responseDigest` or `response-received` phase.
- [x] Run the focused channel server test and confirm the current one-use implementation passes.

### Task 2: Write current evidence report and operator runbook

**Files:**
- Create: `docs/reviews/2026-10-25-goal-a3-controlled-indesign-pilot-readiness.md`

**Interfaces:** Cite current source/tests, current local metadata observations, and official Adobe documentation.

- [x] Inventory implemented, tested, untested, blocked, and unsupported capabilities.
- [x] Record OS/app bundle observations and Spotlight conflict; leave runtime UXP unmeasured.
- [x] Explain Adobe documented support and the live-only uncertainty around exact loopback port, Origin, and CORS behavior.
- [x] Include the reproducible synthetic runbook, exact future owner tuple, refusal/timeout/revocation/reconciliation steps, and six evidence cycles.
- [x] Distinguish instructions from actions already performed.

### Task 3: Review, verify, and publish

**Files:**
- Read-only review of the Goal A3 diff.

- [x] Run the focused synthetic suite, full `npm test`, `npm run lint`, `npm run build`, and `git diff --check`.
- [x] Inspect tracked/staged privacy scope and verify `.local` remains untracked/ignored.
- [x] Recompute candidate file SHA-256 values without loading the plugin.
- [ ] Commit and push the topic branch, create one PR against `main`, and stop before any real Adobe action.
