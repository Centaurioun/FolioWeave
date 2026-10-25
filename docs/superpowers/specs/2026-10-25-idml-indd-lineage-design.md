# IDML-to-INDD Lineage Contract

## Intent

Record a bounded, auditable relationship between an immutable IDML input and a newly created INDD derivative. The contract is an offline foundation for a future separately authorized conversion; it must not enable import, save, export, mutation, Stage 1 live tickets, or A4 inspection.

## Goals

- Bind exact project, source and derivative artifact IDs and hashes, the materialized IDML path and file identity, plan version, operation digest, approval scope, unique output ID/path, and successful job.
- Compare source and materialized IDML snapshots before and after against their approved byte and filesystem identities.
- Require the output path to be new before the operation, unique from all input paths and file identities, and represented by a bounded post-save snapshot.
- Persist one immutable lineage record in the existing hash-chained job journal only after a successful job; failed or uncertain journal writes never return a durable success.
- Preserve host observations as untrusted claims. Hashes and filesystem IDs describe bytes/files at read time and do not prove which document InDesign opened or what it held in memory.

## Non-goals

- Running or enabling any InDesign operation, ticket, endpoint, plugin, renderer, or adapter.
- Verifying that Adobe opened a specific document or that its in-memory state matches a file hash.
- Claiming semantic equivalence between IDML and INDD, or promoting any proof to `native-app-verified`.
- Creating, saving, exporting, or deleting any document.

## Approaches considered

1. Extend the existing synthetic pilot evaluator. This already checks source/derivative snapshots, but mixes a different pilot protocol and does not persist Stage 1 lineage.
2. Add an independent contract/evaluator and attach its immutable record to the existing durable native-job journal. This keeps Stage 1 evidence separate while reusing established journal locking, replay, and failure semantics. **Chosen** because it is additive and makes persistence failure observable without adding an execution path.
3. Add a new standalone lineage database/service. Rejected for this offline milestone because a second persistence system duplicates journal semantics and expands the live surface.

## Contract shape

The strict record carries: source and derivative IDs/hashes/sizes; materialization ID/path/filesystem identity; plan and operation digests; the complete approval scope, identity, and timestamps; source and materialized-input before/after snapshots; a pre-operation output-absence observation; a post-save output snapshot; an explicitly `host-reported-untrusted` open/save observation; and job ID. Host and filesystem observations remain caller-supplied claims. The lineage append path checks the full approval scope, ID, actor, timestamps, job scope, and complete lineage-scope digest against a persisted, consumed `LocalApprovalStore` record. This binds the claim to an approval-store event; it does not authenticate Adobe, the operator, or the host observation.

## Safety boundary

The evaluator may return only `valid-untrusted-lineage`; it always reports `nativeProofAllowed: false` and `liveMutationAllowed: false`. The offline record writer requires a `LocalApprovalStore` lookup and refuses missing, unconsumed, revoked, mismatched, or expired-at-consumption approval records before appending. A durable journal event proves that FolioWeave recorded the supplied lineage facts after that store check; it does not prove Adobe opened or saved the claimed document. Host document ID/path and save claims remain untrusted. Filesystem SHA-256, device, inode, and link count do not attest Adobe's in-memory document identity or content.

## Refinement checkpoints

1. Contract completeness and exact approval binding.
2. Source immutability and materialized-input immutability.
3. New output path, artifact ID, and filesystem identity uniqueness.
4. Host observation limits and explicit no-proof result.
5. Journal replay, one-time attachment, failed-write and stale-writer handling.
6. Adversarial boundary review, full regression, and independent security review.
