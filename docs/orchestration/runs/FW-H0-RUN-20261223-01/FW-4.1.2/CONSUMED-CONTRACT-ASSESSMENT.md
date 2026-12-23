# FW-4.1.2 consumed-contract assessment

Run: `FW-H0-RUN-20261223-01`  
Task: `FW-4.1.2` (read-only assessment)  
Product baseline: `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f`, tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`  
Governance proposal: PR #73 candidate `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f`, tree `e4646b76735e373e04616b8d93b577a0cd86c105`; catalog blob `4b3198db82134bd52ecb6a82852c67a923fc024d`.

## Question and disposition

Does the existing FW-5.1.1 taxonomy deliverable consume a specific immutable geometry, story, and constraint fixture interface from FW-4.1.2? **Not established.** The proposed catalog defines edge `C:FW-4.1.2>FW-5.1.1`, but the proposal architecture requires a producer and consumer receipt with the same stable artifact identity, version/content digest, compatibility oracle, and authority state. No such paired receipt or FW-4.1.2 artifact was found in the inspected source and run evidence.

This is a dependency evidence gap, not a waiver and not a claim that the proposed edge is unnecessary. FW-5.1.1’s accepted static taxonomy deliverable remains accepted under RUL-104; its full dependency-qualified H3 acceptance remains pending under RUL-105. The edge is **not discharged** by this assessment.

## Source evidence

At the exact current product baseline:

- `packages/renderer-contracts/src/native-audit.ts` defines report/check records with stable categories, states, severity (`info`, `warning`, `major`, `critical`), blocking status, counts, coverage, and evidence provenance. The report schema binds source and derivative artifact identities, inspection profile/version, exact category coverage, and per-check evidence to the report identities. This is an existing QC result contract surface.
- `packages/contracts/src/index.ts` defines and validates `NativeInspectionEnvelope`, including spread/page/object/frame/story/style collections, geometry fields, stable identity and links, collection completeness, and unresolved references. This is inspection input/evidence structure, not the `NativeAuditReport` taxonomy record.
- `packages/renderer-contracts/src/proof-attestation.ts` consumes `NativeAuditReportSchema` and gates native proof classification on trusted audit, host, artifact provenance and output-bound human review.
- Issue composition QC (`src/server/issue-composition-qc.ts`) explicitly reports `nativeLayoutVerified: false`; the composition service emits structural QC and marks native compatibility not tested. It does not supply evidence of canonical native geometry or visual/print correctness.

These interfaces show a plausible boundary between geometry/story inspection evidence and QC taxonomy, but static proximity and shared report plumbing do not demonstrate that FW-5.1.1 consumes the full FW-4.1.2 geometry/story/constraint contract. In particular, severity/category policy in `NativeAuditReport` does not itself encode the immutable layout model or its fixture oracle.

## Exact edge evidence state

| Edge | Consumer evidence | Required producer/consumer evidence | State |
|---|---|---|---|
| `C:FW-4.1.2>FW-5.1.1` | FW-5.1.1 taxonomy artifact accepted as a static deliverable at `06828f3cdbef32b210d4a8a8e83569f624640b3a` (RUL-104); current QC records have severity/category/evidence fields. | FW-4.1.2 immutable geometry/story/constraint artifact and fixtures; exact version and SHA-256; compatibility oracle; paired producer and consumer receipts with identical fingerprint. | **OPEN / not discharged.** No matching digest or fixture contract has been evidenced. |

The FW-5.1.1 candidate’s accepted static result is not superseded by this finding. No source changes, runtime checks, fixture executions, product tests, or native operations were performed.

## Recommended next decision

Have the Co-Owner decide whether the edge requires (a) a narrow FW-4.1.2 producer artifact explicitly consumed by FW-5.1.1, or (b) a catalog revision that narrows/removes the edge because taxonomy policy consumes QC evidence independently of the canonical layout model. Until a ruling and paired fingerprinted receipts exist, retain the CONTRACT block on dependency-qualified FW-5.1.1 acceptance. No implementation is authorized by this assessment.
