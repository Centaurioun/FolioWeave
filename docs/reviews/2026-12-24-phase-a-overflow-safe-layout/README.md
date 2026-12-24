# Phase A Review: Overflow-Safe Multi-Frame Editorial Layout (Co-Owner Ruling 09)

- **Date:** 2026-12-24
- **Branch:** `fw/tw/phase-a-overflow-safe-layout`
- **Scope:** Synthetic engineering implementation and verification only (`approximate-structural-idml`, `nativeLayoutVerified: false`).
- **Native host status:** Zero Adobe InDesign launches, zero AppleEvents, zero private/representative corpora, zero human studies.

## 1. Scope & Reused Architecture

This change implements offline, deterministic, typography-preserving multi-frame and multi-page overflow resolution while preserving existing FolioWeave invariants and strict native-host boundaries:

- **Deterministic fixtures (`packages/fixtures/src/index.ts`):** Pins `FIXED_ZIP_DATE` (`2026-01-01T00:00:00.000Z`) and `createFolders: false` across synthetic IDML and DOCX ZIP entry builders so repeated runs produce byte-identical archives and SHA-256 hashes.
- **Multi-frame IDML thread composer (`packages/idml-core/src/composer/multi-frame.ts`, re-exported from `packages/idml-core/src/composer/index.ts`):**
  - Reuses `inspectIdmlBuffer`, `loadAndValidateZipArchive`, `assertXmlSafeNoEntities`, and `rewriteStoryXml`.
  - Allocates collision-free `Spread`, `Page`, and `TextFrame` IDs (`allocateMultiFrameSlots`), links reciprocal `PreviousTextFrame` / `NextTextFrame` chains across same-spread or multi-page spreads, and registers new `Spreads/Spread_*.xml` entries in `designmap.xml` via `<idPkg:Spread src="..."/>`.
  - Enforces strict allowlisted archive diffs, byte-identical `Resources/Styles.xml`, zero `AppliedParagraphStyle` / `AppliedCharacterStyle` substitution, unambiguous page resolution, and exact Story XML round-trip extraction.
  - Leaves existing `composeIdmlStories` strict invariants intact (exact entry set and unchanged `referencedByFrameIds`).
- **Browser-safe layout-aware solver (`packages/story-flow/src/overflow-layout.ts`, exported from `packages/story-flow/src/index.ts`):**
  - Zero `node:*` imports; safe for client bundles.
  - Implements `TypographyLockSpec`, `diffTypographyLock`, `assertTypographyUnchanged`, `estimateFrameCapacity`, `segmentGraphemeClusters`, `splitOversizedToken`, `wrapTextPreservingExactCharacters`, `verifySourceTextBijection`, and `solveOverflowLayout`.
- **Page-fit bridge (`packages/issue-planner/src/page-fit.ts`):**
  - Adds `estimateFrameAwarePageFit` combining `OfflineHeuristicPageFitAdapter` with `solveOverflowLayout` while preserving honest offline classification (`nativeLayoutVerified: false`, `proofLabel: 'approximate-structural-idml'`).
- **Acceptance & regression suite (`tests/phase-a-overflow-safe-layout.test.ts`):**
  - 13 deterministic `node:test` cases verifying all 12 Ruling 09 acceptance criteria plus the `composeIdmlStories` strict invariant regression.

## 2. Acceptance Criteria Verification Summary

| # | Criterion | Verification |
|---|---|---|
| 1 | Exact source-text preservation | Exact Unicode codepoint preservation (NFD `I\u0307`/`i\u0307` vs NFC `İ`, no `.trim()`, no whitespace collapse) verified by SHA-256 across solver output and IDML Story XML round-trip (`C1`). |
| 2 | Stable story/thread ordering, no cycles/ambiguity | Emitted IDML passes `analyzeStoryFlows` with `status: 'verified-structural-chain'`; cyclic and multi-head threads fail closed with `CYCLIC_OR_AMBIGUOUS_THREAD` (`C2`). |
| 3 | Multi-frame continuation | Single Turkish article expands onto linked frames on the same spread with reciprocal `previousFrameId`/`nextFrameId` links (`C3`). |
| 4 | Multi-page continuation | Multi-page expansion emits new `Spreads/Spread_*.xml` entries registered in `designmap.xml` and resolves every frame unambiguously via `inspectIdmlBuffer` (`C4`). |
| 5 | Zero duplicated or missing paragraphs | `verifySourceTextBijection` confirms 1:1 block fidelity (`silentDrops: 0`) and detects dropped/duplicated segments (`C5`). |
| 6 | No unauthorized typography changes | `assertTypographyUnchanged` throws `TYPOGRAPHY_MUTATION_FORBIDDEN` on any field delta; solver refuses `proposedTypography` mutations; IDML keeps `Resources/Styles.xml` byte-identical and preserves applied style IDs (`C6`). |
| 7 | Deterministic output | Identical inputs yield identical solver JSON, byte-identical multi-frame IDML ZIPs, and byte-identical synthetic IDML/DOCX fixture archives pinned to `FIXED_ZIP_DATE` (`C7`). |
| 8 | Turkish characters & punctuation | Full fidelity for `ğĞıİöÖşŞüÜçÇ`, combining `i\u0307`, curly quotes, guillemets, em/en dashes, ellipsis, NBSP `\u00A0`, soft hyphen `\u00AD`, and grapheme-cluster-safe splitting of oversized tokens including surrogate pairs (`C8`). |
| 9 | Headings, quotations, bylines & `pageBreakBefore` | `keepWithNext` prevents stranded headings, `pullQuote` remains intact in a single frame, and explicit `pageBreakBefore` advances to a higher `pageIndex` (`C9`). |
| 10 | Fail-closed behavior on impossible constraints | Actionable diagnostics for `LOCKED_FRAME_OVERFLOW`, `FRAME_EXPANSION_DISALLOWED`, `PAGE_EXPANSION_DISALLOWED`, `PAGE_BUDGET_EXHAUSTED`, immediate failure on oversized indivisible `pullQuote` / `keepWithNext` groups (zero generated pages), `INVALID_FRAME_GEOMETRY`, and `UNSUPPORTED_BLOCK_ROLE` (`C10`). |
| 11 | No unsupported silent content loss | Unsupported blocks fail closed with full `remainingBlocks` accounting; `composeMultiFrameIdmlPackage` refuses dropping existing story frames (`C11`). |
| 12 | `hasOverset: false` with before/after evidence | Identical Turkish feature article transitions honestly from single-frame `overflow-refused` / `hasOverset: true` to multi-frame/multi-page `fit` / `hasOverset: false` (`C12`). |

## 3. Before / After Synthetic Overflow Evidence

Run on the same 7-block Turkish editorial feature (`makeTurkishFeatureBlocks`) with locked typography (`fontSizePt: 10`, `leadingPt: 14`, `paragraphSpaceAfterPt: 6`, `avgCharWidthRatio: 0.5`) and initial frame `220×110 pt`:

- **Before (single frame, expansion disallowed):**
  - `status`: `'overflow-refused'`
  - `hasOverset`: `true`
  - `remainingBlocks.length`: `> 0`
  - `nativeLayoutVerified`: `false`
  - `proofLabel`: `'approximate-structural-idml'`
- **After (multi-frame / multi-page expansion enabled within template budget):**
  - `status`: `'fit'`
  - `hasOverset`: `false`
  - `remainingBlocks.length`: `0`, `remainingText`: `''`
  - `fidelityCheck.exactMatch`: `true`
  - `typographyCheck.unchanged`: `true`
  - `threadCheck.status`: `'verified-structural-chain'`
  - `nativeLayoutVerified`: `false`
  - `proofLabel`: `'approximate-structural-idml'`

## 4. Text Fidelity & Geometry Guarantees

- **No silent Unicode normalization:** Neither the line wrapper nor the Story XML extractor calls `.normalize()` or `.trim()`.
- **Grapheme-cluster safety:** Oversized indivisible tokens split strictly at grapheme-cluster boundaries (`Intl.Segmenter('tr-TR', { granularity: 'grapheme' })` with combining-mark fallback) so combining marks and surrogate pairs are never severed.
- **Collision-free IDs & explicit page mapping:** Generated spreads, pages, and frames use unique `Self` IDs and explicit `GeometricBounds` / `ItemTransform` / `Visible` attributes so `resolveFramePage` avoids ambiguous page assignments.

## 5. Verification Command & Result

```bash
./node_modules/.bin/tsx --test tests/phase-a-overflow-safe-layout.test.ts
```

- **Result:** `13 pass, 0 fail` (13 tests total, ~314 ms).

## 6. Limitations Requiring Native-Host Qualification

- Offline `hasOverset: false` proves **layout-aware structural capacity fit** using uniform heuristic character width (`avgCharWidthRatio`), not rendered glyph metrics.
- Actual Adobe InDesign `TextFrame.overflows`, kerning, optical margin alignment, hyphenation dictionaries, font substitution, baseline grid snapping, and PDF/X export fidelity require separate authorized native-host verification (`native-app-verified`).
- Historical `FW-1.6.1` pilot receipts and docs remain frozen and untouched.
