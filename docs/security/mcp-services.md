# FolioWeave MCP services

FolioWeave exposes read-only workspace inspection through a host-bound MCP server hosted by the running FolioWeave local server (`bun run start` or `bun run dev`) over an authenticated local Unix domain socket. The STDIO entrypoint (`bun run mcp:stdio` / `bun run mcp:stdio:dev`) is a thin bridge (`runReadIpcBridge`) that authenticates to the running host and forwards bounded JSON-RPC frames over STDIO; it never opens `ProjectRepository` or workspace files directly on disk.

## Running host requirement

A live FolioWeave local server must be running against the target `FOLIOWEAVE_DATA_DIR` before launching `mcp:stdio`. On startup, the host:

1. Acquires the exclusive workspace writer lease and initializes the bound `ProjectRepository` and `NativeJobStore`.
2. Creates a per-boot `ReadBinding`, `ReadSessionAuthority`, and non-initializing `createRepositoryReadSnapshotSource` projection.
3. Opens an authenticated Unix domain socket listener (`listenReadIpc`) inside a private `0o700` canonical directory whose socket path and random bind path stay within 100 bytes.
4. Publishes a host-owned `0o600` session descriptor (`mcp-read-session.json`) in `FOLIOWEAVE_DATA_DIR` containing the `ReadIpcClientConfig` (`socketPath`, `binding`, `sessionId`, `secret`).

If the host is stopped, the session descriptor is missing or revoked, or permissions are unsafe, `mcp:stdio` refuses to open workspace files directly, writes a single static redacted JSON error to `stderr`, and exits with status `1`. During graceful host shutdown, active sessions are revoked, in-flight read source work drains, the socket and `mcp-read-session.json` are removed, and `ReadSessionAuthority` closes before releasing the writer lease.

## Available tools

All four tools are served exclusively through `createReadOnlyMcpHostSession` and `createReadBoundaryTransport`:

- `system_status` accepts an empty strict object (`{}`) and returns read-only host service status (`{ "readOnly": true }`) with workspace identity and revision metadata.
- `list_projects` accepts an empty strict object (`{}`) and returns bounded project metadata (`projectId`, `name`, `publicationTitle`, `createdAt`, `isSampleData`, `fileCount`, `issuePlanCount`) visible to the host-issued session.
- `get_project_overview` accepts `{ "projectId": "..." }` and returns bounded structural metadata for that project (`projectId`, `name`, `publicationTitle`, `createdAt`, `isSampleData`, `fileCount`, `issuePlanCount`).
- `get_job_status` accepts `{ "jobId": "..." }` and returns the authoritative state (`QUEUED`, `RUNNING`, `SUCCEEDED`, `FAILED`, `UNKNOWN_AFTER_DISPATCH`) for a visible native job.

All four tools are strictly read-only. They never return manuscript body text, source filenames, source bytes, previews, binary assets, or host secrets (`FOLIOWEAVE_APPROVAL_HMAC_KEY`, `local-api-token`). Tool arguments never carry identity or credentials; authorization is enforced inside the host via `ReadSessionAuthority` and revalidated before and after snapshot projection.

Responses are strictly bounded by `READ_MAX_BYTES` (`32_768` bytes), `READ_MAX_PROJECTS` (`100` projects), and `createReadBoundaryTransport` frame/depth/pending-request limits. Oversized, unauthorized, or malformed requests fail closed with static domain error codes and no partial data.

## Trust boundary

FolioWeave is a single-user local application. The MCP trust boundary relies on:

- **Authenticated Unix domain socket IPC**: Mutual HMAC-SHA256 challenge-response handshake (`read-ipc-auth.ts`) bound to the host's `ReadBinding` and per-boot `authorityGeneration`.
- **Strict filesystem permissions**: `FOLIOWEAVE_DATA_DIR` and the socket directory must be canonical, non-symlink directories owned by the current OS user with `0o700` permissions (no `0o077` group/other bits). `mcp-read-session.json` must be a single-link regular file owned by the current OS user with `0o600` permissions.
- **Static error redaction**: Startup, preflight, and IPC connection failures emit static redacted JSON payloads on `stderr` without raw internal error strings or secrets.

Use only with MCP clients trusted at the same-user OS account level. Do not expose this service through a network proxy, HTTP tunnel, or shared host. No write, save, export, shell execution, approval, or native Adobe InDesign dispatch tools are exposed.

## Launch configuration

The STDIO bridge inherits its launcher's environment and does not load the web server's `.env` file. Set `FOLIOWEAVE_DATA_DIR` explicitly in the trusted MCP client's server environment to match the running FolioWeave host's workspace directory (default: `~/.local/share/folioweave`). Project names and publication titles are disclosed metadata and may identify unpublished work; trust the client accordingly.
