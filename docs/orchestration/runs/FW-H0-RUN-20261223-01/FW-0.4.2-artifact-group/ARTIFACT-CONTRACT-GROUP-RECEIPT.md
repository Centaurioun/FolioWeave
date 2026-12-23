# FW-0.4.2 Artifact Contract Group Receipt

Status: **PRELIMINARY EVIDENCE / NOT ACCEPTED**
Task: `FW-0.4.2` artifact-contract group consumed by `FW-5.3.1`
Governance: proposal PR #73, pinned commit `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f`, tree `e4646b76735e373e04616b8d93b577a0cd86c105`; product source baseline for this package `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f`, tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`.

## Execution identity and boundary

This receipt was prepared in `/Users/yusuf/Repos/FolioWeave-Orchestration-Lab/FW-H0-RUN-20261223-01/fw-0.4.2-artifact-group`, branch `fw/v2/FW-H0-RUN-20261223-01/FW-0.4.2-artifact-group`, common Git directory `../repo/.git`. HEAD and `origin/main` were verified at the product baseline above before writes. No product source, test, build, install, InDesign, Antigravity, push, or PR operation was performed. The only pre-existing untracked item observed was `.trail/.gitignore`; it was preserved.

## Exact proposed edge and contract identity

The pinned proposal catalog defines H3 `FW-0.4.2` (“Freeze producer-consumer contracts”; exit: “versioned contract matrix and compatibility fixtures”) and H3 `FW-5.3.1` (“Artifact manifest and audit”; exit: “hash/provenance/reviewer records with tamper-negative tests”). Both remain `PROPOSED` in a `NOT_RELEASED` catalog.

The exact pinned typed edge is:

| Field | Value |
|---|---|
| Edge ID | `C:FW-0.4.2>FW-5.3.1` |
| Class | `CONTRACT` |
| Producer | `FW-0.4.2` contract-group task (proposal producer; not yet implemented as a frozen matrix) |
| Consumer | `FW-5.3.1` artifact manifest and audit |
| Intended contract | Versioned artifact metadata/manifest and audit-result compatibility contract |
| Existing source contract | `NativeArtifactMetadataSchema`, `schemaVersion: 1`; manifest envelope `artifact-manifest-v1.json`, `schemaVersion: 1` |
| Fingerprint evidence | Product baseline `packages/contracts/src/index.ts` blob fingerprint is recorded by baseline commit; schema text at that baseline is below. The proposal does not supply a frozen contract fingerprint for this edge. |
| Predicate | Do not admit `FW-5.3.1` against a changed/unrecorded contract. A producer/consumer matrix must bind exact schema/version and behavior, and compatibility fixtures must prove consumer handling of valid, missing, corrupt, and unreferenced artifact states. |

No exact edge payload beyond the `contract_id` is encoded in the proposal JSON. Therefore the metadata and audit result are identified as the directly relevant existing contract surface, but their designation as the complete frozen edge contract remains a proposal to be confirmed by H0/Critic.

## Current source contract and boundary

At the exact product baseline, `NativeArtifactMetadataSchema` in `packages/contracts/src/index.ts` is a strict Zod object with `schemaVersion: 1`; artifact `kind` values `source|derivative|proof|report`; SHA-256, byte size, timestamp, project identity; optional source/job lineage; validation status; optional cleanup state; cleanup eligibility; and optional bounded materialization records. The artifact store manifest envelope is strict `{ schemaVersion: 1, artifacts: NativeArtifactMetadataSchema[] }`.

`LocalArtifactStore.putReport` stores report bytes with structural validation and source/project lineage. `LocalArtifactStore.audit()` returns exactly `{ orphanFileIds, missingArtifactIds, corruptArtifactIds }`. It finds orphans by enumerating only `objects/source` and `objects/derivative`, while it checks all manifest metadata entries (including report entries) for missing or corrupt bytes. Thus referenced report tampering/missing bytes are represented by the current result contract, but an unreferenced report object is not enumerated by the current audit implementation.

The direct in-repository consumer found is restore validation in `src/server/local-backup.ts`: it rejects restore if any of those three arrays are nonempty, then separately compares per-kind object directory filenames against manifest records. That per-kind restore check is broader than `audit()` and does include `report` objects. No current consumer requiring a new audit field or variant was found in the bounded symbol search. The current result contract has no kind/path field for orphan locations; extending it may require preserving this consumer's array-based behavior or introducing an explicit versioned result contract.

## AG01–AG10 evidence map

The identifiers below follow the artifact-group evidence items in Co-Owner EXCHANGE-0022; this is an evidence map, not a qualification ruling.

| Item | Evidence available | Status / gap |
|---|---|---|
| AG01 — exact metadata and manifest definitions | Baseline schema and manifest envelope described above; source locations `packages/contracts/src/index.ts` and `src/server/artifact-store.ts`. | Static evidence. No frozen contract matrix or edge-specific fingerprint exists yet. |
| AG02 — producer/persistence/consumer boundaries | `putReport` producer/persistence path, `audit()` result and restore consumer identified. | Static evidence; no complete consumer inventory beyond bounded `rg` matches for audit result fields/calls. |
| AG03 — exact consumed fingerprint/version | Existing metadata schema and envelope both use version 1; baseline SHA/tree pinned. | Proposal edge fingerprint is absent. Schema file commit/blob identity can anchor source, not a separately frozen compatibility contract. |
| AG04 — required edge predicate | CONTRACT semantics require exact contract binding before consumer admission; the operational predicate is stated above. | Must be formalized/confirmed by H0/Critic; no acceptance or waiver implied. |
| AG05 — valid artifact behavior | Existing tests include valid artifact lifecycle and audit assertions (`tests/artifact-store.test.ts`; recovery path also asserts clean audit arrays). | Prior executed evidence reported by H0 for an earlier candidate is not automatically attributable to this baseline. No test was run for this receipt. |
| AG06 — missing/corrupt behavior | Existing tests contain audit checks for corrupt and missing artifacts; source shows `read()` verifies size and SHA-256 and audit classifies `ENOENT` as missing, other read failures as corrupt. | Static source plus historical test existence; current-baseline execution result not independently reproduced here. |
| AG07 — unreferenced behavior | Existing tests assert source orphan detection and preserve orphan bytes. Prior independent synthetic Critic evidence supplied in H0 context reports referenced report tampering is detected while an unreferenced report returns no orphan IDs. | The key report case is prior exact evidence from a different baseline and must be revalidated or its candidate/applicability receipt supplied. Current source statically confirms report omission. |
| AG08 — enumeration/result/consumer compatibility | Current audit result is three sorted string arrays; restore rejects any nonempty array. Restore separately performs all-kind object-to-manifest filename reconciliation. | Candidate addition of report orphan enumeration appears compatible with the current consumer's empty/nonempty checks, but this is static reasoning only. No fixture or execution proves compatibility. |
| AG09 — non-destructive semantics | `audit()` only reads and returns arrays. Restore validation rejects bad payloads; cleanup implementation is separate and selects eligible derivatives only. Prior synthetic Critic evidence says report orphan bytes were left intact. | No deletion is proposed. Prior report-byte-preservation evidence is not baseline-bound; current source inspection shows no deletion in audit. |
| AG10 — independent review / disposition | H0 context records independent synthetic Critic observations for report tamper and report-orphan gap. | No exact reviewer artifact/commit was available in this worktree, and reviewer applicability to this product baseline is unconfirmed. Final independent review still needed. |

## Proposal for this edge

**Disposition: BLOCKED / CONTRACT NOT YET FROZEN.** Keep `C:FW-0.4.2>FW-5.3.1` as a hard contract gate. The existing v1 metadata and manifest versions are useful source anchors, but they do not satisfy the catalog's exit requiring a versioned producer-consumer matrix and compatibility fixtures. The result shape can likely remain compatible if report objects are added to orphan enumeration without changing the three existing arrays, but this is an unverified compatibility hypothesis. FW-5.3.1 should consume no broader contract until the exact matrix, fixtures, baseline fingerprint, and independent review receipt are recorded. No waiver is recommended.

## Remaining evidence and decision needs

1. H0/Critic should confirm whether this is the complete artifact contract group for the edge, or identify omitted manifest/provenance/reviewer records.
2. Bind the proposed contract to an immutable source fingerprint and specify whether audit result stays v1 or advances version.
3. Supply or re-run only the exact applicable synthetic report tamper and unreferenced-report cases against the authorized candidate; do not infer current pass from historical evidence.
4. Add compatibility fixtures for existing restore consumers and the valid/missing/corrupt/unreferenced result classes, with explicit preservation/no-auto-delete assertions.
5. Record independent review against the exact candidate and source inputs.

No task acceptance is requested or claimed. This receipt is docs-only evidence for H0 and the independent Critic.
