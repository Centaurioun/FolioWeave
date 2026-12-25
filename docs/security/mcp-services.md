# FolioWeave MCP services

FolioWeave exposes a **deprecated, opt-in legacy** read-only MCP server over **STDIO** (`bun run mcp:stdio`). It does not start an HTTP listener. Legacy standalone STDIO mode is **disabled by default** and refuses to start unless `FOLIOWEAVE_ENABLE_LEGACY_STDIO_MCP=1` is explicitly set in the launcher environment.

When opted in, the MCP process opens an **already-initialized** local project workspace (`projects-v1/workspace-v1.json`) in strict read-only mode. It never creates directories, changes file permissions, seeds demo data, or writes workspace files on startup.

## Available tools

- `list_projects` accepts an empty strict object and returns project IDs, names, publication titles, creation timestamps, and sample-data flags.
- `get_project_overview` accepts `{ "projectId": "..." }` and returns that project's identity, file IDs/kinds/sizes/SHA-256/status/proof labels, issue-plan metadata, and structural record counts.

Both tools are read-only. They do not return manuscript body text, source filenames, source bytes, previews, or binary assets. Ownership is enforced by resolving a snapshot through its project ID and including owner IDs on child records. Inputs and outputs are strictly validated; unrecognized tool names are rejected by MCP dispatch.

Results fail closed with static, redacted error messages when they fail output validation or exceed fixed caps: at most 100 projects per list, 200 files per project overview, 100 plans per project overview, and **32,768 UTF-8 bytes (`READ_MAX_BYTES`)** per response. No partial/truncated data is returned, so callers cannot mistake a partial list for a complete one.

## Trust boundary

The legacy standalone STDIO server runs as a same-user local process without host-bound session authority, general authentication, or per-actor capability grants. STDIO limits access to a client process that can launch or connect to this process, but does not authenticate the client or distinguish users who share the same OS account. Use only with MCP clients trusted at the same-user process level during the transition to the host-bound read-only MCP stack. Do not expose this service through a network proxy or shared host. Local filesystem permissions and the operating-system account remain the security boundary for stored projects.

Preflight enforces strict owner-only permissions and rejects any workspace directory or `workspace-v1.json` manifest with group or world permission bits (`(mode & 0o077) !== 0`), as well as symlinks or unowned entries. Startup also acquires the exclusive local data lease (`acquireLocalDataLease`) before reading workspace data and releases it on clean shutdown; because the lease is shared with `server.ts` and `local-backup.ts`, legacy `mcp:stdio` cannot run concurrently with an active FolioWeave web server or backup operation. All startup and preflight errors emitted to `stderr` use static redacted descriptions keyed by error code and never echo raw internal error messages.

No arbitrary filesystem access, shell execution, InDesign invocation, project mutation, save, export, or approval operation is exposed. The implementation does not claim user authentication, tenant isolation, or authorization beyond project-scoped repository lookup.

## Launch configuration

The STDIO entry point inherits its launcher's environment; it does not load the web server's `.env` file. To launch the deprecated legacy standalone server:

1. Set `FOLIOWEAVE_ENABLE_LEGACY_STDIO_MCP=1` explicitly to acknowledge the legacy local-only trust boundary.
2. Set `FOLIOWEAVE_DATA_DIR` explicitly in the trusted MCP client's server environment to point to an **already-initialized**, owner-only (`0700`) application workspace containing `projects-v1/workspace-v1.json` (`0600`) while no writer holds the local data lease.

Verify the returned project identity before use. Project names, publication names and issue titles are disclosed metadata and may identify unpublished work; trust the client accordingly.
