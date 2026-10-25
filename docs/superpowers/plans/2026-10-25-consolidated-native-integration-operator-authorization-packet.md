# Consolidated Native Integration — Owner Authorization Packet

**Status:** Ready for owner review; **does not itself authorize execution**.
**Review baseline:** `cccdfe5a0a33abebcc3d82f0aaf78021f21bccd4`.
**Requested offline candidate:** current head of the attached PR; recompute every listed source hash at session time.
**Current disposition:** Stage 0 live transport **NO-GO pending owner approval and runtime tuple**; Stage 1 live identity **NO-GO**; A4 native metadata **NO-GO**.

This packet collects the exact offline candidate, allowed action, evidence limits, operator steps, stop rules, and owner decisions needed for a later single controlled UXP transport session. It does not authorize that session. Do not start InDesign or UXP, activate a ticket, open a document, or perform any Adobe action under the offline milestone.

## 1. Exact Stage 0 operation proposed for separate approval

One deliberate click from the reviewed Discovery Candidate while InDesign reports **zero open documents**. It sends exactly one `POST` to:

```text
http://127.0.0.1:3000/api/native-discovery/report
```

The request carries one owner-issued, one-use bearer ticket (maximum 60 seconds) and only these claimed values: correlation IDs, claimed InDesign and UXP versions, `openDocumentCount: 0`, capture time, `request-sent`, and fixed evidence limitations. The client reads only the document collection count and bounded host/runtime version fields. It reads no document properties or content and does not retry.

A successful server response establishes only an **untrusted transport observation**. It does not authenticate Adobe or the loaded plugin, verify a document, enable inspection, authorize mutation, create a proof, or satisfy any native publishing gate.

## 2. Candidate source identity

Hashes are for the reviewed source files only; they do not prove which package Adobe loaded. Recompute immediately before any separately approved session. Any mismatch means stop.

| Stage 0 discovery candidate | SHA-256 |
|---|---|
| `tools/native-inspector/discovery-candidate/manifest.json` | `a7114aa1aa64229e214883555d9b110370d4666527524728f63730371852abf7` |
| `tools/native-inspector/discovery-candidate/index.html` | `6bca57f677183bf40dfef52b0b9cdf96b156c3847af4862ef0ec706b5129e19a` |
| `tools/native-inspector/discovery-candidate/main.js` | `c0c74e95a2877b009a04e3645749cc0805d417fa78d5382aa82986698ea7330d` |

| Stage 1 channel candidate (not authorized in this packet) | SHA-256 |
|---|---|
| `tools/native-inspector/channel-candidate/manifest.json` | `bc25e69135df1ceabd57d19db7220721f9b57d9975cd98b506e60a52078fd8f6` |
| `tools/native-inspector/channel-candidate/index.html` | `768cd7b0ef96a9f15b30ac832550f5d05e7d97649dabad71f7238d9dc3fb3dce` |
| `tools/native-inspector/channel-candidate/main.js` | `cc6289550b4e2a2bb6461ec9e1bac68aa368918c380b41ae8eb860959ad3a57b` |

The Stage 0 manifest's sole network permission and the server endpoint are both `http://127.0.0.1:3000`. No wildcard or broader network permission is proposed. No `.ccx` package digest or loaded-plugin identity is available.

## 3. Runtime and HTTP facts that must be recorded by the owner

| Required value | Current value |
|---|---|
| Licensed InDesign version/build observed in the running host | **NOT MEASURED — owner to record** |
| UXP runtime version observed in that host | **NOT MEASURED — owner to record** |
| Host machine and OS/build approved for this session | **NOT PROVIDED — owner to select and record** |
| Exact Stage 0 candidate folder and source hashes rechecked | Listed above; **recheck at session time** |
| Loaded plugin/package identity | **NOT MEASURED / unavailable from this protocol** |
| Listener | Numeric loopback `127.0.0.1:3000` only |
| Expected request Host | `127.0.0.1:3000` |
| Expected request Origin | `http://127.0.0.1:3000` |
| Expected `Sec-Fetch-Site` | `same-origin` |
| CORS | No CORS negotiation; `OPTIONS` is refused with 405 and no allow-origin header |
| Exact UXP Origin, Fetch Metadata and CORS/preflight behavior | **NOT MEASURED** |
| Retry | None; an uncertain result is reconciled, never resent |

If UXP omits/mismatches Origin or `Sec-Fetch-Site`, if numeric-loopback permission matching fails, or if a preflight is required, the test stops. Do not broaden CORS, add wildcard permissions, change the endpoint, use `localhost`, another port, a proxy, or a LAN address to make it pass.

## 4. Preconditions before ticket issuance

All conditions must be observed and approved; a blank or unknown value means **NO-GO**.

1. The owner reviewed the exact final commit, PR diff, source hashes, local focused/full test evidence, hosted CI, GitGuardian result, and independent security review.
2. The selected machine, operating system/build, licensed InDesign version/build, and UXP runtime version are recorded and approved. Static bundle metadata is not a substitute for running-host observation.
3. The exact candidate source folder and hashes above match. The owner accepts that loaded plugin identity is not independently attested.
4. A dedicated FolioWeave instance is started on `127.0.0.1:3000` with `FOLIOWEAVE_ENABLE_NATIVE_DISCOVERY=1` and the already-configured local pairing secret. Do not print, log, place in shell history/arguments, or paste the pairing secret into UXP or evidence.
5. InDesign has **exactly zero open documents**. Confirm this before loading the candidate and again immediately before the click. If count access fails or count is nonzero, stop; do not select or close a document automatically.
6. The operator has a private evidence destination outside Git and hosted contexts. Record timestamps and safe lifecycle results only; never record the bearer, pairing secret, private document data, or local editorial paths in shared evidence.
7. The owner accepts that server policy may refuse this UXP runtime. The exact Origin, `Sec-Fetch-Site`, CORS, and permission behavior has not been measured.

## 5. Single-session operator procedure (future, only after separate approval)

1. Verify the approved host/runtime tuple and recompute the candidate source hashes. If any value is missing, conflicts with approval, or changed, stop.
2. Start the approved local FolioWeave instance on `127.0.0.1:3000` with discovery explicitly enabled. Do not start a second listener or change global CORS/security policy.
3. Pair through the local owner flow using the secret from the configured secret store, without displaying the value. Confirm the owner session is local and paired.
4. Confirm zero open documents. Add the reviewed candidate folder to the approved UXP workflow and use **Load once** only. Do not use Load & Watch, reload, install another package, change developer settings, or alter permissions.
5. Issue one ticket through the exact activation endpoint after recording the owner-approved host/UXP version strings. Keep the credential private and use it only in the panel.
6. In the panel, paste that ticket locally and click **Send one discovery report** once. The candidate must report refusal locally without network dispatch if zero documents or the version tuple cannot be verified.
7. Record the response class, session state, and timestamps privately. Do not copy the ticket, bearer, cookies, or local secret to logs or this repository.
8. Query the paired owner session status once to reconcile the terminal state. `accepted-untrusted` means only transport observed; `refused` means refusal; `reconciliation-required`, unavailable status, restart, or timeout means uncertain and the session stops.
9. Unload the panel and stop the local app after the terminal state is recorded. Do not issue another ticket during this session.

## 6. Stop and manual reconciliation rules

Stop immediately on nonzero/unknown document count, host/runtime mismatch, wrong candidate hash, unexpected request destination, missing/changed HTTP metadata, 405 preflight, any 4xx/5xx refusal, timeout, disconnect, panel error, process restart, journal/storage warning, second click, unexpected document access, or unknown session state.

Do not retry, resend, or replace a ticket until the owner has queried the durable paired session state and resolved it to a terminal record. On uncertain journal state or restart, preserve private evidence and leave the session unresolved; do not prune files or issue another ticket. Never treat a synthetic worker exit as proof that an Adobe process exited.

## 7. Stage 1 and A4 are not included in this live authorization

### Stage 1 document identity

Offline synthetic coverage is complete, but a report must remain untrusted. Current channel targeting is bound to its expected materialized derivative path. It does not yet provide an approved, durable lineage record for an InDesign-saved `.indd` derivative produced from source IDML. Therefore do not import IDML, save an `.indd`, export, or issue a Stage 1 document ticket under this packet.

Before a future Stage 1 session, an offline design must bind immutable source IDML identity (SHA-256, byte length, filesystem identity and authorized source ID) to a new non-overwriting `.indd` output identity (SHA-256, byte length, filesystem identity, path, operation/host/build/time and operator witness). A separate explicit owner approval must authorize that import/save action. The source is rechecked before and after; any drift stops. A later read-only ticket must bind to that exact approved `.indd` output, never to a same-basename or frontmost document.

### A4 read-only metadata oracle

Contracts and synthetic validation are implemented. The Adobe UXP adapter remains `not-configured`/`disabled`; no native Page, Spread, Story, TextFrame, geometry, threading, font, overset, or link measurements can be taken. A future A4 live session requires a separately implemented and reviewed read-only adapter, request-bound bounds enforcement, exact target/derivative lineage, and separate owner authorization. Never label synthetic values as native verified.

## 8. Owner decision and authorization record

Selecting any option is a separate owner decision; this document alone does not execute or authorize live action.

| Decision field | Owner entry |
|---|---|
| Approve Stage 0 zero-document, one-click transport report exactly as described | **Not approved** |
| Approved machine identifier | **Not provided** |
| Approved OS/build | **Not provided** |
| Observed licensed InDesign version/build | **Not measured** |
| Observed UXP runtime version | **Not measured** |
| Approved candidate source revision and hashes | **Not approved; recheck above at session time** |
| Acknowledgment: plugin identity and host claims are untrusted | **Not signed** |
| Acknowledgment: exact Origin/Fetch Metadata/CORS behavior is NOT MEASURED | **Not signed** |
| Session date/time and operator witness | **Not provided** |
| Owner signature / authorization record | **Not provided** |

**Current recommendation: NO-GO for all live Adobe actions.** Stage 0 may be reconsidered only after the owner fills and approves the tuple above. Stage 1 and A4 remain separately blocked as specified.
