# Nutria InDesign MCP gateway — full catalog, controlled execution

Source: https://github.com/nutriandrea/adobe-indesign-mcp
Pinned source SHA: 26b01ad2876cfa00e2cfc88dad575a6c2ef95a78
Pinned package: indesign-nutria-mcp 1.6.1; MIT, Copyright (c) 2026 Andrea Cacioppo.

## Integration state
The upstream catalog (197 tools reported by this pinned source) is discoverable through the local STDIO gateway. Catalog discovery is not authority to execute. Today only the no-argument read-only document_listOpen tool is enabled. Other operations remain locked, and raw script execution is refused. Do not claim 197 live tools or native document proof.

Run only on a supported Mac with an exact, clean checkout of the pinned upstream commit and locally built dist/index.js. Use FOLIOWEAVE_NUTRIA_ROOT as the absolute checkout path and explicitly opt in using FOLIOWEAVE_ENABLE_NUTRIA_MCP=1. Start with node tools/indesign-mcp/gateway.mjs. No process starts automatically. This command launches the MCP STDIO server only, not the privileged JXA proxy.

The gateway overrides bridge host to 127.0.0.1, port 8120, disables the HTTP execute bridge and Windows COM, and restricts forwarded MCP calls. It is not a standalone trust boundary for local WebSocket clients: the upstream bridge accepts connections without a verified proxy identity. Do not enable edit/save/export/script tools against customer data until this transport and exact target checks are hardened.

## Remaining gates for full enabled integration
1. Authenticate and constrain the bridge-to-JXA proxy link to one operator-controlled client and prevent unsolicited result injection.
2. Reuse FolioWeave's exact document target, approved disposable derivative path, source hash, durable approvals and operation journal.
3. Produce a schema-and-target-aware policy for every upstream tool family. Do not rely on a frontend name filter.
4. Exercise complete catalog enumeration, source and dependency checks, timeouts, errors, concurrent operations and invalid targets in CI.
5. Run actual MCP-to-JXA-to-InDesign round trips on macOS under operator control, starting with document_listOpen and then disposable test documents.
6. Enable approved document operations by capability, never write to originals implicitly, and never call synthetic output attested native proof.

Previous UXP Stage 0 ticket development remains intact but is not required for the JXA path.
