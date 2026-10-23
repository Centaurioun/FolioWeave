# Candidate 04 — MoebiusSt InDesign Scripting MCP

**Source:** https://github.com/MoebiusSt/indesign-scripting-mcp  
**Commit:** `0fa3ac4d71161430a81076502958970c8ec1783c` (2026-10-15)  
**License:** MIT (repository LICENSE).  
**Platform:** Windows COM/OLE; local Python + indexed InDesign DOM references.  
**Decision:** **REUSE THE DOM-DISCOVERY IDEA; NOT THE WHOLE RUNTIME FOR A MAC-FIRST PIPELINE.**

## Relevance

This project separates a **read-only knowledge MCP server** from a **live execution MCP server**. That is a subtle but useful design: coding agents consult exact InDesign DOM classes, methods and enum values instead of hallucinating script APIs. The executable side supports ExtendScript and UXP, structured responses, undo grouping and modal-dialog watchdog through Windows COM.

## Evidence

- [README](https://github.com/MoebiusSt/indesign-scripting-mcp/blob/0fa3ac4d71161430a81076502958970c8ec1783c/README.md) details two servers, SQLite/FTS5 index and tools such as `search_dom`, `get_properties`, `get_method_detail`, `run_jsx` and `get_gotchas`.
- [indesign_com.py](https://github.com/MoebiusSt/indesign-scripting-mcp/blob/0fa3ac4d71161430a81076502958970c8ec1783c/indesign_com.py) defines Windows ProgIDs, language selectors, `UndoModes.ENTIRE_SCRIPT` and JS serialization wrappers.
- [gotchas.json](https://github.com/MoebiusSt/indesign-scripting-mcp/blob/0fa3ac4d71161430a81076502958970c8ec1783c/gotchas.json) stores problematic DOM patterns and context-dependent fixes.

## What we can use

- Deterministic, version-aware **InDesign DOM capability catalog** as a read-only resource. Compare with Adobe's published official DOM references.
- “Ask API reference first” step in Codex skill before composing nonstandard scripts.
- Categorized real-world gotchas: Version-specific enums, selection vs Story collection, hidden/locked and context-dependent properties.
- Structured script-result/error codes with sanitized diagnostics and source pointer.
- Version-keyed fallback choice: ExtendScript/UXP depending on capability and tested host.

## Reject or defer

- Windows COM executor for macOS-first installation; can add platform adapter later if needed.
- Any unrestricted `run_jsx` endpoint reaching a model; reference knowledge is safe to expose read-only, but execution must remain behind FolioWeave approvals.
- Dynamic “run any script” as a shortcut to missing typed operations.
- Overclaim that populated SQLite corpus covers every version's native DOM accurately.

## Pilot tests

1. Build reference DB from permitted local InDesign XML documentation and pin Adobe version.
2. Ask five known questions about `TextFrame.parentStory`, `Story.overflows`, `TextFrame.nextTextFrame`, parent pages and character styles. Compare results with official Adobe docs.
3. Have Codex generate a read-only inspection script using DOM MCP; compare runtime calls from native InDesign and report hallucinations.
4. Confirm no execution tools are available on the **read-only** MCP endpoint; test prompt-injected IDML text remains data.

**Take:** searchable DOM knowledge and gotcha catalog, optional Windows backend idea.  
**Not take:** Windows-only runner as main native renderer.  
**Status:** **MIDDLE-PRIORITY DEVELOPER-PRODUCTIVITY MODULE**, independent of core layout learning.
