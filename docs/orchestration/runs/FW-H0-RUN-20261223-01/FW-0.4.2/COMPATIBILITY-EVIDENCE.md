# Compatibility Evidence

## Environment and scope

The qualification checkout has Bun 1.4.0 and Node v26.12.1. `node_modules` was absent at initial verification. The prior claim that the exact worktree resolved cached `zod@4.6.7` was not reproducible and is withdrawn. The initial fixture invocation is recorded below as `BLOCKED_ENVIRONMENT`, not as a product test failure. A task-local frozen dependency installation was authorized by Co-Owner RUL-067; its result must be recorded separately before any fixture is classified `EXECUTED_PASS` or `EXECUTED_FAIL`.

## Supplemental fixture inventory and execution record

The synthetic probes are in `contract-fixtures.test.ts` beside this document and import the exact checkout baseline source. Their authored state is `FIXTURE_AUTHORED`. Execution states are recorded per invocation; no assertion is considered passed unless that exact invocation completes and reports it.

### Preserved blocked invocation

Command from the verified task repository root: `bun test docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-0.4.2/contract-fixtures.test.ts`

Exit status: 1. Passing fixtures: 0. Cause: Bun could not resolve required package `zod` from `packages/contracts/src/index.ts`; `node_modules` was absent. Classification: `BLOCKED_ENVIRONMENT`. This attempt is retained even if a later invocation succeeds.

The fixtures call `NativeArtifactMetadataSchema` and `NativeJobRecordSchema` directly. They are intended to cover accepted valid payloads, missing required field, wrong type, unsupported version, JSON serialization round-trip, project/source identity mismatch at the artifact consumer boundary, and a `LocalArtifactStore` write/reopen/list round trip in a unique OS temporary directory. Until a complete successful run is recorded, these are fixture intentions, not executable results.

### Successful invocation after authorized install and fixture correction

- Command from the verified task repository root: `bun test docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-0.4.2/contract-fixtures.test.ts`
- Exit status: 0; 6 passed, 0 failed.
- Classification: `EXECUTED_PASS` for the six harness cases in this exact invocation. The prior blocked invocation remains preserved above.
- Observed cases: artifact metadata valid plus JSON round trip; missing metadata digest rejected; wrong metadata type and unsupported version rejected; native job valid plus missing/type/version negatives; native target consumer rejects project binding mismatch; artifact bytes and metadata survive store reopen/read.
- The passing project mismatch case invokes the actual exported `resolveNativeTarget` against schema-valid source, derivative, plan and request evidence. It does not claim native host execution.

| Fixture | Contract / producer → consumer | Input condition and expected behavior | Observed behavior | Exit / evidence |
|---|---|---|---|---|
| Artifact metadata valid + JSON round trip | `C:FW-0.4.2>FW-5.3.1`; synthetic metadata → `NativeArtifactMetadataSchema` | Valid v1 payload parses and serialized values are preserved | Parse and deep equality succeeded | Exit 0; `EXECUTED_PASS` |
| Artifact metadata missing field | `C:FW-0.4.2>FW-5.3.1`; synthetic metadata → `NativeArtifactMetadataSchema` | Missing required `sha256` is rejected | `safeParse().success` was false | Exit 0; `EXECUTED_PASS` |
| Artifact metadata invalid type/version | `C:FW-0.4.2>FW-5.3.1`; synthetic metadata → `NativeArtifactMetadataSchema` | String `sizeBytes` and unsupported schema version 2 are rejected | Both `safeParse().success` values were false | Exit 0; `EXECUTED_PASS` |
| Native job valid + missing/type/version negatives | `C:FW-0.4.2>FW-1.1.2`; synthetic job → `NativeJobRecordSchema` | Valid current v1 accepted; missing `projectId`, string `issuePlanVersion`, and schema version 2 rejected | Valid job parsed; all three negative variants rejected | Exit 0; `EXECUTED_PASS` |
| Target project binding mismatch | `C:FW-0.4.2>FW-1.1.2`; schema-valid synthetic source/derivative/plan/request → `resolveNativeTarget` | Request project differs from evidence project; return a fail-closed identity error | Returned `IDENTITY_MISMATCH` | Exit 0; `EXECUTED_PASS` |
| Artifact persistence round trip | `C:FW-0.4.2>FW-5.3.1`; synthetic source bytes → `LocalArtifactStore.putSource/load/list/read` | Persist, reopen and retrieve exact bytes and metadata | Reopened store listed artifact and returned byte-identical content | Exit 0; `EXECUTED_PASS` |

The tests are synthetic compatibility probes. They do not establish a complete business producer, run the pre-existing approval/audit suites, validate QC report semantics, or exercise native dispatch.

## Existing baseline tests

These are existing repository tests, not new claims of broader coverage:

- Runtime schema and strict field cases: `tests/native-job-contracts.test.ts`; `tests/native-audit-contract.test.ts`; `tests/native-proof-attestation.test.ts`; `tests/artifact-proof-classification.test.ts`.
- Persisted artifact manifest, recovery and integrity: `tests/artifact-store.test.ts`; `tests/artifact-manifest-recovery.test.ts`; `tests/artifact-cleanup-safety.test.ts`.
- Approval scope, actor, expiry/replay and lineage binding: `tests/server-approval.test.ts`; `tests/approval-gates.test.ts`; `tests/idml-indd-lineage-contract.test.ts`; `tests/idml-indd-lineage-approval.test.ts`; `tests/idml-indd-lineage-journal.test.ts`.
- Target identity binding: `tests/native-targeting.test.ts`.

## Limits by fixture class

| Fixture class | Evidence status |
|---|---|
| Valid / missing / wrong type / unsupported version | `EXECUTED_PASS` for artifact metadata and native job schema fixtures in the successful six-case invocation. Existing audit/proof test files remain static references. |
| Producer-consumer mismatch | `EXECUTED_PASS` for the specific native target project-binding mismatch; not a universal producer contract. |
| Persistence round-trip | `EXECUTED_PASS` for LocalArtifactStore source bytes/metadata write, reopen, list and read. Existing job and approval persistence tests remain static references. |
| Security binding mismatch | Supplemental project-binding check is `EXECUTED_PASS`; existing audit/proof/approval/lineage test files are static references. This is not a native-host security test. |
| QC report semantic schema | Not runtime-verifiable: no shared QC payload validator was found. It is not marked as passed. |
| ApprovalScope | Runtime validation exists in approval-store.ts, but its TypeScript interface itself is not a schema. Existing tests are the evidence for the hand-written validator. |

Only commands and outputs recorded in `FINAL-VERIFICATION.md` count as executed. No native app, host process or external consumer was exercised.
