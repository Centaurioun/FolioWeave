# G1.2 Local Read-Only Native Transport and Exact Targeting

## Goal and boundary

Provide a trusted local target resolution boundary and a typed read-only inspection transport seam. Reject target ambiguity, stale or mismatched identity, unsafe filesystem objects, caller-created target capabilities, unsupported transport outcomes, and malformed host responses. This implementation has no configured native worker and does not establish authenticated InDesign provenance. It does not enable mutation, save, export, or arbitrary execution.

## Architecture decision

The research compared UXP, Apple Events/AppleScript, private stdio, and loopback HTTP/WebSocket. Official Adobe documentation makes a user-invoked UXP script the leading future host pilot; private stdio may bound worker IPC if it can be correlated safely. Apple Events is a constrained fallback. Loopback is deferred because it adds a listener and browser-origin/credential surface without proving document identity. See `.local/artifacts/agent-runs/g1-native/agent-a-native-transport-research.md` for source links and confidence limits.

The repository currently stores artifacts as opaque `.blob` objects and has no native-openable derivative materializer, local worker, or InDesign session inventory. Therefore no transport can be truthfully configured in G1.2. Implement only the reusable trusted-evidence resolver and testable transport seam. Missing transport returns `INSPECTION_UNAVAILABLE`; native host verification remains blocked.

## Contracts and invariants

- The request contains project, source/derivative IDs and hashes, issue-plan ID/version, request ID, opaque target ID, explicit capabilities, and exact native document ID. No caller path is accepted.
- Trusted evidence is intended to come from a local catalog, not an HTTP body. The resolver reads source and derivative bytes from no-follow file handles and verifies hashes against the catalog metadata.
- Source and derivative kinds, project, source-parent linkage, hashes, plan version, exact open-saved native document ID, opaque session target, canonical path, regular-file identity, single link count, and all path components must match. No basename, frontmost, active, unsaved, closed, ambiguous, symlink, hardlink, or `.blob` fallback is permitted.
- A successful resolver returns an immutable in-process capability registered in a `WeakSet`; a plain object or serialized client payload cannot mint one. The resolver dispatches no command.
- The transport surface exposes one `inspect` method, typed request, exact resolved target, and `AbortSignal`; it exposes no filesystem, shell, evaluator, save, export, or mutation method.
- Timeout, cancellation, disconnect, and malformed or contradictory response fail closed; no automatic retry/replay occurs. Host-provided `host-observed` fields remain claims until a future authenticated worker boundary verifies them.
- Native mutation stays disabled. No `native-app-verified` proof is created.

## Work ownership and dependency order

| Owner | Exclusive paths | Responsibility |
|---|---|---|
| Target resolver worker | `packages/native-bridge/src/target-resolver.ts` | Trusted evidence checks, safe file hashing, exact open document mapping, in-process capability |
| Transport worker | `packages/native-bridge/src/local-inspector.ts` | Narrow inspect-only transport contract, bounded failures, response consistency |
| Lead | `tests/native-targeting.test.ts`, `package.json`, plan and integration | Adversarial tests, standard test registration, review and verification |

Workers used disjoint source paths. Tests depend on their frozen interface; package registration occurs with test integration. Native host access is never parallelized.

## Validation tasks

- [x] Add exact target, project/artifact/plan/native ID mismatch, same-basename, unsaved/closed/missing/ambiguous, symlink, hardlink, `.blob`, and changed-byte tests.
- [x] Assert invalid targets cause zero transport attempts; verify a valid target dispatches exactly once.
- [x] Cover caller-created target rejection, absent transport, disconnect, timeout, cancellation, malformed response, and no automatic retry.
- [x] Register `tests/native-targeting.test.ts` in the explicit `bun run test` list.
- [x] Run focused, complete test, lint, build, and diff checks with Bun 1.4.0.
- [x] Obtain independent security review, address findings by keeping unauthenticated host responses unavailable, and record remaining NO-GO findings.
- [x] Complete six refinement cycles and record evidence under `.local/artifacts/agent-runs/g1-native/six-cycle-refinement.md`.
- [x] Commit and push branch `feat/g1-native-readonly-transport-targeting`; open PR #9 to `main`; both hosted workflow checks passed. Stop without merging.

## Exit status

The synthetic local resolver and failure behavior can be verified. A real transport, host identity, open-document observation, installed InDesign version, and native read-only side-effect behavior have not been observed. Report the native-host slice as `BLOCKED-NATIVE-HOST`; do not treat synthetic tests as native verification. Do not begin G1.3.
