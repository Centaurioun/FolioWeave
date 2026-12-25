# Story Structural QC Limitation (Strict `ParagraphStyleRange`-Only Policy)

**Project:** FolioWeave Studio  
**Status:** Active Operational Limitation (Status-Quo Policy)  
**Baseline:** `main` (`c6e644f7d07546173fe8bef410967950529b704a`)  
**Authority:** [AGENTS.md](../../AGENTS.md), [README.md](../../README.md)

---

## 1. Summary

FolioWeave currently retains a strict **`ParagraphStyleRange`-only** structural QC check in `validateIssueCompositionOutput` (`src/server/issue-composition-qc.ts`) with no code changes to either the IDML composer or structural QC.

Because standard IDML packages exported by Adobe InDesign include Story metadata child elements (`<Properties>`, `<StoryPreference>`, and `<InCopyExportOption>`) under `<Story>`, **standard Adobe InDesign IDML files containing those elements cannot complete the default `POST /api/issue-plans/:id/compose-idml` workflow without manual XML pre-stripping on a derivative copy.**

---

## 2. Exact Runtime Behavior

1. **Composer preserves Story metadata children verbatim:**
   - `composeIdmlStories` (`packages/idml-core/src/composer/index.ts`, `STORY_METADATA_LOCAL_TAGS`) explicitly allows and preserves `<Properties>`, `<StoryPreference>`, and `<InCopyExportOption>` child elements around replaced `<ParagraphStyleRange>` nodes.
2. **Structural QC rejects every non-`ParagraphStyleRange` child:**
   - Immediately after `composeIdmlStories` succeeds, the default `POST /api/issue-plans/:id/compose-idml` handler (`server.ts`) invokes `validateIssueCompositionOutput` (`src/server/issue-composition-qc.ts`).
   - `validateIssueCompositionOutput` calls `assertSupportedChildren(story, ['ParagraphStyleRange'], expected.storyId)` and throws `QC_UNSUPPORTED_STORY_STRUCTURE:<storyId>:<key>` for any other child element under `<Story>`, including `Properties`, `StoryPreference`, and `InCopyExportOption`.
3. **Job state and HTTP response:**
   - `IssueCompositionService` (`src/server/issue-composition-service.ts`) catches the QC error, transitions the composition job to `reconciliation-required`, and the endpoint returns **HTTP 422**. No composed IDML package is delivered to the operator.

---

## 3. Why Synthetic CI Passes While Real InDesign IDML Fails

- Existing deterministic unit/contract tests (`tests/issue-composition-qc.test.ts`) build fixtures with `buildSyntheticIdmlBuffer('three-active-stories')` (`packages/fixtures/src/index.ts`), which omits `<Properties>`, `<StoryPreference>`, and `<InCopyExportOption>` child elements under `<Story>`.
- Passing synthetic/offline CI checks (`nativeLayoutVerified: false`) validates only the synthetic fixture baseline and **does not** qualify native Adobe InDesign IDML templates.

---

## 4. Operator Guidance and Scope Boundaries

- **Default multi-story workflow (`POST /api/issue-plans/:id/compose-idml`):**
  - Operators submitting real Adobe InDesign IDML templates that contain `<Properties>`, `<StoryPreference>`, or `<InCopyExportOption>` under target `<Story>` elements should expect structural QC to reject the output with `QC_UNSUPPORTED_STORY_STRUCTURE:<storyId>:<key>`, `reconciliation-required`, and HTTP 422.
  - Completing the default workflow currently requires manually pre-stripping those Story metadata child elements from target `Stories/Story_*.xml` files **on a separate derivative working copy** before upload. Never overwrite or mutate immutable source `.idml` archives in place.
- **`overflow-safe-v1` alternative path note:**
  - The `overflow-safe-v1` producer (`server.ts`, `src/server/overflow-composition-profile.ts`) bypasses `validateIssueCompositionOutput`, but supports **single-article flows only** (`OVERFLOW_PROFILE_SINGLE_ARTICLE_ONLY`) and does not replace default multi-story composition.
- **No migration cost for future relaxation:**
  - Because no code or persisted schema is modified under this policy, updating `validateIssueCompositionOutput` later to allow Story metadata siblings remains straightforward with no migration cost.
