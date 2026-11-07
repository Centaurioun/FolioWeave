# FolioWeave MCP services

FolioWeave exposes its own existing project repository through an optional MCP server over **STDIO** (`bun run mcp:stdio`). It does not start an HTTP listener. The MCP process initializes the same local project repository used by the app.

## Available tools

- `list_projects` accepts an empty strict object and returns project IDs, names, publication titles, creation timestamps, and sample-data flags.
- `get_project_overview` accepts `{ "projectId": "..." }` and returns that project's identity, file IDs/kinds/sizes/SHA-256/status/proof labels, issue-plan metadata, and structural record counts.

Both tools are read-only. They do not return manuscript body text, source filenames, source bytes, previews, or binary assets. Ownership is enforced by resolving a snapshot through its project ID and including owner IDs on child records. Inputs are strictly validated; unrecognized tool names are rejected by MCP dispatch.

Results fail closed when they exceed fixed caps: at most 100 projects per list, 200 files per project overview, and 100 plans per project overview. No partial/truncated data is returned, so callers cannot mistake a partial list for a complete one.

## Trust boundary

The application is currently a single-user local app without general authentication or authorization. STDIO limits access to a client process that can launch or connect to this process, but does not authenticate the client or distinguish users who share the same OS account. Use only with MCP clients trusted at the same-user process level. Do not expose this service through a network proxy or shared host. Local filesystem permissions and the operating-system account remain the security boundary for stored projects.

No arbitrary filesystem access, shell execution, InDesign invocation, project mutation, save, export, or approval operation is exposed. The implementation does not claim user authentication, tenant isolation, or authorization beyond project-scoped repository lookup.

## Launch configuration

The STDIO entry point inherits its launcher's environment; it does not load the web server's `.env` file. Set `FOLIOWEAVE_DATA_DIR` explicitly in the trusted MCP client's server environment to select the same application workspace. Verify the returned project identity before use. Project names, publication names and issue titles are disclosed metadata and may identify unpublished work; trust the client accordingly.
