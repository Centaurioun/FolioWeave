# R67 read boundary

The host wraps its supplied transport before connecting the MCP SDK. Only the
initialization exchange, ping, tool discovery, four read tools and cancellation
are admitted. Tool arguments are checked before dispatch. The read service
continues to resolve live identity and grants before source access and before
disclosure.

The boundary limits UTF-8 messages to 40,960 bytes, requests to 2,048 bytes,
responses to 32,768 bytes and fixed protocol errors to 512 bytes. It limits
nesting to 16, traversal to 2,048 items, IDs to 128 UTF-8 bytes and active
requests to 16 with a five-second deadline. Canceled IDs are retired for the
connection. Malformed uncorrelatable messages close the connection. The
stdio transport in read-boundary-stdio.ts is a synthetic test adapter only.
No production stdio entrypoint is wired or qualified by this change. The
protected read host path is authenticated Unix IPC, which retains its existing
length-prefixed framing and host wrapper. Do not attach an unbounded SDK stdio
transport to this host and claim pre-parse byte protection.

The SDK discovery metadata is retained. Successful tool responses are checked
against the domain result and requested identity. Raw SDK errors are replaced
with fixed protocol errors. No production endpoint is registered by this work.

Synthetic tests cover malformed input, frame limits, discovery, correlation,
cancellation, concurrency and error containment. Existing host and local IPC
regressions and TypeScript checking were also run. No native application,
external provider or production credential was exercised.

## Trust and scope

The SDK and the registered static tool discovery metadata are trusted code.
The boundary projects discovery fields but does not independently canonicalize
nested JSON Schema metadata or claim containment of a malicious SDK. Tool
results are independently projected from the strict domain schema. RPC IDs
are echoed for correlation, subject to their byte bound. The read service
remains responsible for authorization and live grant checks.

## Integrated synthetic qualification

At b6ce5cb3a4a6c2b8015f7f49b60b9723184440d5
(tree e6f3526a3f735cb7c096ffa1f9bbae914a81776f), the following focused
regression selection passed 65 tests, with zero failures or skips.

```sh
./node_modules/.bin/tsx --test \
  tests/r67-mcp-boundary.test.ts \
  tests/r64-mcp-host-concurrency.test.ts tests/r64-mcp-protocol.test.ts \
  tests/r64-mcp-session-authority.test.ts tests/r64-mcp-wire-bounds.test.ts \
  tests/r64-readonly-mcp.test.ts tests/r65-ipc-auth.test.ts \
  tests/r65-ipc-bridge.test.ts tests/r65-ipc-cancellation.test.ts \
  tests/r65-ipc-frames.test.ts tests/r65-read-grant-bound.test.ts \
  tests/r65-read-source-work.test.ts tests/r66-mcp-output-schema.test.ts
npm run lint
git diff --check c6e644f7d07546173fe8bef410967950529b704a..HEAD
```

TypeScript and the diff check passed. IPC tests used temporary local Unix
sockets and synthetic credentials. This selection does not establish full
repository qualification, production deployment or external provider behavior.
