# R67 isolated Codex client qualification

Baseline: `c6e644f7d07546173fe8bef410967950529b704a` (PR #109 merge).
The client and MCP boundary tracks are independently reviewable. This track
uses a fixed synthetic identity, a private isolated app-server environment,
and the existing authenticated local IPC bridge. It does not register a
production server, start a model turn, or authorize native publishing.

## Design and evidence

The pinned Codex schema inventory identifies the possible notifications and
server requests; it does not establish the identity of the unknown R66 event.
The router keeps one reader across request boundaries and accepts only the
probe's narrow thread lifecycle. Unknown events, requests, duplicate or wrong
IDs and unsafe transitions fail closed. Frames, total bytes, fragments,
notifications, deadlines and cleanup are bounded. Public diagnostics contain
fixed fields and codes, never peer payloads.

The CLI checks the pinned native esbuild executable and the independently
recorded minified bridge digest. The launcher checks its own bridge pin,
fixed synthetic inputs, a genuine single-use journal and an issuer-bound
durable campaign claim. The campaign allows at most three claims; a retry
requires a distinct candidate and a separately recorded review tied to the
previous terminal receipt. Pending and uncertain outcomes hold the campaign.

## Sequential Builder–Critic cycles

The lead integrated the builder's isolated commits. The independent client
critic did not implement the changes. All delegated agents used GPT-6 Luna
Medium. The following identities are the integrated lead commits unless noted.

| Cycle | Candidate / disposition |
| --- | --- |
| 1 — architecture and inventory | `3cc0e73301bfdcc4735cce5218da90af323b333b`: lifecycle policy too broad. Corrected at `9ca9e085574827991b7ec3bf46e71a8924304f26`; critic closed finding. |
| 2 — routing and lifecycle | `9ca9e085574827991b7ec3bf46e71a8924304f26`: shutdown lacked global deadline/cancellation. Corrected at `46ee95d22fbaacd3a64d62aa7ff8ecbc3bf17f7f`; critic closed finding. |
| 3 — disclosure and bounds | `c44e4c8f4280bed3c3416ae337e0cc19ac4c6d41`: bounded geometric buffer, fragment cap and redaction regressions; critic passed. |
| 4 — adversarial matrix | Builder `14a59a351a397c816000be2a7a8c9553ae79b3fb` expanded fault cases. Clock test correction integrated at `d782fc7698cf23f29e0c291e0a48a4df20017fd2`; critic closed the timing finding. |
| 5 — isolation, reservation and cleanup | `d782fc7698cf23f29e0c291e0a48a4df20017fd2`: candidate reuse and bridge provenance findings; journal and scenario binding strengthened. Corrected at `a3af45e2df41a48ec074fb91a8cf7c371ef80918`; critic closed findings. |
| 6 — integrated review | Builder reviewed `a3af45e2df41a48ec074fb91a8cf7c371ef80918` and reported 47/47 focused tests. Independent final verification is recorded separately. |

The reviewed tree at `a3af45e2df41a48ec074fb91a8cf7c371ef80918` is
`f9e1ec31cdf63c93c80976212537d599cb0f1bc0`. The combined focused router,
probe and reservation selection passed 56/56 and TypeScript checking passed.
The private review record is an OS-user attestation, not cryptographic proof
of reviewer identity. The pinned executable and bridge rely on the trusted
host and source pin; same-user filesystem races and processes escaping the
observed group remain outside the attestation. Private roots and journals
are retained for inspection. Homebrew library contents are trusted host inputs.

## Final verification amendment

The separate final verifier found that an event-loop delay could let an
expired response beat its timer. The lead reproduced the failure with a
deterministic clock test, then added a monotonic deadline check. The verifier
confirmed the correction at `b7cd74960b2ae3eaf8ea45bf8ee46a63cb5ee3ce`
(tree `de9c9216ab3c74bf77f380f4c53fbdaefae688cf`): 57/57 focused tests,
TypeScript and baseline diff check passed. The campaign directory was absent
at the verifier's existence check. The verifier did not run a real client.
This documentation amendment does not change the reviewed source.

The canonical suite passed 1,315/1,315 on the corrected source. The local
production build and 24/24 Chromium E2E passed on the preceding source; the
deadline correction changes only the probe router and its synthetic test.
Exact-head hosted CI is required after publication.

## Attempt 1 — failed, closed

The authorized isolated synthetic invocation ran at
`7dbd88b60c191c85ec8fffac4452135d218c8012` (tree
`c12a8cd8c0fde18d2a017dc7842febe9be7489a4`). Sandbox canaries passed.
Initialization completed; request 2 (`config/read`) stopped on
`unexpected_notification`. The rejected method was not captured, so its
identity and legitimacy remain unknown. This exposed a gap in the R67 D3
diagnostic classification. No subsequent request was sent.

The preflight and app-server journal groups both recorded closed, exit 0,
no signal; a read-only signal-0 check found both groups absent. Journal SHA-256
`9507ab0fbe9e4548d7e170ba6c8e63e72abecb943463289056725a6186694ccf`.
The durable terminal receipt is failed / `PROBE_FAILED`, SHA-256
`13726f7532c8ec512e7f519d141d1fb1379d7b24d524162e63cf231d384fc0e5`.
One of three R67 claims is consumed. No raw payload or method was retained.
The next candidate adds bounded, pinned-contract diagnostic classification;
it does not infer or permit the unknown event. A second invocation requires
targeted independent review and fresh preflight.

## Attempt 2 — failed, closed

The corrected diagnostic candidate `b6def9e154644f8074574de12e9d171091f236c2`
(tree `e5de5a27cda32fde628d2857af5adfc8ebb74fa9`) passed the independent
targeted review and 1,322 local canonical tests. Review receipt SHA-256:
`a095b35ef9750d042211bb1516a2c3dbfd43fc043d8d866518dc545f8d0f1505`.
The second isolated invocation again stopped during `config/read`. The bounded
diagnostic identified `remoteControl/status/changed`, notification, object
parameters, 216 encoded bytes, lifecycle disallowed. The payload and status
value were not retained. No identity, endpoint, or permission was adopted.

Sandbox canaries passed. Both journal groups closed with exit 0 and no signal;
read-only signal-0 checks found both absent. Journal SHA-256
`3be1876c6c96cf49a177bc4cb91e4990a055ce7072d5e592e17772b4a6523085`.
Terminal SHA-256 `186db28413280033a1d29840d3f1cc252c797efa21f249029f2d8060327a0e2b`;
sanitized stdout SHA-256
`77e0fb599c7b6cce8beb35d37a2a009851e921dd2e70c6a3b77704a17ee8d292`.
Two of three claims are consumed. The pinned schema defines `disabled`,
`connecting`, `connected` and `errored`. A final correction may admit only a
strictly validated disabled notification in the observed configuration stage;
all other states, malformed messages and duplicates remain outside the permitted
lifecycle. Notification identity fields must never be adopted as authority.

## Attempt 3 — failed, closed; budget exhausted

The independently reviewed candidate `7e7e75462d8666c765fa67a6efe4ca31d4951389`
(tree `3d5abc4afa274eedeed5466b126f27a3e6c05d8c`) passed 70 focused
tests, 1,328 canonical local tests, typecheck, build and 24 Chromium E2E.
The targeted critic and separate final verifier passed. Review receipt
SHA-256: `ef7b214cffe7f3cb1f10994e377f49f8e67e7de54f40d1fcd6ee7709bd6e6ec0`.

The third isolated invocation passed sandbox canaries and initialization.
At request 2 (`config/read`), the known notification
`remoteControl/status/changed` failed strict parameter validation before the
response. The notification was permitted in this lifecycle, but its
parameters did not meet the narrow validated disabled form. Only the bounded
diagnostic was retained; the offending field and actual status are unknown.
No subsequent request or model turn was sent.

Run `9a0ae20f-3fa3-46b3-b109-1c1e05155b10`: both preflight and
app-server groups recorded closed, exit 0, no signal; read-only signal-0
checks found both absent. Journal SHA-256
`730a420136f9262dbd154768cf07229f22feae7e1509dcaaedb9c5dcd5503e6a`;
terminal SHA-256 `1caaeb324f944247c07e0361e63591e44fca74da47870eb392d3ea1f9cf4a02b`;
sanitized stdout SHA-256
`722da342995c17e9c28d1dcea6e6c053f1c9d019068d692b94a1587be79677c4`.

Disposition: `FW_MCP_CLIENT_03_INTEROPERABILITY_UNRESOLVED`. Three of three
R67 claims are consumed. No further invocation or refund is authorized by
R67. The failure remains closed and fail-closed; static schema compatibility
does not establish live interoperability. No native or production dispatch
occurred. A subsequent ruling must define any new scope.
