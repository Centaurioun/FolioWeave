# G1 First Live Host Pilot Gate — Design

## Intent

Prepare the merged FolioWeave host channel for a future single, owner-authorized, read-only InDesign communication pilot without connecting to Adobe in this milestone. The deliverable makes one synthetic target reproducible, makes owner activation explicit and volatile, makes session terminal states observable, and gives the operator a precise authorization packet.

## Goals and anti-goals

- Keep the existing Express listener at numeric loopback and fixed child worker/private stdio IPC. Keep source immutable and use the current artifact, materializer, catalog and journal systems.
- Make channel activation one paired-owner action scoped to one successful synthetic readiness job, exact target, expected InDesign/UXP versions, fixed candidate digest and existing read-only capability tuple. The issued one-use ticket is the activation; it expires within 60 seconds and does not create a global switch.
- Persist only evidence digests and lifecycle in the existing job journal. Reconcile passive expiry while the current process can prove the session remained unused; treat lost ephemeral state or persistence ambiguity as reconciliation-required.
- Provide a repeatable CLI that talks only to an already-running local server, creates a hard-coded synthetic IDML fixture through existing routes/readiness, and writes a private local evidence manifest.
- Keep all reports untrusted; never promote them to host identity, native inspection, proof, or mutation.

No Adobe app or UXP runtime is launched, installed, loaded, opened, or contacted. No content extraction, mutation, save/export, general command runner, new listener, new durable store, or G1.3 work is in scope. No local evidence or bearer ticket is committed.

## Approaches considered

1. **Environment/test boolean or persistent config:** rejected because startup configuration can silently enable the channel and leaves a global activation state.
2. **Separate listener or activation daemon:** rejected because it creates a new network boundary and duplicates lifecycle ownership.
3. **Explicit paired-owner one-shot activation on the existing Express app (selected):** a same-origin, numeric-loopback owner route validates one readiness job and exact expected host/runtime versions, then issues one one-use ticket. The ticket creates a short-lived in-memory activation; existing journal records digests and terminal state. This keeps the current architecture and offers deterministic synthetic testing.

## Session state

The session manager remains capped at 256 retained entries. In the running process, status can observe an unused session expiry and append `expired` once. In-flight ticket acceptance is synchronized with status/revoke. A credential consumed before a failed journal append is not reported active: return a qualified reconciliation state, retain no retry path, and recover conservatively after restart. A restart with persisted `pairing-active` is ambiguous even after its deadline and becomes `reconciliation-required`; never infer that no request crossed the process boundary.

Each issued activation binds the exact owner-approved InDesign version and UXP version and the existing target/capability/plugin scope. Host version values remain claims; exact equality is correlation, not Adobe attestation. Normal startup has no active activation, and there is no environment variable or test-only bypass to create one.

## Synthetic fixture workflow

`pilot:prepare` uses only the existing local HTTP server and fixed `minimal-valid` synthetic IDML builder endpoint. It creates a fresh project, ingests one synthetic source, resolves the current issue plan, pairs using a locally configured secret held only in process memory, requests one synthetic readiness job, and records returned source/derivative/materialization/worker evidence. It writes a mode-0600 manifest under `.local/artifacts/g1-live-pilot/`. It never accepts a caller file/path or calls the UXP report route. A structurally valid fixture is not evidence of Adobe-openability.

There is no owner UI in this application. `pilot:activate` is the deliberate operator ceremony: it reads `FOLIOWEAVE_LOCAL_PAIRING_SECRET` from process environment, pairs to the fixed numeric loopback app, requires the exact confirmation phrase and owner-supplied InDesign/UXP versions, then calls the existing owner-only activation route once. It writes the returned bearer ticket only to a caller-selected fresh mode-0600 file under ignored `.local/artifacts/g1-live-pilot/`; it never prints or adds the ticket to evidence. The owner manually pastes that ticket into the reviewed UXP panel. Network failure after activation is an unknown outcome; no retry.

## Files and ownership

- `src/server/native-channel-session.ts`, `src/server/native-channel-service.ts`, contracts/protocol, `server.ts`: activation scope and lifecycle.
- `tools/native-inspector/prepare-synthetic-pilot.ts`, `tests/native-pilot-fixture-cli.test.ts`: bounded preparation command and synthetic integration tests.
- Existing channel/session/server/journal tests: expiry, concurrency, restart and write-failure regressions.
- `package.json`: register all new tests and CLI script.
- `docs/superpowers/plans/2026-10-24-g1-live-host-pilot-implementation.md`: executable task plan.
- `docs/superpowers/plans/2026-10-24-g1-first-live-communication-pilot.md`: final owner-controlled runbook and explicit authorization boundary.

## Decisions left to implementation

No unresolved choice changes the scope. Exact machine, installed InDesign version, UXP version and fixture IDs/path/hashes are unknown until the owner runs the preparation workflow; the packet must show placeholders/`NOT_MEASURED`, never invent those values. Adobe's exact loopback permission and CORS behavior remain a live compatibility blocker.
