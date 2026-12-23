# FW-0.4.2 Contract Qualification — Remaining Shared Producer-Consumer Contracts Matrix

## Authority, Baseline & Scope

- **Run:** `FW-H0-RUN-20261223-01`
- **Task:** `FW-0.4.2` — Freeze producer-consumer contracts (*exit: "versioned contract matrix and compatibility fixtures"*)
- **Product Baseline:** `9888ea27c6b87924d98a30f2cc9e477c3ed92a1d` (tree `0f3e3c01ca41a998467c8d9aba058f918b30ad0d`)
- **Governance Catalog Pin:** `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f` (`TASK-CATALOG.json` blob `4b3198db82134bd52ecb6a82852c67a923fc024d`)
- **Prior Preserved Qualification References:** PR #76 (`origin/pr-76` `cdfb5d7c`), PR #83 (`origin/pr-83` `815098b5`)
- **Non-Implementation Boundary:** Zero edits to `packages/*/src/*` or `src/*`. No native Adobe InDesign host execution was performed.

## Disjoint Ownership Boundary (16 Direct Catalog Edges)

The catalog defines 16 direct `C:FW-0.4.2>*` contract edges:
- **14 edges owned and qualified here:**
  - `C:FW-0.4.2>FW-0.8.1` (local security, pairing, AI consent, and backup/lease contracts)
  - `C:FW-0.4.2>FW-1.1.1` (pre-existing preflight boundary reference)
  - `C:FW-0.4.2>FW-1.2.1` & `C:FW-0.4.2>FW-1.2.2` (bounded runner adapter and host-channel/sandbox contracts)
  - `C:FW-0.4.2>FW-1.3.2` (approval-consumption implementation contract boundary)
  - `C:FW-0.4.2>FW-2.1.1` (manuscript preservation contract — unblocks Milestone C)
  - `C:FW-0.4.2>FW-3.1.1`, `C:FW-0.4.2>FW-3.1.2`, `C:FW-0.4.2>FW-3.3.1` (Design DNA corpus, era lineage, and style constraints — unblocks Milestone D)
  - `C:FW-0.4.2>FW-4.1.1`, `C:FW-0.4.2>FW-4.1.2` (canonical layout model, story flow, constraints, and composition — unblocks Milestone E)
  - `C:FW-0.4.2>FW-5.1.1` (QC rule taxonomy & proof attestation — unblocks Milestone F)
  - `C:FW-0.4.2>FW-5.3.1` (preserves PR #83 `v1.0.0-draft.2` + Alternative B `v1.0.0-draft.1` compatibility subset; AC08 report-orphan enumeration verified active on `main` `9888ea27`)
  - `C:FW-0.4.2>FW-6.1.1` (production corpus, handoff bundle, and evaluation protocol — unblocks Milestone G)
- **2 edges delegated to dedicated sibling workers (untouched paths `FW-1.1.2/*` and `FW-1.3.1/*`):**
  - `C:FW-0.4.2>FW-1.1.2` -> owned by `FW-1.1.2/*` (referenced in `origin/pr-81` / `fw/tw/FW-1.1.2-contract-group-01`)
  - `C:FW-0.4.2>FW-1.3.1` -> owned by `FW-1.3.1/*` (referenced in `FW-1.3.1-APPROVAL-CONSUMPTION-PREFLIGHT-01.md` / `fw/tw/FW-1.3.1-approval-consumption-01`)

## Canonicalization & `schemaFingerprint` Specification

Each of the 14 edge descriptors under `docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-0.4.2/edges/*.json` is anchored to exact codebase files, symbols, schema versions, invariants, and negative behaviors on `9888ea27c6b87924d98a30f2cc9e477c3ed92a1d`.

- **Algorithm:** `recursive-sorted-keys-compact-json-utf8` (matching `canonicalizeIssueCompositionProposal` and `sha256CanonicalJson` in `packages/contracts` and `packages/native-bridge`)
- **Digest:** Lowercase 64-char hex SHA-256 over the UTF-8 canonical JSON of the descriptor excluding `schemaFingerprint`, `producerReceipt`, and `consumerReceipt`
- **Paired Receipts:** Every edge descriptor embeds both `producerReceipt` (`FW-0.4.2`, `schemaFingerprint`) and `consumerReceipt` (`FW-*`, `consumedSchemaFingerprint === schemaFingerprint`, `compatibilityTestIds`)
- **Preservation of PR #83 (`C:FW-0.4.2>FW-5.3.1`):** `edges/C-FW-0.4.2-FW-5.3.1.json` retains `contractVersion: "1.0.0-draft.2"` and records the exact PR #83 byte SHA-256 digests (`646d49943c18b1a2524ce167ce6caf335d87b94a2105496ab9cb3b3ed90e00ce` for `C-FW-0.4.2-FW-5.3.1-v1.0.0-draft.2.json` and `8780d3648ba0fe9ef7bb50e6f85133f49e474b9cd6ffaf109459506920f7b576` for `ALTERNATIVE-B-ARTIFACT-INTEGRITY-POLICY-v1.0.0-draft.1.json`), while updating the runtime characterization to reflect that PR #87 (`9888ea27`) enabled `objects/report/*.blob` orphan enumeration in `LocalArtifactStore.audit()`.

## Contract Qualification Findings by Milestone Domain

1. **Security, Pairing, Runner & Approval Lifecycle (`FW-0.8.1`, `FW-1.1.1`, `FW-1.2.1`, `FW-1.2.2`, `FW-1.3.2`):**
   - `LocalPairing`, `AIConsentGrants`, `acquireLocalDataLease`, `LocalApprovalStore`, `HostChannelTicketSchema`, `HostDiscoveryTicketSchema`, `NativeInspectionLimitsSchema`, `runSyntheticReadinessWorker`, `verifyAndHashRegularFile`, `IdmlInddLineageRecordSchema`, and `validateStoryTarget` all enforce fail-closed bounds, single-use replay guards, symlink/path checks, and `hostContacted: false` / `nativeMutationEnabled: false` honesty.
   - Open gaps remain explicitly registered: `LocalPairing`/`AIConsentGrants`/`LocalApprovalStore` are single-process boundaries, and `server.ts` has no atomic transaction joining `LocalApprovalStore.consume()` with `NativeJobStore.create()`.
2. **Academic Manuscript Preservation (`FW-2.1.1` — Milestone C):**
   - `StructuredArticleSchema`, `parseDocxBuffer`, `buildArticleEditorialLedger`, `compileDocxFidelity`, `DocxFidelityIRSchema`, `DocxLossAccountingReportSchema`, and `DocxNativePlacementPlanSchema` preserve exact source block ordering, whitespace fidelity, tracked deletions separation, and SHA-256 bindings (`nativePlacement: 'blocked-goal-a'`).
3. **Design DNA Corpus & Constraints (`FW-3.1.1`, `FW-3.1.2`, `FW-3.3.1` — Milestone D):**
   - `LayoutProvenanceSchema`, `DesignEraSchema`, `StyleDriftReportSchema`, `ProvenanceRichLayoutArchetypeSchema`, `ArchetypeLibraryStore`, `assertNoCrossEraContamination`, `toOfflinePlanningArchetype`, and `isVerifiedRealProvenance` enforce era isolation, uncalibrated native-measurement rejection, and fail-closed offline provenance checks (`isVerifiedRealProvenance` always returns `false` offline).
4. **Canonical Layout Model & Composition (`FW-4.1.1`, `FW-4.1.2` — Milestone E):**
   - `IdmlInspectionReportSchema`, `StoryFlowAnalysisSchema`, `NativeInspectionEnvelopeSchema` (`safeParseNativeInspectionEnvelope`), `VersionedIssuePlanSchema`, `applyIssuePlanUpdate`, `IssueCompositionRequestSchema`, `IssueCompositionRecordV2Schema`, and `canonicalizeIssueCompositionProposal`/`digestIssueCompositionProposal` enforce `approximate-structural-idml` / `nativeLayoutVerified: false` honesty, section parity/budget invariants, optimistic concurrency (`expectedVersion`), and acyclic bounded parsing.
5. **QC Taxonomy & Artifact Audit (`FW-5.1.1`, `FW-5.3.1` — Milestone F):**
   - `NativeAuditReportSchema` (`evaluateNativeAuditReport`) and `NativeProofAttestationSchema` (`evaluateProofAttestation`) require all 10 `NATIVE_AUDIT_REQUIRED_CHECKS` and trusted verification callbacks, downgrading untrusted `native-app-verified` claims to `native-produced-unreviewed`. `LocalArtifactStore.audit()` on `main` (`9888ea27`) verifies missing/corrupt/orphan across `source`, `derivative`, and `report` blobs non-destructively.
6. **Production Corpus & Protocol (`FW-6.1.1` — Milestone G):**
   - `buildIssueProductionOutput`, `DryRunStructuralRendererAdapter`, `AdobeInDesignUxpRendererAdapter`, and `PilotProbeRequestSchema` preserve original `.idml`/`.docx` bytes, verify SHA-256 digests, enforce 5-minute pilot probe TTLs, and report honest `structural` / `not-configured` states.

## Verification & Disposition

`./node_modules/.bin/tsx --test tests/fw-shared-contracts-compat.test.ts` (10/10 passing), `bun run lint` (`tsc --noEmit` exit 0), and `git diff --check` verify all 14 edge descriptors, canonical `schemaFingerprint`s, paired producer/consumer receipts, and positive/negative compatibility invariants on `9888ea27c6b87924d98a30f2cc9e477c3ed92a1d`. Downstream Milestones C, D, E, F, and G have frozen, executable contract descriptors for their `C:FW-0.4.2>*` inputs, subject to the explicitly tracked items in `CONTRACT-GAP-REGISTER.md`.
