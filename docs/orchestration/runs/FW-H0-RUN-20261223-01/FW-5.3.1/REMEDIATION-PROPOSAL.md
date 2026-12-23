# FW-5.3.1 remediation proposal

Run: `FW-H0-RUN-20261223-01`  
Task: `FW-5.3.1` (implementation-ready proposal only)  
Baseline: `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f`, tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`  
Governance: PR #73 candidate `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f`, tree `e4646b76735e373e04616b8d93b577a0cd86c105`.

## Scope and gate state

Catalog exit: “hash/provenance/reviewer records with tamper-negative tests.” The catalog makes `C:FW-0.4.2>FW-5.3.1` and `C:FW-5.1.1>FW-5.3.1` CONTRACT prerequisites. Both are unresolved: FW-0.4.2 has no frozen digest/compatibility fixture receipt, and FW-5.1.1’s accepted static taxonomy deliverable does not yet have dependency-qualified consumer receipts. This proposal defines the smallest candidate and its verification criteria; it does not authorize product edits or waive either edge.

## Evidence and finding

`src/server/artifact-store.ts:140-161` audits source and derivative blob directories against the artifact metadata map, then reads every known artifact to report missing or corrupt blobs. Existing tests in `tests/artifact-store.test.ts` cover known-blob corruption and orphan source/derivative blobs. The audit result does not include QC/audit report objects or reviewer records. This does not prove report records are unauthenticated or corruptible; it shows the current audit API has no evidence that it discovers an orphaned report object.

Restore-payload validation in `src/server/local-backup.ts:508-509` rejects a backup payload when the artifact-store audit reports missing, corrupt, or orphan artifacts; this is not a claim about backup creation behavior. Relevant composition recovery coverage in `tests/issue-composition-recovery.test.ts:250-253` checks that an atomically published but unmanifested blob remains visible to store audit. `packages/renderer-contracts/src/native-audit.ts` already supplies the versioned check taxonomy, severity, evidence identities and review fields; `packages/renderer-contracts/src/proof-attestation.ts` consumes the audit report and gates native proof classification. Do not create a parallel severity vocabulary or change proof acceptance as part of this repair.

## Minimum candidate

1. Extend the existing artifact-store inventory audit to enumerate the existing persisted audit/QC report object class, if and where its manifest/index contract identifies such objects. Report orphan/missing/corrupt report IDs through additive fields or a versioned result shape defined by the frozen FW-0.4.2 contract. If reports are intentionally outside artifact-store ownership, leave the store API unchanged and place the check at the owning report repository boundary; resolve this boundary from the FW-0.4.2 receipt before implementation.
2. Preserve read-only audit behavior. It must not delete, rewrite, quarantine, or repair objects. Keep deterministic sorted findings and existing blob checks.
3. Bind every report/reviewer record to the existing source, derivative, evidence, reviewer, and output digests already required by the frozen artifact and QC contracts. Reject mismatched or missing pairs where the contract says required; do not invent a new identity scheme.

This conditional boundary is deliberate: the artifact-contract group found that restore validates a report object set separately while the current store audit scans only source/derivative blob trees. The contract owner must identify the canonical report owner and schema before a writer can safely choose the exact module.

## Candidate files and ownership

- Primary candidate, conditional on contract ownership: `src/server/artifact-store.ts`; otherwise the exact existing report-store module identified by FW-0.4.2.
- Focused regression coverage: `tests/artifact-store.test.ts`; if report records have a distinct repository, add the negative cases to its existing focused test file and keep a store-level integration case in `tests/local-backup.test.ts` or the current owning backup test.
- Consumer compatibility: `packages/renderer-contracts/src/native-audit.ts` and `packages/renderer-contracts/src/proof-attestation.ts` are read/contract surfaces; modify only if the frozen FW-5.1.1 receipt explicitly requires a schema change. No proposed schema edit is justified by current evidence alone.

## Acceptance and negative regression criteria

After both CONTRACT receipts freeze the exact interface and independent Critic approves the implementation package:

- Existing clean source/derivative audit results remain byte-for-byte compatible or have an explicit versioned additive result contract.
- Existing source/derivative corruption and orphan tests still report stable sorted IDs; audit remains non-mutating.
- A synthetic report object with no manifest/index owner is detected at the agreed report repository boundary.
- A report with a mismatched source, derivative, evidence, reviewer, or reviewed-output SHA is rejected by the appropriate schema/verification boundary.
- Missing or corrupt report bytes are surfaced distinctly from valid report content; backup/export paths refuse incomplete provenance according to the frozen contract.
- Valid baseline-bound report + reviewer fixtures remain accepted, and proof classification behavior is unchanged unless separately specified by FW-5.1.1.
- Tests use synthetic data and temporary storage; no native application or real document is needed.

Exact command set to be admitted only after contract freeze: focused owning test file via the repository’s configured Bun/tsx test runner, then the full `bun run test` suite if the focused tests pass and capacity permits. No execution has occurred and no result is claimed.

## Dependencies and risks

A direct code change now could target the wrong owner, break backup result consumers, or duplicate/reinterpret the accepted QC taxonomy. The artifact audit checks blob classes but its report-object coverage and store ownership are unresolved. Implementation entry criteria are: (1) FW-0.4.2 exact schema/manifest fingerprint and consumer compatibility fixture, (2) FW-5.1.1 exact taxonomy contract fingerprint and confirmation whether audit report/reviewer records are in its contract, (3) a paired consumer receipt for each edge, and (4) an independent Critic PASS on the bounded implementation plan. Until then, keep this as a proposal and preserve both CONTRACT blocks.
