# Phase A.5 Verification & Six-Cycle Engineering Report

> **Date:** 2026-10-23  
> **Phase:** Phase A.5 — Reliability, Security and Real-Document Readiness  
> **Status:** Implemented & Deterministically Verified

---

## 1. Executive Summary of Phase A.5 Stabilization

Phase A.5 hardens the Phase A vertical slice (`idml-core`, `docx-core`, `issue-planner`, `contracts`, `repository`) without introducing premature Phase B clustering or changing the nine-section Turkish workbench architecture.

### Task 1 — Strengthened ZIP & XML Security (`packages/idml-core`, `packages/docx-core`)
- **Pre-Decompression Raw ZIP Central Directory Inspection (`inspectRawZipCentralDirectory`):** Before `JSZip.loadAsync` is called or any entry is decompressed, the engine locates the ZIP End of Central Directory (`0x06054b50`) and iterates raw Central Directory headers (`0x02014b50`) to enforce:
  - Raw entry path validation against Zip-Slip (`..`, `.`, leading `/`, `\`, Windows drive prefixes, null bytes) before any library path normalization.
  - Entry count ceiling (`maxEntries`).
  - Declared per-entry uncompressed size (`maxSingleEntryUncompressedBytes`), cumulative uncompressed size (`maxUncompressedBytes`), and declared compression ratio (`maxCompressionRatio`).
- **`checkCRC32: true` During `JSZip.loadAsync` (Updated Post-A.5 Hardening):** After `inspectRawZipCentralDirectory` validates EOCD comment-length alignment (`eocdOffset + 22 + commentLen === buffer.byteLength`), `cdOffset + cdSize <= eocdOffset`, path safety (including empty segments, trailing-slash file entries, and case-colliding duplicates), and declared entry count/size/ratio bounds, `loadAndValidateZipArchive` calls `JSZip.loadAsync(buffer, { checkCRC32: true })` to verify entry CRC-32 checksums before bounded streaming reads via `zipObj.internalStream('nodebuffer')`. Known tradeoff: enabling `{ checkCRC32: true }` causes JSZip to eagerly decompress entries before `readZipEntryBounded` executes, so pre-decompression protection against spoofed Central Directory sizes relies on `inspectRawZipCentralDirectory` and `limits.maxCompressedBytes`.
- **Bounded Streaming Decompression (`readZipEntryBounded`):** Each entry stream is monitored chunk-by-chunk. If a spoofed ZIP header under-reports `uncompressedSize`, the stream is immediately paused and rejected as soon as live decompressed bytes exceed `maxSingleEntryUncompressedBytes`, `maxUncompressedBytes`, or `maxCompressionRatio`.
- **Full-Document XML DTD / Entity Rejection (`assertXmlSafeNoEntities`):** Replaced the previous 8192-character prefix slice with a full-document scan (`/<!\s*(DOCTYPE|ENTITY|ELEMENT|ATTLIST)\b/i`) across all `.xml` and `.rels` entries in both IDML and DOCX packages.

### Task 2 — Faithful DOCX Content & Revision Preservation (`packages/docx-core`)
- **Exact Whitespace Preservation:** Removed `.trim()` on extracted paragraph prose so intentional leading/trailing spaces (e.g., `<w:t xml:space="preserve">`) and poetry/indentation spacing remain intact.
- **Explicit Tracked Insertions & Deletions (`revisions`):**
  - `<w:ins>` and `<w:del>` / `<w:delText>` are walked with explicit revision context.
  - Deleted runs (`<w:delText>`) are recorded in `segment.revisions` (`type: 'deletion'`) with author/date metadata and are **never** concatenated into `segment.text`.
  - Inserted runs (`<w:ins>`) are recorded in `segment.revisions` (`type: 'insertion'`).
  - Blocks with tracked changes are marked `preservationStatus: 'review-required'`, and `lossAccounting` tracks `trackedInsertionsCount` and `trackedDeletionsCount`.
- **Bidirectional Footnote Linking & Unlinked Footnote Accounting:**
  - Body paragraphs record `referencedFootnoteIds: string[]`.
  - Extracted footnote segments record `footnoteId: string` and `parentBlockId: string | null`.
  - Any footnote present in `word/footnotes.xml` (excluding separator IDs `0` and `-1`) that is not referenced by a body paragraph is preserved as an explicit `review-required` segment (`parentBlockId: null`) and counted in `lossAccounting.unlinkedFootnotesCount`.
- **Paragraph-Level vs. Inline Run Formatting Separation:**
  - Paragraph-level default run properties (`<w:pPr><w:rPr><w:b/>`, `<w:i/>`) and alignment (`<w:jc>`) are stored in `segment.paragraphFormatting` and are never misrepresented as inline run formatting (`segment.inlineFormatting`).
  - Run-level formatting tracks `totalTextRuns` vs `formattedTextRuns` to set `inlineFormatting.isPartialRunFormatting` accurately.

### Task 3 — IDML Inspection Correctness (`packages/idml-core`)
- **Recursive Nested `<Group>` Traversal:** Spread and page nodes are traversed recursively through arbitrarily nested `<Group>` elements for `<TextFrame>`, `<Rectangle>`, `<Oval>`, and `<Polygon>`, recording `parentGroupId`, `nestingDepth`, `resolutionConfidence: 'nested-group-approximate'`, and `NESTED_GROUP_FRAME` findings.
- **Master-Spread vs. Document-Spread Story Separation:**
  - `story.isActive` is `true` **only** when referenced by at least one `TextFrame` on a `document-spread`.
  - Stories referenced only on `MasterSpreads/*` have `isActive: false`, `storyContext: 'master-spread-only'`, `editSafety: 'unsupported-read-only'`, and emit `MASTER_SPREAD_ONLY_STORY`.
  - Both `validateStoryTarget` and `validateIssuePlanProposal` reject targeting `master-spread-only` stories.
- **Thread Graph Integrity Checks:**
  - Detects missing `NextTextFrame` / `PreviousTextFrame` (`BROKEN_THREAD_LINK`).
  - Detects non-reciprocal links (`A.next === B` where `B.prev !== A`, or mismatched `ParentStory` across a thread) (`NON_RECIPROCAL_THREAD`).
  - Detects multiple frames pointing to the same `NextTextFrame` or `PreviousTextFrame` (`DUPLICATE_THREAD_TARGET`).
  - Detects cycles along both `NextTextFrame` and `PreviousTextFrame` chains (`THREAD_CYCLE_DETECTED`).
- **Conservative `editSafety` Classification:** Stories that are inactive, contain unsupported constructs (`Table`, `Footnote`, `AnchoredObject`, etc.), or participate in broken/non-reciprocal/cyclic threads are marked `editSafety: 'unsupported-read-only'` and blocked from `replace_story_content`.

### Task 4 — Zero Sample-Data Contamination (`src/server/repository.ts`)
- Newly created user projects (`POST /api/projects`) initialize a genuinely empty `DesignProfile` (`isSampleData: false`, `pageDimensionsMm: null`, `primaryBodySizePt: null`, `primaryLeadingPt: null`, `fontFamilies: []`, `rules: []`, `archetypes: []`).
- The synthetic demo project (`project-demo-mizan`) remains explicitly isolated (`isSampleData: true`, all rules and archetypes tagged `status: 'sample-only'`).
- Clean projects can add and reorder articles in the Issue Planner using `unassigned-archetype` until real archetypes are created or extracted in Phase B.

### Task 5 & 6 — Real Archival Fixture Strategy & CI (`tests/local-corpus.test.ts`, `.github/workflows/ci.yml`)
- Added synthetic regression fixtures (`nested-groups-and-master`, `thread-anomalies`, `xxe-late-entity`, `revisions-and-formatting`) in `packages/fixtures/src/index.ts`.
- Added `tests/local-corpus.test.ts` to inspect real private `.idml` and `.docx` files placed in the gitignored `tests/fixtures/local-private/` folder without printing private editorial text or committing private assets.
- Added `.github/workflows/ci.yml` to run `npm ci`, `npm run lint`, `npm test`, and `npm run build` on every push and pull request.

### Task 7 — Security & Deployment Boundaries
- Documented in `README.md`, `AGENTS.md`, `/api/health`, and the Settings UI (`09. Ayarlar`) that Phase A.5 uses ephemeral in-memory storage without user authentication and must only be run in a private single-user environment.
