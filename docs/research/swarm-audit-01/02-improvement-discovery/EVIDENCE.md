# Domain 02 — Claim-to-Evidence Traceability
> **Publication-candidate locator note:** This package contains documentation only; it does not include the pinned FolioWeave source tree or Audit Lab evidence files. Every `source/...` locator below is relative to the root of `Centaurioun/FolioWeave` at commit `843dcdb4798126bd9f04c006ac994943386138be`. That repository is private, so corresponding GitHub links require authenticated access and are not public citations. `evidence/...` and `<AUDIT_LAB>/...` locators refer to local-only campaign evidence that is not packaged here; evidence behind those locators cannot be independently reproduced from this Draft PR alone.


Baseline: `Centaurioun/FolioWeave` @ `843dcdb4798126bd9f04c006ac994943386138be` (accessed `2026-12-23`).

| Finding ID | Source ID | Exact Path / Symbol | Observed Fact |
|---|---|---|---|
| `FW-02-001` | `SRC-02-01` | `source/server.ts` | 1,626 lines (91,310 bytes); 48 `app.(get\|post\|put\|patch\|delete\|use)(` registrations. |
| `FW-02-001` | `SRC-02-02` | `source/src/App.tsx`, `source/src/server/repository.ts` | `App.tsx`: 1,035 lines; `repository.ts`: 848 lines. |
| `FW-02-002` | `SRC-02-03` | `source/AGENTS.md` (lines 24–47) | Describes `src/server/repository.ts` as "Ephemeral in-memory project repository"; omits `design-dna`, `native-bridge`, `story-flow`; documents `npm run` commands. |
| `FW-02-002` | `SRC-02-04` | `source/README.md`, `source/package.json`, `source/packages/` | `packageManager: "bun@1.4.0"`; default persistent root `~/.local/share/folioweave`; 10 package directories under `packages/`. |
| `FW-02-003` | `SRC-02-05` | `source/src/server/mcp/stdio.ts` (lines 1–7) | Directly calls `await projectRepository.ensureInitialized()` and connects `StdioServerTransport` with no `FOLIOWEAVE_DATA_DIR` preflight check. |
| `FW-02-003` | `SRC-02-06` | `source/docs/integration/readonly-mcp-2026-11-07.md` (line 12) | Documents caveat that launcher env is inherited, web `.env` is not read, and explicit `FOLIOWEAVE_DATA_DIR` plus project identity verification are required. |
| `FW-02-004` | `SRC-02-07` | `source/src/server/local-backup.ts` (`acquireLocalDataLease`, lines 81–125) | Writes `${process.pid}\n` to lock file; on `EEXIST` throws generic error without reporting lock path or recorded PID. |
| `FW-02-005` | `SRC-02-08` | `evidence/open-pull-requests/OPEN-PRS.json` | 7 open PRs (`#62`, `#45`, `#43`, `#34`, `#33`, `#16`, `#10`); only `#62` has `base_sha` matching `843dcdb4798126bd9f04c006ac994943386138be`. |
| `FW-02-005` | `SRC-02-09` | `source/docs/reviews/2026-10-23-improvement-opportunities.md` (lines 1–120) | Historical `O-01..O-16` catalog from `2cc7a4310b423a43cf208dbba2dd69a55dec2259`. |

## Justified No-Change Evidence

- `source/tools/native-inspector/preflight.ts` (lines 1–5): minimal opt-in read-only macOS bundle inventory wrapper; does not query or launch InDesign.
- `source/src/server/mcp/server.ts` (lines 1–61): read-only MCP facade with exactly 2 tools (`list_projects`, `get_project_overview`), strict Zod schemas, and bounded `MCP_OUTPUT_LIMITS` (`100` projects / `200` files / `100` plans).
