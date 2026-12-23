# Proposed Contract Receipt v1 — C:FW-0.4.2>FW-1.1.2

**Status:** PROPOSED; not released, accepted, or implemented

**Governance pin:** proposal commit `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f`

**Product source baseline:** `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f` / tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`

**Catalog edge:** `C:FW-0.4.2>FW-1.1.2` (`CONTRACT`)

The pinned catalog defines FW-0.4.2 as “Freeze producer-consumer contracts,” with exit “versioned contract matrix and compatibility fixtures”; FW-1.1.2 is “Native approval threat model,” with exit “identity/approval/job/target binding design and threat-negative fixtures.” This receipt proposes the exact consumed interface for that edge. It does not expand FW-1.1.2 into implementation or native-operation authorization.

## Producer and consumer

- **Contract producer (FW-0.4.2):** emits the versioned schema descriptor and, for each runtime instance, the proposed envelope plus a producer receipt containing its stable `schemaFingerprint` and instance `bindingDigest`. Existing product-side approval inputs are created in `server.ts` by `buildApprovalScope` and persisted by `LocalApprovalStore.create` in `src/server/approval-store.ts`.
- **Contract consumer (FW-1.1.2):** validates the schema descriptor and runtime envelope separately, recomputes both fingerprints, records field-by-field source mapping and threat predicates, and returns a consumer receipt echoing both fingerprints and the pinned baseline. Existing product-side consumers include the approval verification path in `server.ts`, `LocalApprovalStore.verify` / `verifyConsumedLineageApproval`, and native job lineage checks in `src/server/native-job-store.ts`.
- **Binding:** producer and consumer receipts must identify `C:FW-0.4.2>FW-1.1.2`, `contractVersion=1`, the same product baseline SHA, and exactly equal `schemaFingerprint`. For a concrete authorization instance, their receipts separately echo the same `bindingDigest`. A mismatch, unsupported version, extra/unrecognized authority field, or missing required field fails closed. This is a proposed compatibility rule; no shared schema is changed here.

## Proposed descriptor and consumed runtime envelope

The stable schema descriptor contains `contractId`, `contractVersion`, edge kind, producer task/component identity, consumer task/component identity, product baseline pin, canonicalization algorithm version, digest algorithm, and the exact field descriptors (name, type, requiredness, semantic rule) for the runtime envelope below. Those descriptor values define the v1 interface; they are not per-operation authorization data.

For each operation, the runtime envelope contains exactly:

1. **Schema reference:** `contractId`, `contractVersion`, `schemaFingerprint`.
2. **Approval authority instance:** `approvalId`, authenticated `actorId`, `createdAt`, `expiresAt`, `revokedAt`, `consumedAt`.
3. **Approval scope:** `projectId`, `documentId`, `sourceSha256`, `documentFingerprint`, `operationDigest`, `planId`, `planVersion`, `capabilities`, and optional `idmlInddLineageScopeDigest` when lineage mode is used. This matches current `ApprovalScope` fields; it does not contain `sourceArtifactId` or `resolvedTargetDigest`.
4. **Resolved target binding (proposed addition):** canonical `operation` including operation name and all target fields (`storyId`, `frameId`, archetype/asset target as applicable), `sourceArticleId` and binding state where applicable, plus `resolvedTargetDigest`. For each operation kind, compute that digest as SHA-256 over canonical JSON of the current validated projection: project/document IDs and document fingerprint, plan ID/version, operation digest, exact target IDs, relevant article-to-file/story binding, and the target’s active/visible/orphan/master/hidden/edit-safety and frame-parent-story facts when applicable. `buildApprovalScope` currently stores only `operationDigest`, not a separate resolved target digest. The proposed producer recomputes `operationDigest` from the canonical operation and requires equality with the scope value; a target name alone is insufficient.
5. **Source artifact identity (`sourceArtifactId` is a proposed addition to the approval envelope):** fields `sourceArtifactId`, source kind, and exact bytes’ `sourceSha256`. It is **not** returned by current `buildApprovalScope` and is not part of current `ApprovalScope`. The ID appears in current `NativeArtifactMetadata` and native job/request/lineage contracts, but those appearances do not bind it to approval scope. Proposed authoritative mapping: obtain the ID from server-owned source metadata (`NativeArtifactMetadata.artifactId` returned by `LocalArtifactStore.putSource`); use `LocalArtifactStore.get` to resolve metadata, then `LocalArtifactStore.read(artifactId)` to read the verified bytes (that method checks object identity, size, and hash against metadata). Require a separate server-owned mapping from that artifact ID to the current repository file/document and verify project, kind, and recomputed bytes hash before emitting the runtime envelope. The consumer repeats the metadata lookup, verified-byte read, and mapping check. It must not assume `sourceArtifactId == documentId` or trust a caller-supplied ID. Existing artifact creation and job paths do not presently establish this approval-scope join, so this mapping is proposed and needs explicit producer/consumer fixtures.
6. **Durable job identity:** `projectId`, `idempotencyKey`, `requestDigest`, `mode`, `documentId`, `sourceArtifactId`, `sourceSha256`, `issuePlanId`, `issuePlanVersion`, `operationDigest`, and `approvalId`.

Fields with the same name across runtime-envelope sections must match exactly. The proposal treats absent target/artifact evidence as a rejection for mutation-capable work. It does not prescribe production API shape or make fields available to a native host by implication.

## Stable schema fingerprint and runtime binding digest

These are separate proposed fingerprints with different lifetimes and meanings.

**Stable `schemaFingerprint`:** define an immutable schema descriptor containing only `contractId`, `contractVersion`, edge kind, producer task/component identity, consumer task/component identity, product baseline pin, canonicalization algorithm version, digest algorithm, and each envelope field’s name, type, requiredness and semantic rule. Canonicalize this descriptor as UTF-8 JSON with recursively sorted object keys and stable array order, then compute SHA-256. Producer and consumer receipts bind this stable value. It is unchanged across authorization instances for the same v1 interface. Any field, type, requiredness, semantic, or canonicalization change requires a new contract version and therefore a new fingerprint. Concrete actor/approval/job/artifact/target identifiers and timestamp/lifecycle values are explicitly excluded; field descriptors for those values remain part of the stable schema fingerprint.

**Per-instance `bindingDigest`:** validate one runtime authorization envelope against the stable v1 descriptor, canonicalize its runtime values by the specified canonical JSON rules, then compute SHA-256 over those values. This binds concrete actor/approval, source mapping, plan, operation/target, artifact and job identities. It is distinct from the schema fingerprint. The producer receipt binds both `schemaFingerprint` and the instance’s `bindingDigest`; the consumer recomputes both, and its receipt echoes both plus its consumer identity and `validatedAt` (receipt metadata, excluded from both digests). Producer and consumer must report an identical binding digest for the same instance. When approval lifecycle values such as `revokedAt` or `consumedAt` change, emit a new lifecycle-state binding digest and receipt while keeping the v1 schema fingerprint unchanged. Freshness still requires current source/plan/target reads; a matching digest is not proof that current state remains valid.

This split follows existing canonical operation digests and canonical JSON SHA-256 lineage digests, but both proposed fingerprints and receipts are new interface artifacts. The current `ApprovalScope` is a runtime scope object, not this stable schema descriptor. Existing `immutableIdentity` in the job store is an internal identity comparison, not either cross-component fingerprint.

## Required authority, target and artifact predicates

Before any future native admission, a consumer would need to establish all of the following:

- `actorId` came from the currently authenticated local pairing session; no request-supplied actor is trusted.
- Approval ID exists, belongs to that actor, is unexpired, unrevoked and unconsumed at the admission boundary; consumption and durable job admission have a specified atomicity/recovery rule.
- Source bytes hash to the approved `sourceSha256`; document fingerprint and project/document identity match current state.
- The current plan ID/version matches; operation digest recomputes; required capability is present.
- For story mutation, source article binding is confirmed and names the exact issue file and story. The exact target is re-resolved against current visible/active/non-orphan/non-master/non-hidden document facts. Frame/story association must match when a frame is specified.
- The durable job binds the same approval, source, plan and operation, with idempotency handling for retries. A changed request under the same key is rejected; an unknown host outcome is reconciled before retry.
- Native host/worker authenticates the job and target before mutation and returns authenticated outcome evidence. Synthetic or schema-valid host claims do not satisfy this predicate.

## Current production evidence versus missing guarantees

At the stated baseline, `buildApprovalScope` returns and binds project, document, source SHA, document fingerprint, operation digest, plan ID/version and capability, and checks confirmed article-to-file/story binding for relevant operations. It does **not** return `sourceArtifactId` or `resolvedTargetDigest`; neither field exists in current `ApprovalScope`, and current code does not establish the proposed source-artifact-ID-to-approval-scope mapping. `sourceArtifactId` appears elsewhere in `NativeArtifactMetadata` and native job/request/lineage contracts, which does not establish that approval join. Approval routes derive actor identity from the paired cookie session. `LocalApprovalStore` enforces scope, actor, expiry, revocation and consumed-state checks; a one-time `consume` method exists. `NativeJobStore` records immutable source/plan/operation/approval identity and project-scoped idempotency; its lineage path can verify a consumed approval when an approval store is supplied. `validateStoryTarget` performs pre-operation semantic checks for fingerprint, active/orphan/master/hidden/unsupported story and frame association.

Those are component-level guarantees, not the complete proposed edge. The existing approval scope has no explicit `resolvedTargetDigest`; its target is only indirectly covered by `operationDigest`. The approval API exposes read-only verification and no production `consume()` call was found in `server.ts`. No demonstrated atomic consume-plus-job-admission transaction binds current route, job, target and host. Local pairing is a shared-secret local session, not independent human identity or physical-presence proof. The local inspector rejects a claimed host-observed response because no authenticated worker verifier is present. No native host operation is covered by this receipt.

## Why the artifact-audit contract is distinct

The FW-0.4.2 → FW-5.3.1 contract concerns output artifact manifest/audit integrity, enumeration and orphan/report behavior. Its producer/consumer predicates answer whether artifact records and their manifest evidence are complete and consistent. This FW-0.4.2 → FW-1.1.2 contract answers who authorized a specific mutation, against which exact source, plan, operation and resolved target, and whether that authority is still valid and bound through job/host admission. Artifact-manifest digest agreement does not prove actor authority, approval freshness/consumption, target safety, job replay protection or authenticated host execution. The edges therefore require separate IDs, payload semantics, predicates and receipts; satisfying one must not discharge the other.

## Disposition request

This is a concise proposed interface for Critic and Co-Owner review only. The dependency remains **unaccepted** until both approve the exact producer/consumer mapping, field semantics, digest rules and negative compatibility cases. No production code, shared contract, test semantics, or native behavior was changed for this receipt. No tests or install were run for this docs-only follow-up.
