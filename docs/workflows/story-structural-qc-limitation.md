# Story Structural QC Limitation (Allowlisted Metadata & Strict Child Policy)

**Project:** FolioWeave Studio  
**Status:** Active Operational Limitation (Documentation Only — No Runtime Changes)  
**Baseline:** `main` (`e8dc8b3254a9c29d82496faafe472f21b10c640a`, post-PR #153 merge `4c6b14c091939b73d2706c726d3e9ba87f23fa58`)  
**Authority:** [AGENTS.md](../../AGENTS.md), [README.md](../../README.md)

---

## 1. Summary

Following PR #153, `validateIssueCompositionOutput` (`src/server/issue-composition-qc.ts`) shares the canonical `STORY_METADATA_LOCAL_TAGS` allowlist exported by `packages/idml-core/src/composer/index.ts` (re-exported via `packages/idml-core/src/index.ts`) and verifies source-vs-output Story metadata preservation.

Specifically, the exact current direct `<Story>` child allowlist is:

- `ParagraphStyleRange`
- `Properties`
- `StoryPreference`
- `InCopyExportOption`

Standard Adobe InDesign IDML exports are **not** rejected wholesale: a target `<Story>` whose direct children belong strictly to that allowlist (with metadata siblings in non-interleaved leading/trailing positions and no unsupported rich descendants) can pass both composition and structural QC. However, any target `<Story>` containing **other** direct child elements — whether unsupported rich objects or non-allowlisted Story-level metadata/extension tags — or any source-to-output metadata drift remains rejected on `POST /api/issue-plans/:id/compose-idml`.

---

## 2. Exact Runtime Behavior on Current `main`

1. **Shared Story metadata allowlist in composer and QC:**
   - `STORY_METADATA_LOCAL_TAGS` (`packages/idml-core/src/composer/index.ts`) defines the exact metadata local-name set: `Properties`, `StoryPreference`, and `InCopyExportOption`.
   - `composeIdmlStories` preserves those leading/trailing metadata siblings verbatim around the replaced `<ParagraphStyleRange>` block (while rejecting unsupported rich descendants inside them and rejecting metadata interleaved between `<ParagraphStyleRange>` nodes).
   - Immediately after `composeIdmlStories` succeeds, the default `POST /api/issue-plans/:id/compose-idml` handler (`server.ts`) invokes `validateIssueCompositionOutput` (`src/server/issue-composition-qc.ts`).
   - `validateIssueCompositionOutput` calls `assertSupportedChildren(story, ['ParagraphStyleRange', ...STORY_METADATA_LOCAL_TAGS], expected.storyId, false, undefined, true)` (matching XML local names).
2. **Source-vs-output Story metadata preservation (#153):**
   - `extractStoryMetadataSkeleton` (`src/server/issue-composition-qc.ts`) parses both source and output Story XML with an order-preserving XML parser, collapses contiguous `<ParagraphStyleRange>` nodes to a single sentinel, and compares the resulting metadata skeletons with `isDeepStrictEqual`.
   - Any tampering, deletion, injection, reordering, or interleaving of Story metadata siblings between source and output throws `QC_STORY_METADATA_CHANGED:<storyId>`.
3. **What `<Story>` children and structures remain rejected:**
   - **Unsupported rich-object / structural children (`UNSUPPORTED_STORY_LOCAL_TAGS`):** `<Table>`, `<Footnote>`, `<Note>`, `<HyperlinkTextSource>`, `<TextFrame>`, `<Rectangle>`, `<AnchoredObjectSetting>`, `<ContentType>`, `<TextVariable>`, `<XMLElement>`, `<HiddenText>`, `<Change>`, and nested `<Story>` (as well as other non-allowlisted rich elements such as `<Endnote>`). These are rejected by `composeIdmlStories` (`ComposerRichObjectGuardError`) and by `validateIssueCompositionOutput` (`QC_UNSUPPORTED_STORY_STRUCTURE:<storyId>:<key>`).
   - **Other InDesign Story-level metadata or extension children outside `STORY_METADATA_LOCAL_TAGS`:** Any direct `<Story>` child whose local name is not `ParagraphStyleRange`, `Properties`, `StoryPreference`, or `InCopyExportOption` (for example `<StoryGridDataInformation>`, `<MetadataPacketPreference>`, or other vendor/extension metadata siblings when present in a specific export) is rejected by `composeIdmlStories` (`Target Story has non-paragraph direct children (<tag>)`) and by `validateIssueCompositionOutput` (`QC_UNSUPPORTED_STORY_STRUCTURE:<storyId>:<key>`).
   - **Interleaved Story metadata siblings:** Metadata elements placed between `<ParagraphStyleRange>` nodes are rejected by `composeIdmlStories` (`Target Story has interleaved non-paragraph elements between paragraphs`) and any skeleton mismatch is rejected by QC (`QC_STORY_METADATA_CHANGED:<storyId>`).
   - **Output paragraph/run/content bounds:** Under output `<ParagraphStyleRange>`, QC allows only `<CharacterStyleRange>` children and the `AppliedParagraphStyle` attribute; under `<CharacterStyleRange>`, only `<Content>` and `<Br>` children and `AppliedCharacterStyle`; under `<Content>`, text only with no child elements or attributes. Violations throw `QC_UNSUPPORTED_STORY_STRUCTURE:<storyId>:<key>` or `QC_UNSUPPORTED_STORY_ATTRIBUTE:<storyId>:<attr>`.
4. **Job state and HTTP response on QC failure:**
   - `IssueCompositionService` (`src/server/issue-composition-service.ts`) catches QC errors, transitions the composition job to `reconciliation-required`, and `POST /api/issue-plans/:id/compose-idml` (`server.ts`) returns **HTTP 422** with `nativeLayoutVerified: false`. No composed IDML package is delivered to the operator.

---

## 3. Structural-Only Scope (`nativeLayoutVerified: false`)

- Deterministic unit/contract tests (`tests/issue-composition-qc.test.ts`, including `buildSyntheticIdmlBuffer('three-active-stories')` and `buildMetadataStoryFixture`) verify XML/ZIP structural integrity, exact paragraph/run text and style mappings, unchanged non-target package entries, and source-vs-output metadata skeleton preservation for `Properties`, `StoryPreference`, and `InCopyExportOption`.
- Even when structural QC passes, `IssueCompositionQcReport.nativeLayoutVerified` remains **`false`** (`proofKind: 'approximate-structural-idml'`, `native-indesign-layout-and-overset: 'NOT_TESTED'`).
- Passing synthetic/offline CI checks **does not** qualify native Adobe InDesign opening, pagination, typography, or overset rendering.

---

## 4. Operator Guidance and Scope Boundaries

- **Default multi-story workflow (`POST /api/issue-plans/:id/compose-idml`):**
  - Target `<Story>` elements containing only `<ParagraphStyleRange>` plus non-interleaved `<Properties>`, `<StoryPreference>`, and/or `<InCopyExportOption>` (without unsupported rich descendants) are supported by structural QC on current `main`.
  - Whether a specific Adobe InDesign IDML export is accepted or rejected depends on the **actual child elements present** in each targeted `Stories/Story_*.xml` entry: Stories containing unsupported rich objects or non-allowlisted Story metadata/extension children will fail composition or structural QC (`QC_UNSUPPORTED_STORY_STRUCTURE:<storyId>:<key>`, `reconciliation-required`, HTTP 422).
  - Never overwrite or mutate immutable source `.idml` archives in place when preparing test copies or working derivatives.
- **`overflow-safe-v1` alternative path note:**
  - The `overflow-safe-v1` producer (`server.ts`, `src/server/overflow-composition-profile.ts`) bypasses `validateIssueCompositionOutput`, but supports **single-article flows only** (`OVERFLOW_PROFILE_SINGLE_ARTICLE_ONLY`) and does not replace default multi-story composition.
