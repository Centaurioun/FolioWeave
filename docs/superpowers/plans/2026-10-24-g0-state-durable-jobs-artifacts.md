# G0-STATE Task G0.4 — Implementation Plan

**Objective:** Add durable local native-job records and immutable source/derivative artifact storage on the dedicated G0-STATE branch. Stop after opening a PR; do not merge.

**Design:** [G0-STATE durable jobs and artifacts](../specs/2026-10-24-g0-state-durable-jobs-artifacts-design.md).
**Base:** `e8e0784b8553f19e756fcb5e96d107b54d39d374`.
**Toolchain:** Bun 1.4.0.
**Worktree:** `/Users/yusuf/Repos/FolioWeave-g0-state`, branch `feat/g0-state-durable-jobs-artifacts`.

## TDD execution sequence

### 1. Contracts and pure rules (lead owns)

1. Add focused failing tests for `NativeJobRecord`, journal event, artifact metadata, state transition and canonical idempotency request schemas.
2. Run only the focused test command and capture RED.
3. Add additive versioned schemas/types under `packages/contracts/src/index.ts`, preserving current render contracts. Add pure transition and idempotency validation helpers in the existing contract module if appropriate; do not duplicate validators.
4. Run focused tests and capture GREEN; run lint for type consistency.

### 2. Journal store (worker owns implementation plus tests)

1. Write tests for append/replay, sequence and hash chain, snapshot checkpoint/replay, truncated tail, complete corruption, unknown schema, illegal transition, concurrent idempotency, digest conflict, writer poisoning after sync error, and restart recovery from `running`.
2. Demonstrate RED, implement `src/server/native-job-store.ts`, then demonstrate GREEN.
3. Ensure accepted records are fsynced before reporting success; ensure `running` is never replayed as automatically executable.

### 3. Artifact store (worker owns implementation plus tests)

1. Write tests for immutable source bytes, derivative namespace, hash verification, generated IDs, exclusive publication, rejected traversal/symlink/hardlink/overwrite, corruption/missing manifest target, fault injection, and conservative recovery/cleanup.
2. Demonstrate RED, implement `src/server/artifact-store.ts`, then demonstrate GREEN.
3. Verify only synthetic bytes are used and no arbitrary path is exposed.

### 4. Server integration (lead owns `server.ts`, repository integration, and package scripts)

1. Add integration tests first: upload persists source bytes and metadata before successful response; render job creation persists queued/running/terminal results without changing public renderer response; duplicate/conflicting idempotency behavior; restart and missing ephemeral context remain unresolved; no native mutation is triggered by approval/job persistence.
2. Demonstrate RED and integrate injected stores into server startup and upload/job routes with trusted configured roots.
3. Register focused test files in the explicit standard test script. Preserve existing adapter and approval behavior; do not couple the approval ledger transactionally or turn it into native permission.
4. Demonstrate GREEN and run focused integration checks.

### 5. Integrated verification and reviews

1. Run focused job, artifact, server, approval-compatibility and adversarial tests.
2. Run `bun run test`, `bun run lint`, and `bun run build` from the dedicated worktree.
3. Inspect `git diff --check`, exact changed/staged paths, `git ls-files .local`, ignore evidence, and ensure no private source or secrets are tracked.
4. Request independent security review; fix or document each finding with a separate verification result.
5. Complete six-cycle iterative refinement; each cycle must include a concrete threat/failure challenge, resulting change or reasoned disposition, and a verification reference.
6. Commit, push, and open PR titled `feat(state): persist native jobs and immutable artifacts`, target `main`; do not merge.

## File ownership and concurrency

The lead owns shared contracts, `server.ts`, `src/server/repository.ts`, package test registration, design/plan, integration tests, and final review. After contracts are stable, two implementation workers may operate in parallel:

- Journal worker exclusively owns `src/server/native-job-store.ts` and `tests/native-job-store.test.ts`.
- Artifact worker exclusively owns `src/server/artifact-store.ts` and `tests/artifact-store.test.ts`.

Each worker owns its implementation and corresponding tests. Neither may edit shared contracts, server integration, package scripts, or the other worker's files. Workers must use GPT-6 Luna Medium, read root `AGENTS.md`, use synthetic fixtures only, save reports under `.local/artifacts/agent-runs/g0-state/`, and make no commit, push, or PR. Lead performs all integration and release actions.

## Exit evidence

Completion requires concrete evidence for each assigned test command/exit status, negative security tests, recovery semantics, independent review, six-cycle results, commit SHA, PR URL, hosted CI state, and remaining limits. If integrity or authorization guarantees cannot be demonstrated, report NO-GO and keep native mutation disabled.
