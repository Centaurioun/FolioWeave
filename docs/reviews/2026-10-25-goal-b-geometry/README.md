# Goal B — IDML Geometry Engine

**Base:** `ab1cde5c8a04a6f3031b06d4a31882d434ed946a` (main with PR #15)
**Branch:** `goal/b-geometry-2026-10-25`
**Evidence class:** deterministic synthetic geometry and parser tests. No Adobe InDesign observations or private issue files were used.

## Implemented

- Extended the existing affine helpers with strict six-value `ItemTransform` parsing, explicit inner-to-outer composition, invertible coordinate conversion, point-unit conversions, transformed polygons and bounding regions.
- Added convex polygon clipping and conservative facing-page attribution. Full containment in exactly one page resolves; gutter crossings, partial placement, missing page geometry, unsupported shapes and absent transforms stay ambiguous.
- Integrated page and item transforms into IDML inspection. Nested Group transforms are composed in item → inner Group → outer Group order. Missing transforms do not become identity matrices.
- Kept Story membership, orphan/master resolution and thread checks outside the geometry path. Geometry cannot activate a Story or change source bytes.
- Added a diagnostic comparison interface for normalized IDML and Goal A observations. It checks frame compatibility, pairs stable object IDs, normalizes supported units and reports raw page/bounds deltas. It always returns `verificationStatus: not-tested`; no tolerance or native-equivalence verdict is encoded.
- Added synthetic transforms explicitly to generated fixture XML. These identities are fixture data, not parser defaults.

## Eight evidence-driven refinement cycles

1. **Affine order and sign.** Existing helpers defined `outer(inner(point))`, but nested-object resolution had no explicit chain API. Added inner-to-outer chain composition and generated round-trip checks across rotation, shear, negative scale and translation. The deterministic seed loop catches order errors that one hand-picked transform can miss.
2. **Transform status.** A missing transform must not silently mean identity; malformed, non-finite and singular matrices also have different causes. Added explicit statuses and a RED test found the parser initially classified a nonnumeric token as non-finite. Token validation now distinguishes malformed syntax from numeric `NaN`/infinity; finite inputs that overflow during transformation are caught and left unresolved.
3. **Coordinate conversion.** A transform needs named coordinate spaces, and units must not be inferred from numeric values. Added explicit item/group/page/spread/document world-transform conversion and pt/pica/in/mm/cm length conversions. Missing destination transforms and singular inversions refuse conversion.
4. **Shape and page geometry.** AABB containment cannot determine whether a rotated item crosses a facing-page gutter. Added transformed corner polygons and convex clipping; page assignment only resolves for full containment in one page. Synthetic left/right, partial, overlap and gutter cases preserve uncertainty.
5. **Numerical scale.** The first near-zero fixture showed absolute tolerances treated a valid 1e-8 square as degenerate. Replaced fixed thresholds with scale-relative cross-product and area tolerances; shifted-origin area calculation also reduces cancellation from large spread offsets. The tiny polygon now resolves deterministically.
6. **Comparator precision.** Unit normalization produced a harmless 1.4e-14 pt floating residual for equal synthetic geometry. The comparator intentionally retains raw deltas; the test now checks numeric tolerance without hiding or rounding the diagnostic result.
7. **Inspector chain integration.** Initial fixture coverage used only identity Groups and could not catch parent-order mistakes. An independent review identified this gap; the added nested fixture uses distinct outer scale, inner translation and item translation and checks the computed world bound and page. A shifted facing-page frame and a transform-removed frame test wrong-page and no-identity-fallback behavior.
8. **Incomplete evidence and interface boundary.** Independent review found that a valid page could still be selected when another page in the same spread lacked geometry. Resolution now refuses the entire spread when any page polygon is unavailable. Follow-up review also caught empty page lists reported as matching and unnormalized native page IDs; empty lists now remain unresolved, differing ID namespaces require a Goal A crosswalk, native and IDML source IDs must exist in their complete rosters, and crosswalk targets must exist in the IDML page roster. The review flagged unqualified legacy bounds; the coordinator handoff below specifies additive fields and compatibility migration without editing shared contracts here.

## Eight integration refinement cycles (merge of main at `69719c55`)

1. **Test registration union.** The `package.json` conflict contained geometry-only test paths on Goal B and new Goal A registration on `main`. Replaced the brittle hand-maintained list with `tsx --test tests/*.test.ts`; the full run discovered and executed 314 tests, including all existing Goal A, D, I, and geometry suites.
2. **Fixture overlap inspection.** Read the auto-merged fixture diff and confirmed Goal D's `fidelity-ledger` DOCX variant was added as a separate branch and type member; Goal B's synthetic IDML variants and explicit transform attributes remain intact. No fixture variant was removed or combined.
3. **Legacy frame bounds.** The transformed-frame regression previously expected `bounds.left=648`. Updated inspection to keep `bounds`/`rawBounds.left=48` and expose `worldBounds.left=648`; the shifted synthetic frame test now asserts both values and page attribution.
4. **Unresolved transform preservation.** A missing `ItemTransform` used to make even the parsed source bounds disappear. The regression now proves raw bounds survive while `worldBounds=null`, geometry status is ambiguous, and page assignment stays unresolved.
5. **Nested group compatibility.** The distinct outer scale, inner translation and item translation fixture now asserts legacy `bounds.left=60` and `worldBounds.left=82.5`, preserving the original raw coordinate meaning through nested transforms.
6. **Page bound compatibility.** Page `geometricBounds` is restored to its raw parsed `GeometricBounds`; transformed page geometry is separately available as optional `worldBounds` with `coordinateFrame='raw-object'`. Existing preview callers can still read old fields.
7. **Stored report compatibility.** Added an executable schema regression that removes all additive geometry keys from a newly inspected report and verifies the resulting prior-format report still parses through `IdmlInspectionReportSchema`.
8. **Preview evidence gate and verification.** Frame preview uses world bounds only when explicit geometry resolution is `resolved`, otherwise it falls back to existing raw bounds. Page preview prefers optional world bounds then legacy geometric bounds. Focused preview/inspector/comparator tests passed (10/10), then full tests passed (314/314), TypeScript and production build passed. The build retains the existing >500 kB chunk advisory.

## Verification performed

- Focused geometry, inspection, comparator and preview tests after main integration: **10 passed, 0 failed**.
- `npm run lint`: passed after correcting the nullable world-bounds return type.
- `npm test`: **314 passed, 0 failed** after integrating main and the compatibility regressions.
- `npm run build`: passed; Vite reported a >500 kB chunk advisory.
- Initial `npm run lint` evidence caught 2 TypeScript errors; the fixes were verified by later passing lint runs.
- Native-vs-IDML coordinate accuracy: **NOT TESTED**. No Goal A observation set was available.

## Supported and refused cases

Supported: finite six-term affine transforms; nested parent transforms; translation, rotation, positive/negative scale and shear; inverse coordinate conversion when nonsingular; explicit supported unit conversions; transformed rectangular polygons; convex-polygon intersections; unique full-page containment; synthetic coordinate-normalized diagnostic deltas.

Refused or left ambiguous: absent/malformed/non-finite/singular transforms; unavailable page transform on any page in the spread; zero-area/non-finite/non-convex polygons; partial-page placement; gutter crossing; multiple page intersections; mismatched coordinate frames; duplicate comparator object IDs; unresolved geometry; non-listed units. No first-page fallback exists.

## Source impact and outstanding work

Changed code is limited to `packages/idml-core/`, synthetic fixture XML, focused geometry tests and the test command registration. Shared contract files, DOCX, renderer, server issue composition, CI, real documents and native applications were not changed or accessed. The geometry report handoff is [goal-a-handoff.md](goal-a-handoff.md).

The public `bounds` and page `geometricBounds` fields retain raw parsed IDML values. New optional `rawBounds`, `worldBounds`, `coordinateFrame`, and versioned `geometry` evidence fields make transformed values and uncertainty explicit. Old stored reports remain schema-readable; downstream preview prefers `worldBounds` only when the new resolution status is `resolved`, and otherwise falls back to the legacy bounds.

Goal A must supply authorized, host-observed geometry for 3–5 historical issue pairs, with stable object IDs, exact spread/page reference frames, units/origin/axis direction, transform observations and provenance. Until then the comparator is an interface plus synthetic counterexamples only. No native accuracy, real-world typography, or measured page-fit claim is made.
