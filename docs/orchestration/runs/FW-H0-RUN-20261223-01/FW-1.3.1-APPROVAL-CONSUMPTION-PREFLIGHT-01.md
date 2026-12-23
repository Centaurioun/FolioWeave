# FW-1.3.1 Approval Consumption Preflight 01

Run: `FW-H0-RUN-20261223-01`
Authority: EXCHANGE-0030 / RUL-164
Catalog reference: proposal `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f`; tree `e4646b76735e373e04616b8d93b577a0cd86c105`; `TASK-CATALOG.json` blob `4b3198db82134bd52ecb6a82852c67a923fc024d`.
Product source baseline: `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f`; tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`.

## Authority and outcome

This is a read-only speculative preflight under FW-1.3.1. No product code, test, schema, branch, dependency, native application, or production path was changed or executed. The catalog exit asks for pinned evidence, existing-versus-missing disposition, proposed exact paths/contract/negative cases, and authorization for a successor. The source observations below are static evidence only. FW-1.1.2 and the `C:FW-0.4.2>FW-1.3.1` contract edge are still unaccepted, so this preflight does not release FW-1.3.2 work.

## Existing source behavior at the pinned baseline

| Surface | Pinned source | Static observation | Limit |
|---|---|---|---|
| Approval store | `src/server/approval-store.ts`, blob `5668ccd8474569832afa79fdb5ead4672f63c67d` | `LocalApprovalStore.consume()` checks actor, exact scope, expiration, revocation, and prior consumption; sets `consumedAt`, persists the next snapshot, then returns. The class documents serialized writes within one instance and unsupported multi-process access. | No evidence of a shared transaction with durable job creation or inter-process locking for approvals. |
| Approval API path | `server.ts`, blob `ca97e164ab8d7f8d1d8042f06d1238659516e5f2` | Approval creation and revocation are routed. `/api/operations/validate` performs read-only `approvalStore.verify()` and reports verified status. Static search found no production call to `approvalStore.consume()` in this file. | Route verification is not one-time consumption, job admission, or native dispatch authorization. |
| Native job store | `src/server/native-job-store.ts`, blob `72d9955f02a3d4a789ea389f8b8b48af606ef66f` | `create()` returns an existing job for same project/idempotency key and same request digest, rejects a different digest, otherwise appends a job-created event. Recovery moves ambiguous active/host states toward unknown-outcome/reconciliation-required. | Existing consumed-approval verification is used when attaching lineage to an already succeeded job; this does not prove atomic approval consumption plus job creation. |
| Claimed host evidence | `packages/native-bridge/src/local-inspector.ts`, blob `5752cef0fc66c5eb30b36f9dd68779103f06212c` | Claimed `host-observed` response is rejected because an authenticated worker verifier is unavailable. | Does not provide host authentication or approval-consumption integration. |

The separate FW-1.1.2 tests and crosswalk provide synthetic component evidence, not a composed approval-to-host guarantee. The existing proposed receipt for `C:FW-0.4.2>FW-1.1.2` is `docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-1.1.2/CONTRACT-RECEIPT-v1.md` (blob `e74a0f477a9cf03836647f8c3c0231f49f4f160b` at PR #81 head `b460a89d030603cd4be4d4ee1ec6c9439912e229`). It covers a different edge and is marked proposed/unaccepted. No exact producer/consumer receipt, stable schema fingerprint, or compatibility fixture for `C:FW-0.4.2>FW-1.3.1` was found in the inspected task artifacts. Do not reuse the FW-1.1.2 fingerprint for this edge.

## Proposed successor evidence contract

For a later, separately authorized successor, use these task-local paths:

- Preflight successor evidence: `docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-1.3.1-APPROVAL-CONSUMPTION-PREFLIGHT-01.md` (this file).
- Proposed exact contract receipt: `docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-1.3.1/CONTRACT-RECEIPT-v1.md`.
- Proposed edge identity: `C:FW-0.4.2>FW-1.3.1`, contract version 1, status PROPOSED until the FW-0.4.2 producer and FW-1.3.1 consumer emit independently checkable receipts.
- Stable `schemaFingerprint`: **not defined or measured**. It must be computed from an agreed versioned descriptor; no fingerprint is claimed here.
- Per-instance `bindingDigest`: **not defined or measured**. It must bind the exact approval, actor, scope, resolved target and durable job identity under a separately agreed canonicalization rule; no digest is claimed here.

The producer/consumer contract should distinguish (a) stable descriptor identity, (b) per-operation authorization binding, and (c) durable idempotent job identity. It should record source/target and plan/version evidence, approval lifecycle state, actor/session provenance, operation digest, and job idempotency key/request digest. No field semantics or cryptographic canonicalization is frozen by this preflight.

## Negative cases proposed for a separately authorized successor

1. Wrong actor or session, stale document/source/plan version, target/story change, operation mismatch, expired approval, revoked approval, and already-consumed approval each fail closed at the final admission boundary.
2. Race approval revocation against admission and race duplicate consumption within one process and across process instances; prove at most one durable admission.
3. Inject failure before approval persistence, after approval persistence but before job append, and after durable job append but before caller acknowledgement; restart and reconcile without duplicate host dispatch.
4. Retry the same idempotency key and same request digest, then the same key with a different digest; require stable reuse for the former and explicit conflict for the latter.
5. Restart with a queued job, dispatched request, unknown host outcome, and reconciliation-required record; never redispatch an ambiguous outcome before independent reconciliation.
6. Reject caller-supplied actor, source, target, or host-observed claims that lack server-owned provenance and current trusted resolution.

These are proposed tests, not executed results. Cross-process atomicity, filesystem crash guarantees, and authenticated host evidence need explicit mechanisms and observable evidence before any test can claim them.

## Disposition and requested next authority

FW-1.3.1 is prepared as read-only preflight evidence. Existing components implement individual checks and durable writes, but the baseline does not show an integrated atomic approval-consumption-to-job-admission boundary. The exact edge contract is missing and its fingerprints are undefined. Recommendation: retain the current fail-closed, no-native posture; authorize a bounded successor to specify and test the producer/consumer contract and failure windows before any product implementation is proposed. FW-1.3.2 implementation would require a separate directive and must preserve the no-native-dispatch boundary unless separately lifted.
