# Goal A3.5 — Zero-Document Host Transport Discovery Design

**Status:** User-authorized offline implementation design; live InDesign/UXP execution remains NO-GO.
**Baseline:** `36dab81def6894c444305d1ba6c6ccfa7773ab3b`.

## Intent

Add a separately versioned local channel that can observe whether a synthetic UXP client can submit one bounded report while InDesign claims to have zero open documents. The report is transport evidence only. Host/runtime names, versions and zero-document count are untrusted claims; they do not establish loaded plugin identity, native inspection, document state or proof.

## Goals and exclusions

- Fixed protocol `folio-native-host-discovery-v1`, capability `discover-host-runtime`, classification `uxp-transport-discovery-untrusted-v1`.
- Independent strict ticket/report schemas and credential lifecycle. Stage 0 and Stage 1 tokens, capabilities and evidence cannot be substituted.
- Explicit local opt-in, numeric loopback only, exact Host/Origin checks, no CORS, bounded request/rate limits, one-use random bearer, durable credential digests, restart fail-closed reconciliation.
- Separate candidate requires exactly zero documents, reads no document properties, makes one click/one request and does not retry.
- All proof and inspection/mutation flags stay false; result says document inspection not performed and native proof unavailable.
- No Adobe runtime, plugin installation/load, document open/read/write, pilot command, real ticket, native request, source identity claim, or Stage 1 behavior change.

## Approaches

1. **Extend Stage 1 schemas/session:** Reuses the HTTP endpoint but couples protocol authority and permits accidental ticket/evidence interchange. Rejected.
2. **Create a new listener or transport:** Provides separation but adds listener lifecycle and port/CORS complexity without a measured need. Rejected.
3. **Dedicated Stage 0 contracts, session journal, service and route on the existing loopback Express listener (selected):** Keeps transport infrastructure small while enforcing distinct protocol literals, one endpoint/capability and an independent durable state machine. This matches the current app and preserves Stage 1 behavior.

## Security and state model

Activation is unavailable unless an explicit local opt-in is configured and the local owner pairing check succeeds. It creates a random 256-bit bearer token; only SHA-256 credential digests are durable. Credential lifetime is at most 60 seconds. The report request consumes the credential before parsing/validation. One per-session in-flight promise prevents concurrent requests; later attempts are replay. Rate limits and byte/depth/node bounds are applied before any success state. Exact numeric-loopback Host and exact same-origin Origin are required; absent, `null`, malformed, wildcard, mismatched or non-loopback origins fail. No `Access-Control-Allow-Origin` is emitted. `OPTIONS` is refused without CORS/preflight negotiation.

The private append-only state journal is created with restrictive permissions and fsync/atomic replacement. Any startup recovery ambiguity, corrupt record, failed persistence, missing journal after prior activation, or interrupted request prevents accepting reports and reports reconciliation-required. A possibly dispatched request is never retried automatically. The service stores only protocol/session/request IDs, expiry/state and credential digests; reports are not persisted. Logs contain fixed refusal reasons and correlation IDs only, never credential or body.

## Contract boundaries

The report carries only protocol/correlation fields, the fixed capability, bounded claimed host name/version/runtime version, `openDocumentCount: 0`, timestamp, transport outcome, and evidence/coverage limitations. Strict schemas reject all extra fields. Document paths/names, IDs, editorial content, hashes, source/derivative identifiers, inspection assertions and proof assertions are structurally unavailable. A report with nonzero document count or host/runtime claims that mismatch the owner-approved expected values is refused.

## Candidate and UI semantics

The new candidate lives beside the existing document-identity candidate, with fixed manifest permission `http://127.0.0.1:3000`. It verifies `app.documents.length === 0` inside one guarded read; if collection/count access throws or differs from zero, it refuses before fetch. It reads only `host.name`, `host.version`, and `versions.uxp`, with bounded primitive values. One deliberate button click permits at most one fetch; no retry is offered. Source hashes identify reviewed candidate source files only and never establish what Adobe loaded.

Any FolioWeave result view labels transport observed/not observed, host version CLAIMED, native document inspection NOT PERFORMED, and native proof NOT AVAILABLE. It cannot alter editorial/proof state or set any native capability true.

## Validation and review

Add synthetic session, protocol, HTTP, static-candidate, negative-matrix and restart/persistence tests. Keep Stage 1 channel tests and all existing suites unchanged and passing. Record six evidence-driven refinement cycles, with a separate read-only security review. The delivery is READY FOR SEPARATE OWNER REVIEW only. Runtime permission/Origin/CORS behavior, actual UXP compatibility and loaded-plugin identity remain unmeasured.
