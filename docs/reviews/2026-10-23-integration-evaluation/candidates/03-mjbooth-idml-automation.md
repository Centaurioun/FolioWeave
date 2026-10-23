# Candidate 03 — mjbooth/idml-automation

**Source:** https://github.com/mjbooth/idml-automation  
**Reviewed commit:** `15fc723b89547d8426b6470bebb87ad806fdf749` (2026-01-26)  
**License:** **No declared repository LICENSE found**, source published but code reuse permission **not established**.  
**Tech:** JavaScript + Next.js 14 + React 18, adm-zip, fast-xml-parser.  
**Decision:** **USE AS AN ALGORITHMIC REFERENCE, THEN CLEAN-ROOM IMPLEMENT AND TEST GEOMETRY IN FOLIOWEAVE. DO NOT DIRECTLY COPY SOURCE WITHOUT LICENSE/PERMISSION.**

## Why this small project is particularly relevant

FolioWeave's Phase A.5 [IDML core](https://github.com/Centaurioun/FolioWeave/blob/2cc7a4310b423a43cf208dbba2dd69a55dec2259/packages/idml-core/src/index.ts) recurses through groups but attaches every spread frame to the first page and marks some nested geometry approximate. This project explicitly builds an affine transform chain for **item → parent group → page → world coordinates**.

Directly relevant files:
- [transformEngine.js](https://github.com/mjbooth/idml-automation/blob/15fc723b89547d8426b6470bebb87ad806fdf749/src/lib/parser/transformEngine.js)
- [geometryExtractor.js](https://github.com/mjbooth/idml-automation/blob/15fc723b89547d8426b6470bebb87ad806fdf749/src/lib/parser/geometryExtractor.js)
- [parser/index.js](https://github.com/mjbooth/idml-automation/blob/15fc723b89547d8426b6470bebb87ad806fdf749/src/lib/parser/index.js)
- [PreviewRenderer.jsx](https://github.com/mjbooth/idml-automation/blob/15fc723b89547d8426b6470bebb87ad806fdf749/src/components/PreviewRenderer.jsx)

## Specific ideas to reproduce independently

1. A typed `AffineTransform{a,b,c,d,tx,ty}` with explicit multiplication order and inversion tests.
2. Applying transform matrices to **path points**, not simply copying XML local bounds into page coordinates.
3. Polygon geometry and Bezier anchors, then axis-aligned bbox in a **known world coordinate system**.
4. Recursive group transform accumulation with provenance: `itemTransform`, `parentChain` and resolution confidence.
5. SVG overlay for diagnostics: click a frame, see its original IDML Self, owning page candidates and chain.
6. Page-crossing objects and pasteboard coverage, not “everything belongs to pages[0].”

## Caveats verified from code

- `parseTransform` replaces malformed transforms with identity and logs a warning. FolioWeave must **fail closed / mark unresolved**, because identity substitutes can corrupt learned design patterns.
- `geometryExtractor.js` contains hardcoded debug logging for specific IDs/item names. Do not bring that debug leakage into a private-magazine pipeline.
- The project is a **preview generator**, not a rendering-equivalent InDesign formatter and not a DOCX-to-magazine publisher.
- The README calls positioning accurate; only a benchmark against actual InDesign files and PDF proofs could verify that claim.
- Repository includes example images; rights to bundled images and fonts must be reviewed independently.
- **No verified license** → no direct code copy even when only privately used.

## FolioWeave-specific target contract

`ResolvedLayoutItem{sourceFileSha,spreadId,itemSelf,itemType,rawPath,localTransform,parentTransforms,worldPolygon,pageCandidates:[{pageId,areaCoverage}],resolutionConfidence,unresolvedReasons[]}`

Deterministic flow:
`raw IDML → safe parse → local geometry → transform chain → world polygon → page intersection → explainable inspector overlay → designer-approved geometry golden`.

## Geometry test matrix (minimum)

- Single page and facing-page spread; left/right frame ownership.
- TextFrame rotated 90°, 15° rotation, negative scale/flip, shear.
- Group inside group; parent and child transforms noncommutative.
- Art outside paper/pasteboard; object crosses gutter.
- Path geometry vs GeometricBounds fallback; clipping group and compound path.
- Malformed transform must not silently become confident geometry.
- Relative units and transformation precision tolerance; expected native comparison in consistent points/mm.

**Acceptance:** On a small annotated real IDML/PDF corpus, all “supported” objects map to the expected page(s), and unsupported objects explicitly carry low confidence. Add property-based transform roundtrip/inverse tests.

## Reuse decision

**Take concept:** affine math, world geometry and SVG overlay.  
**Do not take whole app:** redundant Next.js UI, incompatible importer, insecure assumptions, unclear license.  
**Integration:** independent typed TypeScript geometry module + tests within `packages/idml-core` (or extracted `packages/layout-geometry` if justified).  
**Status:** **P0 for Phase B accuracy**, license-blocked for direct source integration.
