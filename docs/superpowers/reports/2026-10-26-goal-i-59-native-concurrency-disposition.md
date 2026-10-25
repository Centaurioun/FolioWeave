# Goal I-59: native concurrency and unknown-outcome disposition

Date: 2026-10-26  
Branch: `goal/i-local-data-protection-2026-10-26`  
Status: **BLOCKED FOR NATIVE ACCEPTANCE**

## Acceptance boundary

Roadmap #59 requires “same Adobe host concurrent writes are refused” and depends on Goal A #06 plus #58. Goal A #06 native evidence is not available in this checkout/thread state. Current FolioWeave does not execute a native mutation: the host-channel candidate is read-only, the service's native dispatch callback deliberately throws, and route responses state `nativeMutationEnabled: false`, `nativeProofAllowed: false`, and zero native command dispatches.

The current channel does not have a verified Adobe host identity at session issuance. Its bounded report is received after a one-use ticket is dispatched and is retained as an untrusted claim; it cannot establish a host-wide lock key before a native write. Therefore a host-scoped write lock and the roadmap's Adobe concurrency acceptance cannot be honestly implemented or certified in this state. No unused host-lock API was added. Native acceptance remains blocked pending Goal A #06 host evidence and an authorized native-write design/pilot.

## Existing offline protections audited

- **Duplicate application work:** `NativeJobStore` serializes journal appends, enforces project/idempotency-key plus request-digest identity, returns the existing job for matching retries, rejects a changed digest, and makes a stale process projection fail closed instead of appending a duplicate sequence.
- **Unknown local worker result:** interrupted `running` work recovers through `unknown-outcome` to `reconciliation-required`; it is not automatically requeued. A durable idempotency record continues to block unsafe same-key replay.
- **Host-channel ticket replay:** credentials are random, one-use, volatile bearer values; only a credential digest is journaled. The request is durably marked `request-dispatched` before parsing/acceptance; restart or uncertain journal persistence requires reconciliation. Replays are rejected, and a journal-write failure returns an uncertain result without retry.
- **Operator reconciliation:** owner status exposes durable and observed lifecycle state; an unused pairing can be explicitly revoked. Unknown/dispatched outcomes remain reconciliation-required and block reuse. There is no operator “mark complete” control that could erase uncertainty.
- **Native writes:** none are dispatched or enabled. These offline controls are evidence of local job/session safety only, not evidence of same-Adobe-host mutual exclusion.

## Six-cycle refinement record

1. Read the PR #33 roadmap entry: #59 depends on #06 and #58 and requires same-host concurrent-write refusal.
2. Traced native job, channel-session, server route, and native dispatch boundaries; confirmed host channel remains read-only and lacks a verified host identity at issuance.
3. Evaluated a host-lock API; rejected adding a disconnected control that no current native writer can acquire or release.
4. Audited matching/conflicting idempotency behavior, single-use session consumption, and stale-writer rejection.
5. Audited startup recovery, journal corruption, tail recovery, dispatch-write failure, replay, owner status, and revocation behavior.
6. Ran the focused synthetic recovery/channel/Composer suite and recorded the native acceptance dependency as blocked rather than inferred.

## Verification

Command:

```text
./node_modules/.bin/tsx --test tests/native-job-store.test.ts tests/native-job-server.test.ts tests/native-channel-session.test.ts tests/native-channel-server.test.ts tests/issue-composition-recovery.test.ts
```

Result: **45 passed, 0 failed**. This includes Composer cross-store recovery/fault-injection cases, idempotent render retry, conflicting-digest rejection, interrupted-work recovery without retry, durable host-channel recovery after restart, session replay refusal, and uncertain journal-write handling.

No InDesign instance, native document, private archive, or real magazine data was accessed. No native command was dispatched. No production backup was created, deleted, or rotated.

## Remaining risks and next evidence

- Same Adobe host concurrent writes are **not tested or supported**; no live or synthetic host identity proof establishes a lock key.
- Goal A #06 must provide an accepted host identity and authorized write-operation contract before a host-scoped lock can be attached to a mutation lifecycle.
- A future native-write path needs a durable per-host operation reservation held until response or manual reconciliation, explicit `unknown-outcome` on disconnect/timeout, no blind retry, and host-side concurrent-write refusal tests. Cross-process writer locks on FolioWeave's local journal are not a substitute for an Adobe host lock.
- Recovery is fail-closed but manual reconciliation is operationally required; FolioWeave cannot determine whether an unobserved external/native action completed.
