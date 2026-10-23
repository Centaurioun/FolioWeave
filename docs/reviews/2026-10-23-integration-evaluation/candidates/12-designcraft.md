# Candidate 12 — DesignCraft (existing prior-art comparator)

**Source:** https://github.com/storytold/designcraft  
**Reviewed commit:** `2e36dcf909627c8f0e5662fe6b4825b1c1c24420` (2026-10-23)  
**License:** MIT OR Apache-2.0 per project README and licenses; verify each dependency and sample media independently.  
**Platform:** Rust desktop/web engine, custom page composer/renderer, IDML import/export, MCP and JSON-lines control.  
**Decision:** **STANDALONE EDITOR/RENDERER BENCHMARK, NOT FOLIOWEAVE'S DEFAULT NATIVE ENGINE.**

## Why consider

DesignCraft represents a coherent alternative to both a web-only page-preview mockup and InDesign automation: page editor, paragraph composer, threaded Story flow, hyphenation, parent pages, baseline grids, tables, PDF/PNG exports, and agent-native control. [README](https://github.com/storytold/designcraft/blob/2e36dcf909627c8f0e5662fe6b4825b1c1c24420/README.md) includes a richly designed sample magazine and precise UI/control ideas.

## Components to study

- Page/item graph and style-cascade model.
- Text flow through multiple columns and around obstacles.
- Copy-on-write document snapshots / reversible operations.
- Deterministic undo/history.
- MCP/JSON-lines command structure and reusable document inspection.
- WebAssembly/browser preview option separate from InDesign proof; only if it passes representative compatibility tests.
- Source magazine design tools: opener, two/three column continuations, pull quote and parent-folio composition.

## Limitations and integration risks

- Its own paragraph composer and font metrics differ from Adobe InDesign's internal compositor; “looks good” is not the same as matching the established designer's typography or producing editable INDD.
- IDML export/import is not a guarantee that a complex master-page/style/story document round-trips without change.
- Production should still end with InDesign native verification if the designer uses InDesign.
- Broad Rust engine and app UI are too large to make a casual dependency of an existing React/Express proof-of-concept.
- The project's release/readiness statements are maintainer claims until assessed on FolioWeave magazine goldens.
- If the designer only wants a first draft and accepts DesignCraft editing, use case can be revisited; this is **not** the current core assumption.

## Technical spike

Use the same 3 real IDML magazines, their source PDFs, and one difficult DOCX. Compare:
1. read/parse counts, Story/frame/thread links;
2. missing object/styling detection;
3. group/page positions and image placement;
4. text hyphenation/line wrap/overset;
5. exported PDF and render difference against real InDesign;
6. human designer correction minutes;
7. reimported derivative openness/editability in InDesign.

Do not integrate merely because it can draw attractive magazine pages. Decide on measured fidelity, not repo activity or star count.

**Take:** design architecture, compositional heuristics, alternative renderer benchmark.  
**Not take:** full app substitution or “native proof” label without Adobe InDesign.  
**Status:** **RESEARCH SPIKE**, fallback for future renderer choice.
