# Domain 03: Evidence Traceability Matrix (`EVIDENCE.md`)
> **Publication-candidate locator note:** This package contains documentation only; it does not include the pinned FolioWeave source tree or Audit Lab evidence files. Every `source/...` locator below is relative to the root of `Centaurioun/FolioWeave` at commit `843dcdb4798126bd9f04c006ac994943386138be`. That repository is private, so corresponding GitHub links require authenticated access and are not public citations. `evidence/...` and `<AUDIT_LAB>/...` locators refer to local-only campaign evidence that is not packaged here; evidence behind those locators cannot be independently reproduced from this Draft PR alone.


All file paths are relative to `<AUDIT_LAB>/` at pinned commit `843dcdb4798126bd9f04c006ac994943386138be`.

| Finding ID | Source ID | Exact File Path | Lines / Symbol | Evidence Status |
| --- | --- | --- | --- | --- |
| `FW-03-001` | `SRC-03-01` | `source/packages/issue-planner/src/budget-optimizer.ts` | Lines 55-120 (`computePlacementSchedule`, `assertOfflinePageFitHonesty`) | `OBSERVED_CURRENT` |
| `FW-03-001` | `SRC-03-02` | `source/docs/roadmap/FolioWeave_Roadmap_2026-11-07.json` | Groups `E` (`PARTIAL`) and `J` (`BLOCKED-NOT-TESTED`) | `OBSERVED_CURRENT` |
| `FW-03-002` | `SRC-03-03` | `source/packages/design-dna/src/eras/change-point.ts` | Lines 48-61 (`partitionDesignEras`, `trimShift`, `gridShift`, `typoShift`) | `OBSERVED_CURRENT` |
| `FW-03-003` | `SRC-03-08` | `source/docs/roadmap/FolioWeave_Roadmap_2026-11-07.json` | Group `B` (`PARTIAL`, no golden calibration) | `OBSERVED_CURRENT` |
| `FW-03-004` | `SRC-03-04` | `source/packages/docx-core/src/reference-preparation.ts` | Lines 60-66 (`prepareDocxFieldReference`) | `OBSERVED_CURRENT` |
| `FW-03-005` | `SRC-03-05` | `source/packages/docx-core/src/compiler/docx-fidelity-compiler.ts` | Lines 70-100 (`compileDocxFidelity`, `loadAndValidateZipArchive`, `buildDocxContentLedger`) | `OBSERVED_CURRENT` |
| `FW-03-005` | `SRC-03-06` | `source/docs/integration/docx-fidelity-2026-11-07.md` | Cycle 2 (`standalone analysis/preparation API`) & Acceptance limits | `OBSERVED_CURRENT` |
| `FW-03-006` | `SRC-03-07` | `source/packages/renderer-contracts/src/proof-attestation.ts` | Lines 102-113 (`NativeProofAttestationSchema`, `ProofTrustContext`) | `OBSERVED_CURRENT` |

> **Evidence Classification Note**: Matrix statuses (`OBSERVED_CURRENT`) refer to the *direct observation of the cited source line/status*. Finding-level `status` in `FINDINGS.json` reflects the synthesized claim (`INFERRED` for `FW-03-001` and `FW-03-003`).

## Reconciliation Against Open PRs

Source: `evidence/open-pull-requests/OPEN-PRS.json` (7 open PRs reported on `2026-12-23`):
- PRs `#43` and `#45` touch DOCX Fidelity Compiler and omitted placement formatting — directly relevant to `FW-03-005` (per `OPEN-PRS.json` and `docx-fidelity-2026-11-07.md`, `#45` is stacked on `#43` and supersedes it; resolve/merge `#45` as the canonical head rather than `#43` independently).
- PR `#62` touches reviewed editorial section transitions — adjacent to `FW-03-001`.
- PR `#34` touches evidence-backed article classification — adjacent to `FW-03-001`.
- PR `#33` (draft) touches Nutria MCP gateway — distinct from offline `FW-03-006`.
