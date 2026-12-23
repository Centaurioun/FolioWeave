# Compatibility Evidence — FW-0.4.2 Remaining Shared Producer-Consumer Contracts Matrix

**Baseline Commit:** `9888ea27c6b87924d98a30f2cc9e477c3ed92a1d` (tree `0f3e3c01ca41a998467c8d9aba058f918b30ad0d`)
**Catalog Pin:** `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f` (`TASK-CATALOG.json` blob `4b3198db82134bd52ecb6a82852c67a923fc024d`)
**Prior Preserved References:** PR #76 (`origin/pr-76` `cdfb5d7c`), PR #83 (`origin/pr-83` `815098b5`)
**Executable Test Suite:** `tests/fw-shared-contracts-compat.test.ts`

## Execution Environment & Commands

- Runner: `./node_modules/.bin/tsx --test tests/fw-shared-contracts-compat.test.ts`
- Typecheck: `bun run lint` (`tsc --noEmit`)
- Hygiene: `git diff --check`
- Production code modifications: **none** (`packages/*/src/*` and `src/*` untouched)

## 16-Edge Catalog Coverage Summary

| Contract ID | Ownership | Version | Status | `schemaFingerprint` (SHA-256) |
|---|---|---|---|---|
| `C:FW-0.4.2>FW-0.8.1` | `FW-0.4.2` | `1.0.0` | `QUALIFIED_CONTRACT_FROZEN` | `8fe5922ac92f9231e5678bb8c6b29bcfd451bc311758a42e553b368159eadad5` |
| `C:FW-0.4.2>FW-1.1.1` | `FW-0.4.2` | `1.0.0` | `PREFLIGHT_BOUNDARY_REFERENCED` | `2cce2b65d10a9d3821f6ce1f837db1b94845c61baeab5f20f932bfe83e8534fd` |
| `C:FW-0.4.2>FW-1.1.2` | `sibling-worker:FW-1.1.2` | `DELEGATED_TO_SIBLING_WORKER` | `DELEGATED_TO_SIBLING_WORKER` | Cross-referenced (`FW-1.1.2/*`) |
| `C:FW-0.4.2>FW-1.2.1` | `FW-0.4.2` | `1.0.0` | `QUALIFIED_CONTRACT_FROZEN` | `0e63eb8a35300b84181c81fd932bf30c87ea45c643ed2bd3d66e04bd055abe48` |
| `C:FW-0.4.2>FW-1.2.2` | `FW-0.4.2` | `1.0.0` | `QUALIFIED_CONTRACT_FROZEN` | `00abcca3a705b1660e2bd2f53641c07d40876b9059bb846218430d77f076ab15` |
| `C:FW-0.4.2>FW-1.3.1` | `sibling-worker:FW-1.3.1` | `DELEGATED_TO_SIBLING_WORKER` | `DELEGATED_TO_SIBLING_WORKER` | Cross-referenced (`FW-1.3.1/*`) |
| `C:FW-0.4.2>FW-1.3.2` | `FW-0.4.2` | `1.0.0` | `QUALIFIED_CONTRACT_FROZEN` | `c6dd56da1e083cc040c6c5c90ad38b045b40898e485132c6d714b41c9cfcdcd1` |
| `C:FW-0.4.2>FW-2.1.1` | `FW-0.4.2` | `1.0.0` | `QUALIFIED_CONTRACT_FROZEN` | `a78260c6bb604bb7edfc86c962c2adba1a35c7b8efd4b7536d1e5d6696327160` |
| `C:FW-0.4.2>FW-3.1.1` | `FW-0.4.2` | `1.0.0` | `QUALIFIED_CONTRACT_FROZEN` | `0d30a9abacbc32dd98a88bc746b70efc9f70cf375c568f7438c1e559aa4e7383` |
| `C:FW-0.4.2>FW-3.1.2` | `FW-0.4.2` | `1.0.0` | `QUALIFIED_CONTRACT_FROZEN` | `3b17190de2d1d8837d4a368cfd0c9afc0f72f1c8102726994b2e9b81a3d3b7b3` |
| `C:FW-0.4.2>FW-3.3.1` | `FW-0.4.2` | `1.0.0` | `QUALIFIED_CONTRACT_FROZEN` | `122637011860aabf066661a2df6687f5d5fe9d0e98f1d390ef0697977986c092` |
| `C:FW-0.4.2>FW-4.1.1` | `FW-0.4.2` | `1.0.0` | `QUALIFIED_CONTRACT_FROZEN` | `3b34d485695556e6d8fc3f860eb3e6d9482f0df1a11b59be43e6ac4101c3643c` |
| `C:FW-0.4.2>FW-4.1.2` | `FW-0.4.2` | `1.0.0` | `QUALIFIED_CONTRACT_FROZEN` | `faaac515e3b4eb0b3ec205b777ce197fec52779ab936311a6f2585eeb98e835c` |
| `C:FW-0.4.2>FW-5.1.1` | `FW-0.4.2` | `1.0.0` | `QUALIFIED_CONTRACT_FROZEN` | `79a0412650cdc48647a40bb5d59a6efc1a924381b6007d88abc946905701fb77` |
| `C:FW-0.4.2>FW-5.3.1` | `FW-0.4.2` | `1.0.0-draft.2` | `QUALIFIED_CONTRACT_PRESERVED_PR83_WITH_MAIN_AC08` | `f41eba9ba43ee6fe873d88e96c91bc7c520a1490e6e9b4f825c02c70406e7028` |
| `C:FW-0.4.2>FW-6.1.1` | `FW-0.4.2` | `1.0.0` | `QUALIFIED_CONTRACT_FROZEN` | `5cd7f0eb1adde5654d9272cc7241c69c70f15513deb75df44912cbb9137febc7` |

## Executable Compatibility & Negative-Fixture Cases (`tests/fw-shared-contracts-compat.test.ts`)

| Test Case | Edges Covered | Positive Assertions | Negative / Boundary Assertions | Classification |
|---|---|---|---|---|
| 1. Canonical Matrix & Descriptor Fingerprints | All 16 edges (14 owned + 2 delegated) | All 14 `edges/*.json` recompute identical `schemaFingerprint`; `producerReceipt` & `consumerReceipt` agree; PR #83 pinned SHA-256 digests preserved | Key-order permutation preserves fingerprint; tampering `contractVersion` changes fingerprint | `EXECUTED_PASS` |
| 2. Local Security, Pairing, AI Consent & Lease | `C:FW-0.4.2>FW-0.8.1` | Valid >=32-char pairing secret issues session; single-use AI consent consumes once; `acquireLocalDataLease` acquires & releases private lock; valid `NativeArtifactMetadataSchema` v1 parses | Short secret disabled; wrong-secret lockout throttling; expired session rejected; mismatched AI consent burns grant; concurrent lease rejected; `NativeArtifactMetadataSchema` rejects extra keys, bad `schemaVersion`, bad `sha256`, empty `artifactId` | `EXECUTED_PASS` |
| 3. Story Target, Approval Store & Lineage | `C:FW-0.4.2>FW-1.1.1`, `C:FW-0.4.2>FW-1.3.2` | `validateStoryTarget` accepts active confirmed op; `LocalApprovalStore` creates/consumes once; `evaluateIdmlInddLineage` accepts consistent lineage with `nativeProofAllowed: false` | Orphan `uc29` / master-only / inferred binding rejected; approval replay, `revoke()` -> `verify()`/`consume()`, actor mismatch, scope drift, broad permissions (`0o644`), and `schemaVersion: 2` rejected; stale plan rejected in lineage | `EXECUTED_PASS` |
| 4. Host Channel, Limits, Path Safety & Worker | `C:FW-0.4.2>FW-1.2.1`, `C:FW-0.4.2>FW-1.2.2` | Valid `HostChannelTicket`/`Report` passes `validateHostChannelReport`; `verifyAndHashRegularFile` hashes regular file; `runSyntheticReadinessWorker` emits `mock`/`hostContacted: false` receipt | Tampered `targetScopeDigest`, >60s ticket, expired capture, oversized `NativeInspectionLimits`, symlinked file, and `../escape.idml` path traversal fail closed; worker `timeoutMs` triggers `unknown-outcome` and preserves `lockPath` on disk | `EXECUTED_PASS` |
| 5. Manuscript Preservation Contract | `C:FW-0.4.2>FW-2.1.1` | `parseDocxBuffer` round-trips `StructuredArticleSchema`; `buildArticleEditorialLedger` preserves block order; `compileDocxFidelity` emits valid IR/LossReport/PlacementPlan | Non-contiguous `orderIndex` throws in `buildArticleEditorialLedger`; `schemaVersion: "2.0.0"` and missing `lossAccounting` fail `StructuredArticleSchema` | `EXECUTED_PASS` |
| 6. Design DNA Corpus, Era & Constraints | `C:FW-0.4.2>FW-3.1.1`, `FW-3.1.2`, `FW-3.3.1` | `DesignEraSchema`, `StyleDriftReportSchema`, `ArchetypeLibraryStore`, `IssueCompositionRoleStyleMappingSchema` round-trip; `assertNoCrossEraContamination` passes same era; `toOfflinePlanningArchetype` projects approved archetype | `isVerifiedRealProvenance` fails closed (`false`) offline; cross-era candidate throws `CROSS_ERA_CONTAMINATION_PREVENTED`; mismatched `status: "rejected"` returns `null`; unsupported `schemaVersion: "2.0.0"`, invalid rule predicate unit, and empty `IssueCompositionRoleStyleMappingSchema` rejected | `EXECUTED_PASS` |
| 7. Canonical Layout Model & Composition | `C:FW-0.4.2>FW-4.1.1`, `FW-4.1.2` | `inspectIdmlBuffer`, `analyzeStoryFlows`, `VersionedIssuePlanSchema`, `applyIssuePlanUpdate`, `canonicalizeIssueCompositionProposal`/`digestIssueCompositionProposal`, `IssueCompositionRecordV2Schema` round-trip | Invalid `previewMode`, cyclic JSON in `safeParseNativeInspectionEnvelope`, parity conflict (`recto` on even page), `nativeLayoutVerified: true`, stale `expectedVersion` (`VERSION_CONFLICT`), non-finite number in canonicalizer, and incomplete V2 record rejected | `EXECUTED_PASS` |
| 8. QC Rule Taxonomy & Proof Attestation | `C:FW-0.4.2>FW-5.1.1` | 10-check `NativeAuditReportSchema` passes with trusted verifier; `evaluateProofAttestation` verifies only when all 4 trust verifiers pass | Without trust verifier, audit is `blocked` and `native-app-verified` is downgraded to `native-produced-unreviewed`; missing check, contradictory clean measurement, `schemaVersion: "2.0.0"`, and empty QC replacement list rejected | `EXECUTED_PASS` |
| 9. Artifact Manifest, Integrity & Orphan Policy | `C:FW-0.4.2>FW-5.3.1` | Preserves PR #83 AC01–AC08 & AC11–AC15: clean source/report audit; source and report orphans sorted lexicographically in `orphanFileIds` and preserved non-destructively on `main` (`9888ea27`) | Tampered report -> `corruptArtifactIds` (bytes preserved); missing report -> `missingArtifactIds`; `schemaVersion: 2` manifest rejected on `load()` | `EXECUTED_PASS` |
| 10. Production Corpus, Bundle & Pilot Protocol | `C:FW-0.4.2>FW-6.1.1` | `buildIssueProductionOutput` emits `structural` bundle with `nativeLayoutVerified: false`; `DryRunStructuralRendererAdapter` returns `structurally-validated`; `AdobeInDesignUxpRendererAdapter` returns `not-configured` | DOCX SHA-256 mismatch throws; `PilotProbeRequestSchema` >5-minute lifetime rejected | `EXECUTED_PASS` |

## Preserved Baseline Test References

The existing repository unit suites remain independent baseline evidence alongside `tests/fw-shared-contracts-compat.test.ts`:
- `tests/local-pairing.test.ts`, `tests/local-backup.test.ts`, `tests/local-application-backup.test.ts`, `tests/local-data-protection-policy.test.ts`, `tests/local-data-lease-server.test.ts`, `tests/ai-privacy.test.ts`
- `tests/approval-gates.test.ts`, `tests/server-approval.test.ts`, `tests/native-targeting.test.ts`, `tests/native-job-contracts.test.ts`, `tests/native-job-store.test.ts`, `tests/idml-indd-lineage-contract.test.ts`, `tests/idml-indd-lineage-approval.test.ts`, `tests/idml-indd-lineage-journal.test.ts`
- `tests/native-host-channel-protocol.test.ts`, `tests/native-host-discovery-protocol.test.ts`, `tests/synthetic-readiness-worker.test.ts`, `tests/native-appleevent-runner.test.ts`, `tests/native-durable-host-lock.test.ts`, `tests/native-recovery-engine.test.ts`
- `tests/docx-fidelity.test.ts`, `tests/docx-fidelity-compiler.test.ts`, `tests/docx-note-preparation.test.ts`, `tests/docx-table-preparation.test.ts`, `tests/docx-references.test.ts`, `tests/docx-media-fidelity.test.ts`, `tests/docx-run-preparation.test.ts`
- `tests/design-dna.test.ts`, `packages/design-dna/src/correctness-regression.test.ts`, `tests/issue-planner-recommendations.test.ts`, `tests/local-corpus.test.ts`
- `tests/idml-geometry.test.ts`, `tests/idml-structural-preview.test.ts`, `tests/story-flow.test.ts`, `tests/native-inspection-contract.test.ts`, `tests/issue-section-constraints-contract.test.ts`, `tests/issue-section-constraints-update.test.ts`, `tests/issue-planner-whole-issue.test.ts`, `tests/issue-composition-contracts.test.ts`
- `tests/native-audit-contract.test.ts`, `tests/native-proof-attestation.test.ts`, `tests/artifact-proof-classification.test.ts`, `tests/issue-composition-qc.test.ts`
- `tests/artifact-store.test.ts`, `tests/artifact-manifest-recovery.test.ts`, `tests/artifact-cleanup-safety.test.ts`
- `tests/production-output.test.ts`, `tests/production-output-server.test.ts`, `tests/native-pilot-protocol.test.ts`
