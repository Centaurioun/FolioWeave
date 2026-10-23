# Candidate 06 — lucdesign/indesign-mcp-server

**Source:** https://github.com/lucdesign/indesign-mcp-server  
**Commit:** `3e3f367634ff761455dcce06222b6e581fd8b7b3` (2026-09-01)  
**License:** MIT, verified `LICENSE`.  
**Runtime:** Node.js + macOS AppleScript, InDesign; long single-file implementation.  
**Decision:** **DO NOT INTEGRATE WHOLE; USE AS LIGHTWEIGHT FALLBACK OR REFERENCE FOR INDESIGN SCRIPTING CALLS ONLY.**

## Strengths supported by README/source

- Direct MCP STDIO interface for an InDesign user.
- Open/save/create document, page add/delete/duplicate, find/replace, paragraph/character styles, image placement, PDF export, preflight.
- [README](https://github.com/lucdesign/indesign-mcp-server/blob/3e3f367634ff761455dcce06222b6e581fd8b7b3/README.md) gives straightforward config and examples.
- Easier to audit a small number of operations than a 400-tool suite; good proof that basic native automation can be a standalone local process.

## Specific code issues

- [`index.js`](https://github.com/lucdesign/indesign-mcp-server/blob/3e3f367634ff761455dcce06222b6e581fd8b7b3/index.js) is very large (about 164 kB) and handles transport/tool logic in one file, increasing review and maintenance cost.
- Default `allowedDirectories` includes `os.homedir()`, exposing a wide file tree compared with FolioWeave's per-project private source and derivative directories.
- “Destructive confirmation” is satisfied by incoming `confirmDestructive: true`; that is a client-supplied claim, not FolioWeave's durable, identity-bound authorization. Cannot substitute for our approval model.
- `package.json` still depends on `@modelcontextprotocol/sdk` `^0.5.0`; version migration/compatibility work would be necessary before deployment with current agent setups.
- Path validation is present but file-system symlink resolution and downstream native script scope must be separately tested.
- README claims 51+ tools while GitHub descriptions differ; never assess functionality by tool-count marketing.

## What to extract

- Simple AppleScript/ExtendScript invocation patterns and success/error normalization.
- Concrete operation prototypes: open, save-as, duplicate page, import image, apply paragraph style, export PDF.
- Tests with server not connected, wrong document open, nonexistent file, invalid font.
- Minimal local fallback if more mature MCP alternatives cannot run in target environment.

## Recommended integration rule

Do not route user commands directly from Codex to this MCP. FolioWeave adapter should permit an operation only when validated against approved `EditOperation` and constrained to a derivative copy. Restrict directories to per-job temp and output directories, never whole user home.

## Comparative pilot

Implement same six-step copyfit operation as Nutria and Adobe MCP InDesign package; record safety, reconfiguration, crash recovery and accurate proof output. Refuse integration if source file mutation cannot be prevented and detected.

**Take:** simple tool-specific ExtendScript patterns.  
**Not take:** large one-file server and broad default filesystem scope.  
**Status:** **LOWER-PRIORITY FALLBACK**.
