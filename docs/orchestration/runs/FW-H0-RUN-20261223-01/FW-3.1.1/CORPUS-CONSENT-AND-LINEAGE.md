# FW-3.1.1 / FW-3.1.2 / FW-3.2.1 / FW-3.3.1 — Design DNA Corpus Consent, Lineage, Era Isolation & Constraint Representation

**Scope:** Milestone D (`FW-3.1.1`, `FW-3.1.2`, `FW-3.2.1`, `FW-3.3.1`)  
**Upstream Contract Edges:** `C:FW-0.4.2>FW-3.1.1`, `C:FW-0.4.2>FW-3.1.2`, `C:FW-0.4.2>FW-3.3.1` (addresses GAP-09 and GAP-10 within `@folioweave/design-dna`)  
**Implementing Surfaces:**
- `packages/design-dna/src/corpus/admission.ts` (`DesignDnaCorpusEntrySchema`, `DesignDnaCorpusManifestSchema`, `admitDesignDnaCorpusSource`, `assertAdmittedDesignDnaCorpusSource`, `admitDesignDnaCorpusManifest`, `assertNoPrivateCorpusLeakageToSyntheticOutput`)
- `packages/design-dna/src/canonical.ts` & `packages/design-dna/src/determinism.ts` (`canonicalizeDesignDnaValue`, `computeDesignDnaSha256`, `extractDeterministicDesignDnaGrammar`)
- `packages/design-dna/src/eras/barrier.ts` (`assertNoCrossEraContamination`, `filterByDesignEraStrict`, `queryEraScopedRecords`)
- `packages/design-dna/src/planning-compat.ts` (`DesignDnaCalibrationStatusSchema`, `DesignDnaConstraintBundleSchema`, `buildDesignDnaConstraintBundle`, `parseDesignDnaConstraintBundle`, `validateDesignDnaConstraintBundle`, `toOfflinePlanningArchetype`, `toOfflinePlanningLibrary`)
- `tests/fw-design-dna-provenance.test.ts`

---

## 1. Corpus Consent, Rights & Provenance Model (`FW-3.1.1`, `FW-3.1.2`)

Every IDML source admitted into Design DNA feature extraction must be accompanied by an explicit, schema-validated `DesignDnaCorpusEntry` (`schemaVersion: "1.0.0"`).

### 1.1 Source Classification (`corpusKind` & `originPathKind`)

| `corpusKind` | `originPathKind` | Permitted `licenseStatus` | `redistributable` | Admitted for `local-analysis` | Admitted for `synthetic-output` / `tracked-fixture` |
|---|---|---|---|---|---|
| `synthetic-fixture` | `tracked-synthetic-fixture` | `synthetic-redistributable` | `true` | Yes | Yes (if `allowSyntheticDerivedOutput: true`) |
| `licensed-publication-archive` | `external-authorized-archive` | `cleared` | `false` or `true` | Yes | Only if `redistributable: true` and `allowSyntheticDerivedOutput: true` (never `tracked-fixture`) |
| `private-local-corpus` | `gitignored-local-private` | `private-local-only` | `false` | Yes (local gitignored only) | **Never** (fails closed: `PRIVATE_CORPUS_SYNTHETIC_LEAKAGE`) |

### 1.2 Fail-Closed Admission Gate (`admitDesignDnaCorpusSource`)

`admitDesignDnaCorpusSource(input, options)` fails closed (`admitted: false`) on any of the following defects:

1. **Malformed Entry / Version Drift** (`INVALID_CORPUS_ENTRY`, `UNSUPPORTED_SCHEMA_VERSION`):
   - Non-object input, missing required fields, or `schemaVersion !== "1.0.0"`.
2. **Missing or Mismatched Source Digest** (`MISSING_OR_INVALID_SOURCE_SHA256`, `SOURCE_SHA256_MISMATCH`):
   - `sourceSha256` missing or not matching `/^[0-9a-f]{64}$/i`.
   - When `options.actualSourceSha256` is supplied from the inspected buffer, any case-insensitive mismatch rejects admission.
3. **Missing, Restricted, or Unknown Rights** (`MISSING_OR_UNVERIFIED_RIGHTS`, `RESTRICTED_OR_UNKNOWN_LICENSE`):
   - Missing `rights` object or missing `licenseStatus`, `licenseRef`, `rightsHolder`, `consentEvidence`, `verifiedAt`, `redistributable`, or `allowSyntheticDerivedOutput`.
   - `licenseStatus` in `["unknown", "restricted"]`.
4. **Rejected Provenance** (`PROVENANCE_REJECTED`):
   - `reviewLifecycleStatus === "rejected"`.
5. **Unverified or Mismatched Era Tag** (`UNVERIFIED_ERA_TAG`, `CROSS_ERA_CONTAMINATION_PREVENTED`, `UNKNOWN_DESIGN_ERA`):
   - Missing `designEraId` or `eraVerificationStatus !== "verified"`.
   - Non-synthetic entries with `eraVerificationStatus === "verified"` lacking `eraTagEvidence`.
   - `options.targetEraId` mismatch or `designEraId` absent from `options.knownEraIds`.
6. **Private-Corpus & Non-Redistributable Leakage** (`PRIVATE_CORPUS_SYNTHETIC_LEAKAGE`):
   - Contradictory metadata where a `private-local-corpus` / `gitignored-local-private` / `private-local-only` source sets `redistributable: true`, `allowSyntheticDerivedOutput: true`, or `corpusKind: "synthetic-fixture"`.
   - Any `synthetic-fixture` lacking `redistributable: true`, `licenseStatus: "synthetic-redistributable"`, or `originPathKind: "tracked-synthetic-fixture"`.
   - Any private or non-redistributable entry evaluated under `targetUsage: "synthetic-output"` or `targetUsage: "tracked-fixture"`.
   - `assertNoPrivateCorpusLeakageToSyntheticOutput` additionally blocks any synthetic artifact referencing a `sourceSha256` belonging to a private-corpus registry entry.

### 1.3 Offline Provenance Trust Boundary

Admitting a `DesignDnaCorpusEntry` verifies manifest completeness, SHA-256 identity, consent metadata, and era isolation for **offline** Design DNA processing. Consistent with `C:FW-0.4.2>FW-3.1.1`, `isVerifiedRealProvenance` in `packages/issue-planner/src/design-dna-adapter.ts` remains fail-closed (`false`) at the offline boundary: neither an approved lifecycle label nor a valid SHA-256 proves live Adobe InDesign document ground truth.

---

## 2. Deterministic Grammar Extraction & Zero Cross-Era Leakage (`FW-3.2.1`)

### 2.1 Deterministic Reproducibility

- Canonical JSON serialization (`canonicalizeDesignDnaValue` / `canonicalDesignDnaJson`) recursively sorts object keys while preserving deterministic array ordering, matching `C-FW-0.4.2` `"recursive-sorted-keys-compact-json-utf8"`.
- `deriveLayoutArchetypes`, `deriveArchetypeFromSpread`, `synthesizeDesignRules`, `ArchetypeLibraryStore`, and `calculateStyleDrift` default to `DETERMINISTIC_EXTRACTION_TIMESTAMP` (`"1970-01-01T00:00:00.000Z"`) unless an explicit caller timestamp is supplied, eliminating wall-clock nondeterminism across repeated extractions.
- `ArchetypeLibraryStore.toJSON()` sorts `archetypes` by `archetypeId` and `rules` by `ruleId`; `synthesizeDesignRules` sorts distinct source issues by `(sha256, issueId)`; `deriveArchetypeFromSpread` sorts `frameIds`.
- `extractDeterministicDesignDnaGrammar(report, options)` runs optional corpus admission, extracts features/archetypes/rules, enforces the era barrier, and produces a repeatable `extractionSha256` digest across identical synthetic IDML spreads.

### 2.2 Era Barrier (`packages/design-dna/src/eras/barrier.ts`)

- `assertNoCrossEraContamination(targetEraId, candidate)` rejects empty/whitespace `targetEraId` and throws `CROSS_ERA_CONTAMINATION_PREVENTED` if any archetype, rule, or era-scoped candidate has `designEraId !== targetEraId`.
- `filterByDesignEraStrict` and `queryEraScopedRecords` enforce strict string equality (`item.designEraId === targetEraId`) with zero prefix, substring, or default-era fallback, and are used by `ArchetypeLibraryStore` (`getArchetypesForEra`, `getArchetypesForRole`, `getRulesForEra`) and `rankArchetypesForContent`.

---

## 3. Versioned Constraint Serialization & Calibration Labeling (`FW-3.3.1`)

`DesignDnaConstraintBundleSchema` (`packages/design-dna/src/planning-compat.ts`) provides a versioned (`schemaVersion: "1.0.0"`), tamper-evident (`contentSha256`) constraint bundle aligned with `C:FW-0.4.2>FW-3.3.1` and `LiveDesignDnaAdapter`:

- **Explicit Calibration Status (`DesignDnaCalibrationStatusSchema`)**:
  - `uncalibrated-synthetic`: Mandatory for `corpusOrigin: "synthetic"`; `heldOutCalibrationEvidence` is forbidden.
  - `uncalibrated-real-held-out`: Real held-out corpus extraction without native ground-truth calibration.
  - `calibrated-real-held-out`: Allowed only for `corpusOrigin: "real-held-out"` with valid `heldOutCalibrationEvidence` (`heldOutIssueCount >= 1`, 64-hex `calibrationReceiptSha256`, `calibratedAt`).
- **Uncalibrated Native Guard (`calibratedNativeMeasurement: false`)**:
  - Both the bundle and raw archetype payloads fail closed if `calibratedNativeMeasurement: true` is claimed.
- **Planner Compatibility (`toOfflinePlanningLibrary`)**:
  - Projects validated `DesignDnaConstraintBundle` records via `toOfflinePlanningArchetype` (stripping contradictory rejected archetypes where `status === "rejected"` disagrees with `provenance.reviewLifecycleStatus`) into the `DesignDnaLibraryLike` contract consumed by `LiveDesignDnaAdapter`.
