# FolioWeave MCP services

FolioWeave exposes its own existing project repository through an optional, **disabled-by-default** legacy standalone MCP server over **STDIO** (`bun run mcp:stdio`). It does not start an HTTP listener, never creates workspace directories, never runs `chmod`, and never seeds demo data.

## Available tools

- `list_projects` accepts an empty strict object and returns project IDs, names, publication titles, creation timestamps, and sample-data flags.
- `get_project_overview` accepts `{ "projectId": "..." }` and returns that project's identity, file IDs/kinds/sizes/SHA-256/status/proof labels, issue-plan metadata, and structural record counts.

Both tools are read-only. They do not return manuscript body text, source filenames, source bytes, previews, or binary assets. Ownership is enforced by resolving a snapshot through its project ID and including owner IDs on child records. Inputs and serialized outputs are strictly validated with `safeParse`; unrecognized tool names are rejected by MCP dispatch, and malformed repository records return a static `isError: true` response without exposing raw Zod error details.

Results fail closed when they exceed fixed caps: at most 100 projects per list, 200 files per project overview, 100 plans per project overview, and **32,768 UTF-8 bytes** (`READ_MAX_BYTES`) per serialized tool response. No partial/truncated data is returned, so callers cannot mistake a partial list for a complete one.

## Trust boundary

The application is currently a single-user local app without general authentication or authorization. STDIO limits access to a client process that can launch or connect to this process, but does not authenticate the client or distinguish users who share the same OS account. Use only with MCP clients trusted at the same-user process level. Do not expose this service through a network proxy or shared host. Local filesystem permissions and the operating-system account remain the security boundary for stored projects.

This standalone legacy launcher is hardened with an explicit opt-in gate, strict `0o700`/`0o600` permission checks, cooperative workspace locking, bounded outputs, and redacted startup errors, **but it does not provide host-authenticated IPC or actor-scoped session revocation**.

No arbitrary filesystem access, shell execution, InDesign invocation, project mutation, save, export, or approval operation is exposed. The implementation does not claim user authentication, tenant isolation, or authorization beyond project-scoped repository lookup.

## Launch configuration and offline lease coordination

The STDIO entry point inherits its launcher's environment; it does not load the web server's `.env` file.

1. **Explicit opt-in gate (fail-closed by default):** Set `FOLIOWEAVE_ALLOW_LEGACY_STDIO_MCP=1` in the trusted MCP client's server environment. Without this exact value, `mcp:stdio` refuses to start, emits a structured static JSON error payload (`LEGACY_STDIO_DISABLED`) to `stderr`, and exits with code `1` before accessing workspace files.
2. **Strict directory and manifest permissions (`0o700` / `0o600`):** Set `FOLIOWEAVE_DATA_DIR` explicitly to an existing, non-symlink, owner-owned directory with mode `0o700` (no group or world permission bits, `(mode & 0o077) === 0`). Child store directories (`projects-v1`, `source-bytes`) must also reject `0o077` bits, and `workspace-v1.json` must be a single-link regular file with no `0o077` bits (mode `0o600`).
3. **Exclusive local data lease with the main server:** Before opening the repository in read-only mode, `mcp:stdio` acquires the cooperative local data lease (`acquireLocalDataLease(..., { createRoot: false, adjustRootPermissions: false })`). Stop the main FolioWeave server before launching `mcp:stdio` against the same `FOLIOWEAVE_DATA_DIR`; if another process holds the lease, `mcp:stdio` fails closed with `DATA_DIR_LEASE_CONFLICT` without reading `workspace-v1.json`. The lease is released automatically on startup error, transport close, `SIGINT`, `SIGTERM`, and process exit.
4. **Redacted startup failures:** Unexpected initialization errors return a static `MCP_INIT_FAILED` payload on `stderr` without echoing raw internal error messages or lock paths.

Verify the returned project identity before use. Project names, publication names and issue titles are disclosed metadata and may identify unpublished work; trust the client accordingly.
