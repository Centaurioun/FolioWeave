# Goal G Task 1 report

Implemented a third “Yan Yana Karşılaştır” mode while preserving the existing standalone IDML and PDF modes. Added `EditorialComparisonView` with separate scrollable panes, PDF identity/hash/type and download fallback, provenance labels, empty states, and explicit copy that correspondence is unavailable because the API exposes no verified mapping. No page synchronization was added.

The focused renderer test covers missing IDML/PDF, one source PDF, and comparison labels/correspondence copy. Verification: `./node_modules/.bin/tsx --test tests/editorial-comparison-ui.test.ts` passed (3/3); `npm run lint` passed. No dependencies or providers were used.

## Limitation

The comparison's IDML pane currently displays a placeholder text block rather than reusing the existing selected-spread SVG. The existing SVG is embedded deeply in the three-column workspace, so this bounded task does not yet pass the actual structural canvas into the comparison component. The view correctly identifies missing inspection data and keeps the PDF independent; follow-up should lift/reuse the existing canvas before claiming full split-view inspection.
