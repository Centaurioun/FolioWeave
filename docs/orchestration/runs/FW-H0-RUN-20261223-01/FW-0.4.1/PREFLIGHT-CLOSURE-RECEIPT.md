# FW-0.4.1 Preflight Closure Receipt

Run: FW-H0-RUN-20261223-01
Catalog: PR #73 commit ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f; catalog blob 4b3198db82134bd52ecb6a82852c67a923fc024d.
Historical source baseline: 843dcdb4798126bd9f04c006ac994943386138be / tree 7ed4b1e2d476e771062e96b17f4266901d6f7252.
Current product baseline: ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f / tree 22e5184b7b4050c44fa3399fd584ad46e877cb4e.

## Catalog exit and baseline reconciliation

The pinned catalog defines FW-0.4.1 as read-only preflight: pinned baseline evidence; existing-vs-missing disposition; proposed exact path, contract and negative cases; authorization for the successor. It is a hard predecessor of FW-0.4.2. This receipt does not claim full FW-0.4.2 qualification or product acceptance.

The intervening FW-0.3.2 integration changed only package.json, scripts/run-unit-tests.ts and tests/test-discovery-regression.test.ts. The resulting main tree exactly matches the accepted product candidate. None of the contract schema, store, composition, renderer-contract or target-resolver sources below changed. Thus the pinned contract source findings remain applicable at current main. Historical test-discovery findings are superseded; contract evidence remains explicitly anchored to the historical source baseline, with no automatic rebase.

## Existing and missing contract surfaces

1. **Artifact metadata and manifest**
   - Authority: packages/contracts/src/index.ts:1223-1257; src/server/artifact-store.ts:8-10,46-84,213-331; consumer packages/native-bridge/src/target-resolver.ts:150-190.
   - Existing: runtime metadata/manifest validation, byte hash and size checks, identity checks, atomic persistence and fail-closed recovery.
   - Existing tests: tests/artifact-store.test.ts, tests/artifact-manifest-recovery.test.ts, tests/artifact-cleanup-safety.test.ts, tests/artifact-proof-classification.test.ts and tests/native-targeting.test.ts.
   - Gap: metadata includes kind=proof, but LocalArtifactStore path/write functions support source, derivative and report. No proof persistence path is established. Unknown versions reject; no migration mechanism was found. Missing migration is not classified as a defect without a compatibility requirement.

2. **Structural QC**
   - Producer: src/server/issue-composition-service.ts:348-423 emits editable-idml-structural-qc JSON labeled schemaVersion 1.0.0.
   - LocalArtifactStore persists report bytes and verifies artifact integrity.
   - Gap: no shared runtime schema for the persisted QC payload was located at the producer/store boundary. Byte/hash integrity is not payload-shape validation.

3. **Native audit and proof**
   - Authorities: packages/renderer-contracts/src/native-audit.ts:6-8,64-83,173-267 and proof-attestation.ts:7-8,22-45,145-182.
   - Existing: versioned Zod schemas and trust-gated evaluators, with tests in tests/native-audit-contract.test.ts, tests/native-proof-attestation.test.ts and tests/artifact-proof-classification.test.ts.
   - Gap: no first-party persisted NativeAuditReport producer/consumer chain was located. These schemas do not establish InDesign execution, visual verification or print verification.

4. **Approval, job and target binding**
   - Sources: src/server/approval-store.ts:6-130,149-173,228-282,301-393; src/server/native-job-store.ts:19,42-49,85-165,231-276,316-355,410-450; packages/contracts/src/index.ts:1111-1221; packages/native-bridge/src/target-resolver.ts:150-190.
   - Existing: approval store performs hand-written exact scope, actor, expiry/revocation and consumption checks. Job/event/lineage Zod validation, journal/replay checks, approval binding and fail-closed recovery exist. ApprovalScope is an interface; authentication is external to the store.
   - Existing tests: tests/server-approval.test.ts, tests/approval-gates.test.ts, tests/native-job-contracts.test.ts, tests/native-job-store.test.ts, tests/idml-indd-lineage-contract.test.ts, tests/idml-indd-lineage-approval.test.ts, tests/idml-indd-lineage-journal.test.ts and tests/native-targeting.test.ts.
   - Gap: no production `consume()` caller was located in the pinned baseline. `server.ts` does call `LocalApprovalStore.create`, `revoke`, and `verify` (lines 1278, 1297, and 1344); those routes do not establish the complete pairing-to-human-approval-to-native-execution path. Store tests do not establish that end-to-end path. Unsupported versions fail closed; no migration mechanism was found.

## Proposed successor paths, boundaries and negative cases

Authorized FW-0.4.2 evidence is under docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-0.4.2/: CONTRACT-QUALIFICATION.md, CONTRACT-MATRIX.json, CONTRACT-GAP-REGISTER.md, COMPATIBILITY-EVIDENCE.md, FINAL-VERIFICATION.md and contract-fixtures.test.ts.

Qualification boundaries: packages/contracts/src/index.ts; src/server/artifact-store.ts; src/server/approval-store.ts; src/server/native-job-store.ts; src/server/issue-composition-service.ts; packages/renderer-contracts/src/native-audit.ts and proof-attestation.ts; packages/native-bridge/src/target-resolver.ts. Product-source edits are outside this read-only preflight and require separate authorization.

Proposed exact positive/negative cases:
- valid metadata/job/artifact persistence round-trip and valid referenced artifact preservation;
- missing fields, wrong types and unsupported versions;
- artifact byte digest/size mismatch, unsafe identity, malformed/corrupt manifest and ambiguous post-rename recovery;
- proof kind unsupported by LocalArtifactStore, without assuming a defect if the store contract excludes proofs;
- QC payload shape mismatch at an identified consumer boundary;
- approval actor/scope mismatch, expiry, revocation, replay/duplicate consumption, stale target version and operation-scope mismatch;
- job journal corruption, invalid transition, duplicate idempotency key and approval/lineage mismatch;
- target project/document/source/hash mismatch.

Six FW-0.4.2 synthetic fixtures have executed: metadata round-trip, missing digest, invalid type/version, job valid/missing/type/version, target project mismatch rejection and LocalArtifactStore persistence round-trip. They are bounded evidence only; they neither execute all proposed cases nor qualify all 16 direct contract edges. No other test is claimed in this FW-0.4.1 receipt.

## Successor authority and requested disposition

Co-Owner RUL-060 and RUL-067 authorized bounded FW-0.4.2 documentation/fixture qualification and its task-local frozen dependency install. The candidate is published in PR #76; six targeted fixtures passed and the evidence package received independent Critic review. Its 16 direct edges are inventoried as 13 NOT_QUALIFIED, 2 PARTIALLY_QUALIFIED and 1 STATICALLY_INSPECTED. Full FW-0.4.2 acceptance remains withheld; this is not general product implementation authority.

Requested FW-0.4.1 disposition: ACCEPT the read-only preflight exit against the exact catalog criterion above. Independent Critic review is required before H0 records acceptance. Any unmet criterion should be returned with its precise missing evidence.
