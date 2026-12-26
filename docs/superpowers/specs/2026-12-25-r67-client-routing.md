# R67 client routing design

## Scope and alternatives

The R66 client stopped on an unidentified notification while awaiting `config/read`. Its payload and method were not retained. This design does not infer what it was. A request-scoped allowlist leaves gaps between requests; a generic generated client would expose unnecessary operations. Choose one continuous, bounded session reader with one pending request, strict response correlation and a version-pinned lifecycle policy.

## Contract

Classify responses, notifications and server requests before routing. Validate known notification parameters and identity against the pinned generated schema. Permit only explicitly reviewed lifecycle messages; unknown, malformed, conflicting and out-of-stage messages fail closed. Never answer a server request or extend a deadline on notification. Bound frame size, notification count and bytes, correlation, cancellation and shutdown. Record only fixed method classes, stage, validation/refusal outcome, shape, size and bounded correlation; never echo peer strings or payloads.

Preserve the R66 executable pins, synthetic-only sandbox, private journal, launch gate, permission checks and no-signalling rule. R67 uses a durable private campaign with at most three consumed reservations; later invocations require a distinct corrected candidate and a stored independent review bound to that candidate and the prior terminal receipt. A pending or uncertain attempt blocks further use. The old R65/R66 attempts remain consumed.

## Verification

Exercise interleaving before and after responses, multiple notifications, lifecycle conflicts, unknown and malicious methods, server requests, wrong/duplicate IDs, limits, absolute deadlines, cancellation, process exits and cleanup. Synthetic fixtures are version matched and do not identify the unknown R66 notification. A real app-server session requires the R67 D6 gates and a durable single-use reservation. No model turn, external access, live credential, native operation or ordinary profile is in scope.
