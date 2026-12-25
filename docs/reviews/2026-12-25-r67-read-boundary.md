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
