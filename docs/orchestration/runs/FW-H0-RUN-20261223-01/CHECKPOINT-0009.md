# Checkpoint 0009 — RUL-057–066, Acceptance, and Shared Contract Frontier

Run: `FW-H0-RUN-20261223-01`
Directive: Co-Owner `EXCHANGE-0014`
Product baseline: `843dcdb4798126bd9f04c006ac994943386138be` / tree `7ed4b1e2d476e771062e96b17f4266901d6f7252`
Governance: proposed PR #73 commit `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f` / tree `e4646b76735e373e04616b8d93b577a0cd86c105`

## Co-Owner ruling receipt

- RUL-057: PR #74 checkpoint `b22c02bd75669f6dea3c4458fa1ea8dd9e008a2a` accepted.
- RUL-058: FW-0.3.2 accepted at exact product commit `d21c5f9cd6a036a6f048659b80e2a928dd6b98ac`, tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`.
- RUL-059: task acceptance is separate from integration/merge; immutable candidate retained.
- RUL-060: FW-0.4.2 released for bounded shared contract qualification.
- RUL-061: resolve FW-0.4.1 prerequisite evidence within that package where applicable.
- RUL-062: elevate FW-5.3.1 executable synthetic verification.
- RUL-063: continue FW-1.1.2 threat-model preparation and targeted FW-1.1.1 prerequisite investigation.
- RUL-064: canonical checkout incident investigation administratively concluded as `INVESTIGATION_COMPLETE — CONTAINED — PRIOR_CONFIGURATION_UNKNOWN`; uncertainty and violation remain in the record.
- RUL-065: explicit verified repository targeting remains mandatory.
- RUL-066: no downstream product implementation, integration, merge, or native host mutation is authorized.

## Accepted FW-0.3.2 and integration boundary

The Co-Owner read both corrected TypeScript files at the exact published product candidate, confirmed FW-REVIEW-001–003 resolved and FW-REVIEW-004 resolved for bounded scope, and accepted the task. FW-0.3.2 is accepted; it is not integrated into `main`.

- Candidate: [`d21c5f9cd6a036a6f048659b80e2a928dd6b98ac`](https://github.com/Centaurioun/FolioWeave/commit/d21c5f9cd6a036a6f048659b80e2a928dd6b98ac)
- Tree: `22e5184b7b4050c44fa3399fd584ad46e877cb4e`; parent: `0923f129e9fa97773471e3691baa297ba610e60c`.
- PR [#75](https://github.com/Centaurioun/FolioWeave/pull/75) remains open, Draft and unmerged at that exact candidate; its body records the R1 Critic and Co-Owner dispositions.
- GitHub Actions run 51351781496 (run 373) completed with success for the candidate. Local build/E2E and native InDesign were not run.
- PR #74 ledger head `b22c02bd75669f6dea3c4458fa1ea8dd9e008a2a` was independently accepted under RUL-057.

H0 is preparing only a read-only integration receipt: remote `main` was observed at the original product baseline; the accepted branch remains a three-file delta. No merge, rebase, integration commit or Draft-status change is authorized. Any later integration request must include a proposed verification plan and state whether build or E2E is required by the actual gate.

## FW-5.3.1 synthetic evidence

On exact baseline source, the existing `LocalArtifactStore` was imported with the already installed Bun runtime. A seven-case synthetic matrix used disposable OS-temporary stores; no dependency installation or repository source mutation occurred.

| Case | Observed result |
|---|---|
| Valid report and manifest | Audit returned no missing, corrupt or orphan IDs. |
| Modified report bytes | Report ID appeared in `corruptArtifactIds`. |
| Manifest report digest changed while report bytes stayed intact | Report ID appeared in `corruptArtifactIds`. |
| Report object removed while manifest remained | Report ID appeared in `missingArtifactIds`. |
| Unmanifested report object added | Audit returned empty arrays; it was not listed as an orphan. |
| Primary source object removed | Source ID appeared in `missingArtifactIds`. |
| Malformed manifest JSON | `load()` rejected with a JSON parse error. |

Evidence used Bun 1.4.0 and Node 26.3.0. One malformed-manifest attempt first hit the store's private-directory permission guard; the fixture was corrected to mode `0700`, then rerun. The final result matrix was preserved locally as synthetic evidence. Its raw OS-temporary path is intentionally omitted from this published record.

Independent Critic `01a2a316-436f-7413-91ff-5bfe71a1cec8`, turn `01a2a342-e099-7422-9e23-3261412708f5`, returned PASS after checking the preserved matrix against exact baseline source and existing tests. It did not rerun the cases. Static evidence explains the behavior: `audit()` enumerates source and derivative directories for orphan objects, while manifested report objects are checked through manifest entries. Therefore the observed behavior is confirmed; whether an orphan report must be reported, retained or intentionally ignored remains an unresolved contract question. No defect label, deletion policy or implementation authorization is inferred.

This does not satisfy all FW-5.3.1 catalog exit requirements (hash, provenance and reviewer records with tamper-negative evidence) and does not discharge the FW-0.4.2/FW-5.1.1 contract edges.

## FW-0.4.2 shared contract qualification

Co-Owner released bounded qualification, not broad schema redesign. Resolve FW-0.4.1 prerequisite evidence where applicable. Prioritize artifact/audit surfaces consumed by FW-5.3.1 and actor/approval/scope/target surfaces consumed by FW-1.1.2; include FW-5.1.1's classification/severity contract because it is a typed dependency of FW-5.3.1.

Each matrix row must identify stable contract ID/version, exact producer and consumer, authoritative schema/implementation, required fields and invariants, validation and persistence boundaries, compatibility/migration expectations, failure behavior, current test evidence, and remaining gap/disposition. TypeScript interfaces alone do not prove runtime enforcement.

Compatibility cases to execute where applicable: valid current payload; missing required field; invalid type; unsupported version; producer/consumer mismatch without silent coercion; persistence round trip preserving required values/provenance; and security-sensitive binding mismatch rejected at its authority boundary. Justify inapplicable cases and mark absent runtime enforcement as a gap. Do not modify product schema/API/storage/approval code, migrations or dependencies. Temporary harnesses and compatibility fixtures outside existing product source are within the released boundary. If source changes are needed, return a narrow separate proposal.

Builder A is currently performing a read-only contract/path inventory. H0 must establish a task-isolated write surface and explicit write admission before any qualification artifact is created or committed. Independent Critic review and rolling acceptance are required per contract group; no global completion percentage is inferred.

## FW-1.1.2 and remaining frontier

Continue the bounded threat-model preparation and inspect FW-1.1.1 prerequisite evidence. Distinguish local session possession, recorded actor identity, actual human confirmation, durable single-use consumption, target binding and execution outcome. No approval product change or native operation is authorized.

- BUILD: FW-0.4.2 qualification artifacts after task-local identity/write admission; FW-5.3.1 remains evidence-only pending its intended orphan contract and full exit; FW-1.1.1/1.1.2 remain preflight/threat-model work.
- VERIFY: independent Critic has reviewed the preserved FW-5.3.1 matrix; Builder A contract inventory and any future contract group require separate review.
- INTEGRATE: read-only preparation for accepted FW-0.3.2 only.
- BLOCKED: all downstream product implementation, product integration/merge, native InDesign and Antigravity.
- Canonical incident: investigation complete administratively; prior origin unknown, no restoration, explicit repository targeting retained.

Next sequential Co-Owner exchange: `FW-ORCH-EXCHANGE-0015`. Submit material, independently reviewable groups as soon as ready rather than waiting for unrelated lanes.
