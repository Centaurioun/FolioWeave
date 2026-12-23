# FW-3.4.1 — Design DNA Calibration, Drift Sensitivity & Holdout Preflight

**Milestone:** Milestone D Wave 3 (`FW-3.4.1`, `FW-3.4.2`, `FW-3.5.1`, `FW-3.6.1`)  
**Work Item References:** `FW-03-002` (Drift-Threshold Sensitivity), `FW-03-003` (Structural-vs-Native Geometry Tolerance Manifest)  
**Upstream Contract Edges:** `C:FW-0.4.2>FW-3.1.1`, `C:FW-0.4.2>FW-3.3.1`  
**Implementing Surfaces:**
- `packages/design-dna/src/calibration/drift-sensitivity.ts`
- `packages/design-dna/src/calibration/tolerance-manifest.ts`
- `packages/design-dna/src/calibration/holdout-eval.ts`
- `packages/design-dna/src/calibration/explanations.ts`
- `packages/design-dna/src/calibration/index.ts`
- `tests/fw-design-dna-calibration.test.ts`

---

## 1. Honesty Boundaries & Non-Fabrication Policy

Per `AGENTS.md` §1.4, §1.5, and §1.7:

1. **No Fabricated Native Calibration:** Until Owner-authorized Adobe InDesign measurements exist in a gitignored local evaluation ledger, every geometry tolerance manifest built offline MUST record:
   - `calibrationSource: "synthetic-baseline"`
   - `calibratedNativeMeasurement: false`
2. **Fail-Closed Rejection of Forged Claims:** Any manifest claiming `calibratedNativeMeasurement: true` with `calibrationSource: "synthetic-baseline"` — or claiming `owner-authorized-native-indesign` without complete `nativeMeasurementEvidence` (authorization receipt SHA-256, measured issue count, measured timestamp, and source document hashes) — MUST fail closed (`UNCALIBRATED_NATIVE_MEASUREMENT_FORGED` / `INVALID_GEOMETRY_TOLERANCE_MANIFEST`).
3. **Synthetic vs. Real Evaluation Separation:** All offline holdout evaluations produced in Wave 3 are explicitly tagged `evaluationOrigin: "synthetic-only"`, `realCorpusQualified: false`, and `calibratedNativeMeasurement: false`. Synthetic holdout accuracy verifies ranking determinism, hard-constraint behavior, and zero cross-era leakage — it does **not** certify real-magazine typographic fidelity.

---

## 2. Synthetic-vs-Real Holdout Separation

| Dimension | Track A — Synthetic Holdout (`FW-3.4.2`) | Track B — Real Held-Out Corpus (Owner-Gated) |
| :--- | :--- | :--- |
| **Source Corpus** | Tracked redistributable synthetic fixtures (`packages/fixtures/`) | Gitignored local private archives (`tests/fixtures/local-private/`, `.local/test-corpus/`) |
| **Evaluation Origin Tag** | `"synthetic-only"` | `"real-held-out"` (not executed in Wave 3) |
| **Calibration Status** | `"uncalibrated-synthetic"` | `"uncalibrated-real-held-out"` until native measurements pass |
| **`calibratedNativeMeasurement`** | Always `false` | `false` unless backed by verified InDesign host measurements |
| **Leakage Guard** | `designEraId` exact-match isolation + `corpusOrigin === "synthetic"` check | Same era barrier + holdout split excluded from rule extraction |
| **Metrics Computed** | `top1Accuracy`, `topKAccuracy`, `meanReciprocalRank`, `eraLeakageCount` (target `0`), `noMatchCount` | Deferred to Owner-authorized Track B evaluation |

### Holdout Split Discipline
- Development/extraction splits (`synthetic-dev` / `private-dev`) and holdout evaluation splits (`synthetic-holdout` / `private-holdout`) must be disjoint by `sampleId` and `sourceSha256`.
- `evaluateSyntheticHoldout()` rejects duplicate sample IDs and verifies that **every** returned candidate and disqualified diagnostic candidate belongs strictly to `sample.targetDesignEraId`. Any cross-era candidate increments `eraLeakageCount` and causes the report invariant `eraLeakagePassed` to become `false`.

---

## 3. Era Leakage Barriers

All calibration, holdout evaluation, explanation, and editorial override paths preserve the strict anti-contamination barrier in `packages/design-dna/src/eras/barrier.ts`:

1. `filterByDesignEraStrict(targetEraId, candidates)` enforces exact string equality (`item.designEraId === targetEraId`) with zero prefix, substring, or fallback-era matching.
2. Empty or whitespace-padded `targetEraId` values fail closed.
3. No-match retrieval results in an isolated era must never leak `closestDisqualifiedCandidates` from another era.
4. `recordEditorialOverride()` verifies that `overrideArchetypeId` belongs to the same `designEraId` as the original recommendation (`CROSS_ERA_CONTAMINATION_PREVENTED`).

---

## 4. Drift-Threshold Sensitivity Methodology (`FW-03-002`)

`calculateStyleDrift(eraA, eraB)` computes bounded `[0, 1]` component scores (`geometricDrift`, `typographicDrift`, `layoutDrift`) and `compositeDriftScore = 0.35 * geometric + 0.40 * typographic + 0.25 * layout`.

To make era boundary governance auditable and testable under threshold perturbations, `drift-sensitivity.ts` classifies each `StyleDriftReport` into four ordered sensitivity bands:

| Band | Default Threshold Condition | Operational Meaning |
| :--- | :--- | :--- |
| `stable` | `compositeDriftScore < 0.08` and no hard structural shift | Safe within-era continuity; no alert |
| `watch` | `0.08 <= compositeDriftScore < 0.20` (or `marginsChanged` / `columnCountChanged` below break threshold) | Minor stylistic evolution; flag for editorial review |
| `drift-alert` | `0.20 <= compositeDriftScore < 0.35` | Material drift approaching era boundary; human confirmation required |
| `era-boundary-break` | `compositeDriftScore >= 0.35`, or `bodyFontChanged`, or `pageSizeChanged` (when hard triggers enabled) | Breaking redesign; new `designEraId` required before mixing archetypes |

### Threshold Validation & Sensitivity Sweeps
- `DriftSensitivityThresholdsSchema` enforces strict ascending monotonicity: `0 <= stableMax < watchMax < driftAlertMax <= 1.0`.
- `runDriftSensitivitySweep(driftReports, profiles)` evaluates the same drift report sequence across conservative, baseline, and permissive threshold profiles and emits a deterministic `sweepSha256` so threshold-boundary flips are explicit and reproducible.

---

## 5. Structural-vs-Native Geometry Tolerance Manifest (`FW-03-003`)

`GeometryToleranceManifestSchema` records explicit tolerances separating:
- `structural-idml-preview` (`approximate-structural-idml` coordinates parsed from `.idml` XML), vs.
- `native-indesign-reference` (verified Adobe InDesign document/PDF measurements, when available).

Default `synthetic-baseline` tolerances (uncalibrated starting envelope):

| Metric | Unit | Max Abs Delta | Calibration Status |
| :--- | :--- | ---: | :--- |
| `trimWidthMm` | `mm` | `0.5` | `synthetic-baseline` (`uncalibrated`) |
| `trimHeightMm` | `mm` | `0.5` | `synthetic-baseline` (`uncalibrated`) |
| `marginMm` | `mm` | `1.0` | `synthetic-baseline` (`uncalibrated`) |
| `frameBoundsPt` | `pt` | `2.0` | `synthetic-baseline` (`uncalibrated`) |
| `gutterWidthPt` | `pt` | `1.0` | `synthetic-baseline` (`uncalibrated`) |
| `baselineGridPt` | `pt` | `0.5` | `synthetic-baseline` (`uncalibrated`) |
| `bodyFontSizePt` | `pt` | `0.25` | `synthetic-baseline` (`uncalibrated`) |
| `bodyLeadingPt` | `pt` | `0.5` | `synthetic-baseline` (`uncalibrated`) |

Every manifest carries a canonical SHA-256 `manifestSha256` (matching `C-FW-0.4.2` `"recursive-sorted-keys-compact-json-utf8"`). Any post-hoc mutation of tolerances or calibration flags invalidates `manifestSha256`.

---

## 6. Explainable Recommendations & Editorial Override Traces (`FW-3.5.1`)

- **Recommendation Explanations (`buildRecommendationExplanation`):** Produces a deterministic, immutable explanation record linked to `requestId`, `targetDesignEraId`, `archetypeId`, `rank`, `overallScore`, `confidence`, full factor breakdown (`roleFit`, `wordCountFit`, `imageFit`, `structuralFit`, `pageBudgetFit`), provenance source anchor, calibration flags (`calibratedNativeMeasurement: false`), suggested adjustments, and `explanationSha256`.
- **Editorial Override Traces (`recordEditorialOverride`):** Captures human editorial overrides **without mutating historical vectors, archetypes, or original ranked recommendations**. Each trace records:
  - Frozen `originalRecommendation` snapshot (top candidate ID, rank, score, confidence, and original ranked candidate IDs).
  - `selectedArchetypeId` & `selectedDesignEraId` (must match `targetDesignEraId`).
  - `actorId`, `reason` (non-empty), `recordedAt` (explicit or deterministic default timestamp).
  - Optional `previousAuditSha256` for hash-chained append-only auditability via `EditorialOverrideTraceLedger`.
  - Tamper-evident `auditSha256`.

---

## 7. Verification Scope (`FW-3.6.1`)

`tests/fw-design-dna-calibration.test.ts` verifies:
1. Zero cross-era leakage (`eraLeakageCount === 0`) during holdout evaluation and editorial overrides.
2. Deterministic SHA-256 reproducibility across repeated runs.
3. All four drift sensitivity band transitions and sweep boundary behavior.
4. Fail-closed rejection of forged `calibratedNativeMeasurement: true` on `synthetic-baseline` manifests and SHA-256 tamper detection.
5. Exact synthetic holdout metrics (`top1Accuracy`, `topKAccuracy`, `meanReciprocalRank`, `evaluationOrigin: "synthetic-only"`).
6. Immutable editorial override trace integrity and chained ledger verification.
7. End-to-end integration from synthetic IDML inspection through grammar extraction, constraint bundling, archetype retrieval, explanation generation, and editorial override recording.
