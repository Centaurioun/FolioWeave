# SWARM-AUDIT-01 — Domain 09: Strategic Alternatives & No-Change Baseline (v7)

- **Baseline:** `Centaurioun/FolioWeave` @ `843dcdb4798126bd9f04c006ac994943386138be`
- **Date:** `2026-12-23`

## Option 0 — Explicit No-Change / No-Action Baseline (`FW-04-001`)
- **Description:** Retain the repository at commit `843dcdb4798126bd9f04c006ac994943386138be` without code or doc changes.
- **Viable For:** Structural pre-flight checks in single-user local environments.
- **Not Viable For:** Claiming verified native Adobe InDesign typesetting, PDF/X-6 or PDF/UA-2 compliance, RTL/Turkish typography, or multi-user security.
- **Cost:** Zero engineering effort. **Risk:** Known blind spots and excluded tests remain open.

## Option 1 — Phase 0: Test-Gate Integrity & Local Hygiene *(Recommended Next Phase)*
- **Description:** Fix `tests/*.test.ts` glob exclusion (`FW-01-002`), address `LocalArtifactStore.audit()` report dir omission (`FW-06-001`), add `LocalPairing.pair()` guards (`FW-06-002`), and add read-only data-dir/lease diagnostics (`FW-02-003`, `FW-02-004`).
- **Failure-Mode Triage:** If newly un-excluded in-package tests fail, classify them as genuine regressions vs. quarantined legacy tests before proceeding to Option 4.
- **Exit Criteria to Transition to Option 3/4:** 100% of in-package tests discovered and triaged (zero silent exclusions); `LocalArtifactStore.audit()` covers `report`; `LocalPairing.pair()` enforces testable per-client rate-limit rejection, expired-session sweep, and input type guard (`FW-06-002`).
- **Cost:** Low (days). **Evidence:** HIGH. **Risk:** Low (latent test failures possible on first run).

## Option 2 — Documentation & PR/Branch Reconciliation (`FW-02-002`↔`FW-04-006`, `FW-01-006`, `FW-02-005`, `FW-07-005`)
- **Description:** Reconcile stale `AGENTS.md` instructions against `README.md`/`package.json`, archive point-in-time docs under `source/docs/`, and decide disposition of the 7 open PRs (explicitly noting PR #45 supersedes PR #43 for `FW-03-005`).
- **Cost:** Low–Medium. **Evidence:** HIGH. **Risk:** Stale branches may carry unmerged intent if closed hastily.

## Option 3 — Native InDesign Verification Harness (`FW-01-003`, `FW-06-004`, `FW-01-005`, `FW-03-006`)
- **Description:** Stand up an authorized, licensed Adobe InDesign host with a real-magazine golden corpus to empirically test IDML round-trip, UXP transport, page-fit calibration, and same-host write exclusion.
- **Decision Gates for Unresolved Sub-Branches:**
  - *Adapter Selection (`FW-04-002`):* Benchmark minimal FolioWeave-owned adapter vs. Nutria/Zach MCP on native host.
  - *Runtime Topology (`FW-04-003`):* Evaluate whether a UXP-first plugin eliminates the local Express server for single-user shops.
- **Privacy / Licensing Boundary (`FW-01-005`):** Any proposed real-magazine golden corpus must be explicitly licensed/authorized and stripped of PII or unpublished embargoed content prior to ingestion.
- **Cost:** High (external license + corpus prerequisite). **Evidence:** MEDIUM. **Risk:** Blocked until host/corpus access is approved.

## Option 4 — Incremental Monolith Decomposition (`FW-02-001`, `FW-07-001`..`004`)
- **Description:** Split `server.ts`, `App.tsx`, god modules, and consolidate 5 UXP bundles.
- **Prerequisite:** **Must follow Option 1 (`FW-01-002`)**.
- **Cost:** Medium–High. **Evidence:** HIGH. **Risk:** Regression risk if executed before test-glob fix.

## Option 5 — Standards-Aligned IR & Open Typesetting (`FW-04-004`, `FW-04-005`, `FW-08-004`, `FW-08-005`, `FW-05-007`)
- **Description:** Invest in JATS 1.4 XML IR and open preview engines (Paged.js / Typst) to reduce proprietary IDML lock-in.
- **Cost:** High. **Evidence:** LOW–MEDIUM (`FW-04-004` is `LOW`). **Risk:** Trades away native `.indd` fidelity.
