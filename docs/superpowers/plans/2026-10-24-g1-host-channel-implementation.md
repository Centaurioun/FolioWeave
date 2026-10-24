# G1 Host Channel Implementation Plan

> **For agentic workers:** Use TDD and subagent-driven development for independent tasks; each owner gets exclusive source and test files. This plan executes the active G1-HOST-CHANNEL goal only.

**Goal:** Add a narrowly scoped synthetic-tested, owner-paired UXP-to-FolioWeave channel candidate while keeping actual InDesign contact and native inspection/mutation disabled.

**Architecture:** Reuse FolioWeave's existing loopback Express listener; do not create a second listener or change the fixed synthetic child/private-stdio worker. Add opt-in, one-use session state bound to a prior successful durable readiness job and server-resolved derivative/materialization identity. A separate UXP panel candidate sends one bounded read-only observation only after a user click and explicit ticket paste. All returned host data remains untrusted; synthetic responses always keep native availability, mutation and proof disabled. Server restart discards sessions and invalidates tickets.

**Alternatives:** WebSocket adds persistent authority and cancellation/reconnect ambiguity without a measured need, so reject it. A manual unbound console report avoids a listener but cannot test session binding/replay, so retain it only as the existing static probe. Reuse of the current loopback Express server with a fixed one-shot HTTP route is selected by this plan; no new listener is created. Official Adobe docs support UXP `fetch`, network permission declarations and manifest v5, but do not document InDesign loopback, port matching or CORS behavior. Those remain unverified and block any live-host GO.

**Tech Stack:** Bun 1.4.0, TypeScript/Express, Zod, Node test runner, plain UXP JavaScript, no new dependencies.

**Scope:** G1-HOST-CHANNEL Sections 5–16 of the active user objective. No G1.3 extraction, native mutation, InDesign launch, UXP installation/load, G0-STATE subsystem or generic command execution.

## Tasks

1. Define strict channel ticket/report envelope schemas and one-shot session manager. TDD replay, expiry, revocation, exact binding, bounds and static-report rejection.
2. Add owner-only issue/revoke and bounded report routes to the existing server. Require an existing successful readiness job; resolve source/derivative/plan/materialization/path from application-owned stores; compare every scope field; return untrusted classification and fixed disabled flags. Use raw bounded JSON and reject duplicate keys. No token/body logging.
3. Add a separate InDesign-only UXP panel candidate with exact loopback network permission, pasted one-use ticket, explicit submit action, one fixed `fetch`, no retries, no content read, and only approved host/document identity properties. No traffic on panel load. Keep current static probe unchanged.
4. Add actual loopback HTTP integration tests with synthetic client and a dispatch counter; test the 30 Section 11 adversarial cases that apply. Verify unauthenticated/malformed/replayed traffic yields zero host/native dispatch and never produces native proof.
5. Update the owner approval packet with endpoint/permissions, manual pairing/revocation, evidence limits and exact later authorization; record unknown loopback/CORS/port behavior and residual same-user threat.
6. Independent security review; resolve in-scope findings; perform six documented refinement cycles; verify full test/lint/build, JavaScript syntax, diff and PR head checks.

## Decisions and limitations

- Existing `LocalPairing` proves possession of a configured local secret, not personhood or OS identity. Owner approval of a ticket is a separate local event; a UXP bearer token does not attest Adobe-signed code or an InDesign process.
- Ticket secret is random, returned once, short-lived, target-bound and never persisted or logged. Session state is in memory; restart invalidates all sessions. The existing durable job journal remains authority for the readiness job and no second journal is added.
- UXP loopback compatibility, exact permission port syntax and origin/CORS are unknown until a separately authorized runtime test. This candidate remains disabled unless explicitly enabled and does not establish native evidence.
- Timeouts, disconnects, cancellation after send, or ambiguous results consume the session, create no automatic retry, and require reconciliation.
