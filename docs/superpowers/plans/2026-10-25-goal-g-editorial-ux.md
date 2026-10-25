# Goal G Editorial UX Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver comparison, object inspection, connected findings navigation, and accessible responsive regression coverage for FolioWeave's editorial workspace.

**Architecture:** Extend the existing LayoutWorkspaceView, retaining its data and actions, with an explicit view mode and focused pane/overlay/inspector components. Keep selection context in App for cross-view navigation; derive all displayed geometry and findings from existing versioned reports.

**Tech Stack:** React 19, TypeScript, Tailwind CSS 4, Node test runner through `tsx`; no new dependencies.

**Spec:** `docs/superpowers/specs/2026-10-25-goal-g-editorial-ux-design.md`

## Global Constraints

- Source PDFs are `source-proof-pdf`; IDML reconstructions are `approximate-structural-idml`, not native renders.
- Synchronize page navigation only when a verified page correspondence exists; otherwise show correspondence unavailable.
- Use Goal B's versioned geometry evidence and show warnings/confidence without treating approximate coordinates as native measurements.
- Do not promote orphan/master-only Stories to editable targets; no fake approval or native proof controls.
- Preserve existing workflows; use synthetic fixtures; no private source artifacts, dependency changes, backend/contracts/CI edits, or native InDesign execution.
- Test responsive widths 375, 768, 1024, and 1440 pixels and report only browser actions actually completed.

## Review Focus

- A PDF and IDML with unrelated page counts must remain visibly unaligned; test correspondence-unavailable state.
- Missing or incomplete versioned geometry must remain inspectable as unresolved without fake fallback coordinates; test ambiguous/unsupported states.
- Orphan, hidden-only, and master-only Stories must remain non-editable; test Story edit-safety context.
- Long filenames and IDs must not expand pane width or disappear from accessible labels; test overflow and full accessible names.
- Source proof unavailable or browser PDF rendering unsupported must expose a clear empty/error and download path; test empty and failure states.

---

### Task 1: Comparison modes and proof pane states

**Files:**
- Modify: `src/components/LayoutWorkspaceView.tsx`
- Create: `src/components/EditorialComparisonView.tsx`
- Create: `tests/editorial-comparison-ui.test.ts`

**Interfaces:**
- Inputs: existing `UploadedFileRecord[]`, `IdmlInspectionReport`, selected spread, and `/api/files/{fileId}/download?inline=1` source URL.
- Output: mode controls for separate IDML, separate PDF, and side-by-side comparison; independent pane scrolling; no page synchronization without correspondence evidence.

- [x] Add rendering tests for no IDML, no PDF, one source PDF, and comparison mode labels and correspondence-unavailable copy.
- [x] Run the focused test and verify the new expectations fail against the existing view.
- [x] Implement split comparison with source identity/hash/type label, download fallback, structural proof labels, independent navigation, and empty/error states.
- [x] Verify the focused tests and typecheck.

### Task 2: Geometry layers and object inspector

**Files:**
- Modify: `src/components/LayoutWorkspaceView.tsx`
- Create: `src/components/StructuralGeometryInspector.tsx`
- Create: `tests/structural-geometry-ui.test.ts`

**Interfaces:**
- Inputs: selected spread text/image frames, stories, and findings from `IdmlInspectionReport`.
- Output: selectable object identity, type, layer visibility, coordinates, page assignment candidates, confidence, Story edit-safety, and related findings.

- [x] Test layer controls, resolved vs ambiguous geometry, page candidates, and orphan/master-only Story read-only labels.
- [x] Run tests and verify expected failures.
- [x] Implement independently toggleable text/image/identity/raw/resolved/ambiguous/page/finding/master layers where supported, with keyboard-operable selection and reversible state.
- [x] Verify focused tests and typecheck.

### Task 3: Cross-view findings and designer context

**Files:**
- Modify: `src/App.tsx`, `src/components/DesignDnaAndQualityViews.tsx`, `src/components/IssuePlannerView.tsx`, `src/components/LayoutWorkspaceView.tsx`, `src/components/EditableIssueComposerPanel.tsx`
- Create: `tests/editorial-review-navigation.test.ts`

**Interfaces:**
- App-level workspace selection: `{ fileId: string; spreadId?: string; frameId?: string; storyId?: string; articleId?: string } | null`.
- Finding and issue-plan route callbacks: open layout workspace and record only an existing file/spread/frame/story/article target; unsupported findings remain plain text.
- Output: selected article/Story/file context and route from findings; existing Composer records remain reopenable.

- [x] Test finding labels/route affordance and selected object context in server-rendered UI; verify unsupported target stays noninteractive.
- [x] Implement App-held context and callbacks, warning/error text distinctions, and contextual links without approval persistence.
- [x] Verify targeted tests and ensure existing navigation and Composer reopening markup remains available.

### Task 4: Accessibility, responsive behavior, browser evidence, and documentation

**Files:**
- Modify: `src/App.tsx`, `src/components/EditorialComparisonView.tsx`, `src/components/StructuralGeometryInspector.tsx`, `src/components/EditableIssueComposerPanel.tsx`, `src/index.css`
- Create: `tests/editorial-accessibility-ui.test.ts`
- Create: `docs/reviews/2026-10-25-goal-g-editorial-ux/README.md`

- [x] Add accessible names/descriptions, state announcements, focus-visible behavior, keyboard controls, and long-content wrapping; add SSR assertions for semantic labels.
- [x] Run all requested repository verification commands from the existing toolchain.
- [x] Inspect installed browser tooling. Use the available browser to cover synthetic empty and populated flows and representative widths; record exact executed coverage or explain unavailable tooling.
- [x] Record eight refinement cycles with observed issue, adjustment, and actual verification evidence; record limitations, screenshots when available, and Goal F integration dependencies.

