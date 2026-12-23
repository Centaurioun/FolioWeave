# FW-6.1.1 — Production Corpus Admission & Evaluation Protocol

**Milestone:** Milestone G (`FW-6.1.1` — Production corpus and protocol)  
**Contract Edge:** `C:FW-0.4.2>FW-6.1.1` (`QUALIFIED_CONTRACT_FROZEN`, `schemaFingerprint: 5cd7f0eb1adde5654d9272cc7241c69c70f15513deb75df44912cbb9137febc7`)  
**Scope:** Corpus admission schema, Owner-held real-archive resource specification, private-vs-synthetic partition isolation, and canonical baseline evaluation harness separating synthetic readiness from real-corpus qualification.

---

## 1. Purpose and Honesty Boundaries

FolioWeave must preserve strict separation between **synthetic redistributable regression fixtures** (tracked in Git under `packages/fixtures/`) and **private Owner-held real magazine/academic archives** (kept strictly local under gitignored `tests/fixtures/local-private/` or `.local/test-corpus/`).

Per `AGENTS.md` §1.4 and §1.7:
1. Synthetic fixtures and `DryRunStructuralRendererAdapter` outputs establish **structural parser/contract readiness only** (`validationStatus: "structural"`, `proofKind: "approximate-structural-idml"`, `nativeLayoutVerified: false`).
2. Real-magazine qualification and native typography/layout proof (`native-app-verified`) CANNOT be claimed from synthetic fixtures, nor may any human evaluation timing, real publication provenance, or Adobe InDesign host verification result be fabricated.
3. No real unpublished manuscript, private `.idml`/`.indd`/`.pdf` magazine archive, or licensed commercial font binary may ever enter Git-tracked paths (`packages/fixtures/`, `tests/`, or `docs/`).

---

## 2. Corpus Admission Schema (`CorpusManifestEntry`)

Every artifact admitted to either the synthetic golden corpus or a local Owner-held private evaluation corpus MUST be described by a validated `CorpusManifestEntry` record (`schemaVersion: "1.0.0"`).

### 2.1 Field Specification

| Field | Type / Enum | Required | Constraints & Semantics |
| :--- | :--- | :--- | :--- |
| `schemaVersion` | `"1.0.0"` | Yes | Literal contract version matching `SCHEMA_VERSION`. |
| `entryId` | `string` (`^[A-Za-z0-9._:-]+$`) | Yes | Unique deterministic identifier within the manifest (e.g., `synth-mag-golden-idml`). |
| `fileName` | `string` (non-empty, basename only) | Yes | Safe filename without path traversal (`..`, `/`, `\`). |
| `artifactKind` | `"idml" \| "indd" \| "pdf" \| "docx" \| "image" \| "timing-sheet"` | Yes | Canonical artifact type. |
| `rightsStatus` | `"synthetic-redistributable" \| "owner-held-restricted" \| "cleared-research-only"` | Yes | Intellectual property & redistribution posture. |
| `publicationEra` | `string` (`^[A-Za-z0-9._:-]+$`, e.g., `"synthetic-era-2026"`, `"era-2019-2025"`, `"era-2026-current"`) | Yes | Design DNA / issue lineage era identifier (prevents cross-era contamination). |
| `sourceSha256` | `string` (`^[a-f0-9]{64}$`) | Yes | Lowercase hex SHA-256 of the exact immutable source bytes. |
| `byteLength` | `integer >= 0` | Yes | Exact byte count of the immutable source file. |
| `syntheticVsReal` | `"synthetic" \| "real"` | Yes | Explicit synthetic-vs-real provenance flag. |
| `holdoutPartition` | `"synthetic-dev" \| "synthetic-golden" \| "private-dev" \| "private-holdout" \| "owner-timing-eval"` | Yes | Evaluation partition assignment. |
| `locale` | `string` (e.g., `"tr-TR"`, `"en-US"`) | Yes | Primary editorial script/language tag. |
| `contentRoles` | `Array<EditorialContentRole \| "multi-article-issue" \| "timing-baseline">` | Yes | Non-empty list of editorial or structural roles covered by the artifact. |
| `storageScope` | `"tracked-synthetic" \| "gitignored-local-private"` | Yes | Explicit repository storage boundary. |
| `expectedStoryGuards` | `{ activeStoryIds: string[]; orphanStoryIds: string[]; masterOnlyStoryIds: string[]; hiddenStoryIds: string[] }` | Optional | Required for IDML templates; explicitly enumerates `Self="uc29"` or other non-active Story guards. |
| `notes` | `string` | Optional | Provenance/redaction/feature notes (must never contain private prose). |

### 2.2 Fail-Closed Admission & Partition Isolation Invariants

The manifest validator (`CorpusManifestEntrySchema` / `CorpusManifestSchema` in `packages/fixtures/src/corpus-fixtures.ts`) MUST reject entries violating any of the following invariants:

1. **Synthetic Partition Purity:** If `syntheticVsReal === "synthetic"`, then:
   - `rightsStatus` MUST be `"synthetic-redistributable"`.
   - `holdoutPartition` MUST be `"synthetic-dev"` or `"synthetic-golden"`.
   - `storageScope` MUST be `"tracked-synthetic"`.
2. **Real Corpus Isolation:** If `syntheticVsReal === "real"`, then:
   - `rightsStatus` MUST be `"owner-held-restricted"` or `"cleared-research-only"`.
   - `holdoutPartition` MUST be `"private-dev"`, `"private-holdout"`, or `"owner-timing-eval"`.
   - `storageScope` MUST be `"gitignored-local-private"` (e.g., `tests/fixtures/local-private/` or `.local/test-corpus/`).
3. **Immutable Digest Verification:** Before any corpus entry is used in an evaluation run, the harness MUST recompute `SHA-256(bytes)` and `bytes.byteLength` and reject on mismatch.
4. **No `.indd` or `"real"` Artifacts in Tracked Fixtures:** `packages/fixtures/` may only emit `"synthetic"` / `"synthetic-redistributable"` artifacts; `.indd` native binaries and real-issue PDFs are strictly excluded from tracked files.
5. **Holdout Non-Leakage:** Artifacts in `"private-holdout"` MUST NOT be used for Design DNA rule extraction, heuristic tuning, or archetype synthesis during development; they are reserved strictly for blind end-to-end qualification.

---

## 3. Minimum Owner-Held Resource Specification (Real-Corpus Qualification Prerequisites)

Synthetic golden fixtures qualify code paths and contracts, **not** real-world magazine typography. Before Track B (Real-Corpus Qualification) can pass, the Owner must supply the following minimum resource bundle inside gitignored local storage (`tests/fixtures/local-private/` or `.local/test-corpus/`):

### 3.1 Representative Magazine Layout Bundle (per active `publicationEra`)
- **Source Template / Archive Issues:** At least **2 historical issues** (`private-dev`) and **1 held-out issue** (`private-holdout`) in `.idml` format exported directly from Adobe InDesign, accompanied by their original `.indd` master files (copied as read-only derivatives for native UXP bridge verification).
- **Source Proof PDFs:** Corresponding press/proof `.pdf` exports (`proofKind: "source-proof-pdf"`) for visual comparison against native exports and structural spread previews.
- **Structural Complexity Coverage:** Must exercise real multi-spread threading (`PreviousTextFrame`/`NextTextFrame`), master spreads (folios/running heads), nested `<Group>` items, anchored graphics/links, real font family names (`Resources/Fonts.xml`), and at least one real-world inactive/orphan Story case (analogous to `Self="uc29"`).

### 3.2 Representative Academic & Editorial Manuscript Bundle (`.docx`)
- **Minimum Count:** At least **4 real manuscripts** (2 `private-dev`, 2 `private-holdout`) spanning essay/editorial, interview, and academic dossier/paper formats.
- **Required Linguistic & Structural Coverage:**
  - Full Turkish diacritic orthography (`ğ/Ğ, ş/Ş, ı/İ, ç/Ç, ö/Ö, ü/Ü`) and typographic punctuation (`“ ”`, `—`, `–`).
  - Inline run formatting (`<w:b/>`, `<w:i/>`, `<w:u/>`, character styles) vs. paragraph-level defaults (`<w:pPr><w:rPr>`).
  - Structured tables (`<w:tbl>`), linked footnotes/endnotes (`word/footnotes.xml`, `word/endnotes.xml`), citations/hyperlinks (`w:hyperlink`, `w:fldSimple`), tracked revisions (`w:ins`, `w:del`), and embedded media (`word/media/*`).

### 3.3 Designer Baseline vs. FolioWeave-Assisted Timing Sheet
To measure real-world workflow utility without fabricated claims, the Owner/designer must log a timing sheet (`artifactKind: "timing-sheet"`, `holdoutPartition: "owner-timing-eval"`) using the canonical columns below:

| Column | Type | Definition |
| :--- | :--- | :--- |
| `trialId` | `string` | Unique trial identifier (paired baseline vs. assisted per issue/article). |
| `issueEra` | `string` | `publicationEra` matching the corpus manifest entry. |
| `holdoutEntryId` | `string` | `entryId` from `private-holdout` (or `private-dev` during calibration). |
| `condition` | `"manual-baseline" \| "folioweave-assisted"` | Workflow arm being timed. |
| `taskScope` | `"issue-plan" \| "manuscript-intake" \| "story-binding" \| "native-placement" \| "preflight-qc"` | Discrete workflow stage. |
| `activeMinutes` | `number >= 0` | Active designer minutes (excluding breaks/renders outside operator focus). |
| `editorialProseMismatchCount` | `integer >= 0` | Count of silent text alterations, dropped footnotes, or reordered blocks (target: `0`). |
| `orphanOrWrongStoryBindCount` | `integer >= 0` | Count of bindings targeting orphan/master/hidden stories (target: `0`). |
| `oversetAndPreflightErrorCount` | `integer >= 0` | Count of unresolved overset, missing-link, or font/color preflight errors at handoff. |
| `operatorNotes` | `string` | Qualitative friction/override notes; signed/dated by the human operator. |

---

## 4. Canonical Baseline Evaluation Harness

The evaluation harness is strictly split into **Track A (Synthetic Readiness)** and **Track B (Real-Corpus & Native Qualification)** so CI and offline development can validate every deterministic invariant without pretending to have real-corpus or native InDesign verification.

### 4.1 Track A — Synthetic Readiness (Automated, Redistributable, Offline)

Implemented by `packages/fixtures/src/corpus-fixtures.ts` (`buildSyntheticGoldenIssueSuite`, `verifyCorpusManifestIntegrity`, `evaluateSyntheticCorpusReadiness`) and verified by `tests/fw-corpus-protocol.test.ts`:

1. **Deterministic Fixture Generation & SHA-256 Manifest Verification:**
   - Generates multi-spread magazine and academic `.idml` templates and Turkish multi-article `.docx` manuscripts with fixed ZIP timestamps (`2026-01-01T00:00:00.000Z`, `UNIX` platform, `DEFLATE` level 6) so byte digests are 100% reproducible across machines.
   - Asserts `verifyCorpusManifestIntegrity()` passes with zero digest mismatches and zero partition-isolation violations.
2. **ZIP/XML Security & Parser Integrity:**
   - Exercises `inspectIdmlBuffer`, `parseDocxBuffer`, and `compileDocxFidelity` on all synthetic golden artifacts.
   - Verifies exact preservation of Turkish diacritics (`ğ/ş/ı/İ/ç/ö/ü`), untrimmed whitespace (`xml:space="preserve"`), tables, linked & unlinked footnotes, endnotes, tracked revisions, and citation fields (`HYPERLINK`, `REF`, `PAGEREF`).
3. **Active vs. Orphan Story Guard (`Self="uc29"`):**
   - Verifies `inspectIdmlBuffer` classifies document-spread visible frames as `document-active` (`safe-editable`), master-spread frames as `master-spread-only` (`unsupported-read-only`), hidden-layer frames as `hidden-only` (`unsupported-read-only`), and `Self="uc29"` as `orphan` (`unsupported-read-only`).
   - Verifies `validateStoryTarget` succeeds on confirmed active stories and fails closed (`YETIM_OYKU_HEDEFLENDI`, `MASTER_SPREAD_OYKUSU_HEDEFLENDI`, `GIZLI_OYKU_HEDEFLENDI`) on non-active targets.
4. **`C:FW-0.4.2>FW-6.1.1` Contract Compatibility:**
   - Exercises `buildIssueProductionOutput` across the full multi-article synthetic golden issue: verifies byte-for-byte identity of `sources/layout.idml` and `sources/article-*.docx`, source-ordered `editorial/article-*.json` ledgers, `manifest.json` (`validationStatus: "structural"`, `proofKind: "approximate-structural-idml"`, `nativeLayoutVerified: false`), and fail-closed rejection on tampered SHA-256.
   - Verifies `DryRunStructuralRendererAdapter` returns `status: "structurally-validated"` and `AdobeInDesignUxpRendererAdapter` returns `status: "not-configured"`.
   - Verifies `PilotProbeRequestSchema` and `evaluateSyntheticPilotObservation` accept valid `<= 5 minute` read-only probe requests and reject oversized (`> 5 minute`) or replayed probes.
5. **Output Classification:**
   - Track A emits `syntheticReadinessPassed: true | false`, `realCorpusQualified: false`, `nativeLayoutVerified: false`.

### 4.2 Track B — Real-Corpus & Native Qualification (Local-Only, Owner-Gated)

Executed only when the Owner populates gitignored `tests/fixtures/local-private/` (or `.local/test-corpus/`) and connects a local Adobe InDesign host:

1. **Private Corpus Structural Smoke & Loss Accounting (`tests/local-corpus.test.ts`):**
   - Runs `inspectIdmlBuffer` and `parseDocxBuffer` on every local `.idml`/`.docx` without emitting private editorial prose to stdout or CI logs.
   - Gate criteria: `0` unhandled parser crashes, `0` silent text loss on DOCX editorial ledgers, `100%` active-vs-orphan Story separation.
2. **Holdout Planning & Native Bridge Verification (`private-holdout`):**
   - Runs `PilotProbeRequestSchema` + authenticated host channel (`HostChannelTicketSchema`) against derivative copies of Owner `.indd`/`.idml` files (never mutating originals).
   - Evaluates 10-check `NativeAuditReportSchema` and `NativeProofAttestationSchema` with real host, artifact, audit, and human review verifiers.
3. **Designer Timing Benchmark (`owner-timing-eval`):**
   - Compares `manual-baseline` vs. `folioweave-assisted` across paired `private-holdout` issues using the §3.3 timing sheet, requiring `editorialProseMismatchCount === 0` and `orphanOrWrongStoryBindCount === 0`.

### 4.3 Current Qualification Status

| Track | Status | Evidence |
| :--- | :--- | :--- |
| **Track A: Synthetic Readiness** | **IMPLEMENTED & VERIFIED** | `packages/fixtures/src/corpus-fixtures.ts`, `tests/fw-corpus-protocol.test.ts`, `tests/fw-shared-contracts-compat.test.ts` |
| **Track B: Real-Corpus & Native Qualification** | **NOT YET QUALIFIED (AWAITING OWNER CORPUS & HOST)** | `tests/local-corpus.test.ts` skips cleanly when `tests/fixtures/local-private/` is absent; no private archives or timing sheets are stored in Git. |
