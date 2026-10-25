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
