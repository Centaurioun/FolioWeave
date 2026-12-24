# R64 Track B — protected session experiment design

Task FW-R64-PROTECTED-SESSION-EXPERIMENT-DESIGN-01. Documentation proposal only, based on d35411e4f37c17ef2fbef3d1e3ef9f2d9701de60. No experiment, OS change, native dispatch, AppleEvent, permission prompt or client registration has been performed or approved by this document.

## Scope and entry gate

Question for the Owner — can a separately authorized, isolated synthetic session distinguish an observed modal block from transport uncertainty without touching a protected production session? This is a proposed experiment. The answer may remain unknown. R63 identifies a transport-discovery result as untrusted and incapable of native inspection or mutation. R61 requires independent denial of native launch and execute access during synthetic verification. Neither establishes a qualified native session.

Before D1, the Owner must name the operator, observer, abort authority, machine and OS identity, maintenance window, exact application and plugin versions and digests, disposable synthetic fixture and private evidence location. Record the permitted actions and expiry in a separate ruling. Require independent isolation of production roots, credentials, host lock and native capabilities. If native isolation cannot be demonstrated, stop. No source manuscripts, private documents, credentials, production paths or raw screenshots in shared receipts. Do not install software, alter permissions, send AppleEvents or launch a host under this design grant.

## D1 — Record the boundary

After separate approval, the operator inventories the approved disposable environment and records redacted identity, versions, fixture hash, permitted operations and expiry. The observer checks the isolation evidence against the ruling. Attempt a synthetic wrong-root and expired-ruling validation without contacting a host. Both must refuse. Stop on unknown ownership, unverified isolation, missing evidence or a changed identity. Retain only redacted receipts and hashes.

## D2 — Establish a non-native control

Use a synthetic in-memory observation harness with a fixed session ID and request ID. Feed one idle observation, one simulated modal observation and one missing response. Before the run, the ruling must set a finite timeout in milliseconds and the harness must use a controllable clock. Expect the idle input to yield OBSERVED_IDLE, the modal input to yield OBSERVED_MODAL, and no response at the timeout to yield UNKNOWN with the simulated lease retained. These are proposed harness labels, not claims about existing host responses. Record ordered events and timestamps. Assert no host calls and no write to a production root. Repeat with a stale request ID and malformed payload and require refusal with no successful observation. In the approved isolated harness, start the pinned synthetic launcher with a disposable root and a fake host endpoint. Verify process identity and the authenticated IPC peer against the ruling before sending the fixed observation. Attempt a wrong executable identity, wrong root, unauthorized peer, missing credential and replayed request. Each must refuse before reaching the fake host. Count received requests and confirm zero for refusals. Stop if peer authentication or isolation cannot be verified. This does not qualify the installed host or grant a native capability. Stop on unexpected dispatch or a false successful result. This step provides harness evidence only.

## D3 — Review the proposed protected host trial

The Owner separately decides whether a native trial is permitted. Require a disposable host environment, synthetic derivative with recorded hash, verified host identity, explicit approval for the exact read-only observation, a single exclusive host lease, and a tested abort and recovery plan. The D3 receipt must name the abort authority, exact permitted recovery action and operator, the evidence required to establish its successful rehearsal on the disposable environment, and the conditions for retaining and releasing the lease. Record the rehearsal receipt and its scope. Release requires verified reconciliation through the existing authority and evidence that the host operation has ended. Unknown outcome, unavailable proof or failed rehearsal retains the lease and requires manual escalation. If the exact action, rehearsal evidence or abort authority is unavailable, record NOT QUALIFIED and do not dispatch. Check the installed version against the approved scope. If any prerequisite is missing, record NOT QUALIFIED and do not dispatch. No arbitrary scripts or general automation permission is granted. Before the trial, the Owner checks the installed license and permitted use of the disposable host, and records whether the exact proposed transport requires AppleEvents and macOS Automation (TCC) consent. Record the expected sender, target and permission scope without accessing credentials or changing settings. If permission or licensing is unavailable or unclear, record NOT QUALIFIED. A permission prompt requires the Owner to decide under the separate ruling.

## D4 — Observe one approved trial

Only under the D3 ruling, the operator opens the synthetic derivative and invokes the specifically reviewed observation once. The observer records session and request identity, start and end times, host response classification and lease state. Before invoking the observation, the operator confirms the approved sender and target and the recorded license and permission decision. Do not grant TCC access, change system settings or send AppleEvents without an explicit ruling covering that action. Stop on an unexpected prompt, sender, target or license restriction. A modal condition may be introduced only through the approved operator action on that derivative. Record whether the host actually reports it. Timeout or disconnection after dispatch is UNKNOWN and retains the lease pending reconciliation. Never retry automatically. Stop on an unexpected document, modal, identity mismatch, permission request or write. If observation cannot safely return, the named abort authority invokes only the exact D3 recovery action. Record its outcome and retain the lease until the existing authority verifies reconciliation. If that action fails or cannot be verified, stop and escalate without retrying or releasing the lease.

## D5 — Check negative cases and recovery

Run wrong identity, replay, expired approval, stale response and interrupted transport cases in the synthetic harness first. Require refusal or UNKNOWN as appropriate, zero duplicate dispatch and no implicit lease release. A native negative trial requires a new explicit ruling and is limited to a case that can be exercised without risking production. Reconcile any post-dispatch uncertainty using the existing verified recovery authority and operator evidence. If proof is unavailable, retain the hold and escalate. A disconnected client does not prove cancellation.

## D6 — Close and decide

The observer compares fixture hashes and the approved scope, records all attempts and failures, and checks the lease and outstanding reservations. The Owner reviews the receipt and chooses qualified only for the exact observed version, fixture, operation and environment, or records partial, failed or unknown with the missing evidence. Preserve unresolved holds and private evidence. Remove disposable resources only with separate authorization and after reconciliation. No result authorizes production dispatch, native proof classification or broader rollout.

## Effort, costs and risks

Planning estimates only. D1 and D2 each require roughly 1–2 operator hours. D3 review may take 1–3 hours. D4 and D5 may require 2–4 hours plus a separately reserved host window. D6 may take 1 hour. Reserve an additional 1–2 Owner hours for licensing and permission feasibility review. Dedicated host access, licensing and isolation costs are unknown and require Owner confirmation. Modal UI may block the host, observation may time out, and a transport response may be untrusted. Keep the host idle outside the approved window and avoid repeated dispatch. Stop immediately on any unexpected production access or ambiguous post-dispatch state.

## Source basis

- R63 audit, docs/superpowers/specs/2026-12-24-r63-mcp-audit.md, at 1597a9b, records the untrusted discovery boundary and qualification limits.
- R61 offline cutover plan, docs/superpowers/specs/2026-12-24-r61-offline-cutover-plan.md, at the product baseline, records independent denial and protected-root requirements.
- [Adobe InDesign UXP UI](https://developer.adobe.com/indesign/uxp/resources/fundamentals/create-ui/) describes modal dialogs and persistent panels. [Adobe entry points](https://developer.adobe.com/indesign/uxp/plugins/concepts/entry-points/) describes modal blocking. These descriptions do not establish behavior of the installed host.
- [MCP transport specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports) and [Codex MCP documentation](https://developers.openai.com/codex/mcp) are the protocol references cited by R63. Transport negotiation does not establish native authority.

## Revision record

The first candidate had SHA-256 c9cc167c49ab6529350d17e885ed091ef83a178d5750d2d13d3f98accb4be26e. Independent review identified missing explicit recovery evidence and harness expectations. This revision specifies the D2 expected outputs and timeout ruling, and the D3/D4 recovery authority and lease conditions. No experiment was run.

The second candidate had SHA-256 f72c5ac6defc2d754543fd0c06f870d35e5e5c775e1403b3c7beefb9c4f191ef. This revision adds D2 launcher and IPC refusal checks and D4 permission and licensing feasibility. No process or native trial was run.
