# G1 Native Host Readiness — Trusted Local Catalog and Synthetic Worker

## Goal

Build the missing local readiness infrastructure for a future read-only native inspection pilot: application-owned target resolution, a safe `.idml` derivative path, exact byte identity at a controlled worker handoff, an authenticated local child-worker lifecycle, and a strictly bound response receipt. This gate does not connect to Adobe InDesign and does not enable native inspection success or mutation.

## Current baseline

- `LocalArtifactStore` stores immutable artifacts as private `.blob` objects and verifies size and SHA-256 on reads. It has no native-openable path or materialization provenance.
- `NativeJobStore` is the durable hash-chained job authority and recovers interrupted active jobs to uncertain/reconciliation states.
- `EphemeralProjectRepository` owns the current project/file/plan maps in process memory. Missing state after restart is unavailable and must not be reconstructed from request/job data.
- G1.2 `resolveNativeTarget` checks metadata and filesystem identity but accepts a caller-constructible `TrustedTargetEvidence`; no app-owned catalog invokes it.
- There is no authenticated native worker or host inventory. The local inspector deliberately refuses a host-observed claim as success.

## Options considered

1. **In-process synthetic adapter:** low complexity, but does not exercise process identity, pipe framing, exit observation, cancellation or worker restart behavior.
2. **Loopback worker listener:** permits independent clients but introduces a listener, browser-origin and credential surface without establishing host identity. Excluded by the small local readiness scope.
3. **Fixed spawned synthetic child over private stdio (selected):** the application creates one bounded worker process with a fixed read-only protocol and no user-supplied executable, script, listener, or host command. The child opens the exact materialized file by path with no-follow semantics, hashes the bytes read from that file descriptor, and returns a bounded receipt bound to a fresh challenge, request digest, worker session and file identity. The parent observes the actual child exit. The worker has no network or native-host capability and always labels its receipt `mock` with `hostContacted: false`.

The child process is a synthetic handoff verifier, not an InDesign bridge. Its successful receipt proves only that the spawned FolioWeave worker read the expected bytes from the materialized file. It cannot prove which bytes a later GUI application opens.

## Architecture

1. A server-owned `TrustedNativeCatalog` accepts only opaque project/file/artifact/plan/job selectors. It loads artifact metadata and bytes from `LocalArtifactStore`, jobs from `NativeJobStore`, and current file/plan/report state from `EphemeralProjectRepository`. It checks project consistency, unique source-to-file hash mapping, derivative lineage and successful job result membership, current plan version plus canonical digest, structural IDML validity, and active artifact/materialization state. No request path, evidence object, host state, or AI-produced metadata is trusted.
2. If current project/plan state is absent, stale, ambiguous or inconsistent, catalog preparation refuses. Plan authority remains process-local; restart does not recreate it from a request or journal.
3. `NativeDerivativeMaterializer` copies verified derivative bytes to a fresh generated `.idml` path beneath a private workspace. It validates the archive before writing, uses private directory/file modes, exclusive temporary creation, fsync, atomic no-replace publication, no-follow reads, one-link checks, and verifies content and `(device,inode)` before recording provenance in the existing artifact manifest. Existing metadata remains readable through additive optional fields. It never alters source or `.blob` bytes.
4. Materialized paths are retained by default and are never automatically cleaned while a worker, native host, uncertain job or unresolved state could reference them. This gate does not introduce a competing materialization database or perform broad cleanup.
5. A fixed child process uses private stdin/stdout pipes. Each child session accepts one request with a fresh random nonce, exact job/request digest, capability allowlist, deadline, target artifact identity, and bounded payload. The parent validates the complete response against session, nonce, request, path-derived file identity, digest and deadline; it then observes process exit. Replayed, late, malformed, mismatched or disconnected responses cannot produce success or automatic retry.
6. Worker lifecycle fields are persisted in the existing `NativeJobStore` journal. `running` recovered after process restart becomes `unknown-outcome` and then `reconciliation-required`; process disappearance alone never means failure or safe retry. Synthetic success is represented distinctly from host inspection and carries no native document ID or native proof.

## Trust and privacy boundaries

- The Express route, if added, accepts only IDs, expected plan version and an idempotency key; it requires same-origin loopback and a live `LocalPairing` session. Caller paths, `TrustedTargetEvidence`, host inventories, PIDs and bytes are rejected/ignored.
- Pairing proves possession of the configured local secret, not OS account or human identity. No native mutation or native inspection promotion is allowed on that basis.
- The project/plan repository is ephemeral. It is authoritative only in the current process and absent state fails closed.
- A same-UID local attacker may still race portable filesystem APIs or alter writable directories. Private roots, identity checks and atomic publish reduce risk but do not eliminate a malicious process with the same user privileges.
- This architecture does not prove exact file identity at a future InDesign open. Native host inventory, host identity, host-side file-open continuity, application version, and actual read-only side effects remain unverified. Real native transport is NO-GO.

## Non-goals

- No InDesign, AppleScript, JSX, ExtendScript, UXP, MCP server, private magazine document, or third-party tool is invoked.
- No native metadata extraction, edit, save, export, publishing or proof promotion is implemented.
- No general-purpose command or network worker interface is exposed.
- No new job or artifact persistence system is added.
- No project/plan database migration or G1.3 implementation is started.

## Acceptance boundary

Synthetic readiness may be marked GO only if catalog authority, byte-identical materialization, job/session lifecycle, private stdio envelope binding, refusal behavior, immutable-source checks, standard test inclusion, independent review and full verification all pass. This GO applies to synthetic local readiness only. Real InDesign remains NO-GO pending a separately approved pilot with a licensed host, authenticated host/session inventory, exact open-file identity continuity and demonstrated read-only side-effect behavior.
