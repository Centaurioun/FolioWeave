# R61 historical admission compatibility

Status: read-only proposal under R61. Historical qualification remains blocked; no grants or production records were migrated or issued.

## Compatibility finding

The [R59 authority decision](2026-12-24-r59-authority-evidence.md) deliberately excludes historical grants. The [authority store](../../../src/server/execution-authority-store.ts) creates new run, approval, admission and job identities. The [coordinator](../../../src/server/execution-coordinator.ts) requires a reservation and synchronous dispatch intent in that authority. Replaying create/approve/admit cannot represent the historical consumed admission without creating new authority and changing its causal history.

The [historical ledger](../../security/native-publishing-approval-review-ledger.md) records the failed first qualification, the accepted reconciled/failure-cleaned disposition and the undispatched reserved second attempt. These are historical records; no live store or host state was inspected. Exact actor, output scope and admission bindings must be established from original receipts before any equivalence claim; unavailable fields remain unknown.

## Options and decision

1. A versioned lineage envelope may preserve historical identifiers, actor, exact output scope, composition and producer bindings, source and composed byte digests, consumed approval/admission evidence, attempt count, failed verdict and recovery receipt. Unknown fields remain unknown. Treat it as read-only evidence, never dispatch authority.
2. A bounded historical registry could index such envelopes under a unique immutable historical namespace. It must not issue approvals, reserve slots, dispatch, reset attempts, or promote verdicts. Any implementation requires separate authorization and adversarial verification.
3. Translating the consumed grant into an executable new authority or creating a substitute run would break identity and attempt lineage. No supported bridge currently establishes all required equivalences. Keep the remaining attempt reserved and blocked pending a separately authorized design and disposition.

No historical manifest, approval, frozen input or live store is changed by this proposal.
