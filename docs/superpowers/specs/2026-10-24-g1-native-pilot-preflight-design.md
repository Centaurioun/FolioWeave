# G1 Native Pilot Preflight Design

**Status:** Synthetic-only preflight with a fixed child-process IPC boundary; native invocation remains disabled.
**Research date:** 2026-10-24.  
**Baseline:** `18a2f72c8a7a11c6cd45e841780bcff7eb9fa3b9`.

## Purpose

Prepare a narrow, reviewable boundary for a possible first owner-authorized InDesign read-only pilot. This work may inspect local application-bundle metadata without starting Adobe software, validate synthetic protocol messages, and author a static UXP command candidate. It does not load, install, invoke, or control InDesign; it does not create an authenticated host channel; and it does not enable inspection success or mutation.

## Current foundation and limits

The current G1 readiness path resolves source/derivative/job/plan authority from FolioWeave stores, creates a private byte-identical materialized IDML derivative, and verifies that exact path/hash/file identity through a fixed child process over stdio. The child receipt is `mock` and `hostContacted: false`. The G1.2 resolver can check filesystem facts and an adapter-provided target, but that does not prove what bytes a separate GUI application opened. Do not accept caller-provided host identity or promote a schema-valid `host-observed` JSON object to trusted evidence.

## Official API feasibility matrix

| Capability | Officially documented | Minimum/version statement | Pilot consequence | Confidence |
|---|---|---|---|---|
| UXP script | InDesign `.idjs` scripts are supported from InDesign 18.0; scripts run from the Scripts panel or UXP Developer Tool. | 18.0+ | A user-invoked script is possible for a future API smoke test, but not a persistent FolioWeave bridge. | High for published support. |
| UXP plugin | InDesign UXP plugins are documented from 18.5. Manifest host uses `ID`; `minVersion` is a required x.y.z string. | 18.5+ | Use a single command candidate; pin the candidate floor to `18.5.0`. This floor does not certify all later host/API versions. | High for published support. |
| DOM API mount | InDesign DOM is host-specific and versioned; API availability depends on the host's UXP/DOM versions. | Release-dependent | Candidate runtime must report host and UXP version; do not infer compatibility from app version alone. | High for version coupling. |
| Open document enumeration | `app.documents` has `length`, `count()`, `item()`, `itemByName()`, `itemByID()` and collection methods. | DOM host version-dependent | Use a bounded indexed enumeration; never select `activeDocument`, first item, or frontmost document as a fallback. Runtime semantics still require later host testing. | High for listed API existence. |
| Document identity/path/state | `Document.id` is documented as a unique ID; `fullName` and `filePath` are `File` values described as full paths; `saved` means saved since creation; `modified` means modified since last save. | DOM host version-dependent | Report only these bounded identity/state properties. Adobe does not document ID lifetime, durable stability, canonical path semantics, or race-free reads; treat them as host assertions. | High for properties; low/unknown for continuity guarantees. |
| Host/UXP version | `require('uxp').host` and `.versions` are shown for host environment discovery; UDT displays version information for a connected running host. | Adobe host-info recipe says InDesign 18.5+, UDT 1.9.0+ for that recipe. | The offline inventory cannot establish running host/UXP version. Mark it `not-measured` until an explicitly authorized runtime observation. | High for documented discovery recipe, not current local version. |
| Script result | `script.setResult()` was added in InDesign 18.4. A result is ignored when a script is run from the Scripts panel; it returns to a caller using `app.doScript()` and to InDesign Server clients. | 18.4+ | Scripts-panel invocation lacks a documented result handoff to FolioWeave. Do not treat it as authenticated IPC. | High. |
| Script permissions | Script permissions are implicit/fixed. Adobe's manifest guide describes broad filesystem/network/launch permissions; its file recipe separately describes script access to `plugin-temp:/`, so exact script filesystem behavior is not fully consistent across pages. | Host/UXP-dependent | Do not choose `.idjs` as a least-privilege bridge. Candidate is a plugin with no declared permissions and no use of filesystem/network APIs. | High that permissions are fixed; exact filesystem interpretation remains unresolved. |
| Plugin permissions | Plugin permissions are explicit. `localFileSystem` supports sandbox/request/fullAccess; network and other permissions are declared. Omitted permissions default to no access. | Manifest v5 current in docs | Candidate declares no permissions: no filesystem, network, clipboard, process launch, or plugin IPC. DOM access itself is not capability-sandboxed; static review remains necessary. | High for manifest model. |
| Inter-plugin communication | Adobe documents communication among plugins loaded in the same host; it cannot invoke a plugin in another application. | Release-dependent | This is not a FolioWeave-to-InDesign control channel and does not establish authenticated external IPC. | High for documented scope. |
| Local application inventory | No Adobe API is required to read macOS app bundle metadata. Current InDesign app bundles may use binary plist format. | OS-specific | Use bounded filesystem reads of application metadata and, for binary plists, a fixed `/usr/bin/plutil` metadata extraction with fixed key/arguments, no shell and no Adobe process. Do not launch app, query process, send Apple Events, or inspect user documents. Report UXP runtime and host session unknown. | Local synthetic tests and one opt-in local inventory establish only bundle metadata, not proof of host runtime. |

## Sourced references

All sources below are official Adobe documentation; no third-party code or instructions are used.

- [UXP for Adobe InDesign](https://developer.adobe.com/indesign/uxp/)
- [UXP Scripts for InDesign](https://developer.adobe.com/indesign/uxp/scripts/)
- [Building your first InDesign UXP script](https://developer.adobe.com/indesign/uxp/scripts/getting-started/)
- [Scripts and Plugins](https://developer.adobe.com/indesign/uxp/introduction/next-steps/script-and-plugin/)
- [UXP API fundamentals and version coupling](https://developer.adobe.com/indesign/uxp/resources/fundamentals/apis/)
- [Document DOM](https://developer.adobe.com/indesign/uxp/dom/api/d/document/)
- [Documents collection DOM](https://developer.adobe.com/indesign/uxp/dom/api/d/documents/)
- [UXP script results](https://developer.adobe.com/indesign/uxp/scripts/tutorials/script-result/)
- [UXP manifest and implicit script permissions](https://developer.adobe.com/indesign/uxp/resources/fundamentals/manifest/)
- [InDesign UXP filesystem recipe](https://developer.adobe.com/indesign/uxp/resources/recipes/file-operation/)
- [InDesign UXP host information recipe](https://developer.adobe.com/indesign/uxp/resources/recipes/host-info/)
- [InDesign UXP plugin manifest](https://developer.adobe.com/indesign/uxp/plugins/concepts/manifest/)
- [InDesign UXP plugin command entrypoint](https://developer.adobe.com/indesign/uxp/plugins/tutorials/adding-command-entrypoints/)
- [InDesign UXP inter-plugin communication](https://developer.adobe.com/indesign/uxp/plugins/tutorials/inter-plugin-comm/)
- [InDesign UXP changelog](https://developer.adobe.com/indesign/uxp/changelog/)

## Selected approach

Select **a fixed audited child process with private stdio IPC** for the local synthetic worker boundary. The parent starts only the repository's fixed worker using the current Node executable, literal audited worker source, `shell: false`, a minimal environment, and inherited private stdin/stdout pipes. There is no shell, generic command interface, or network listener. This choice applies only to the synthetic worker and synthetic tests in this Goal; it does not connect to InDesign.

Each frame is bounded, single-line canonical JSON and binds `requestId` (the durable readiness job ID), fresh `sessionId`, one-use cryptographic nonce, request digest, parent PID, closed capability, and the full server-resolved target scope: project/document, source artifact/hash, derivative artifact/hash, issue-plan ID/version, catalog request digest, materialization ID/path/hash/size/device/inode/link count. The child response must echo the exact values and the parent rejects extra, missing, stale, replayed, or mismatched fields. Existing job idempotency and the durable worker-session journal prevent a consumed or uncertain job from being dispatched again after restart; the nonce is never persisted in clear text.

The local pairing boundary is the parent-created child handle plus private inherited pipes, parent PID check, and fresh challenge. It authenticates this synthetic child exchange only; it does not prove a human identity or an InDesign host identity. A Node child `close` event plus exit code/signal is OS-observed termination evidence for that child process. It is never evidence that InDesign stopped or that any GUI operation ended. Timeout, disconnect, or uncertainty retains the existing lock and job reconciliation state; there is no automatic retry.

The static UXP command remains an uninstalled, unexecuted host API candidate only. Its console output has a dedicated bounded `PilotStaticUXPReportSchema` and is classified `host-reported-unbound-untrusted`; it has no request/session/nonce binding. `PilotHostObservationSchema` is a separate synthetic request-correlated envelope and is not emitted by this plugin. The evaluator refuses to promote a valid static report into that correlated form. The candidate has no channel to the child process and will not be run in this Goal. A future owner-authorized host observation is a separate task. `.idjs` is not selected because its permissions are fixed/broad and Scripts-panel `script.setResult()` is ignored; OS automation is not selected because reviewed sources do not establish authenticated external host IPC.

A synthetic target match requires complete source and derivative before/after integrity snapshots matching the server-bound hash, byte size, device and inode identities. Missing evidence remains `not-measured`; incomplete/malformed or conflicting snapshots refuse. These caller-provided synthetic values never become host attestation, and all outcomes keep native dispatch and proof disabled.

## Exact targeting and evidence protocol

1. FolioWeave resolves the source, derivative, job and current issue-plan identity from the existing application-owned catalog; callers provide opaque IDs only.
2. The existing materializer creates and retains a fresh, private generated derivative and records SHA-256, byte length, path and filesystem identity in the existing artifact manifest. The parent starts only the fixed synthetic child and sends the exact job/source/derivative/plan/materialization identity over private stdio. The child may prove it read those exact bytes; it does not prove InDesign opened them.
3. A future owner manually opens only that generated derivative in a single-purpose InDesign session. The UXP candidate enumerates the bounded open-document collection and reports `id`, `fullName`, `filePath`, `saved` and `modified`; it never reads `activeDocument` or changes the host document.
4. A future verifier must compare exactly one host-reported document path with the approved generated derivative and bind the report to a fresh request/session/nonce and fixed probe digest. Same basename, duplicate ID/path, no match, multiple matches, unsaved/modified, unsupported/unknown API, stale challenge or any mismatch refuses.
5. For the synthetic worker, record the durable job/request identity, session/nonce digests, exact materialization identity, response digest, and OS-observed child exit status. A direct child exit is never promoted to InDesign termination or native-operation success. Any later host fields remain claims unless a separately reviewed authenticated channel binds the worker to the actual host process and result.

The protocol cannot prove that the GUI application parsed the same byte sequence whose path/hash FolioWeave measured. A path/hash before and after, host-reported path, document ID, worker PID, or script digest cannot independently close this TOCTOU gap. If exact opened-byte continuity is required, live inspection stays blocked until a documented, authenticated OS/host mechanism can prove it.

## Trust, status and stop conditions

- Offline bundle inventory proves only which bundle metadata was readable at that time; app running state, UXP runtime, license, permissions, and document inventory remain `not-measured`.
- Synthetic evaluation returns only a bounded `matched-untrusted-host-report` candidate or a refusal. Every result fixes `nativeDispatchAllowed: false` and `nativeProofAllowed: false`.
- Native capabilities stay inspect-only and are not reachable through production routing. No host request is dispatched by this Goal.
- Timeout, cancellation after dispatch, host crash, malformed/partial response, dirty-state change, identity drift, source modification, or uncertain host completion requires quarantine and reconciliation; no automatic retry or cleanup.
- No human identity is verified by the synthetic process-pairing boundary; native inspection dispatch and mutation remain disabled until a separate trusted host/identity protocol is reviewed.
- Real native inspection and mutation remain **NO-GO**. Preflight may be **BLOCKED — NATIVE HOST NOT VERIFIED** even if synthetic tests pass.
