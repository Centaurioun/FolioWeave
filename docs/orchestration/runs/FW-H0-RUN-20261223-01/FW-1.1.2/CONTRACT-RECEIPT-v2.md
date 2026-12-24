# Implementation Contract Receipt v2 — C:FW-0.4.2>FW-1.1.2

**Status:** implementation contract verification for the R36 candidate; not released and not native operational qualification

**Historical v1:** preserved unchanged at `CONTRACT-RECEIPT-v1.md`; it remains design-only and is not retroactively upgraded.

**Product baseline:** `208110872362717a8fbacc1e56050397e497f5d8` / tree `28a9b84a3778d18f83ad7f38e80734a55871b06f`

**Contract version:** 2

**Schema fingerprint:** `bdffed307226c328e8e0a30c4f1b63fea51336eba1739233c43a80b499115810`
**Descriptor:** `C-FW-0.4.2-FW-1.1.2-v2.json`

## Field mapping and authority anchor

The producer binding originates at `IssueCompositionRecordV2.producerBinding` on a completed, server-owned composition. For `overflow-safe-v1`, the server verifies the composition record, current plan profile reference, source identities, and composed derivative bytes, then computes SHA-256 over the canonical UTF-8 NFC sorted-key JSON of the complete immutable binding.

| Source | Downstream field | Required rule |
| --- | --- | --- |
| Completed `IssueCompositionRecordV2.producerBinding` | `ApprovalScope.nativeProducerBindingSha256` | Recompute from authoritative record; require current profile reference and source/artifact integrity. |
| Persisted consumed approval scope digest | `NativePublishingApproval.producerBindingSha256` | Exact copy; producer kind, contract reference, and digest are HMAC-covered. |
| Signed approval producer and digest | `AdmissionClaimBinding.nativePublishScope.producer` and `.producerBindingSha256` | Exact equality to signed approval. Contract reference is pinned to v2. |
| Persisted consumed `ApprovalScope.nativeProducerBindingSha256` | Durable admission verification | Reconstruct request digest from persisted scope; reject caller-supplied matching pairs that differ from the authoritative persisted digest. |

`overflow-safe-v1` requires an explicit producer discriminator and a lowercase 64-hex digest at the v2 signed and durable-claim edges. Missing, malformed, stale, substituted, or inconsistent values reject. `existing-story-v1` forbids the producer digest. A complete legacy composition record with neither `producer` nor `producerBinding` is interpreted as `existing-story-v1`; a record with a producer binding but no matching overflow producer is rejected. Historical v1 approvals and claims without a v2 reference remain supported only with no producer discriminator and no producer digest. A historical v1 approval cannot authorize `overflow-safe-v1`.

## Verification disposition

The implementation receipt covers schema parity, HMAC coverage, producer-specific presence rules, durable equality, legacy compatibility, and adversarial negative cases. It does not authorize or report an InDesign operation, AppleEvent, native dispatch, key initialization, pairing, or production readiness. Native qualification remains separately closed.

Focused verification passed: `./node_modules/.bin/tsx --test tests/fw-native-producer-binding-contract.test.ts tests/issue-composition-server.test.ts` — 5 passed, 0 failed. Full candidate verification: `npm test` — 962 passed, 0 failed; `npm run lint` — passed; `npm run build` — passed; `npm run e2e` — 24 passed, 0 failed.

Independent Critic disposition: **ACCEPT AFTER REMEDIATION**. The Critic found a mixed v1-approval/v2-claim downgrade for the existing-story path; the pair validator now requires matching contract-reference presence and exact reference equality. The regression rejects that mixed pair, preserves fieldless v1/v1 compatibility, and the Critic confirmed the finding closed after independently running the focused contract tests (3 passed) and typecheck.

**R37_NATIVE_PRODUCER_BINDING_CONTRACT_CLOSURE_REVIEWED**

See `PRODUCER-RECEIPT-FW-0.4.2-v2.json`, `CONSUMER-RECEIPT-FW-1.1.2-v2.json`, and `TEST-VECTORS-PB01-PB09-v2.json` for the machine-readable receipts and cases.
