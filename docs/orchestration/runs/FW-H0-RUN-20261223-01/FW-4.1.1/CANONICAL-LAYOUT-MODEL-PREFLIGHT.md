# Canonical Layout Model Preflight (`FW-4.1.1` / `FW-4.1.2` / `FW-4.2.1` / `FW-4.3.1`)

- **Run ID:** `FW-H0-RUN-20261223-01`
- **Batch:** Milestone E Wave 3 Batch 2 (`FW-4.1.1`, `FW-4.1.2`, `FW-4.2.1`, `FW-4.3.1`, `FW-4.4.1`, `FW-4.5.1`)
- **Base Commit:** `c59762e`
- **Branch:** `fw/tw/FW-4.1-4.3-layout-tr-bidi`
- **Scope Status:** Offline deterministic contracts, guards, and verification metadata only (`nativeLayoutVerified: false`, `nativeHyphenationVerified: false`).

## 1. Canonical Layout Model & Constraint Contract (`FW-4.1.1`, `FW-4.1.2`)

- **Immutable geometry & story contract:** Source IDML frames, spreads, story chains, and DOCX source block ordering (`block-1`, `block-2`, ...) remain read-only. Planning layers reference immutable SHA-256 document fingerprints rather than mutating source archives.
- **Canonical layout constraint schema:** `LayoutConstraintContractSchema` (`packages/issue-planner/src/layout-constraint-contract.ts`) enforces:
  - `schemaVersion: '1.0.0'`
  - `expectedPlanVersion >= 1`
  - `writingDirection` (`ltr` | `rtl` | `auto` | `mixed`)
  - `typographyLocale` (default `tr-TR`)
  - `evidenceClassification` restricted to offline evidence classes (`heuristic-unmeasured` / `approximate-structural-idml` / etc.)
  - `nativeLayoutVerified: false` (literal rejection of `true` on heuristic/offline plans)
- **Deterministic hashing:** `canonicalizeLayoutConstraintContract` sorts object keys and constraint arrays (`sectionId`, `articleId`) before serialization; `computeLayoutConstraintHash` returns a SHA-256 hex digest; `verifyLayoutConstraintContractIntegrity` fails closed on schema drift or digest mismatch.

### PR #84 (`e5838d40`) Open Edge Disposition

PR #84 (`FW-4.1.2` consumed-contract assessment) documented the boundary between consumed IDML/DOCX structural contracts and native InDesign layout measurement:
- **Disposed (offline-enforced):** Constraint hash determinism, `expectedPlanVersion` lock, `nativeLayoutVerified: false` literal guard, active-Story (`Self="uc29"`) validation, and honest evidence classification.
- **Retained open (requires authorized native host):** Actual glyph metrics, native optical margin alignment, live InDesign overset/reflow, and `native-app-verified` proofs remain out of scope for offline planners and are never fabricated.

## 2. Deterministic Pagination, Overset & Active-Story Guards (`FW-4.2.1`)

Implemented in `packages/story-flow/src/pagination-guards.ts` and exported from `packages/story-flow/src/index.ts`:
- `guardPaginationPlanProposal`:
  - Rejects `nativeLayoutVerified === true` (`FABRICATED_NATIVE_FIT_REJECTED`).
  - Enforces `expectedVersion` optimistic concurrency (`SURUM_CAKISMASI`).
  - Enforces zero silent prose loss across `sourceProse` vs `proposedProse`: article presence, exact block count, exact block ID ordering, and exact word count (`METIN_KAYBI_ENGELLENDI`, `BLOK_SIRA_DEGISIKLIGI_ENGELLENDI`, `KELIME_SAYISI_UYUSMAZLIGI`).
  - Flags deterministic overset (`TASMA_RISKI` when `totalEstimatedMinPages > targetPageBudget`, `OLASI_TASMA_RISKI` when `totalEstimatedMaxPages > targetPageBudget`).
- `guardActiveStoryBinding`: wraps `validateStoryTarget` (`packages/contracts/src/index.ts`) to reject orphan stories (`Self="uc29"`), master-spread-only stories, hidden stories, unsupported stories, document fingerprint mismatches, and unconfirmed bindings.

## 3. BiDi/RTL Metadata (`FW-05-001`) & Turkish Typography Verification (`FW-05-002`) (`FW-4.3.1`)

Implemented in `packages/issue-planner/src/script-typography-checks.ts` and exported from `packages/issue-planner/src/index.ts`:
- **BiDi / RTL (`FW-05-001`):** `detectUnicodeScriptsAndDirection(text, { declaredDirection })` detects Arabic, Hebrew, Latin, and Turkish-specific Unicode ranges without mutating source text.
  - Emits `RTL_CONTENT_WITHOUT_EXPLICIT_DIRECTION` when RTL content lacks `rtl` or `mixed` metadata.
  - Emits `MIXED_SCRIPT_BIDI_REVIEW_REQUIRED` for mixed LTR+RTL scripts.
  - Emits `DIRECTION_MISMATCH_DECLARED_LTR_DETECTED_RTL` / `DIRECTION_MISMATCH_DECLARED_RTL_DETECTED_LTR` when declared metadata conflicts with detected script.
- **Turkish Diacritics & Hyphenation Sanity (`FW-05-002`):** `auditTurkishTypography(text)` performs read-only checks with `proseUnchanged: true` and `nativeHyphenationVerified: false`:
  - Counts Turkish target diacritics (`ç, ğ, ı, İ, ö, ş, ü`).
  - Detects non-NFC decomposed combining sequences (`NON_NFC_TURKISH_DIACRITIC`).
  - Verifies Turkish-aware case folding (`toTurkishLowerCase` / `toTurkishUpperCase` using `tr-TR` locale so `i <-> İ` and `ı <-> I` never corrupt) and flags locale-sensitive text (`TURKISH_CASE_FOLD_SENSITIVITY_DETECTED`).
  - Checks soft-hyphen (`U+00AD`) anomalies: consecutive soft hyphens (`CONSECUTIVE_SOFT_HYPHENS`), word-boundary/whitespace soft hyphens (`MISPLACED_SOFT_HYPHEN_BOUNDARY`), and apostrophe-adjacent soft hyphens (`APOSTROPHE_HYPHEN_SEQUENCE`).

## 4. Explainable Layout Ranking (`FW-4.4.1`, `FW-4.5.1`)

Existing `recommendArchetypes` and `OfflineHeuristicPageFitAdapter` remain deterministic and explainable, emitting explicit evidence strings, `confidence: null` for uncalibrated candidates, `reviewRequired: true`, and `source: 'heuristic-unmeasured'`.
