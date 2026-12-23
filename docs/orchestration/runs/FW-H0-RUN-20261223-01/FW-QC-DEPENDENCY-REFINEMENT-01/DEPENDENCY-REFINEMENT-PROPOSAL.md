# FW-4.1.2 → FW-5.1.1 dependency refinement proposal

Run: `FW-H0-RUN-20261223-01`  
Package: `FW-QC-DEPENDENCY-REFINEMENT-01`  
Authority: EXCHANGE-0024 / RUL-117–118  
Baseline: `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f`, tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`  
Governance: PR #73 `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f`, tree `e4646b76735e373e04616b8d93b577a0cd86c105`; catalog blob `4b3198db82134bd52ecb6a82852c67a923fc024d`.

## Decision context

The proposed catalog edge is `C:FW-4.1.2>FW-5.1.1`. FW-4.1.2 exits with an immutable geometry, story and constraint fixture contract. FW-5.1.1 exits with structural/native/visual/print classifications and severity policy. The edge remains OPEN for complete FW-5.1.1 acceptance under RUL-117. RUL-118 allows a narrow refinement proposal and explicitly does not authorize changing the pinned graph.

The concrete downstream correction under discussion is report-object artifact integrity in FW-5.3.1. Its local receipt/proposal identifies artifact identity, manifest reference, report byte digest, orphan enumeration and non-destructive audit semantics. These facts do not inherently require page geometry, story flow or layout constraints. They also do not justify waiving the dependency for the complete QC taxonomy.

## Exact current source relationship

- `packages/contracts/src/index.ts` defines `NativeInspectionEnvelope`, including spread/page/object/frame/story/style records, geometry and constraint-like links/completeness. It is an input/evidence shape for inspection.
- `packages/renderer-contracts/src/native-audit.ts` defines `NativeAuditReportSchema` with source/derivative identities, required check categories, severity, evidence, counts, coverage and review identity. It does not define the canonical geometry/story/constraint fixture contract.
- `packages/renderer-contracts/src/proof-attestation.ts` imports `NativeAuditReportSchema` and `evaluateNativeAuditReport`; the exact call is `evaluateNativeAuditReport(record.audit, ...)` in the native proof-attestation evaluation path. This consumer gates native proof classification.
- `trail grep "NativeAuditReport"` on the exact current baseline returns 38 hits in 7 symbols across 3 files. It identifies the above contract and proof-attestation use plus `tests/native-audit-contract.test.ts`; no artifact-store or FW-5.3.1 implementation consumer is shown by that exact symbol search.
- `src/server/artifact-store.ts` audit concerns persisted artifact bytes and manifest metadata and has no imported `NativeAuditReport` reference. Therefore a current direct import/semantic dependency from this artifact-store correction to FW-4.1.2’s layout contract is not evidenced.

The search is not a proof that no indirect semantic dependency exists; the distinction is between direct type/runtime consumption found in source and the broader future QC taxonomy requirement. No product tests or visual/native evidence were run for this proposal.

## Alternatives

| Alternative | Graph/interface change | Benefit | Cost/risk | Evidence needed |
|---|---|---|---|---|
| A — Preserve the edge and qualify the needed FW-4.1.2 subset | Keep `C:FW-4.1.2>FW-5.1.1`; produce and freeze the relevant layout fixture contract, then record same-digest producer/consumer receipts. | Keeps the catalog unchanged and fully closes the declared dependency. | May require native/layout contract work unrelated to offline artifact integrity; risks delaying full QC taxonomy while not affecting artifact-store checks. | Exact FW-4.1.2 artifact, version/digest, geometry/story/constraint fixtures, and FW-5.1.1 consumer declaration showing which rules consume it. |
| B — Preserve the catalog and qualify a narrower artifact-integrity policy interface | Keep the edge for complete FW-5.1.1, but define a separately versioned, narrowly scoped artifact-integrity classification/consumer receipt for FW-5.3.1. Record the RUL-118 edge-specific disposition without declaring FW-5.1.1 complete. | Lets the report-integrity correction proceed on its actual inputs while preserving native/visual taxonomy dependencies. | Requires careful authority: the artifact-integrity subset must use accepted existing policy semantics or an explicitly approved subset; it must not silently become a new taxonomy or bypass RUL-105. | Immutable policy artifact, scope and excluded domains, producer and FW-5.3.1 consumer exact same digest, fixture oracle, Co-Owner ruling for the scoped edge predicate. |
| C — Revise the catalog dependency graph | Create a governed successor catalog that splits artifact-integrity policy from layout-dependent QC and redirects relevant edges. | Makes task graph semantics explicit for future scheduling and reduces recurring ambiguity. | Changes traceability, task relationships and potentially downstream readiness; demands migration and affected-edge revalidation. It is a larger governance change than the current correction needs. | Proposed graph diff, affected tasks and traceability, no cycles/dangling IDs, migration/history, Co-Owner authorization and versioned governance update. |

## Recommendation

Prefer **B** for this offline artifact-integrity correction, subject to the required Co-Owner ruling and an exact producer/consumer contract receipt. Keep `C:FW-4.1.2>FW-5.1.1` OPEN for full FW-5.1.1 acceptance. Do not claim that B discharges the broad edge or accepts FW-5.1.1. Require the FW-5.3.1 consumer to bind the exact frozen policy artifact and digest before non-speculative integration.

Alternative A remains appropriate if the Co-Owner decides that the artifact-integrity classification itself is contractually defined by the canonical layout model. Alternative C should be selected only if paired receipts under B cannot faithfully represent the true dependency or if the catalog produces a demonstrated recurring scheduling/traceability defect.

## Authority and limits

This is a documentation-only proposal, not a catalog change, dependency waiver, product implementation release or task acceptance. No product source, test, shared contract, native bridge or UI file was modified; no test was executed. The producer/consumer identities and content fingerprint for a scoped B receipt are not yet frozen. RUL-117 and RUL-118 remain in force until the Co-Owner rules on the exact proposed predicate.
