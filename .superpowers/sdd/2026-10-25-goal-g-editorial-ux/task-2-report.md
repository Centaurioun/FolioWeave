# Goal G Task 2 — Geometry layers and object inspector

## Status

Implemented the structural geometry inspector and integrated it in comparison and structural preview modes. Status: **PARTIAL**. Layer controls are reversible, keyboard-operable buttons and control the inspector's visible identity, raw/resolved geometry, ambiguity, page-candidate, finding, text/image, and master-spread information. The existing SVG canvas remains unchanged; these controls do not yet hide/show independent SVG overlay layers.

## Files

- `src/components/StructuralGeometryInspector.tsx` — new inspector with per-instance toggle state, selectable frame buttons, stable frame/story IDs, spread/page identity, raw and resolved bounds, geometry resolution/coordinate frame/confidence, page assignment evidence, and related findings. Orphan/master-only/hidden Story safety is labeled read-only based on report context/editSafety.
- `src/components/LayoutWorkspaceView.tsx` — inspector integrated in comparison and structural preview views.
- `tests/structural-geometry-ui.test.ts` — synthetic UI regressions for layer controls, resolution distinctions, page candidates, and orphan read-only labeling.

## Verification

- TDD red: focused test initially failed because `StructuralGeometryInspector.tsx` did not exist.
- Focused test: `./node_modules/.bin/tsx --test tests/structural-geometry-ui.test.ts` — 3 passed.
- Typecheck: `npm run lint` — passed.
- Test data is synthetic. No private source documents or coordinates were accessed or added.

## Concerns and limits

- SVG overlays still use the pre-existing canvas behavior. This task adds independently toggled evidence layers in the inspector, not independent SVG rendering layers.
- `resolutionConfidence` may be absent in legacy reports; the inspector displays the resulting blank value rather than inferring confidence.
- No browser interaction or native rendering was performed.

## Commit

`25c446237e008383aa748314b4354a4d4e18551d` — `feat: add structural geometry inspector`.
