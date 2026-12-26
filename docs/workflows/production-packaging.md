# Production and operator packaging

FolioWeave's production Node entrypoints are built into `dist-server/` by `bun run build:server`; `bun run build` builds both the browser assets and those Node bundles. Generated `dist/` and `dist-server/` output is not committed.

The production package keeps the server and supported local operator commands on plain Node entrypoints: `start`, `mcp:stdio`, `backup:local`, `authority:provision`, `native:recover`, and `native:approval-key:init`. A production-only dependency install therefore does not need the TypeScript source runner. Developer, pilot, qualification, lint, and test scripts that execute source files still require a full development install.

`native:approval-key:init` is an explicit administrative setup command. It initializes the local approval HMAC trust-root file for a supplied data root. It is never invoked by package installation or application startup. Keep it available as a separate built command, and preserve the initializer's private-file, non-overwrite, and configured-key conflict checks. Tests use synthetic temporary roots and must not initialize a real user trust root.

`authority:provision` remains a separate explicit operation requiring the existing canonical private empty directory and the confirmation flag. `native:recover` remains an explicit reconciliation operation. Building or installing the package does not invoke either command.

The Node bundles still rely on the project distribution containing the static browser assets and native channel/host files at their documented paths. A successful production-only dependency install and local smoke check do not establish deployment qualification or native InDesign compatibility.
