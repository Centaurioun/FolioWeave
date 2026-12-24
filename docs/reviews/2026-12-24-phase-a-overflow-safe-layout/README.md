# Phase A Review: Overflow-Safe Multi-Frame Editorial Layout (Co-Owner Rulings 09, 10 & 11)

- **Date:** 2026-12-24
- **Branch:** `fw/tw/phase-a-overflow-safe-layout`
- **Status:** Gate 1 `PASS` (synthetic engineering implementation and verification only; `approximate-structural-idml`, `nativeLayoutVerified: false`).
- **Native host status:** Zero Adobe InDesign launches, zero AppleEvents, zero private/representative corpora, zero human studies.

## 1. Scope & Reused Architecture

This change implements offline, deterministic, typography-preserving multi-frame and multi-page overflow resolution while preserving existing FolioWeave invariants and strict native-host boundaries:

- **Deterministic fixtures (`packages/fixtures/src/index.ts`):** Pins `FIXED_ZIP_DATE` (`2026-01-01T00:00:00.000Z`) and `createFolders: false` across synthetic IDML and DOCX ZIP entry builders so repeated runs produce byte-identical archives and SHA-256 hashes.
- **Multi-frame IDML thread composer (`packages/idml-core/src/composer/multi-frame.ts`, re-exported from `packages/idml-core/src/composer/index.ts`):**
  - Reuses `inspectIdmlBuffer`, `loadAndValidateZipArchive`, `assertXmlSafeNoEntities`, and `rewriteStoryXml`.
  - Allocates collision-free `Spread`, `Page`, and `TextFrame` IDs (`allocateMultiFrameSlots`), links reciprocal `PreviousTextFrame` / `NextTextFrame` chains across same-spread or multi-page spreads, and registers new `Spreads/Spread_*.xml` entries in `designmap.xml` via `<idPkg:Spread src="..."/>`.
  - Adds `composeMultiFrameIdmlFromOverflowLayout` and `validateOverflowLayoutBinding` to bind exact solver output (`storyId`, `sourceTextHash`, `sourceDocumentSha256`, `planRevision`, `orderedFrameIds`, `frameAssignmentsHash`, `typographyHash`, and `GeometricBounds`) into emitted IDML packages with zero silent caller drift.
  - Enforces strict allowlisted archive diffs, byte-identical `Resources/Styles.xml`, zero `AppliedParagraphStyle` / `AppliedCharacterStyle` substitution, unambiguous page resolution, and exact Story XML round-trip extraction.
  - Leaves existing `composeIdmlStories` strict invariants intact (exact entry set and unchanged `referencedByFrameIds`).
- **Browser-safe layout-aware solver (`packages/story-flow/src/overflow-layout.ts`, exported from `packages/story-flow/src/index.ts`):**
  - Zero `node:*` imports; safe for client bundles.
  - Implements `TypographyLockSpec`, `diffTypographyLock`, `assertTypographyUnchanged`, `estimateFrameCapacity`, `segmentGraphemeClusters`, `splitOversizedToken`, `wrapTextPreservingExactCharacters`, `verifySourceTextBijection`, `computeOverflowSourceTextHash`, `computeOverflowTypographyHash`, `computeOverflowFrameAssignmentsHash`, and `solveOverflowLayout`.
- **Page-fit bridge (`packages/issue-planner/src/page-fit.ts`):**
  - Adds `estimateFrameAwarePageFit` combining `OfflineHeuristicPageFitAdapter` with `solveOverflowLayout` while preserving honest offline classification (`nativeLayoutVerified: false`, `proofLabel: 'approximate-structural-idml'`).
- **Native-bridge pre-flight guard (`packages/native-bridge/src/story-placement-service.ts`):**
  - Adds read-only `validateOverflowLayoutBeforePlacement` and optional `overflowLayout` pre-flight check in `placeDocxIntoNativeStory` throwing `OVERFLOW_YERLESIM_REDDEDILDI` before dispatching the runner on any overset, schema, fidelity, typography, thread, or binding mismatch.
- **Acceptance & regression suite (`tests/phase-a-overflow-safe-layout.test.ts`):**
  - 24 deterministic `node:test` cases verifying all 12 Ruling 09 acceptance criteria, `composeIdmlStories` strict invariants, cross-width splitting, mixed-frame indivisible `pullQuote` checks, tampered `designmap.xml`, native-bridge pre-flight checks, Ruling 10 hardening guarantees (`R10-01`–`R10-04`), and Ruling 11 cryptographic/identity binding hardening (`R11-01`–`R11-02`).

## 2. Co-Owner Ruling 10 Hardening Summary (`R10-01`–`R10-04`)

- **`R10-01` Physical frame geometry & collision safety:** Same-page continuation placement enforces `pageBoundsPt` and `typography.marginsPt`, rejects overlaps with `occupiedFrames` and `reservedRegions` (allowing touching edges when gap is `0`), emits `SAME_PAGE_CAPACITY_EXHAUSTED` as a warning when permitted to continue onto a new page, and emits an error/refusal when page expansion is disallowed.
- **`R10-02` Solver-to-composer identity & geometry binding:** `composeMultiFrameIdmlFromOverflowLayout` verifies recomputed binding hashes and rejects tampered `sourceTextHash`, tampered `frameAssignmentsHash`, caller `orderedFrameIds` drift, caller `targetFrameSpecs` bounds drift, caller `paragraphs` drift, and `expectedPlanRevision` mismatch (`OVERFLOW_BINDING_MISMATCH`). End-to-end inspection verifies emitted frame polygons match solver `boundsPt` verbatim.
- **`R10-03` Page index & zero-fit capacity edge cases:** Generated pages start at or above `existingTotalPageCount` (preventing collisions with existing document pages). Physically inadequate frames (`usableHeightPt < leadingPt` or `usableWidthPt < effectiveCharWidthPt`) fail closed with `INVALID_FRAME_GEOMETRY` instead of forcing a 1-line minimum capacity.
- **`R10-04` Native pre-flight evidence integrity:** `validateOverflowLayoutBeforePlacement` and `placeDocxIntoNativeStory` recompute binding hashes and enforce `SOURCE_DOCUMENT_SHA_MISMATCH`, `SOURCE_TEXT_HASH_MISMATCH`, `GEOMETRY_BINDING_MISMATCH` / `BINDING_HASH_MISMATCH`, and `PLAN_REVISION_MISMATCH`, rejecting stale/unrelated layouts with the same `storyId` and block count before runner dispatch.
- **Link diagnostics regression:** Unknown `nextFrameId` in `existingLinks` reports the unresolved frame ID without emitting a misleading `"reached 2 of 1 linked frames"` diagnostic.

## 3. Co-Owner Ruling 11 Hardening Summary (`R11-01`–`R11-02`)

- **`R11-01` Actual IDML source buffer SHA-256 verification:** `composeMultiFrameIdmlFromOverflowLayout` hashes the actual `sourceIdmlBuffer` bytes before any XML/ZIP mutation and verifies `overflowLayout.binding.sourceDocumentSha256` (requiring a 64-char lowercase hex SHA-256) and any caller-supplied `expectedSourceDocumentSha256` against that computed digest. Swapping in a different IDML with the same `storyId`, forging `expectedSourceDocumentSha256`, or omitting `binding.sourceDocumentSha256` all fail closed with `OVERFLOW_BINDING_MISMATCH`.
- **`R11-02` Complete ordered page/frame identity binding:** `computeOverflowFrameAssignmentsHash` now binds `storyId`, `frameId`, frame ordering, `pageIndex`, `pageId`, `spreadId`, exact `boundsPt`, and locked `typography` (explicitly distinguishing `undefined` vs `null` vs string values). Tampering with `pageId`, `spreadId`, frame ordering, or `boundsPt` on a solved result is independently rejected by `validateOverflowLayoutBinding` / `composeMultiFrameIdmlFromOverflowLayout` (`OVERFLOW_BINDING_MISMATCH`) and `validateOverflowLayoutBeforePlacement` (`BINDING_HASH_MISMATCH`).

## 4. Acceptance Criteria Verification Summary (Ruling 09)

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

## 5. Before / After Synthetic Overflow Evidence

Run on the same 7-block Turkish editorial feature (`makeTurkishFeatureBlocks`) with locked typography (`fontSizePt: 10`, `leadingPt: 14`, `paragraphSpaceAfterPt: 6`, `avgCharWidthRatio: 0.5`) and initial frame `220×110 pt`:

- **Before (single frame, expansion disallowed):**
  - `status`: `'overflow-refused'`, `hasOverset`: `true`, `remainingBlocks.length > 0`
  - `nativeLayoutVerified`: `false`, `proofLabel`: `'approximate-structural-idml'`
- **After (multi-frame / multi-page expansion enabled within template budget):**
  - `status`: `'fit'`, `hasOverset`: `false`, `remainingBlocks.length === 0`, `remainingText === ''`
  - `fidelityCheck.exactMatch`: `true`, `typographyCheck.unchanged`: `true`, `threadCheck.status`: `'verified-structural-chain'`
  - `nativeLayoutVerified`: `false`, `proofLabel`: `'approximate-structural-idml'`

## 6. Final Verification Results (Gate 1)

| Command | Result |
|---|---|
| `./node_modules/.bin/tsx --test tests/phase-a-overflow-safe-layout.test.ts` | **PASS** — `24 pass, 0 fail` (`445.89ms`) |
| `bun run lint` (`tsc --noEmit`) | **PASS** — 0 TypeScript errors |
| `bun run test` (`tsx scripts/run-unit-tests.ts`) | **PASS** — `919 pass, 0 fail` (`18354.22ms`) |
| `bun run build` (`vite build`) | **PASS** — `built in 161ms` (1780 modules) |
| `git diff --check` | **PASS** — clean |
| `bun run e2e` (`node tests/e2e/run.mjs`) | **PASS** — `24 passed` (`41.6s`) |
| Path hygiene (local home-directory path scan across added/modified files) | **PASS** — 0 matches |

## 7. Limitations Requiring Native-Host Qualification

- Offline `hasOverset: false` proves **layout-aware structural capacity fit** using uniform heuristic character width (`avgCharWidthRatio`), not rendered glyph metrics.
- Actual Adobe InDesign `TextFrame.overflows`, kerning, optical margin alignment, hyphenation dictionaries, font substitution, baseline grid snapping, and PDF/X export fidelity require separate authorized native-host verification (`native-app-verified`).
- Historical `FW-1.6.1` pilot receipts and docs remain frozen and untouched.
