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

## Proposed integration contract — pending Goal A acknowledgement

The Goal I orchestrator has sent Goal A a proposed contract for a future native-write lifecycle. This is a **proposal only**: Goal A has not acknowledged it here, no native writer uses it, and it does not change the blocked acceptance status above.

### Reservation identity and acquisition

- Obtain the host key only from the Goal A #06 verified host identity. Never derive it from the requested version, filesystem path, client-supplied label, or an unauthenticated report.
- Before dispatching a native write, atomically persist one exclusive reservation keyed by that host identity. Bind it to the project ID, job ID, idempotency key, and request digest. A conflicting operation for the same host fails closed; work targeting a different verified host may proceed independently.
- The durable reservation must be visible to all FolioWeave writers on the supported machine/filesystem. If its write, sync, or read-back is uncertain, do not dispatch. An existing reservation is not reclaimed based only on age, process death, or timeout.
- Dispatch is allowed only after the durable `reserved` record is verified. Persist `dispatched` before sending the native command. If this transition cannot be durably established, dispatch must not occur.

### State transitions and release semantics

```text
unreserved -> reserved -> dispatched -> response-received -> released
                    |          |
                    |          +-> unknown-outcome -> reconciliation-required
                    |                                      |
                    +-> refused/released                   +-> reconciled -> released
```

- `reserved` may become `refused` and release only when dispatch is provably not started.
- A response may release the reservation only after its verified host identity and operation/job identity match the reservation and it establishes a terminal host outcome.
- Timeout, disconnect, process crash, restart, malformed/mismatched response, or persistence uncertainty after dispatch means `unknown-outcome`, then `reconciliation-required`. Keep the reservation; prohibit retry and another write to that host until resolution.
- Release after uncertainty requires recorded, evidence-backed operator reconciliation tied to the host and operation. An operator assertion without evidence, expiry, or automatic cleanup is insufficient. Preserve the reconciliation record as durable audit evidence.
- A terminal host response or accepted reconciliation is the only release path after dispatch. Rejected responses and failed writes remain locked/reconciliation-required.

### Future synthetic acceptance matrix

These are proposed offline tests, not completed evidence. They must use synthetic host identities and synthetic operation records; they cannot certify Adobe behavior.

| Scenario | Required offline result |
| --- | --- |
| Two different jobs reserve one verified synthetic host concurrently | Exactly one durable reservation succeeds; the other is refused before dispatch. |
| Two jobs reserve different verified synthetic hosts | Both reservations can proceed independently. |
| Same idempotency key and same request digest retries | Existing job/reservation is returned; no second dispatch occurs. |
| Same idempotency key with a changed digest | Conflict; no dispatch or reservation replacement. |
| Reservation persistence or sync fails before dispatch | Fail closed; no dispatch; reservation state is inspectable and not reported as acquired. |
| Timeout/disconnect after `dispatched` | `unknown-outcome` then `reconciliation-required`; reservation remains and retry is refused. |
| Restart with reserved but undispatched work | Reconcile from durable dispatch evidence; never infer that dispatch occurred or automatically dispatch. |
| Restart with dispatched work | Preserve host reservation and reconciliation-required state; no replay. |
| Response identifies another host or operation | Refuse response; retain reservation and require reconciliation. |
| Evidence-backed operator reconciliation | Persist evidence reference and terminal disposition before releasing reservation. |
| Operator request without matching evidence | Refuse; retain reservation. |

Only after Goal A acknowledgement and implementation may offline tests establish reservation state-machine behavior. The roadmap's “same Adobe host concurrent writes are refused” criterion still needs an authorized, supported-host test showing actual host identity binding and refusal behavior.

## Six-cycle refinement record

1. Read the PR #33 roadmap entry: #59 depends on #06 and #58 and requires same-host concurrent-write refusal.
2. Traced native job, channel-session, server route, and native dispatch boundaries; confirmed host channel remains read-only and lacks a verified host identity at issuance.
3. Evaluated a disconnected host-lock API and did not add one; documented the proposed integration contract sent to Goal A as pending acknowledgement.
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
