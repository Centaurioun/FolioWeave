# Goal G Task 2 — Geometry layers and object inspector

## Status

**Complete.** Reversible layer state is shared by the inspector and `StructuralSpreadCanvas`, so the controls change actual SVG visibility and evidence labels in both structural preview and comparison modes. Frame selection remains keyboard-operable through inspector buttons and selects the same stable ID used by the canvas.

## Files

- `src/components/StructuralGeometryInspector.tsx` — selectable frame entries and accessible layer controls for text, image, identity, raw bounds, resolved bounds, ambiguity, page candidates, findings, and master objects. Inspector reports spread/page identity, raw and resolved bounds, geometry resolution/coordinate frame/confidence, page assignment, related findings, and Story safety. Orphan, master-only, hidden-only, and unsupported Stories remain visibly read-only.
- `src/components/LayoutWorkspaceView.tsx` — shared reversible layer state wired through the SVG canvas and inspector in comparison and structural preview modes.
- `tests/structural-geometry-ui.test.ts` — synthetic tests for controls, resolution distinctions, page candidates, Story safety, and SVG visibility changes under different layer settings.

## Geometry evidence behavior

- Text and image object layers hide/show their SVG objects. Master-spread objects are also gated by the master layer.
- Resolved overlays draw only from `worldBounds` when resolution is `resolved`; disabling the resolved layer removes those overlays.
- Ambiguous geometry with `spread-world` coordinates may be outlined as ambiguous. Ambiguous `raw-object` coordinates are identified in the canvas notice and stay in the inspector; no transform or spread placement is inferred.
- The raw layer reports raw-object coordinates in the canvas legend and lists their values in the inspector. It does not draw raw-object coordinates in spread space.
- Identity labels, resolved page labels/candidates, ambiguity notices, and source findings respond to their associated layer toggles.

## Verification

- TDD: initial inspector test was observed red before the component was created.
- Focused test: `./node_modules/.bin/tsx --test tests/structural-geometry-ui.test.ts` — 4 passed.
- Typecheck: `npm run lint` — passed.
- Synthetic data only. No browser interaction or native rendering was performed.

## Commit

Completion changes committed as recorded in the repository history.
