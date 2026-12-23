# FW-2.1.1 Manuscript Preservation Contract

**Task:** `FW-2.1.1` (Milestone C — Manuscript preservation contract)
**Catalog Edge:** `C:FW-0.4.2>FW-2.1.1` (`contractVersion: "1.0.0"`, `schemaVersion: "1.0.0"`)
**Descriptor:** `docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-0.4.2/edges/C-FW-0.4.2-FW-2.1.1.json` (`schemaFingerprint: a78260c6bb604bb7edfc86c962c2adba1a35c7b8efd4b7536d1e5d6696327160`)
**Implementation Surfaces:**
- Producer: `packages/contracts/src/index.ts`, `packages/docx-core/src/index.ts`, `packages/docx-core/src/content-ledger.ts`, `packages/docx-core/src/preservation.ts`, `packages/docx-core/src/compiler/*`
- Consumer: `src/server/production-output.ts`, `src/server/issue-composition-service.ts`

---

## 1. Purpose and Scope

This contract defines the non-negotiable preservation invariants governing how source `.docx` manuscripts enter FolioWeave Studio, cross the deterministic fidelity compiler and editorial ledger boundaries, and reach downstream handoff and structural composition consumers. It enforces **100% supported block ordering and character fidelity**, **0 silent prose rewrites**, **complete fail-closed loss accounting**, **immutable source SHA-256 verification**, and a deterministic **canonical logical text comparison** model that separates presentation-only typography artifacts from prose corruption.

---

## 2. Normative Preservation Invariants

### 2.1 Supported Block Ordering & Character Fidelity (`100%`)
1. **Contiguous Source Block Ordering:**
   - `parseDocxBuffer` emits `StructuredArticle.segments` with contiguous `orderIndex === index` (`0..N-1`) and contiguous `sourceBlockId` identifiers (`block-1..block-N`).
   - `buildArticleEditorialLedger` verifies `segment.orderIndex === index` and unique `sourceBlockId`, failing closed on any gap, reordering, or duplicate identity.
   - `buildDocxContentLedger` and `compileDocxFidelity` emit `blocks` with contiguous `sourceOrder === index` and unique `id` values.
   - `generateDocxNativePlacementPlan` emits `placementBlocks` in exact `DocxFidelityIR.blocks` paragraph order, preserving `sourceOrder`, `id`, and exact `text` character-for-character.
2. **Exact Character & Whitespace Fidelity:**
   - Leading spaces, trailing spaces, tabs (`w:tab` -> `\t`), and explicit breaks (`w:br` / `w:cr` -> `\n`) are preserved without trimming.
   - `DocxContentLedger.normalization.unicode` is fixed to `"none"`; Turkish characters (`çğıöşüÇĞİÖŞÜ`) and supplementary Unicode code points are never altered or stripped. Both UTF-16 code-unit offsets and Unicode code-point offsets (`startUtf16`, `endUtf16`, `startCodePoint`, `endCodePoint`) are preserved on runs.
   - `DocxNativePlacementPlan.expectedCanonicalText` joins paragraph block texts with `\r` and binds `expectedTextSha256 = sha256(expectedCanonicalText)`.

### 2.2 Canonical Logical Text Comparison (Presentation Artifacts vs. Prose Corruption)
Downstream proof inspection and cross-surface checks must distinguish **presentation-only rendering artifacts** from **prose corruption** without mutating the immutable source text:

| Layer | Mode | Permitted Transformations | What It Proves / Rejects |
| :--- | :--- | :--- | :--- |
| **Source-Text Identity** | `'exact'` | None (`unicode: 'none'`, raw whitespace/breaks intact) | Proves 100% byte/code-unit equality across `StructuredArticle`, `DocxContentLedger`, `DocxFidelityIR`, and `DocxNativePlacementPlan`. |
| **Logical Prose Comparison** | `'presentation-tolerant'` | 1. Unfold typographic compatibility ligatures (`ﬀ`, `ﬁ`, `ﬂ`, `ﬃ`, `ﬄ`, `ﬅ`, `ﬆ`, `Ĳ`, `ĳ`).<br>2. Strip soft hyphens (`U+00AD`) and immediately following line wraps.<br>3. Rejoin discretionary end-of-line hyphenation (`<letter>-\n<letter>` -> `<letter><letter>`) while keeping intra-line hard hyphens (`yirmi-bir`) intact.<br>4. Normalize non-breaking spaces (`U+00A0`, `U+2007`, `U+202F`) and line wrapping (`\r\n`, `\r`, `\n`, `\u2028`, `\t`) to single ASCII spaces and trim outer whitespace. | Distinguishes typesetter hyphenation, line wrapping, and font ligatures from actual prose corruption. **Never** strips or folds Turkish diacritics (`çğıöşüÇĞİÖŞÜ`), **never** masks dropped/added/reordered words or paragraphs, and **never** alters stored source text. |

Implemented by `canonicalizeLogicalManuscriptText`, `evaluateLogicalManuscriptPreservation`, and `verifyLogicalManuscriptPreservation` in `packages/docx-core/src/preservation.ts`.

### 2.3 Zero Silent Prose Rewrites (`0` Silent Rewrites)
1. **Tracked Revision Isolation:** Tracked deletions (`w:del`, `w:delText`, `w:moveFrom`) are isolated in `revisions[]` (`startUtf16: null, endUtf16: null` in `DocxContentLedger` and `DocxFidelityIR`) and are **never** merged into accepted editorial prose (`revisionView: "accepted-insertions-included-deletions-excluded"`).
2. **No Editorial Paraphrasing:** Parsers, ledgers, fidelity compilers, production handoff builders, and AI/layout adapters must never rewrite, summarize, or silently normalize author prose.

### 2.4 Complete Fail-Closed Loss Accounting
1. **`StructuredArticle.lossAccounting` (`DocxLossAccountingSchema`):**
   - Block counts must strictly partition all segments: `preservedBlocks + reviewRequiredBlocks + unsupportedBlocks === totalSourceBlocks === segments.length`.
   - `totalCharactersExtracted`, `totalWordsExtracted`, `trackedInsertionsCount`, `trackedDeletionsCount`, `tablesDetected`, `footnotesDetected`, and `unlinkedFootnotesCount` must equal the exact segment aggregates.
2. **`DocxLossAccountingReport` (`DocxLossAccountingReportSchema`, `version: 1`):**
   - `summary` must strictly partition `ir.blocks` (`supportedBlocks + reviewRequiredBlocks + unsupportedBlocks === totalSourceBlocks`) and character counts (`preservedCharacters + reviewRequiredCharacters + unsupportedCharacters === totalCharacters`).
   - Unsupported or unrepresented constructs (`oMath`/`oMathPara`, `w:sdt`, `mc:AlternateContent`, `PAGEREF`/unresolved `fldSimple`, `unlinked-note`, `missing-note-definition`, `unmodeled-package-part` such as headers/footers/comments, `character-style:*`, `hyperlink`) must produce explicit `findings[]` entries.
   - Tables carry `PreparedDocxTable.nativePlacement === "blocked-goal-a"` and require review/native table engine.
   - **Fail-Closed Rule:** Any `unsupportedBlocks > 0` or any finding with `disposition === "unsupported"` requires `lossReport.overallDisposition === "unsupported"` and `placementPlan.placementEligibility === "ineligible"`.

### 2.5 Immutable Source SHA-256 & Archive/XML Security
1. Source `.docx` buffers are never overwritten or mutated in place; `article.sourceSha256`, `ir.source.sha256`, `ir.fingerprints.sourceBytesSha256`, `lossReport.sourceSha256`, `placementPlan.sourceSha256`, and `ledger.fingerprints.sourceBytesSha256` must all equal the 64-hex SHA-256 of the immutable source bytes.
2. `buildIssueProductionOutput` rejects fail closed if supplied `sourceDocxBytes` SHA-256 mismatches `article.sourceSha256`.
3. `loadAndValidateZipArchive` and `assertXmlSafeNoEntities` enforce ZIP bomb, path traversal (Zip-Slip), and XML `<!DOCTYPE` / `<!ENTITY` / `<!ELEMENT` / `<!ATTLIST` rejection across all `.xml` and `.rels` archive entries.

---

## 3. Contract Failure Behavior (`C:FW-0.4.2>FW-2.1.1`)

`verifyLogicalManuscriptPreservation` fails closed with `MANUSCRIPT_PRESERVATION_VIOLATION` on any of the following defects:
- Invalid or unsupported `StructuredArticle` schema (`schemaVersion !== "1.0.0"`) or missing `lossAccounting`.
- Malformed or mismatched `sourceSha256` / `sourceBytesSha256` / `expectedTextSha256`.
- Non-contiguous `orderIndex`, non-contiguous `block-1..block-N` IDs, or duplicate `sourceBlockId` / `IR` / `ledger` block IDs.
- Tracked deletion leaking non-null accepted UTF-16 offsets.
- Loss-accounting partition mismatch or violation of fail-closed `unsupported -> ineligible` gating.
- Any `Table` native placement value other than `"blocked-goal-a"`.
- Logical prose corruption (`PROSE_CORRUPTION_DETECTED`, `PARAGRAPH_COUNT_MISMATCH`), or presentation differences when `allowPresentationDifferences: false`.
