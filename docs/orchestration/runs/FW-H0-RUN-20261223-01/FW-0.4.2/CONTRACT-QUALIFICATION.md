# FW-0.4.2 Contract Qualification

## Authority and scope

This is a baseline qualification record for FW-0.4.2, not an implementation or acceptance decision. Product evidence is pinned to FolioWeave commit `843dcdb4798126bd9f04c006ac994943386138be` (tree `7ed4b1e2d476e771062e96b17f4266901d6f7252`). Proposal/catalog authority is commit `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f`, catalog blob `4b3198db82134bd52ecb6a82852c67a923fc024d`.

FW-0.4.1 is the required hard predecessor. Its catalog exit requires pinned baseline evidence, an existing-versus-missing disposition, exact proposed paths/contracts/negative cases, and authorization for the successor. FW-0.4.2's exit is “versioned contract matrix and compatibility fixtures.” The catalog types FW-0.1.2 → FW-0.4.1 and FW-0.4.2 as hard edges, FW-0.2.1 → both as acceptance edges, and FW-0.4.1 → FW-0.4.2 as hard.

The exact typed contract edges prioritized here are `C:FW-0.4.2>FW-5.3.1`, `C:FW-0.4.2>FW-1.1.2`, `C:FW-0.4.2>FW-5.1.1`, and `C:FW-5.1.1>FW-5.3.1`. Other direct FW-0.4.2 consumers exist; this narrow qualification does not claim to complete their matrices.

## Existing contract surfaces

The machine-readable matrix records the schema versions, producer and consumer boundaries, validation/persistence behavior, compatibility, failures, tests and gaps. Primary baseline surfaces are:

- `packages/contracts/src/index.ts:1111-1257`: IDML/INDD approval scope and lineage, native job record/event, and artifact metadata Zod schemas.
- `src/server/approval-store.ts:6-130,149-173,228-282,301-393`: approval interfaces and hand-written runtime validation, exact scope/actor/expiry/consume checks, and atomic file persistence. `ApprovalScope` is a TypeScript interface, not a Zod schema.
- `src/server/native-job-store.ts:19,42-49,85-165,231-276,316-355,410-450`: job/event validation, snapshot and journal persistence, lineage approval binding, and fail-closed recovery.
- `src/server/artifact-store.ts:8-10,46-84,213-331`: manifest validation, artifact byte/hash verification, atomically persisted metadata, and recovery behavior.
- `src/server/issue-composition-service.ts:348-423`: artifact production and inline structural QC payload (`editable-idml-structural-qc`, `schemaVersion: 1.0.0`). The payload has no shared runtime schema found in the baseline.
- `packages/renderer-contracts/src/native-audit.ts:6-8,64-83,173-267` and `proof-attestation.ts:7-8,22-45,145-182`: versioned audit/proof Zod schemas and trust-gated evaluators.
- `packages/native-bridge/src/target-resolver.ts:150-190`: artifact, plan, project, hash and target evidence binding.

## Contract disposition

1. Artifact metadata and the v1 manifest are runtime-validated and persisted. Legacy optional fields remain accepted; no migration is evidenced. Metadata advertises `kind: proof`, while the artifact store's write/path functions support source, derivative and report. This is recorded as unsupported by that store, not as an implemented proof persistence path.
2. The structural QC report is emitted and byte-persisted, but its JSON payload is not validated against a shared runtime schema at the store boundary. Native audit/proof schemas are runtime validators, but no first-party persisted `NativeAuditReport` producer was found.
3. Approval scope and record have hand-written runtime validation and persistence; their interfaces alone are not validation evidence. The store declares actor authentication external to itself. No `src` production caller of approval creation/consumption was found, so the repository evidence does not establish a complete pairing-to-human-approval flow.
4. Job/event/lineage and native target evidence have runtime validation and binding checks. Version rejection is fail-closed; no migration mechanism was found.

## Compatibility fixture scope

`COMPATIBILITY-EVIDENCE.md` distinguishes existing source tests from the supplemental runnable harness. Applicable negatives include missing fields, wrong types, unsupported versions, producer/consumer identity mismatch, persistence round-trip and security binding mismatch. A fixture is only called runtime validation when it invokes the actual baseline validator/store; a type-only declaration does not qualify.

## Authorization and acceptance

The task-local admission authorizes docs and synthetic evidence in this run directory only. This record makes no product implementation, downstream implementation, native host, production workflow or formal acceptance claim. Any missing validator or producer remains an explicit gap for its owner and a separately authorized follow-up.
