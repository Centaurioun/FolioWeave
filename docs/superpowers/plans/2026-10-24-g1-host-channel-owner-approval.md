# G1 Local UXP Host Channel Owner Approval Packet

> **Superseded:** this earlier review packet predates the one-shot owner activation route and contains stale source hashes. Use [the current first live communication pilot packet](2026-10-24-g1-first-live-communication-pilot.md) for measured hashes, current activation steps, and authorization boundaries. It is still true that no live test is authorized.

## Proposed authorization

**No live InDesign test is authorized by this packet.** The current candidate may only be reviewed statically and exercised with the synthetic Node test client. Enabling the production route, installing/loading the plugin, or contacting an actual InDesign process requires a separate explicit owner authorization after UXP compatibility is verified.

## Candidate boundary

- Transport: one UXP-initiated HTTP `POST` to `http://127.0.0.1:3000/api/native-channel/report`.
- Listener: existing FolioWeave Express server, bound by `startServer()` to numeric loopback `127.0.0.1`; no additional listener.
- Production state: no active credential exists at normal startup. A paired owner must explicitly request a one-job, one-use ticket; report credentials and sessions remain in-memory and expire within 60 seconds.
- Manifest: UXP v5, InDesign host `ID`, minimum host `18.5.0`, one panel entrypoint, one network permission `http://127.0.0.1:3000`.
- Allowed read-only calls: `app.documents.length`; if exactly one, read document `id`, `fullName`, `filePath`, `saved`, `modified`; read `host.name`, `host.version`, and `versions.uxp`.
- Prohibited: opening/closing documents, reading story or page content, changing metadata, saving, exporting, executing arbitrary code, or issuing native commands.
- User gesture: the panel does not send on load; the owner pastes a short-lived ticket and clicks “Send one report”. The panel sends at most once and does not automatically retry.

## Pairing and revocation

1. The FolioWeave owner first completes the existing local pairing flow and obtains a successful synthetic readiness job for a disposable derivative.
2. The owner issues a one-use ticket scoped to that exact job, project/document, source and derivative hashes, issue-plan version/digest, materialization identity/path, candidate source digest and two read-only capabilities. The ticket expires within 60 seconds.
3. The owner manually pastes the returned ticket into the candidate panel and clicks the send button. The application pairing secret is never placed in the plugin or ticket.
4. The owner may revoke an unused session through the paired same-origin route. After delivery, refusal, expiry, or uncertainty, the session cannot be reused. The paired owner can inspect the durable state through the status route; an ambiguous send requires reconciliation and a new readiness job/ticket, never an automatic retry.
5. Restart drops the in-memory bearer credential. The existing durable journal records only credential/nonce/scope/plugin/response digests and marks incomplete sessions for reconciliation.

The current pairing is possession of a configured local secret. It does not verify a person's identity, OS account identity, Adobe signature, plugin installation, running InDesign process, or host truth. `Origin` and `Host` checks are browser attack-surface controls, not authentication.

## Candidate identity and versions

- Candidate manifest ID: `com.folioweave.native-host-channel-candidate`, version `0.1.0`.
- Source hashes are maintained only in the current packet; historical hashes in this file are stale and must not be used for verification.
- Candidate source digest is calculated and bound to a ticket at issuance; it is a digest of local source bytes and does not attest the executing plugin package.
- Minimum InDesign version declared: `18.5.0`.
- Minimum UXP version accepted by the synthetic server: `7.1.0`.
- No actual InDesign/UXP compatibility, loopback access, domain-with-port permission, or CORS behavior has been verified. Official documentation supports general UXP networking and manifest permissions, but not these exact loopback runtime details.

## Evidence interpretation

The channel can establish that a one-use bearer credential matched a server-issued session, that a bounded report echoed the session/scope fields, and that a paired local owner initiated the request. Reported host/document fields remain untrusted claims. A valid report does **not** establish Adobe process identity, plugin authenticity, independent host observation, source-document integrity inside InDesign, or native proof. All responses keep `nativeInspectionAvailable`, `nativeMutationEnabled`, and `nativeProofAllowed` false and report zero native command dispatches.

## Stop, failure and recovery

Close the panel and revoke any unused session. On timeout, network error, panel reload after send, server restart, process exit, or any uncertain outcome: do not retry the same ticket. Inspect the paired session status and durable journal. If state is dispatched/unknown/reconciliation-required, stop and request human reconciliation before issuing a new readiness job and ticket. Worker process exit is not evidence that InDesign stopped.

## Requirements before a future live pilot

- Separate explicit owner authorization naming the exact synthetic derivative, host/version, plugin build digest, duration, and observable stop condition.
- Verify the candidate is installed through the intended supported UXP workflow and matches the reviewed package/source digest.
- Establish in an authorized controlled environment that InDesign supports the exact loopback URL, port-qualified permission, request method, and Origin/CORS behavior; do not relax CORS broadly to make the test pass.
- Confirm the disposable derivative is the sole open document, saved, unmodified, and contains no private source material.
- Capture paired server journal evidence and plugin UI outcome; preserve unknown outcomes without retrying.
- Keep mutation, save/export, content extraction, and native proof disabled.

## Official Adobe documentation consulted

- [InDesign UXP network recipe](https://developer.adobe.com/indesign/uxp/resources/recipes/network/)
- [InDesign UXP manifest](https://developer.adobe.com/indesign/uxp/plugins/concepts/manifest/)
- [InDesign UXP entrypoints](https://developer.adobe.com/uxp/guides/explanation/concepts/entrypoints/)

These sources establish general APIs/manifest capabilities only; they do not establish the loopback behavior listed above.
