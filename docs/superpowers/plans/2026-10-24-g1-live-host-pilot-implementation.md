# G1 Live Host Pilot Gate Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:test-driven-development for every behavior change and superpowers:verification-before-completion before reporting completion. This plan executes only G1-LIVE-HOST-PILOT-GATE; never run Adobe/UXP or merge.

**Goal:** Make one future read-only InDesign communication pilot operationally prepared while keeping this milestone synthetic-only and stopping before live authorization.

**Architecture:** Existing Express loopback app, existing fixed child/private stdio worker, artifact store, materializer, trusted catalog, job journal and UXP channel. Explicit paired-owner activation creates one ticket scoped to one synthetic readiness job and exact host/runtime versions. No listener, global/env switch, new persistent store, retry, native proof or mutation.

**Tech stack:** Bun 1.4.0, TypeScript/Express, Zod, Node test runner, existing fixtures, plain UXP JavaScript; no dependency changes.

**Design:** `docs/superpowers/specs/2026-10-24-g1-live-host-pilot-design.md`.

## File and interface map

- `packages/native-bridge/src/host-channel-protocol.ts`: ticket/report schema; bind activation host/runtime scope.
- `packages/contracts/src/index.ts`: durable host-channel session scope/status fields.
- `src/server/native-channel-session.ts`: one-use credential state, deadline observation, bounded replay cache.
- `src/server/native-channel-service.ts`: explicit owner activation, report consume/finalize, status/revoke reconciliation.
- `src/server/native-job-store.ts`: allowed transitions and recovery for existing append-only journal.
- `server.ts`: remove boolean bypass; always refuse report absent active activation; owner-only activation/status/revoke routes.
- `tools/native-inspector/prepare-synthetic-pilot.ts`, `tools/native-inspector/activate-synthetic-pilot.ts`: safe local-server clients for fixed synthetic preparation and explicit one-shot activation; ticket goes only to a fresh mode-0600 ignored file, never stdout/evidence.
- `tests/native-channel-session.test.ts`, `tests/native-channel-server.test.ts`, `tests/native-job-store.test.ts`: lifecycle and activation TDD.
- `tests/native-pilot-fixture-cli.test.ts`, `package.json`: deterministic synthetic workflow and command/test registration.
- `tools/native-inspector/channel-candidate/*`: inspect/hash only, no runtime edits unless a correctness defect appears.
- `docs/superpowers/plans/2026-10-24-g1-first-live-communication-pilot.md`: final exact operator sequence and owner authorization request.
- `.local/artifacts/agent-runs/g1-live-pilot/`: private agent reports, review and six-cycle evidence; never stage.

## Task 1 — Repair clock-dependent static candidate tests

1. Add a syntactically valid ticket fixture whose `issuedAt`/`expiresAt` are relative to the test clock and with protocol-valid IDs, hashes and credential.
2. Run `bun x tsx --test tests/native-channel-candidate-static.test.ts`; demonstrate the existing two stale-fixture failures are removed without changing the candidate behavior.
3. Keep test-only changes limited to this file.

## Task 2 — Ticket activation scope and owner operation

1. Add failing protocol tests for expected InDesign/UXP versions and activation-scope digest.
2. Implement ticket/report binding for exact owner-approved host/runtime strings, target digest, plugin digest and capabilities. Server recomputes scope; client echoes values only.
3. Add failing HTTP tests proving no activation by default, unpaired/cross-origin/refused/stale job cannot activate, exact one owner activation issues one ticket, ticket scope mismatch/refusal is terminal, and there is no `nativeChannelEnabled` bypass.
4. Implement one paired-owner route on the current app using job ID plus exact expected host/runtime versions and an explicit read-only confirmation. Do not accept a caller path, artifact hash, plugin hash or executable data as authority.
5. Remove boolean route gating and require the in-memory active one-shot activation for report acceptance. Activation is bound to the ticket's <=60 second deadline, one job and one report attempt.
6. Add `pilot:activate` CLI: secret only from process env; fixed `http://127.0.0.1:3000`; typed confirmation; validates evidence manifest; one paired activation call; writes one ticket only to a fresh ignored mode-0600 output file; never logs ticket or retries; refuses other hosts.
7. Run focused protocol/server/control tests before continuing.

## Task 3 — Session expiry, concurrency and recovery

1. Add failing unit and integration cases for passive expiry/status, expiry across restart, consumed terminal state, revocation, expiry/report race, and journal failures during issue/revoke/dispatch/finalization.
2. Add a session-manager observation API that reports `active`, `expired`, `revoked` or `consumed` without leaking credentials; transitions expiry synchronously and never recycles IDs/nonces.
3. Add a service-level per-session reconciliation/serialization path. Status exposes durable phase and a qualified runtime/reconciliation view where journal state lags. Persist `expired` only if the current process can establish the unused credential remained active through deadline. After restart, `pairing-active` stays reconciliation-required.
4. On consume-before-journal failure or terminal append failure, return no accepted response; status must not falsely claim active or durable success. Same job remains unusable; no retry.
5. Preserve max 256 retained tickets; test overflow and no capacity reset except process restart.
6. Run focused channel/journal suite.

## Task 4 — Reproducible synthetic derivative preparation

1. Add failing CLI/client tests for required pairing configuration, only numeric loopback, only fixed `minimal-valid.idml`, no caller file/path, unique idempotency, HTTP refusal, output outside `.local/artifacts/g1-live-pilot`, overwrite/symlink refusal, secret non-output, and manifest integrity.
2. Add `pilot:prepare` that calls the already-running local app's project, synthetic fixture, local pairing, and synthetic readiness APIs; it must not create a server/listener or contact the report route.
3. Return a narrow `syntheticPilotEvidence` from a newly dispatched readiness route: project/file/plan identity+digest, source and derivative IDs/hashes, materialization ID/path/size/device/inode/link count, readiness job/worker receipt and explicit synthetic classification. Do not include source bytes, pairing secret, cookie, bearer, editorial content, or claim Adobe openness.
4. Atomically write a mode-0600 JSON evidence manifest into a fresh private ignored output directory. Verify output directory ancestry and file inode/hash after write. Fail without retry if readiness outcome is uncertain.
5. Add tests with a synthetic HTTP server fixture and inspect exact file permissions/hash plus no native dispatch/proof. Separately test activation CLI with synthetic route and assert secret/ticket never appear in captured stdout/stderr.

## Task 5 — Reviewed plugin inventory and owner packet

1. Add a deterministic inventory command/helper that lists exactly manifest/index/main and SHA-256 without loading/executing UXP. Test stable paths and digest format.
2. Write the owner packet at `docs/superpowers/plans/2026-10-24-g1-first-live-communication-pilot.md`, including verified facts, placeholders/`NOT_MEASURED`, exact synthetic preparation command, package hashes, exact one-way operator steps, stop/reconcile/revoke/cleanup instructions, evidence classes, privacy, same-user threat and explicit owner authorization request.
3. Record Adobe documentation ambiguity about macOS HTTP / loopback / port-qualified permission / CORS; do not relax policy to compensate.

## Task 6 — Independent review and six cycles

1. Request a read-only security review on exact head and resolve blocking findings with TDD.
2. Complete six cycles: activation boundary; identity/authorization; lifecycle; source/derivative integrity; operator procedure; independent review/live pilot gate. Record evidence, counterexamples, corrections and GO/NO-GO under `.local/artifacts/agent-runs/g1-live-pilot/six-cycle-refinement.md`.

## Task 7 — Full verification and PR

1. Run focused channel/session/fixture tests and existing G0/G1 regressions.
2. Run `node --check` on candidate and new JS; `bun run test`, `bun run lint`, `bun run build`, `git diff --check`.
3. Verify all tests are registered; verify no local artifacts are tracked; inspect staged file paths/diff.
4. Push branch `feat/g1-live-host-pilot-gate`, open PR `feat(native-inspection): prepare first controlled live host communication pilot` to `main`, inspect PR and GitHub Actions.
5. Do not merge. Stop before any Adobe/UXP runtime or owner approval.

## Execution notes

- Baseline: remote `origin/main` and clean new worktree at `bc31b0495729ffee004df045fca9ede183deea4d`.
- Baseline test: 205/207 passed; two candidate static tests failed because a hard-coded ticket expired and violates the current strict protocol shape. Baseline lint/build passed; existing Vite `__dirname` warning observed.
- The user's primary worktree is locally behind origin and is read-only; do not synchronize or modify it.
