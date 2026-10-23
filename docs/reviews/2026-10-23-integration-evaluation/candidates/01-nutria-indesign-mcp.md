# Candidate 01 — Nutria Adobe InDesign MCP

**Canonical source:** https://github.com/nutriandrea/adobe-indesign-mcp  
**Reviewed commit:** `26b01ad2876cfa00e2cfc88dad575a6c2ef95a78` (2026-10-20)  
**License:** MIT (read LICENSE); package `indesign-nutria-mcp`, package.json version `1.6.1` at review.  
**Decision:** **ADOPT A LIMITED, AUDITED LOCAL EXECUTION ADAPTER; DO NOT EMBED OR EXPOSE THE ENTIRE MCP SURFACE BY DEFAULT.**  
**Confidence:** High in repository code presence; unmeasured on FolioWeave's real IDML/INDD files.

## Why this matters

Most immediate technical shortcut for FolioWeave's missing native renderer. It exposes InDesign objects, typing, frame threading, paragraph/character styles, image placement, native PDF proof, preflight, real page preview and batch operations. Contrary to the idea that we must write an entire UXP companion ourselves, this candidate already packages multiple local connection paths.

## Precisely reusable surfaces

| Component | Direct repository evidence | FolioWeave use | Recommendation |
|---|---|---|---|
| Native connection | [src/bridge/BridgeServer.ts](https://github.com/nutriandrea/adobe-indesign-mcp/blob/26b01ad2876cfa00e2cfc88dad575a6c2ef95a78/src/bridge/BridgeServer.ts), `plugin/`, platform drivers | Local InDesign work queue | **Wrap/test, do not fork wholesale** |
| Target-document context | [documentTarget.ts](https://github.com/nutriandrea/adobe-indesign-mcp/blob/26b01ad2876cfa00e2cfc88dad575a6c2ef95a78/src/bridge/documentTarget.ts) | Target correct issue among multiple open docs | **Adapt concept with strict target validation** |
| Copyfit | [RecipeHandler.ts](https://github.com/nutriandrea/adobe-indesign-mcp/blob/26b01ad2876cfa00e2cfc88dad575a6c2ef95a78/src/handlers/RecipeHandler.ts) `recipe_flowTextStory` | Place DOCX and add/link frames while overset, limited by `maxPages` | **Prototype on disposable copy** |
| PDF proof | `recipe_exportPreset` in same file | Render with named actual InDesign PDF preset | **Reuse through controlled job** |
| Image proof | [PreviewHandler.ts](https://github.com/nutriandrea/adobe-indesign-mcp/blob/26b01ad2876cfa00e2cfc88dad575a6c2ef95a78/src/handlers/PreviewHandler.ts) | Show actual raster page to review/agent | **Wrap at bounded resolution** |
| Style inventory | [Style Extractor skill](https://github.com/nutriandrea/adobe-indesign-mcp/blob/26b01ad2876cfa00e2cfc88dad575a6c2ef95a78/.opencode/skills/style-extractor.md) | Design DNA's *raw* native style evidence | **Rewrite extraction as deterministic, read-only code** |
| Word placement | [Import Word skill](https://github.com/nutriandrea/adobe-indesign-mcp/blob/26b01ad2876cfa00e2cfc88dad575a6c2ef95a78/.opencode/skills/import-word.md) | Native `Place` baseline; style mapping | **Study workflow only; DO NOT run sample unreviewed** |
| Preflight/font/image | handlers for `Export`, `Font`, `Image` | Critical proof coverage | **Select allowlisted methods** |
| Generic scripting | `script_run` or `script_execute` | Escape hatch for gaps | **Disabled in model-facing API by default** |

### Specific defects / warning signs found in upstream artifacts

1. **Unsafe demonstration in the Word import skill:** the proposed `mappaStile` code assigns `doc.stories.everyItem().paragraphs.everyItem().appliedParagraphStyle = stile` while describing mapping only paragraphs of a given source style. That assignment applies the destination style globally; it cannot be copied into production. It also includes loose claims about `doc.place` and which InDesign DOM container handles placement: verify using actual InDesign.
2. **Generic script execution:** [ExpressBridgeServer.ts](https://github.com/nutriandrea/adobe-indesign-mcp/blob/26b01ad2876cfa00e2cfc88dad575a6c2ef95a78/src/bridge/ExpressBridgeServer.ts) publishes POST `/execute` taking arbitrary ExtendScript. It applies bearer/query-token auth **only when** a token is configured. Empty token means no auth middleware. The WebSocket bridge [BridgeServer.ts](https://github.com/nutriandrea/adobe-indesign-mcp/blob/26b01ad2876cfa00e2cfc88dad575a6c2ef95a78/src/bridge/BridgeServer.ts) accepts clients and broadcasts script requests; check host binding and authorization in any external use.
3. **Target fallback:** [documentTarget.ts](https://github.com/nutriandrea/adobe-indesign-mcp/blob/26b01ad2876cfa00e2cfc88dad575a6c2ef95a78/src/bridge/documentTarget.ts) normalizes invalid target to `null` (“front document”). For FolioWeave *write* operations, this must be **fail closed** rather than silently targeting the frontmost document.
4. **README/package version mismatch:** marketing count changes across versions (194 / 197 and test totals). Snapshot technical selection must use exact pinned commit and dynamic inventory rather than hardcoded tool counts.
5. **Copyfit != fidelity:** `recipe_flowTextStory` can autonomously add up to 50 frames, but has not demonstrated preservation of FolioWeave's approved opener/continuation archetypes, original page sequence, exact Word run styles, fixed total folio count or the publication's existing section rhythm.
6. **Native output still requires actual host:** MCP server on an AI Studio cloud process alone cannot control a Mac running InDesign.

## Integration boundary (do NOT substitute this for FolioWeave's contracts)

Existing FolioWeave: [`RendererAdapter`](https://github.com/Centaurioun/FolioWeave/blob/2cc7a4310b423a43cf208dbba2dd69a55dec2259/packages/renderer-contracts/src/index.ts) is a stub. Add a local worker that implements an allowlisted typed driver:

`inspectNativeDocument`, `listOpenDocuments`, `extractNativeStyles`, `placeManuscriptInCopy`, `measureOverflow`, `capturePagePreview`, `exportProof`, `saveDerivative`.

Not exposed to Codex: raw `script_run`, arbitrary filesystem paths, arbitrary `open`/`delete`/`save` to originals, unauthenticated HTTP `/execute`. The main application validates `EditOperation` source SHA, expected version, supported Story mapping and durable human approval **before** passing a job to the worker. Native worker asserts exact document identity and destination path after acquisition.

### Proposed JSON handoff (illustrative, not implemented)

`{"jobId":"job-001","sourceSha256":"<sha>","derivativePath":"<private-workdir>/issue-051-work.indd","approvedOperationIds":["op-a"],"documentTarget":{"id":123,"name":"issue-051-work.indd"},"allowedActions":["place_docx","measure_overflow","export_pdf"],"maxNewPages":5,"proofPreset":"Press Quality"}`

Bind every native command to a specific authorized operation and single worker transaction. Do not send unpublished full manuscript text in model logs.

## Pilot test contract

1. Pin a specific upstream commit; run upstream `npm install` / `npm test` / `npm run build` in a sandbox. Record exact versions and failures.
2. Enable only local loopback/stdio; turn off network HTTP bridge, or set an authenticated narrow port and confirm it is unreachable externally.
3. Open two distinct derivative INDD files; deliberately submit an invalid document target. **Must reject, never edit front document**.
4. Use one real Word manuscript with italics/footnotes/images on an approved template; confirm native Word import survives all supported runs.
5. Flow one long Story over linked frames with a `maxPages` cap; ensure overflow status is explicit and the magazine's unrelated pages and page count constraints remain protected.
6. Export InDesign PDF and inspect `overflows`, missing fonts and links; compare with baseline; reject “native-verified” when any blocking warning remains.
7. Power off/close InDesign and test fast-fail and safe recovery; verify no orphaned original file is modified.

**Decision gate:** If the restricted integration completes the above with an editable derivative and auditable native proof, use the minimal upstream package behind FolioWeave's own adapter. Otherwise implement a smaller UXP/ExtendScript bridge and keep Nutria as reference.

## Tradeoff and final disposition

**Take:** local bridge, selected handlers, bounded flow recipe, proof/export, style-inspection concepts.  
**Reject:** wholesale 197-tool exposure, untrusted skill scripts, automatic design decisions, unrestricted arbitrary code execution, treating script “undo” as durable rollback.  
**Status:** **TOP-PRIORITY PILOT**, not yet integrated or benchmarked.
