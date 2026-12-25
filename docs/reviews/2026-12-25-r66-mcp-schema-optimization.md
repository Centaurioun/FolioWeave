# R66 D6: Tool specific output schemas

## Change

Each read tool advertises its own strict success variant and the existing
strict shared failure variant. The adapter still parses every result with
`ReadResultSchema`, checks the requested kind and IDs, bounds the encoded
response, and returns the same compatibility text and structured content.
Tool names, titles, descriptions and input schemas are unchanged.

## Evidence

Baseline: `cd768bdfe011edd1ab859b3a0a64f9067ec6118a`.
The focused SDK test constructs the former shared-schema registration and
compares it with the candidate over linked in-memory SDK transports. The
serialized UTF-8 byte length of the complete `tools/list` result was
24,793 before and 10,270 after (14,523 fewer bytes). This measures JSON
serialization, not model tokens, provider billing, latency or native clients.

Tests cover discovery metadata, successful responses and compatibility text,
shared domain failures, unexpected fields, wrong kinds and IDs, oversized
responses, invalid arguments and unavailable clients. Existing focused protocol,
wire-bound and synthetic client-process tests also passed. TypeScript
`tsc --noEmit --pretty false` passed after correcting a test type annotation.
No native host, live Codex session, dependency installation or provider
measurement was performed. These results qualify the local SDK behavior only.

Independent comparison also found an inherited SDK limitation: invalid inputs
with unknown keys produce SDK error text containing those keys, and a synthetic
65,536-character key produced a 65,703-byte error. The old and new registrations
returned byte-identical errors for all four tested invalid inputs; neither called
the query client. These SDK errors bypass the adapter's encoded-result size bound.
This remains a separate boundary to address before exposing the transport to
untrusted clients. D6 does not change or qualify that behavior.
