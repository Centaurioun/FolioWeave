# R64 read-only MCP implementation plan

Authority: R64 / Exchange 0149, after verified #104 and #105 integration at f5d34b735930c52d8029fc00b73be3f6f3867a91. The accepted R63 design selects a thin adapter over a shared authoritative query service. Direct repository initialization can write, and opening the existing SQLite authority can write; neither is a safe MCP startup path. An independent MCP database would create a competing authority. Use an injected, authenticated host channel and a noninitializing projection from the already running owner. Refuse missing or unqualified dependencies. This work grants no production registration or native authority.

## Shared contract

`src/server/mcp/read-contract.ts` fixes strict request/result schemas, identity binding, scoped projections and size limits. Identity is resolved through a trusted host channel, never tool arguments. Snapshot revision and binding must match; errors omit identity. Oversized lists are refused rather than truncated; no pagination is advertised. The host must provide already initialized read projections. A missing job projection is unavailable, never an inferred success.

## Tasks

1. Write focused synthetic contract and service/adapter tests first. Run them and record expected failures for the missing implementation.
2. Implement `read-service.ts` and `read-repository-projection.ts` in the service worktree. Enforce capability, identity, scope, ownership, schema and output size. Project only safe fields from an already initialized repository; consume only a trusted optional job projection. Never initialize a repository or open an authority database.
3. Implement `read-adapter.ts` in the adapter worktree. Register only the four read tools on the pinned SDK, validate strict inputs/results, bound compatibility text, and accept only the trusted query client. No production launcher or registration changes.
4. Integrate focused tests and run actual SDK synthetic initialization, discovery and calls. Exercise missing dependencies, invalid identities, cross-scope access, response limits, unknown status, concurrent clients and restart/disconnect, and filesystem nonmutation.
5. Preserve every reviewed candidate in Git history. Six sequential independent reviews cover persistence, identity, disclosure, protocol, concurrency and integrated scope. Record each commit, critic, findings and fixes; perform separate final verification.
6. Run complete unit/contract/security, typecheck, build and Chromium E2E; record measured synthetic discovery/result bytes, latency, RSS and tokenizer limitations. Publish a separate Draft PR, verify exact-head hosted CI, and request Co-Owner review. Do not merge.
