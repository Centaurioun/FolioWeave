# G1 Native Host Readiness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** Add an application-owned synthetic readiness pipeline that validates current project/artifact/plan/job authority, materializes a private IDML derivative, and verifies its exact bytes through an authenticated fixed child worker without claiming InDesign observation.

**Architecture:** A server-only `TrustedNativeCatalog` derives all evidence from `LocalArtifactStore`, `NativeJobStore`, and current `EphemeralProjectRepository` state. A byte-identical materializer persists path/file identity additively in the existing artifact manifest. A single fixed child process over private stdio reads the exact file handle, returns a bounded session-bound mock receipt, and records lifecycle in the existing job journal. The server exposes only a paired loopback readiness endpoint with opaque selectors; native host inventory and native success remain unavailable.

**Tech Stack:** TypeScript, Zod, Node/Bun filesystem APIs, `node:child_process`, Bun 1.4.0, existing artifact manifest and hash-chained job journal.

**Spec:** `docs/superpowers/specs/2026-10-24-g1-native-host-readiness-design.md`

## Global Constraints

- Baseline is `aa4b1784d5da92aad2054898b2b495a61f425960`; use the isolated `feat/g1-native-host-readiness` worktree.
- Never execute InDesign, AppleScript, JSX, ExtendScript, UXP, a native host, or an MCP server.
- Never accept caller paths, target evidence, host inventory, PID, source bytes, or proof metadata as authority.
- Do not modify original sources; materialized `.idml` is a byte-identical generated derivative with structural status only.
- Do not add a second job/artifact persistence system; extend the existing manifest and journal additively.
- Keep native mutation disabled and native inspection success unavailable; synthetic worker output is `mock` with `hostContacted: false`.
- Missing in-memory project/plan state, stale plan digest, uncertain worker result, invalid worker identity, or filesystem identity change fails closed without automatic retry.
- New tests must be registered in the explicit `package.json` test command.
- Subagents use GPT-6 Luna Medium only and have exclusive file ownership.

## Review Focus

- Caller-forged project/artifact/path/plan/host evidence must never reach worker dispatch; tests assert zero dispatches.
- Duplicate source-hash-to-project-file mappings and duplicate job/result mappings must reject as ambiguous.
- An unchanged plan version with changed canonical plan content must be stale by digest.
- A materialized file must remain byte-identical, private, regular, single-link, unique and separately identified from its `.blob` object.
- Replacement between catalog resolution and child open must fail by exact `(device,inode,linkCount,size,sha256)` mismatch.
- Worker timeout, disconnect, malformed response, crash, cancellation, replay or late response cannot become success or retry authorization.
- Process exit proves only worker exit. No response may assert host document identity or `native-app-verified` proof.

## File Ownership Map

- Lead: `packages/contracts/src/index.ts`, `src/server/artifact-store.ts`, `src/server/native-job-store.ts`, `src/server/trusted-native-catalog.ts`, `tests/trusted-native-catalog.test.ts`, `server.ts`, `tests/native-readiness-server.test.ts`, `package.json`, this design/plan, orchestration and review records.
- Materializer worker: `src/server/native-derivative-materializer.ts`, `tests/native-derivative-materializer.test.ts`.
- Worker lifecycle worker: `packages/native-bridge/src/synthetic-readiness-worker.ts`, `tests/synthetic-readiness-worker.test.ts`.
- Security reviewer: read-only source review and unique ignored report only.
- Adversarial design reviewer: read-only test/attack matrix and unique ignored report only.

No worker edits shared contracts, artifact/job stores, server routes, package scripts, or another worker's files.

## Tasks

### Task 1 — Freeze additive manifest and journal contracts (Lead)

**Files:** modify `packages/contracts/src/index.ts`, `src/server/artifact-store.ts`, `src/server/native-job-store.ts`; test existing `tests/artifact-store.test.ts`, `tests/native-job-contracts.test.ts`, `tests/native-job-store.test.ts`.

- [ ] Add a strict optional materialization record to derivative metadata: generated relative/absolute path identity, format, hash, size, device/inode/link count, timestamps, lifecycle status, and `cleanupEligible`; old manifests without this field continue to parse.
- [ ] Add strict optional synthetic worker-session lifecycle metadata to `NativeJobRecord`; store only nonce digest, never the raw nonce or pairing token.
- [ ] Add a hash-chained `worker-lifecycle` journal event with same job state/version and lifecycle projection; reject impossible sequence or mutation.
- [ ] Add `LocalArtifactStore` serialized atomic methods to register/update a materialization on an existing derivative only; failures after publish retain an untrusted orphan and never authorize deletion.
- [ ] Add `NativeJobStore.recordWorkerLifecycle` that persists lifecycle events without creating a second store.
- [ ] RED: tests reject malformed/unknown materialization and worker metadata, retain compatibility for old records, and prove lifecycle replay/restart behavior.
- [ ] GREEN: run focused manifest/job tests and preserve fail-closed corruption/locking behavior.

### Task 2 — Materialize verified IDML derivatives (Materializer worker)

**Files:** create `src/server/native-derivative-materializer.ts`, `tests/native-derivative-materializer.test.ts`.

- [ ] Define a narrow injected registry interface that lead adapts to `LocalArtifactStore`; accept only artifact IDs, never paths or caller metadata.
- [ ] Require an active derivative record, its exact source record, matching project and source lineage, a succeeded job whose result includes the derivative, and a bounded structurally valid IDML archive.
- [ ] Create a unique generated `.idml` copy under a private non-symlink workspace using exclusive temp creation, no-replace atomic publication, fsync, readback digest, no-follow open, one-link check, and exact device/inode capture.
- [ ] Record provenance and lifecycle in the injected registry only after file publication/readback; if registry persistence fails, retain the file as an untrusted orphan and refuse catalog use.
- [ ] Never set native proof status. Initial cleanup eligibility is false. No cleanup path may remove unknown, active, held, host-unknown, or reconciliation-required materializations.
- [ ] RED: missing/wrong IDs, report/JSON artifacts, malformed IDML, stale job, wrong lineage/project, path traversal, root/file symlink, hard link, overwrite, hash/identity fault, manifest persistence failure, and original-byte mutation all refuse.
- [ ] GREEN: synthetic fixture creates byte-identical private `.idml`; source bytes remain identical; metadata records exact identity; focused suite passes.

### Task 3 — Build fixed synthetic child worker (Worker lifecycle worker)

**Files:** create `packages/native-bridge/src/synthetic-readiness-worker.ts`, `tests/synthetic-readiness-worker.test.ts`.

- [ ] Use fixed `process.execPath` plus fixed inline/packaged worker entry and `shell:false`; accept no user command, module, script, network endpoint or native capability.
- [ ] Use a private one-request stdio session with random session ID/nonce, request digest, exact materialization identity, `inspect-idml-bytes` capability only, strict deadline and bounded newline-framed JSON.
- [ ] Child opens the generated file with `O_NOFOLLOW`, verifies its open-handle file identity and hash, returns only a strict mock receipt with `hostContacted:false`, no native document ID, and closes its descriptor before exit.
- [ ] Parent validates the complete response (session, nonce, request, capability, target, file identity/hash, bounds and deadline), records worker lifecycle into an injected journal callback, and awaits actual child `close`/exit.
- [ ] Use an exclusive private single-worker lock. Never steal stale/ambiguous locks automatically. No retry after dispatch, timeout, disconnect or unknown outcome.
- [ ] RED: forged/foreign session, nonce replay, wrong digest/path/identity, oversized/trailing response, late data, timeout, cancellation, crash, kill failure, competing lock and child exit with missing response refuse success.
- [ ] GREEN: actual child happy path reads a synthetic generated file and produces only a mock receipt; injected process faults produce explicit lifecycle/uncertain outcomes.

### Task 4 — Implement application-owned trusted catalog (Lead)

**Files:** create `src/server/trusted-native-catalog.ts`, `tests/trusted-native-catalog.test.ts`.

- [ ] Accept only project/file/source/plan IDs, expected version, idempotency key and server-derived actor; reject paths/evidence/host-state fields.
- [ ] Resolve the project snapshot, one unique IDML file, source artifact by exact project/hash mapping, current validated issue plan and canonical plan digest from application-owned state; never reconstruct missing state after restart.
- [ ] Create a readiness inspect job in the existing job journal, write a byte-identical structural derivative through the artifact store, bind it to job/source/project, materialize it, then invoke the synthetic worker.
- [ ] Revalidate project, plan digest/version, artifact metadata, materialization identity and job state immediately before dispatch. Derive all target evidence internally; do not pass caller-constructed `TrustedTargetEvidence` across the service boundary.
- [ ] Deduplicate on canonical request digest and idempotency key. A replay returns existing state and causes zero worker dispatches. Cross-project, ambiguous, stale, expired/revoked session and missing state refuse before dispatch.
- [ ] Record worker lifecycle and artifact lineage in existing stores. Unexpected dispatch loss transitions to `unknown-outcome` then `reconciliation-required`; never retry automatically.
- [ ] Return a separate `SyntheticReadinessReceipt` (`mock`, `hostContacted:false`, native result unavailable) and never call the G1.2 inspector's success path.
- [ ] RED/GREEN: adversarial catalog suite proves forged evidence refusal, zero dispatch on all invalid states, exact lineage on success, plan mutation race refusal, replay refusal and restart fail-closed behavior.

### Task 5 — Wire paired loopback readiness endpoint (Lead)

**Files:** modify `server.ts`, `tests/native-readiness-server.test.ts`, `package.json`.

- [ ] Add one POST endpoint accepting only opaque IDs/version/idempotency key; reject unknown keys, path/evidence/PID/document ID and mutation capability fields.
- [ ] Require same-origin loopback and live server pairing cookie; derive actor identity from `LocalPairing`, never request body.
- [ ] Wire catalog from the existing loaded artifact/job stores and in-memory project repository. If pairing, stores, project, plan or worker are unavailable, return structured fail-closed status.
- [ ] Expose `nativeInspectionAvailable:false` and `nativeMutationEnabled:false` in every response.
- [ ] Register all three focused test files in explicit `bun run test` script.
- [ ] RED/GREEN: unauthorized/cross-origin/forged evidence/stale plan/replay/malformed input routes return zero dispatches; successful route yields only synthetic readiness status.

### Task 6 — Integrate, adversarial review, and verify

**Files:** update plan checkboxes and `.local/artifacts/agent-runs/g1-readiness/` evidence only, plus scoped fixes found by review.

- [ ] Integrate parallel workers only after reviewing their exact diffs and TDD evidence; shared files remain lead-owned.
- [ ] Run focused materializer, catalog, worker, and route tests; all relevant existing G0/G1 tests; `bun run test`; `bun run lint`; `bun run build`; `git diff --check` with Bun 1.4.0.
- [ ] Verify every added test is in the standard command and inspect staged paths, ignored `.local`, and source/artifact immutability.
- [ ] Dispatch independent security review over the exact integrated diff; resolve all in-scope Critical/High/Medium findings.
- [ ] Complete six documented cycles against the objective's catalog, derivative, TOCTOU, worker/cancellation, architecture/regression and review/native-pilot questions.
- [ ] Open one PR targeting `main`; confirm final GitHub checks; do not merge or begin G1.3.

## Dependency DAG

```text
Task 1 shared schemas/stores (Lead) ───────┐
                                           ├─> Task 4 catalog (Lead) ─> Task 5 route (Lead)
Task 2 materializer (parallel worker) ─────┤                              |
Task 3 synthetic child (parallel worker) ───┘                              v
                                      Integration tests/review/refinement/PR
```

Research tasks A–E were previously completed concurrently at the verified baseline. A fresh implementation red-team review and final independent security review remain required.
