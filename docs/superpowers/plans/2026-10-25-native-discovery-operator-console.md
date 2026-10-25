# Stage 0 Operator Console implementation plan

Each task uses test-first implementation and a focused verification pass. Six refinement cycles across the integrated feature:

1. **Protocol gap / red tests:** reproduced multiple active tickets from concurrent store calls and showed there was no durable owner-list endpoint after a lost activation response.
2. **Store invariant:** implemented single-active/unresolved-session guard, session listing without bearer fields, and preserved request-dispatched uncertainty across expiry; focused 22 store/API tests passed.
3. **Owner API:** added safe pairing/readiness/session listing surfaces, exact same-origin/Fetch Metadata and cookie checks, API-wide no-store, and concurrent activation refusal; focused route/store tests passed.
4. **Operator workflow:** implemented no-auto-issue console, explicit runtime/zero-doc/fresh-scope acknowledgements, memory-only ticket handoff, deliberate clipboard copy, status refresh/revoke and expiry clearing; 3 focused Chromium tests passed.
5. **Adversarial review:** independent reviews found fail-open UI readiness on failed list, stale displayed source inventory, missing state announcement/focus handling, and multi-instance issuance risk. Fixed readiness gating and announcements, tied current candidate file bytes to the reviewed hashes, added a cross-store exclusive activation lock that fails closed on any pre-existing lock, and expanded E2E to cover five recovery cases. Remaining final CI/security checks are pending.
6. **Final verification:** local full unit suite passes (418/418); focused console Chromium suite passes (6/6); typecheck, production build, whitespace check and staged Gitleaks pass. Full 18-case Chromium suite was attempted; the first nine passed, then the existing synthetic-composition test failed because the filesystem ran out of space while writing its fixture (`ENOSPC`), and Playwright could not start the next worker. Hosted final-head CI/GitGuardian remain required before merge. Independent security and accessibility reviews found no residual actionable issues after fixes.

1. Add red session-store tests for single active/unresolved session, safe listing, and uncertain dispatch retention; then implement locked store invariants.
2. Add red route tests for pairing/readiness/list endpoints, exact browser security metadata, no-store, redaction and unresolved activation refusal; then implement minimal routes.
3. Add red UI/E2E tests for no automatic ticket, explicit preflight, pairing guidance, exact activation body, ephemeral ticket, explicit clipboard, status/revoke and lost page recovery; then implement the standalone console.
4. Add responsive and accessibility checks, including keyboard interaction and axe, then fix observed issues.
5. Run complete test/lint/build/E2E and secret/security scans; resolve findings without touching native host or private evidence.
6. Obtain independent code/security review, address findings, publish one focused PR and verify final-head checks before any routine integration.
