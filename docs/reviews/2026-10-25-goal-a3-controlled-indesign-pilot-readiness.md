# Goal A3 — Controlled InDesign Pilot Readiness

**Disposition:** **NO-GO for live InDesign communication.** Synthetic channel scaffolding and controls are implemented and tested. Exact local bundle metadata was observed, but the running host/UXP runtime and the exact network interaction have not been tested. This goal did not authorize live execution.

**Base:** `9fc3fc266c8a96629f0bbb06a961a86377a901de` (`main`, fetched from `origin/main`).
**Branch:** `goal/a3-native-pilot-readiness-2026-10-25`.
**Scope:** static source/test review, read-only application metadata, official Adobe documentation review, a synthetic changed-payload replay regression, and this runbook/report. No Adobe application was started; no UXP plugin was installed or loaded; no document was opened or read; no live host request was sent.

## Capability inventory and evidence boundary

| Capability | State | Evidence and boundary |
|---|---|---|
| Synthetic IDML fixture and disposable derivative preparation | **IMPLEMENTED / TESTED** | `pilot:prepare` uses a fixed synthetic fixture and existing loopback APIs; CLI tests cover private manifest creation and uncertain readiness outcomes. Preparation is synthetic-worker evidence only, not evidence of Adobe openability. This command was not run in this goal. |
| Local owner pairing, readiness-gated one-use ticket issuance, expiry, revocation and status | **IMPLEMENTED / TESTED** | Pairing uses the configured local secret. The ticket is bound to job, plan, artifact hashes, derivative materialization/path, plugin source digest and exact version strings; lifetime is at most 60 seconds. This is local possession-based authorization, not identity proof. |
| UXP communication | **IMPLEMENTED / SYNTHETICALLY TESTED; LIVE NOT TESTED** | The candidate is a manifest v5 panel with one fixed network destination, requires a user click, sends one POST and has no automatic retry. Static/synthetic tests exercise the panel logic. No request from Adobe UXP occurred. |
| Host-reported document and runtime metadata | **UNTRUSTED CLAIM** | The endpoint and report schema verify scope, ticket, timing and bounded fields. A correct report can establish a consumed transport session only. `Origin`, document ID/path, `saved`/`modified`, host name/version, UXP version, and candidate source digest do not authenticate the Adobe process, prove which bytes the host opened, or attest which package was loaded. |
| Authenticated native observation | **UNSUPPORTED / NOT ESTABLISHED** | No independent Adobe-process identity or trusted native observer/verifier exists in this channel. Never call this transport report authenticated Adobe evidence. |
| Native document inspection | **IMPLEMENTED AS CONTRACT/HARNESS; NATIVE NOT TESTED** | `packages/renderer-contracts/src/native-inspection.ts` and the native bridge define bounded inspection and synthetic mocks. InDesign geometry, stories, styles, fonts, links, overset, master overrides and completeness were not measured. |
| Native proof verification | **IMPLEMENTED AS GATED CONTRACT; NATIVE NOT TESTED** | Proof attestation distinguishes source proof, approximate structural preview, native-produced-unreviewed and verified output. Trusted host/artifact/audit/review verification was not demonstrated against InDesign output. This pilot has no proof-promotion capability. |
| Native mutation, save, export or arbitrary script execution | **UNSUPPORTED IN THIS PILOT** | No capability is exposed or authorized. There are zero native command dispatches. |

## Local host observations

Read-only checks observed macOS `27.0.1` build `26A434` on `arm64`. An installed InDesign 2026 application bundle was found. Its `Contents/Info.plist` reports `CFBundleShortVersionString=21.6.0.57` and `CFBundleVersion=21600`; its executable metadata reports a universal `arm64` and `x86_64` binary. These are static bundle facts, not a running-process version or proof of licensing/UXP compatibility.

Spotlight indexed the same bundle as `21.5.1.73`, which conflicts with the bundle plist. The plist value is the directly read bundle metadata used for this report; the index discrepancy remains unresolved and the installed version must be checked against the actual running licensed host before any separate pilot. The preflight implementation reports app bundle metadata but intentionally leaves bundle architecture, runtime UXP version, running host and live compatibility unknown. No UXP Developer Tool application was found by the metadata lookup; this does not establish absence. **Runtime UXP version: NOT MEASURED.**

No machine identifier was recorded. No open-document list, user document, private publication, license credential, pairing secret, ticket, or UXP preferences were accessed.

## Adobe documentation review

Official Adobe documentation reviewed on 2026-10-25:

- The [InDesign UXP network recipe](https://developer.adobe.com/indesign/uxp/resources/recipes/network/) states its documented minimums as InDesign 18.5+, UXP Developer Tool 1.9.0+, and manifest v5+. It documents `fetch`, XHR and WebSocket and says InDesign has no HTTP restriction (the recipe contrasts Photoshop's macOS restriction). This establishes general documented support, not behavior of the installed runtime.
- The [InDesign plugin manifest reference](https://developer.adobe.com/indesign/uxp/plugins/concepts/manifest/) documents manifest v5, host `ID`, host minimum version, panel entrypoints and `requiredPermissions.network.domains`. It shows scheme-qualified domain strings and a wildcard example, but does **not** define matching behavior for numeric loopback with an explicit port such as `http://127.0.0.1:3000`.
- Adobe's [entrypoints guide](https://developer.adobe.com/uxp/guides/explanation/concepts/entrypoints/) documents manifest-declared command/panel entrypoints and panel lifecycle setup.
- Adobe's [InDesign first-plugin guide](https://developer.adobe.com/indesign/uxp/plugins/getting-started/) describes launching InDesign, confirming it appears in UXP Developer Tool, then using the plugin row's **Load** action to show the panel. It documents reload/unload/reload for manifest changes. The broader [UDT plugin workflow](https://developer.adobe.com/uxp/guides/how-to/udt-deep-dive/plugin-workflows) documents Load and Load & Watch; the future single-shot procedure must use **Load only**, never Watch.

The cited Adobe pages do not specify this plugin's exact Origin header, CORS/preflight behavior, or the runtime's interpretation of this numeric-loopback permission and port. They also do not prove the panel can reach this server from the installed release. Server-side same-loopback Host/Origin checks and the absence of wildcard CORS remain in place. No permission or CORS scope was widened. The exact request/response interaction is therefore **BLOCKED-LIVE-TEST** pending a separate authorization.

## Synthetic negative-test coverage

Current tests already exercise wrong target/project/source/derivative/plan, missing/closed/duplicate and same-basename/different-path documents, source/derivative hash and filesystem identity drift, unsaved/modified documents, unsupported InDesign/UXP versions, expired/revoked/replayed tickets, wrong Origin/Host, duplicate JSON keys, malformed/deep/oversized values, disconnect/timeout/cancellation, restart reconciliation, no-retry behavior, and bearer-token exclusion from durable state. Tests also keep editorial content out of the candidate report and expose no native proof/mutation state.

This goal adds a narrow integration assertion that a changed document-ID payload replayed against a consumed ticket is refused without changing the accepted response digest or terminal channel phase. No production code, store, transport, manifest, permission, or CORS behavior required a fix based on this review.

## Six evidence-driven refinement cycles

1. **Implementation boundary:** Source, tests and the prior owner packet showed that readiness is synthetic and that a channel report is untrusted. The report now separates pairing/ticket claims, UXP transport, native observation, inspection and proof rather than describing them as one capability.
2. **Local prerequisites:** Direct plist and executable-metadata reads established OS, bundle version and architecture; Spotlight disagreed on app version. The report records both values and leaves running-host and UXP runtime version unmeasured.
3. **Adobe compatibility:** Official sources document broad UXP support but omit numeric-loopback port matching and Origin/CORS details. The exact URL and permission remain unchanged; live compatibility stays blocked.
4. **Replay coverage:** Existing tests covered identical replay and malformed first-use payloads but lacked an altered-body replay after acceptance. The focused regression now pins refusal and response-digest immutability.
5. **Operator safety:** Existing packet steps were reconciled with current CLI and current hashes. The runbook explicitly separates commands performed in this goal from operator actions and adds before/after bytes, identity, ticket and uncertain-outcome handling.
6. **Authorization completeness:** The installed app bundle is not a measured running host; UXP runtime, loaded package identity and a synthetic derivative are absent. The final tuple leaves each such field blank/NOT MEASURED and concludes NO-GO until separately approved and measured.

## Operator runbook for a future, separately authorized one-shot pilot

**Everything in this section is an operator instruction for a future separately authorized test. It was not executed in Goal A3.** It does not authorize live execution now.

### A. Prepare synthetic evidence

1. Use the reviewed Goal A3 branch/revision or a later owner-approved revision. Confirm the worktree is clean and `.local/` is ignored. Use only FolioWeave's fixed synthetic `minimal-valid.idml` fixture. Never supply a source path or private publication.
2. Run `npm run pilot:preflight` for a read-only local bundle inventory. Save its output privately. It does not start InDesign or establish running-host or UXP runtime compatibility; reconcile any ambiguity before moving toward a separately authorized test.
3. Start FolioWeave normally with `npm run dev`; confirm the existing listener is the numeric loopback `127.0.0.1:3000`. Do not start another listener or use `localhost`, another port, LAN address, or proxy.
4. In a private terminal, provide `FOLIOWEAVE_LOCAL_PAIRING_SECRET` from the already configured local secret store to the CLI process without placing its value in shell history, command arguments, terminal output or evidence.
5. Run once: `npm run pilot:prepare -- --output-dir .local/artifacts/g1-live-pilot/<fresh-run>`. This is the local service preflight plus synthetic fixture/readiness preparation: it calls only the fixed numeric-loopback app URL, has no source-path option, and does not retry an uncertain readiness request. If it reports uncertainty or cannot persist evidence, stop and reconcile; do not repeat against that run.
6. Keep `synthetic-pilot-evidence.json` private. Record its project/file/job/plan/materialization identifiers, exact source and derivative SHA-256, derivative path, byte size, device, inode and link count. Confirm classification remains `synthetic-structural-idml-not-native-validated`. The evidence is not proof of Adobe openability.
7. Before any future live test, hash both source and derivative with `shasum -a 256 <path>` and record filesystem identity with macOS `stat` metadata. Preserve source bytes and verify one link, expected size/device/inode and the exact derivative path. Recompute the three candidate file hashes in section C and compare them with the reviewed values.

### B. Future one-shot host action (only after a separate signed owner approval)

1. Resolve the Spotlight/plist discrepancy by measuring the actual licensed InDesign host version and UXP runtime version. Confirm the exact machine and OS build are the approved values. If any mismatch or version is unknown, stop.
2. Verify the private evidence manifest, issue-plan version/digest, source and derivative hashes, filesystem identity, exact materialization path, and all candidate file hashes. Do not put these local absolute paths into a PR or public issue.
3. Confirm InDesign has **exactly one** open document. Manually open only the approved synthetic derivative by its exact path. Confirm exact path, saved state and unmodified state. Never substitute the source, frontmost document, a same-basename file at another path, or a second document. If any field cannot be checked or another document is open, stop and close/reconcile before activation.
4. Use the supported UXP Developer Tool workflow only if separately authorized: start the host, connect the tool, add the reviewed candidate folder, then choose **Load** once. Do not install an unreviewed package, enable Load & Watch, reload, or change developer-mode/permissions without authorization. Adobe documents this loading flow; this goal did not perform it.
5. Issue one ticket with measured, owner-approved versions using the existing activation command, one time:

   ```sh
   npm run pilot:activate -- --evidence .local/artifacts/g1-live-pilot/<fresh-run>/synthetic-pilot-evidence.json --ticket-out .local/artifacts/g1-live-pilot/<fresh-run>/one-use-ticket.json --indesign-version <measured-version> --uxp-version <measured-runtime-version> --confirm I_AUTHORIZE_ONE_READ_ONLY_REPORT
   ```

   The ticket file must remain private with mode `0600`. Its lifetime is at most 60 seconds. If activation outcome or ticket persistence is uncertain, do not activate again.
6. In the loaded panel, paste the ticket locally and click **Send one report** exactly once. The only allowed host request is one user-clicked POST to `http://127.0.0.1:3000/api/native-channel/report`. The panel reads only document count, document id/path/saved/modified and host/UXP version fields. It does not read content, save, export, mutate or retry. Never paste the pairing secret into UXP.
7. Record local panel status, HTTP outcome, paired owner session status and timestamps in private evidence. Treat every host/document/version/path value in the report as an untrusted claim, not native proof.
8. Immediately re-hash source and derivative and re-check their filesystem identity against pre-action values. Any difference, extra document, wrong path/version, unsaved/modified state, refusal, malformed response, timeout, disconnect, restart or ambiguity ends the pilot.

### C. Candidate identity inventory (source files only)

| Candidate item | Identity | SHA-256 |
|---|---|---|
| Manifest | `com.folioweave.native-host-channel-candidate`, version `0.1.0`, manifest v5 | `bc25e69135df1ceabd57d19db7220721f9b57d9975cd98b506e60a52078fd8f6` |
| Panel HTML | `index.html` | `768cd7b0ef96a9f15b30ac832550f5d05e7d97649dabad71f7238d9dc3fb3dce` |
| Panel source | `main.js` | `69540637581e471e365d8d4a8d4edca69e7b32b78f553d2c2c3d61324de3aeea` |
| Packaged `.ccx` identity/hash | No `.ccx` package was present in the candidate source folder | **NOT MEASURED** |

These are hashes of source files, not a signature and not proof of the package loaded by UXP. Recompute before a future approval; any mismatch means stop. The manifest's sole network permission remains `http://127.0.0.1:3000`.

### D. Refusal, timeout, revocation and reconciliation

- On explicit refusal, wrong target/version, extra document, malformed or oversized outcome, close the panel and stop. Revoke any unused ticket through the existing paired owner route.
- On timeout, network disconnect, panel reload, server restart, process exit, partial response or uncertain journal write, **never resend that ticket or issue a replacement for the same readiness job**. Keep the derivative, ticket and logs private; query the paired owner session/job status and reconcile manually.
- Reissue only after the owner has reconciled the old session to a durable terminal state and approved a new synthetic readiness job and new ticket. If the session remains unknown, preserve evidence and stop.
- Do not delete the source, derivative, ticket or evidence while the session outcome is uncertain. Cleanup requires durable terminal state and separate confirmation that private evidence is safely archived. Stop the app normally after reconciliation.
- A synthetic worker exit code is evidence only about that worker. It is not evidence that an InDesign GUI process exited.

## Exact owner-approval tuple for any later live pilot

Every field below is part of one approval. Blank or unmeasured fields mean **NO-GO**. Owner approval is not supplied by this report.

| Approval field | Current value/status |
|---|---|
| Approved machine identifier | **NOT MEASURED / owner to approve** |
| Observed OS | macOS `27.0.1`, build `26A434`, `arm64`; owner approval for this machine/build: **NOT GRANTED** |
| Installed InDesign bundle version | `21.6.0.57` from bundle Info.plist; conflicting Spotlight index `21.5.1.73`; actual running licensed host version: **NOT MEASURED** |
| UXP runtime version in the running host | **NOT MEASURED** |
| Candidate package identity | Manifest ID/version and three source hashes listed above; exact loaded package/`.ccx` hash: **NOT MEASURED** |
| Disposable synthetic derivative path and SHA-256 | **NOT CREATED / NOT MEASURED** |
| Exact operation | One user-clicked read-only report of exactly one saved, unmodified open synthetic derivative's identity/state fields. No editorial content, mutations, save, export, retry or proof promotion. |
| Exact destination | `http://127.0.0.1:3000/api/native-channel/report` only; permission and server policy unchanged. Runtime compatibility: **BLOCKED-LIVE-TEST** |
| Ticket lifetime | One-use, maximum 60 seconds. |
| Stop/reconciliation conditions | Any unknown/mismatched tuple value; extra/missing document; wrong path/version/hash; unsaved/modified state; refusal; timeout; response or channel error; restart; disconnect; source/derivative drift; ticket replay; uncertain completion. No retry; owner status and manual reconciliation required. |
| Explicit owner signature/date for the complete tuple | **NOT PROVIDED** |

**Live pilot: NO-GO.** A later run requires resolving the bundle-version discrepancy, measuring the running licensed host and UXP runtime, identifying the exact loaded package, creating and hashing a fresh disposable synthetic derivative, resolving exact loopback/Origin/CORS behavior under separate authorization, and receiving owner approval for the complete tuple. Even after a successful communication, the result remains an untrusted transport report, not authenticated native inspection or native proof.

## Verification record for Goal A3

Performed in the isolated worktree on the exact requested base:

- Read-only `npm run pilot:preflight`: `installation=installed`, bundle version `21.6.0.57`, documented InDesign minimum `met`, inspector architecture `arm64`; `bundleArchitecture`, runtime UXP, running host and host compatibility remain `unknown`.
- Focused native/pilot/security regression suite: **93 passed, 0 failed**.
- Full `npm test`: **359 passed, 0 failed**. The local private-corpus test was skipped because the ignored private fixture directory was absent; no private corpus was read.
- `npm run lint`: **passed**.
- `npm run build`: **passed**. Vite emitted its existing warning that one minified chunk exceeds 500 kB.
- `git diff --check`: **passed**.
- PR #23 GitHub checks on branch revision `a275b631047bbb44966f9177107bc48a2c6ae3a9`: **Typecheck, Unit/Contract Tests & Production Build passed twice** (two workflow runs); **GitGuardian Security Checks passed**.
- Candidate manifest/HTML/JS SHA-256 values: recomputed from source files and listed above. No packaged `.ccx` was present.
- Privacy check: `.local/` matched the root ignore rule and `git ls-files .local` returned no tracked entries. The PR contains no local absolute paths, secrets, ticket values, derivative evidence or user documents.
- Dependency setup: the repository-pinned Bun `1.4.0` was invoked transiently from npm cache; project dependencies were installed using the frozen `bun.lock` with lifecycle scripts disabled. No lockfile or dependency manifest changed.
- Actual InDesign/UXP runtime tests, live requests, document access, private-corpus tests and Adobe proof verification: **not performed**. Passing CI validates repository code only; it does not establish the blocked Adobe runtime behavior.

Independent read-only code review found no actionable issue. Peak agent concurrency was **2** (lead plus one reviewer); no implementation work was delegated. `.local/` remained untracked and ignored in the delivery worktree.
