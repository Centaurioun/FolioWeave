# Candidate 07 — ajfonthemove/indesign-mcp

**Source:** https://github.com/ajfonthemove/indesign-mcp  
**Commit:** `a7221442ce16c8bf1fa910174f1cfce06af766b7` (2026-04-30)  
**License:** **No LICENSE detected** and package.json contains no license value; “free and open source” in prose is not a permissive copyright license.  
**Runtime:** Bun, macOS AppleScript / Windows PowerShell COM.  
**Decision:** **USE AS A VISUAL-PROOF/BRIDGE DESIGN REFERENCE, NOT A DIRECT CODE DEPENDENCY PENDING PERMISSION.**

## Why worth studying

Maintainer [README](https://github.com/ajfonthemove/indesign-mcp/blob/a7221442ce16c8bf1fa910174f1cfce06af766b7/README.md) advertises 33 tools and screenshot/page previews; this is relevant to FolioWeave's model-assisted proof-and-correct loop. Minimal architecture:
- [src/server.ts](https://github.com/ajfonthemove/indesign-mcp/blob/a7221442ce16c8bf1fa910174f1cfce06af766b7/src/server.ts): simple MCP STDIO server calling named tools.
- [src/bridge.ts](https://github.com/ajfonthemove/indesign-mcp/blob/a7221442ce16c8bf1fa910174f1cfce06af766b7/src/bridge.ts): temporary JSX, macOS `osascript` and Windows COM, structured string/error.
- `src/tools/export.ts` and `src/tools/frames.ts`: tool wrappers for native InDesign.

## Useful design ideas

- Page-screenshot tool returning **actual app view** and page-preview tool returning native raster page, distinct from FolioWeave structural approximation.
- Minimal adapter by tool group (document, frames, text, pages, appearance, export) rather than mega-service.
- Co-located local control avoids shipping unpublished manuscript to arbitrary cloud endpoint; models still may see page preview unless explicitly gated.
- CLI tool registration pattern for Codex and an explicit bridge health check.

## Important risks

- No verified reuse license: **cannot copy/source integrate** on the basis of README's “open” language.
- [src/bridge.ts](https://github.com/ajfonthemove/indesign-mcp/blob/a7221442ce16c8bf1fa910174f1cfce06af766b7/src/bridge.ts) accepts raw script text, writes to temporary JSX and dispatches to InDesign. A powerful arbitrary-code surface.
- Temp file unique ID uses time + Math.random, and deletion on macOS is fire-and-forget. For FolioWeave use randomUUID, deterministic cleanup finally/timeout and private 0700 temp dir.
- macOS AppleScript bridge construction interpolates file path; escaping/quoting and path validation need systematic adversarial tests.
- No evidence of automatic Story overflow resolution, source-content integrity audit or native print preflight comparable to Audit MCP.
- `bun` adds runtime/tooling variance while FolioWeave presently targets Node+Express and already has a npm/Bun CI mismatch.

## Integration decision

**Take concepts:** screenshot/preview as separate evidence types, simple MCP-to-native grouping.  
**Avoid:** direct code copy without license, Bun as separate production runtime, unfiltered arbitrary scripting, relying on screenshots as proof of complete print readiness.

### Pilot

On a disposable native page: generate PNG proof, compare with source PDF; simulate frontmost-document mismatch, unexpected source text containing markup, failed temp deletion, bridge disconnect. Verify no source file ever modified.

**Status:** **REFERENCE ONLY**, no immediate integration.
