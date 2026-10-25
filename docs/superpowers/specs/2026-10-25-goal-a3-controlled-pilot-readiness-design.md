# Goal A3 — Controlled InDesign Pilot Readiness Design

**Status:** User-authorized, synthetic-only readiness work. No live InDesign execution is authorized.
**Source:** User-provided Goal A3 objective attachment.

## Intent

Prepare the existing G1 communication pilot for a separately authorized one-shot, read-only InDesign test. Make the current trust boundaries clear, measure only local application bundle metadata, resolve what Adobe documents without treating it as runtime proof, close any focused synthetic test gap, and provide a reproducible operator runbook and an exact future owner-approval tuple.

## Goals and limits

- Inventory synthetic preparation, owner pairing/tickets, UXP transport, host-reported claims, native inspection, and proof verification using explicit evidence states.
- Keep the live host, UXP loading, open documents, native content, and private publications untouched.
- Preserve the exact loopback URL, existing narrow network permission, single-use ticket, no-retry behavior, and fail-closed outcomes.
- Add only focused tests for demonstrated coverage gaps; do not redesign storage or transport.
- Record measured facts, unknowns, and blockers separately. Never describe a channel report as authenticated Adobe process evidence.
- Deliver a private-data-safe operator procedure and leave the future authorization tuple blank wherever a value is not measured.

## Approaches considered

1. **Rebuild or redesign the pilot.** Rejected: the existing channel and synthetic safeguards are already implemented and covered; this adds scope and risk without evidence of a defect.
2. **Update only the prior operator packet.** Rejected: the current local app metadata and six requested refinement cycles need a consolidated, current evidence report, and a conflicting-payload replay deserves one direct regression assertion.
3. **Reuse the implementation, add one narrow replay regression, and write a current evidence report/runbook.** Selected: this matches the objective, keeps security surfaces fixed, and documents the remaining live blocker without implying readiness is authorization.

## Constraints

- Base branch is `main` at `9fc3fc266c8a96629f0bbb06a961a86377a901de`; work stays on `goal/a3-native-pilot-readiness-2026-10-25` in an isolated worktree.
- Do not start InDesign/UXP, load or install plugins, send a real host request, access an open document, or execute JSX/ExtendScript/MCP bridges.
- Do not widen manifest permissions, alter CORS policy, or substitute hostnames/ports.
- Keep local machine paths, ticket credentials, pairing secrets, and document data out of tracked files and public PR content.
- Commit and push scoped changes and open one PR against `main`; do not merge.

## Remaining implementation choices

- The exact test assertion will replay a consumed ticket with a different report body and verify that status and persisted response digest remain unchanged.
- The readiness report will classify claims as IMPLEMENTED, TESTED, NOT TESTED, BLOCKED, or UNSUPPORTED, and include source links for official Adobe claims.
- Six evidence-driven refinement cycles will be recorded as an audit trail of findings, corrections, and remaining unknowns.
- Independent code review will be read-only and will not authorize live execution.
