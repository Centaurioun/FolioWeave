# Goal G Task 1 report

Implemented a third “Yan Yana Karşılaştır” mode while preserving the standalone IDML and PDF modes. The comparison uses the existing selected IDML spread and now renders its actual structural SVG through the reusable `StructuralSpreadCanvas` component. Existing spread selection remains available in the left workspace column; selecting another spread updates the structural pane while the PDF pane remains independently scrollable and navigable.

The PDF pane shows the uploaded source identity, `source-proof-pdf` provenance, SHA-256, inline view, and a download fallback. The structural pane retains the `approximate-structural-idml` label. Comparison copy explicitly says page correspondence is unavailable because no verified PDF–IDML mapping API exists; no synchronization was added.

## Verification

- TDD RED: ran the new selected-spread SSR assertion against the pre-fix `LayoutWorkspaceView.tsx`; the test failed because `StructuralSpreadCanvas` was unavailable and the production comparison still used a placeholder.
- TDD GREEN: `./node_modules/.bin/tsx --test tests/editorial-comparison-ui.test.ts` passed (4/4), including empty IDML/PDF states, PDF identity/provenance/download, comparison labels/correspondence warning, actual selected-spread SVG rendering, and standalone mode separation.
- `npm run lint` passed.
- `git diff --check` passed.
- No dependencies or external providers were used.

Browser testing was not performed.

## Round 1 review fixes

Addressed the three review findings in `src/components/EditorialComparisonView.tsx` and `tests/editorial-comparison-ui.test.ts`:

- Both comparison pane sections now have their own bounded `max-h-[80vh] overflow-y-auto` scroll region.
- When multiple PDFs are uploaded, the comparison renders the accessible “Kaynak PDF dosyası seçin” selector and calls `onSelectPdf` with the chosen file ID.
- The PDF object includes a viewer-unavailable fallback message and a direct download link; SSR coverage asserts both are present.

TDD for the review gap: added assertions first and ran `./node_modules/.bin/tsx --test tests/editorial-comparison-ui.test.ts`; it failed as expected because only one independently bounded pane was present (5 passed, 1 failed). After the fixes the same command passed: **6 tests, 6 passed, 0 failed**. `npm run lint` passed (`tsc --noEmit`), and `git diff --check` passed.

## Round 2 review fix

Added a dependency-free component interaction test in `tests/editorial-comparison-ui.test.ts`. It invokes `EditorialComparisonView`, locates the rendered PDF `<select>`, calls its `onChange` handler with `proof-b`, and asserts `onSelectPdf` receives `proof-b`.

Verification: `./node_modules/.bin/tsx --test tests/editorial-comparison-ui.test.ts` output: **7 tests, 7 passed, 0 failed**. `npm run lint` completed successfully (`tsc --noEmit`). `git diff --check` passed. No dependency was added.
