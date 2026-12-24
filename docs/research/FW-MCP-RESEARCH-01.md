# FW-MCP-RESEARCH-01 — MCP-first architecture research
Date: 2026-12-24. Status: research proposal, not implementation acceptance. Owner authorized self-review instead of independent agents. No native dispatch, live store mutation, installation or R57 interruption.

## Evidence and limitations
FolioWeave main inspected: 08209301ba95c978c1864b69927285d1a81d6aa0. VIP main inspected: 4dda87bdc4e90d2b30cfb23280e91827d7b2ae50. Recursive tree inventories and selected MCP source/docs were read. VIP operational branch/runtime implementation and local client registration were not independently inspected; previous RC03/library_list/library_status receipts are executor-attested. No runtime tests or benchmarks were performed.

## Current FolioWeave
PR37 merged read-only STDIO facade, PR33 remains unmerged Nutria gateway. PR38 native AppleEvent/ExtendScript bridge is separate. package.json uses @modelcontextprotocol/sdk ^1.25.2. src/server/mcp/server.ts registers list_projects and get_project_overview with Zod validation, bounded projections (100 projects, 200 files, 100 plans), JSON text results. No native writes or approval tools. src/server/mcp/stdio.ts resolves FOLIOWEAVE_DATA_DIR/projects-v1 and calls ensureInitialized; this does not match the qualification state's explicit sibling runtime/projects/artifacts/jobs mapping. Do not attach this launcher to live qualification data. docs/security/mcp-services.md explicitly limits trust to same-user processes; STDIO is not authentication. docs/integration/readonly-mcp-2026-11-07.md records historical tests, not current host certification.

## Ecosystem
The July 28 2026 specification introduces stateless per-request capability semantics, catalog caching, MRTR and formal extensions. TypeScript SDK v2 is stable; migrate only after compatibility tests with installed clients. Sampling and roots are deprecated in the new core. Tasks provides durable handles with negotiated extension support; Skills provides workflow instructions; Apps provides sandboxed interactive UI. WebMCP remains early preview, browser-tab dependent and not a backend transport. Codex officially supports STDIO and Streamable HTTP, shared desktop/CLI/IDE configuration, project scope and server instructions. Web ChatGPT does not read local Codex configuration. Claude Code documents deferred tool definitions. Codex hooks are useful for diagnostics, but missing/error hooks may not block operations, so never use them as the sole security gate. Programmatic tool calling and exact client extension compatibility require further verification.

## Brainstorming and decision
A: extend direct repository facade (fast but duplicate store ownership and stale state risks). B: thin MCP adapter over one authoritative service shared by UI and CLI (selected proposal). C: distributed agent orchestration (defer; unjustified complexity). VIP's December 1 design explicitly favors shared core plus independent MCP and UI, opaque identifiers, bounded results and separate mutation authority. Reuse these principles, not unverified implementation code.
STDIO adapter must not initialize or own a competing job store or native worker. Bind to a verified local service using supported authenticated IPC/API. Fail closed on missing service, mismatched workspace/runtime/store identity. Remote HTTP is a separate later decision requiring TLS, OAuth, issuer/audience and Origin checks.

## Proposed tool families
Read-only: system_status, list_projects, get_project_overview, list_articles, get_article_summary, get_issue_plan, get_composition_status, get_job_status, get_qc_report, get_recovery_status.
Planning/composition: inspect_template, plan_issue, compose_article, compose_issue, validate_layout.
Privileged: prepare_publish, submit_authorized_publish, get_job_result, request_cancel. Names are proposals, not implemented tools. Native export remains inside the existing authorized pipeline unless a separate equally protected operation is justified. No arbitrary shell, JSX, filesystem or blanket Nutria execution. Model tool calls and annotations are not approvals. Preserve genuine approval, signed scope, producer binding, expiry, single-use claims, host lock and recovery barriers.
Use strict input/output schemas, structuredContent plus bounded compatibility text, opaque references, cursor pagination, explicit errors and schema version. Resources require authorization on every read. Skills/prompts are guidance not authority. Apps can later display page previews and QC with sandbox/privacy controls.

## Durable jobs and security
Map Tasks to existing durable job identities; never create a second lifecycle authority. Provide ordinary status/result tools for clients without Tasks. Disconnect is not cancellation. Cancellation after native dispatch must respect unknown-outcome recovery. Preserve R57 stable run vs request idempotency vs admission identity distinctions. No automatic replay, expiry extension, or recovery bypass. Protect unpublished manuscripts from prompt injection and unintended model disclosure; redact credentials and private paths. Local execution does not imply local model inference. Default remote access off.
Use version-pinned launcher, manifest and lockfile, explicit workspace identity and non-mutating preflight. Codex registration template: codex mcp add folioweave -- <verified-launcher>; not an executable installation instruction until actual path and client compatibility verified. Verify codex mcp list, /mcp, system_status and project identity; test restart and rollback. Do not expose signing keys to MCP clients.

## Performance
Measure discovery and response tokens, calls per workflow, p50/p95 latency, RSS, reconnect success and output correctness against equivalent browser/CLI/MCP workflows. Use concise descriptions, bounded projections and selective resources; no unmeasured savings claims. Do not expose 197 tools simply because they exist.

## Six-cycle self-refinement ledger
1. Protocol: replace unconditional v2 migration with compatibility gate; avoid deprecated sampling dependency.
2. Architecture: reject direct live store initialization; single authoritative service and explicit mapping.
3. Security: reject hooks/STDIO identity as sufficient authorization; preserve domain approval.
4. Lifecycle: Tasks adapter rather than second job store; preserve R57 successor semantics.
5. Efficiency: bounded workflow tools rather than entire Nutria catalog; require measured comparisons.
6. Qualification: separate source, client, runtime and native evidence; mark VIP operational source inspection outstanding.
These are Co-Owner self-review passes, not independent agents or executed tests.

## Implementation gates
G0 R57 integration and native qualification acceptance. G1 audit exact current VIP runtime branch, installed Codex and FolioWeave service contracts; SDK compatibility and read-only gateway. G2 actual Codex/Claude discovery, correct workspace, restart, two clients, stale runtime and mapping refusal. G3 isolated synthetic composition, durable jobs, idempotency, race and crash boundaries. G4 authorized native production, expiry, modal unknown, lock, recovery and INDD/PDF QC. G5 optional Apps and remote transport. Exact SHA and test evidence per gate. No implementation authorized by this research document. Do not touch R57 or qualification stores; no Antigravity.

## Primary sources (accessed 2026-12-24)
- https://modelcontextprotocol.io/specification/2026-07-28
- https://modelcontextprotocol.io/specification/2026-07-28/basic
- https://blog.modelcontextprotocol.io/posts/2026-07-28/
- https://ts.sdk.modelcontextprotocol.io/v2/
- https://learn.chatgpt.com/docs/extend/mcp
- https://learn.chatgpt.com/docs/hooks
- https://code.claude.com/docs/en/how-claude-code-works
- https://tasks.extensions.modelcontextprotocol.io/
- https://skills.extensions.modelcontextprotocol.io/
- https://apps.extensions.modelcontextprotocol.io/
- https://developer.chrome.com/docs/modern-web-guidance/guides/webmcp/webmcp
- https://github.com/Centaurioun/FolioWeave/tree/08209301ba95c978c1864b69927285d1a81d6aa0
- https://github.com/Centaurioun/video-intelligence-pipeline/blob/4dda87bdc4e90d2b30cfb23280e91827d7b2ae50/docs/superpowers/specs/2026-12-01-vip-ai-first-mcp-retrieval-design.md
