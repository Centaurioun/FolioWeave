# Goal A3.5 Zero-Document Host Discovery Implementation Plan

> **For agentic workers:** Follow the task steps with synthetic tests only. The current user authorization permits offline code development and synthetic testing, not Adobe runtime contact.

**Goal:** Add an independent zero-document UXP transport discovery protocol that can never authorize native inspection, mutation, or proof.

**Architecture:** Keep Stage 1 unchanged. Add a versioned Stage 0 contract, independent durable owner activation/report service, fixed loopback route, and separate UXP candidate. Restart or persistence uncertainty fails closed.

**Tech Stack:** TypeScript, Zod, Express, Node crypto/filesystem, plain UXP JavaScript, Node test runner; no new dependencies.

**Spec:** `docs/superpowers/specs/2026-10-25-goal-a3-5-zero-document-host-discovery-design.md`

## Global Constraints

- Live InDesign/UXP execution, installation/loading, document access and pilot commands are prohibited.
- Stage 0 protocol, capability, tokens, journal and evidence classification are non-interchangeable with Stage 1.
- Fixed permission is exactly `http://127.0.0.1:3000`; do not widen CORS or network permissions.
- Host/runtime/document-count values remain untrusted claims; inspection, mutation and proof flags always remain false.
- Do not modify or overwrite source manuscripts or native documents; do not stage private `.local/` material.

## Review Focus

- Cross-protocol credential substitution — test each Stage 0/Stage 1 token against the other endpoint.
- Restart or corrupt persistence — test no success and reconciliation-required after uncertain state.
- Concurrency and replay — test a racing duplicate and conflicting second payload.
- Origin/Host and preflight behavior — test exact loopback, null/missing/wrong origin, fetch-site and OPTIONS.
- Candidate metadata scope — static/mocked test zero-only count access and no document-property access.

---

### Task 1: Stage 0 protocol and report contract

**Files:** Create `packages/native-bridge/src/host-discovery-protocol.ts`; test `tests/native-host-discovery-protocol.test.ts`.

Define strict ticket/report schemas, fixed version/capability/classification, correlation IDs, max 60-second lifetime, expected host/runtime claims, count exactly zero, transport status, and explicit limits. Reject unknown keys and prohibit document/source/proof fields structurally. Add canonical digest helpers and report validator.

### Task 2: Independent durable session authority

**Files:** Create `src/server/native-discovery-session.ts`; test `tests/native-discovery-session.test.ts`.

Implement explicit opt-in activation, cryptographically random one-use credential, digest-only journal, expiry/replay/revocation, request concurrency lock, durable append/atomic state, fixed bounded capacity/rate limiting, and startup fail-closed reconciliation. No Stage 1 manager reuse.

### Task 3: Service and HTTP integration

**Files:** Create `src/server/native-discovery-service.ts`; modify `server.ts`; test `tests/native-discovery-server.test.ts`.

Add one fixed Stage 0 endpoint and owner activation/revoke/status endpoints guarded by existing local owner pairing plus explicit opt-in. Require exact `127.0.0.1:3000` Host, exact same-origin Origin, and acceptable fetch-site. Reject OPTIONS without CORS. Parse bounded raw JSON with duplicate-key rejection. Persist terminal outcome before returning success; persistence ambiguity returns refusal/reconciliation. Emit no secrets/body to logs. Always return false inspection/mutation/proof flags.

### Task 4: Separate zero-document candidate

**Files:** Create `tools/native-inspector/discovery-candidate/{manifest.json,index.html,main.js}`; test `tests/native-host-discovery-candidate.test.ts`.

Validate strict ticket fields. On one deliberate click, read only collection length and bounded host/runtime metadata; require exactly zero, catch getter failures, send one POST, never auto retry. Keep fixed numeric-loopback manifest permission. Inventory SHA-256 for all candidate source files.

### Task 5: Security review, evidence, and refinement

**Files:** Create `docs/reviews/2026-10-25-goal-a3-5-zero-document-host-discovery.md`, `docs/superpowers/reviews/2026-10-25-goal-a3-5-security-review.md`, and update the design/plan as evidence warrants.

Review protocol separation, auth, persistence, concurrency, replay, restart, request origin, provenance, privacy and Stage 1 regression. Complete six evidence-driven refinement cycles. Run focused Stage 0 tests, Stage 1 channel tests, full npm test, e2e, lint, build, diff/privacy checks. Do not claim live compatibility.

### Task 6: Publish isolated owner-review PR

Confirm only scoped files are changed; record branch/base/head, candidate hashes, test counts and limitations. Commit and push requested branch, create a PR against main without merging, attach the PR in Codex, and report final CI/GitGuardian status only after observing the final head checks.
