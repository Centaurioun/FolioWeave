# FolioWeave MCP services

FolioWeave exposes read-only workspace metadata through a **host-bound IPC architecture** bridged over **STDIO** (`bun run mcp:stdio`). The authoritative `server.ts` host acquires `acquireLocalDataLease` on `FOLIOWEAVE_DATA_DIR`, initializes workspace persistence, and serves an authenticated private (`0700`) Unix domain socket via `listenReadIpc`, `createReadOnlyMcpHostSession`, `createReadSessionAuthority`, and `createRepositoryReadSnapshotSource`.

`bun run mcp:stdio` (`src/server/mcp/stdio.ts`) is an untrusted, read-only STDIO-to-IPC transport bridge. It does **not** start an HTTP listener, does **not** open `ProjectRepository`, does **not** call `repository.ensureInitialized()`, and performs **zero filesystem writes, directory creations, `chmodSync` calls, or demo-data seeding** on startup.

## Required host lifecycle

1. Start the authoritative FolioWeave host (`bun run dev` or `bun run start` / `server.ts`). Only `server.ts` holds `acquireLocalDataLease` and reads workspace persistence files.
2. After acquiring the lease and initializing storage, `server.ts` binds the private `0700` Unix domain socket (`mcp-ipc/read.sock`, or a private `0700` runtime socket path when the data directory path exceeds the Unix socket path limit) and writes a `0600` session descriptor (`mcp-ipc/session.json`).
3. Launch `bun run mcp:stdio` from a trusted same-user MCP client. The bridge validates `0700`/`0600` permissions (rejecting any group/world `0077` bits or symlinks), authenticates to `server.ts` over the Unix socket via mutual HMAC challenge-response (`connectReadIpc`), and forwards bounded JSON-RPC frames (`read-ipc-bridge.ts`).
4. **Standalone offline execution is not supported**: launching `bun run mcp:stdio` when `server.ts` is not running, when `FOLIOWEAVE_DATA_DIR` is missing/empty, or when credentials are invalid fails closed with a structured, redacted `UNAVAILABLE` or `UNAUTHENTICATED` error payload on stderr without creating or mutating any files on disk.

## Available tools

All live MCP tool dispatch uses `createReadOnlyMcpServer` (`src/server/mcp/read-adapter.ts`) and returns the `ReadResultSchema` envelope (`schemaVersion`, `observedAt`, `status`, `structuredContent`, plus text-encoded JSON for clients that do not consume `structuredContent`):

- `system_status` accepts `{}` and returns read-only service status (`{ readOnly: true }`).
- `list_projects` accepts `{}` and returns bounded project metadata (`projectId`, `name`, `publicationTitle`, `createdAt`, `isSampleData`, `fileCount`, `issuePlanCount`) visible to the host-authenticated session, capped at `100` projects.
- `get_project_overview` accepts `{ "projectId": "..." }` and returns bounded structural metadata for that project.
- `get_job_status` accepts `{ "jobId": "..." }` and returns the authoritative state (`QUEUED`, `RUNNING`, `SUCCEEDED`, `FAILED`, `UNKNOWN_AFTER_DISPATCH`) of a visible job.

All tools are strictly read-only. They never return manuscript body text, source filenames, source bytes, previews, or binary assets. Caller-supplied tool arguments never carry identity or authorization grants; identity is bound exclusively by the authoritative host session.

Every tool response is bounded by `READ_MAX_BYTES` (`32_768` bytes). Oversized responses fail closed with a fixed-size `RESULT_TOO_LARGE` error envelope containing no record fields. Internal exceptions and projection schema mismatches return redacted domain error codes (`UNAVAILABLE`, `INVALID_PROJECTION`, `FORBIDDEN`, `NOT_FOUND`, `UNAUTHENTICATED`) with no raw `error.message`, stack traces, or filesystem paths.

## Trust boundary

- `server.ts` is the sole holder of `acquireLocalDataLease` and workspace persistence access.
- `bun run mcp:stdio` is an untrusted transport adapter that authenticates via mutual HMAC challenge-response (`read-ipc-auth.ts`) and never receives direct filesystem write access.
- Both `listenReadIpc` and `connectReadIpc` reject symlinked paths, non-owner directories, and any group-readable (`0750`) or world-readable (`0755`) socket directories (`(mode & 0o077) !== 0`).
- Local filesystem permissions and the single-user OS account remain the security boundary for stored projects. Do not expose this service over TCP, HTTP, a network proxy, or a shared OS account. No arbitrary filesystem access, shell execution, InDesign invocation, project mutation, save, export, or approval operation is exposed.

## Launch configuration

The STDIO bridge inherits its launcher's environment; it does not load the web server's `.env` file. Set `FOLIOWEAVE_DATA_DIR` explicitly in the trusted MCP client's server environment to match the running `server.ts` workspace (or supply a validated `FW_READ_IPC_CONFIG` payload directly from a trusted host launcher). Verify the returned project identity before use. Project names and publication titles are disclosed metadata and may identify unpublished work; trust the client accordingly.
