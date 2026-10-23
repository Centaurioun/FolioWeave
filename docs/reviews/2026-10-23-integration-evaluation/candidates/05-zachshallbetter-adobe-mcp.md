# Candidate 05 — Zach Shallbetter / Adobe MCP (InDesign Module)

**Canonical repository:** https://github.com/zachshallbetter/adobe-mcp  
**InDesign package:** https://github.com/zachshallbetter/adobe-mcp/tree/main/packages/indesign  
**Pinned review commit:** `44b5b505d1518a2e42ed22cd6bc2ba0d4c621931` (2026-10-21)  
**Package:** `adobe-mcp-indesign`, version `2.5.0` in package.json (README advertises 420+/423 tools).  
**License:** MIT ([InDesign LICENSE](https://github.com/zachshallbetter/adobe-mcp/blob/44b5b505d1518a2e42ed22cd6bc2ba0d4c621931/packages/indesign/LICENSE)).  
**Decision:** **STRONG SECOND NATIVE MCP CANDIDATE; COMPARE AGAINST NUTRIA, DO NOT INSTALL BOTH AS WRITERS.**

## Important correction to previous research

The standalone old name `zachshallbetter/indesign-mcp-server` is **not the canonical current source**. [Top-level README](https://github.com/zachshallbetter/adobe-mcp/blob/44b5b505d1518a2e42ed22cd6bc2ba0d4c621931/README.md) states that the original npm `indesign-mcp-server` was replaced by `adobe-mcp-indesign`. Do not depend on an outdated repo/package path. This multi-app workspace also contains other Adobe MCP servers; FolioWeave should adopt only the InDesign part unless cross-app workflows demonstrate value.

## What it does well

- Broad typed InDesign DOM surface (documents, pages, parent pages, styles, long documents, tables, images, preflight, export).
- Both macOS AppleScript and Windows PowerShell COM transport; optional UXP HTTP bridge.
- Backend `INDESIGN_BACKEND=extendscript|uxp|auto` with controlled selection; can simplify platform support.
- InDesign package entrypoint is a module, [`src/module.js`](https://github.com/zachshallbetter/adobe-mcp/blob/44b5b505d1518a2e42ed22cd6bc2ba0d4c621931/packages/indesign/src/module.js), and exposes `tools`, `handlers`, `runScript`, `runStructured` and `validatePath`. **Module shape** may be easier to wrap inside a FolioWeave local companion than spawning an opaque MCP client.
- [`src/core/scriptExecutor.js`](https://github.com/zachshallbetter/adobe-mcp/blob/44b5b505d1518a2e42ed22cd6bc2ba0d4c621931/packages/indesign/src/core/scriptExecutor.js) implements backend selection, 2023–2026 COM IDs and UXP status checks.
- Optional **DesignCraft fallback route** exists ([readme](https://github.com/zachshallbetter/adobe-mcp/blob/44b5b505d1518a2e42ed22cd6bc2ba0d4c621931/README.md)) via adapter, useful for isolated comparisons but *not* proof of cross-renderer compatibility.

## FolioWeave take/reject table

| Take / investigate | Why |
|---|---|
| **Native adapter framework** | Reuse tool contracts, structured output and transport selection |
| **Document capability discovery** | Find exact supported operations before generating a rendering job |
| **Page/render/style tools** | Native baseline for approved magazine templates |
| **Windows support** | Optional future capability; do not complicate macOS MVP |
| **Potential DesignCraft rerouting** | Controlled test of alternative renderer via same names |
| **Whole Adobe suite** | **Reject:** scope bloat, broad write surface, unnecessary privileges |
| **Raw `runScript` directly to Codex** | **Reject:** bypasses FolioWeave's approval, immutable-original and path contracts |

## Risks

- README count (423) differs from package description (135+) and some older documentation. Tool inventory should be read dynamically at pinned version and tested, not treated as static fact.
- `auto` backend fallback can change execution semantics mid-session. Pin backend for each native proof job, record actual engine/version, and block uncontrolled fallback.
- General-purpose native scripting has sufficient capability to overwrite or delete data; FolioWeave must impose a narrow allowlist and derivative directory, even if upstream path validation exists.
- Same-page Story cross-talk and current-document assumptions need adversarial tests; native resolver should reject wrong/closed document, not choose frontmost.
- Upstream repo is also architecturally tied to DesignCraft adapter. Avoid introducing invisible changes in renderer when publishing fidelity is paramount.
- Do not infer success of native InDesign operations solely from unit tests or extensive MCP tool lists.

## Head-to-head pilot with Nutria

Run identical authorized test copies with identical operations: open/save-as → import DOCX → map paragraph + character styles → measure overset → append one continuation frame → export PDF preset → sample page PNG → enumerate missing fonts/links → close without touching source. Check:
- Operation capability and response shape, parameter type safety;
- build + test reproducibility;
- number of bridge round-trips;
- target-document identity enforcement;
- crash/reconnect behavior;
- script permission/file path exposure;
- raw diff of original vs derivative and PDF visual proof.

**Accept** only one primary write adapter. If Nutria supports the actual workflow better, this remains a reference. If this package is easier to embed/version and more robust in target environment, use this as the selected bridge and keep Nutria recipes as separately reimplemented high-level features.

**Status:** **HIGH-PRIORITY COMPARISON**, not direct full integration.
