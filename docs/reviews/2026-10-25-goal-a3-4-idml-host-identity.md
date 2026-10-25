# Goal A3.4 — IDML Import and Host Identity Compatibility

**Disposition:** IDML-to-host identity compatibility is **NOT MEASURED** for the current licensed InDesign/UXP runtime. The server's exact-path and document-state requirements remain fail-closed. The UXP candidate now refuses to dispatch when it cannot read direct primitive path strings that exactly equal the ticket path. This is transport input hardening, not native identity verification.

**Baseline:** `a814d1ee9a71c3a3580e19d5538856ec758a3b47` (`origin/main`).
**Branch:** `goal/a3-4-idml-host-identity-2026-10-25`.
**Scope:** offline source/documentation review and synthetic tests only. No InDesign/UXP launch, installation, loading, document opening, save, export, ticket issue, or real network request.

## Follow-up robustness correction

The candidate now reads `app.documents`, its `length`, and `item(0)` inside the same fail-closed observation boundary as document properties. Missing/unavailable collections, throwing getters/retrieval, invalid document IDs, and unverified document state/path all produce a local refusal status and zero fetch dispatches. The click guard remains consumed, so the candidate cannot retry or reactivate. A document ID is accepted for the bounded claim only when the value is an actual finite safe nonnegative integer; it is still an untrusted claim and does not establish document identity.

**Updated candidate source identity for this follow-up:** `tools/native-inspector/channel-candidate/main.js` SHA-256 `cc6289550b4e2a2bb6461ec9e1bac68aa368918c380b41ae8eb860959ad3a57b`. This digest identifies the current reviewed source file only; it is not evidence of a packaged, installed, or loaded plugin. Any candidate digest recorded for earlier source revisions is historical and must not be used as this revision's identity.

Follow-up synthetic coverage includes throwing document-count and document-retrieval access, missing/null collections, object/Promise/throwing-getter and unsafe numeric IDs, plus a valid numeric-ID control. Focused native-channel tests: **28 passed**. Full `npm test`: **365 passed**. `npm run e2e`: **10 passed**. `npm run lint`, `npm run build`, and `git diff --check`: **passed**. No backend acceptance, source evidence, ticket semantics, Origin/Host policy, proof status, or live-pilot behavior changed.

## Evidence categories and compatibility facts

### Documented by Adobe

- The current [InDesign Document DOM reference](https://developer.adobe.com/indesign/uxp/dom/api/d/document/) describes `fullName` and `filePath` as read-only `File` values, `saved` and `modified` as booleans, and `id` as a number. It describes `fullName` as the full document path/name and `filePath` as the full file path. It does not say these values are primitive strings, define a string coercion, or document whether these properties are synchronous in every UXP version.
- Adobe's InDesign reference manual records that the October 2017 InDesign release made an IDML file retain its file name when opened. That is evidence about the displayed/name behavior in that release, not proof that a modern UXP `File` value is a native path string, that `saved` is true, or that the in-memory document is byte-identical to the source IDML. See [Adobe's InDesign reference PDF](https://helpx.adobe.com/pdf/indesign_reference.pdf).
- Adobe's [IDML format specification](https://community.adobe.com/havfw69955/attachments/havfw69955/indesign/632652/1/idml-specification.pdf) describes IDML as an XML-based format that InDesign-family applications open and interpret. It does not define how the UXP DOM identifies the resulting open document or guarantees a stable relationship between the original IDML path and an in-memory document.
- The UXP storage API documents `Entry.nativePath` for UXP storage `Entry` values. Adobe's InDesign Document DOM documents `fullName`/`filePath` as InDesign DOM `File` values; the reviewed official pages do not establish that an InDesign DOM `File` is the same class as a UXP storage `Entry` or that its path property is available under one universal name.

### Reported by the community, not established for this runtime

- An older [Adobe Community report](https://community.adobe.com/questions-671/idml-opens-as-untitled-document-852035) describes IDML opening as `Untitled-#`; it predates the 2017 filename-retention change.
- Another [Adobe Community discussion](https://community.adobe.com/questions-671/file-extension-issues-indd-and-idml-901985) describes an IDML open as an unsaved new build. A separate 2019 community answer says IDML opens with the IDML filename. These reports conflict on the title/unsaved behavior and do not establish current UXP property behavior.
- A [2025 Adobe Community UXP thread](https://community.adobe.com/questions-671/how-to-get-activedocument-file-path-in-indesign-uxp-897016) reports that `doc.fullName` behaves as a Promise in the poster's InDesign UXP environment and that a resolved value exposes `.nativePath`; a reply instead recommends `.fsPath` and says this works only for saved documents. This is useful compatibility evidence, but it is not an authoritative API guarantee and the suggested property names conflict.

### Synthetic verification and unmeasured behavior

- **Synthetic:** the pre-change panel coerced File-like values with `String(...)` and sent a report without checking document count, saved/modified state, or exact path equality. A test VM demonstrated that an `Untitled` document was dispatched and a two-document collection could also trigger a request. The UXP-like mocks establish the candidate's JavaScript behavior only.
- **Synthetic after change:** the panel sends only when exactly one document is open, its ID is non-null, `saved === true`, `modified === false`, and both path properties are primitive strings exactly equal to the ticket's expected path. File objects, Promise values, `null`, paths with only the same basename, and other documents stop locally before fetch.
- **Synthetic server:** the service continues to require exactly one report document; matching `fullName` and `filePath`; `saved === true`; `modified === false`; and non-null ID. It refuses invalid report claims as a terminal one-use session outcome. No server identity rule was weakened.
- **NOT MEASURED:** current InDesign IDML-open naming, whether that document is `saved`, actual DOM property values/types/timing, usable native path property, document ordering/frontmost behavior, and any cryptographic connection between host-reported values and source bytes. No actual Adobe runtime was used.

## Existing contract and demonstrated gap

`NativeHostChannelService.processConsumedTicket` currently checks a one-document report, exact equality of the reported `fullName` and `filePath` with the materialized derivative path, `saved === true`, `modified === false`, and `id !== null`. The target resolver independently rechecks readiness lineage, target hashes, the materialized path, file identity, and bytes before accepting a target. The response remains `authenticated-transport-session-report-untrusted`, with native inspection, proof, and command dispatch disabled.

The service does **not** compare the host document `id` to a pre-known InDesign document ID: none is present in the readiness target or ticket. Synthetic tests show a different non-null host ID is accepted only as an untrusted claim; a changed ID on a consumed-ticket replay is refused as replay. Therefore the current channel cannot establish a host document-ID match to FolioWeave's `fileId`, and must not be described as doing so.

Before this change, `boundedText(doc.fullName)` and `boundedText(doc.filePath)` stringified arbitrary values. This is a demonstrated code-level assumption, not proof that a specific InDesign release returns a coercible path or Promise. A synthetic object with a path-looking `toString()` value could be converted into a string that passes the wire schema. The server's exact string check is still present, but it cannot tell whether the client derived that string from a usable path or by coercion. The panel now fails closed on that ambiguity and on state/count mismatch.

## Implementation

The minimal correction is limited to `tools/native-inspector/channel-candidate/main.js` and its synthetic tests:

- Require exactly one open document before any request; never read `activeDocument` or choose a frontmost document.
- Read each reported property once, under a catch boundary.
- Require non-null ID, exact saved/modified booleans, and direct primitive path strings matching the ticket target exactly.
- Never stringify File objects or Promise values into path claims. Do not guess `.nativePath`, `.fsPath`, await semantics, or IDML import behavior without target-runtime evidence.
- A local preflight failure reports that no request was sent. The one-click guard remains set, the ticket is not transmitted/consumed by this client, and no retry is attempted.

The backend path/state checks, target resolver, ticket protocol, session transitions, Origin/Host restrictions, one-use credential, 60-second maximum lifetime, and untrusted classification are unchanged.

## Stage architecture decision

### Stage 0 — host transport discovery

Recommend a separate, optional protocol for a future owner-authorized, single-shot transport check with **zero open documents**. It should use a distinct versioned capability (for example `discover-host-runtime-v1`) and a distinct evidence classification (for example `uxp-transport-discovery-untrusted-v1`). Its report should contain only the correlated ticket/session values and bounded claimed host/UXP versions, with `documentCount: 0` and no document array contents, source path, source hash, derivative identity, or document claim. It must not create a readiness-job state transition that implies document inspection. Keep one-use credentials, numeric loopback, Origin/Host checks, max 60-second expiry, no retry, and terminal/reconciliation behavior.

This Stage 0 endpoint/capability was **not implemented** in A3.4. The exact UXP transport itself remains unmeasured, and adding a new live-eligible protocol surface is not needed to correct the current unsafe coercion. A later design/implementation should keep Stage 0 tickets and evidence non-interchangeable with Stage 1 tickets and evidence.

### Stage 1 — document identity verification

Do not use an IDML filename, displayed name, untitled document, basename, active/frontmost selection, or non-null InDesign document ID as proof that the exact authorized derivative is open. Keep the current server's exact path and state checks as fail-closed transport filters, not identity attestation. A host report remains untrusted.

The least ambiguous future read-only pilot target is a separately created and saved `.indd` derivative whose exact output path is established before the read-only ticket. Creating it from IDML requires additional, explicit owner approval for opening/importing the authorized IDML and saving a new derivative; that write operation is outside this goal. Never overwrite the source or an existing output.

The conversion record would need independent pre-save and post-save identities:

1. Before conversion, hash and record the exact authorized IDML bytes, size, device/inode, link count, and path in private evidence.
2. Confirm the output path does not exist; save as a new `.indd` in an approved private derivative location.
3. After save, independently hash and record the `.indd` bytes, size, device/inode, link count, and path. Confirm the original IDML's before/after hash and filesystem identity are unchanged. The `.indd` hash is expected to differ from the IDML hash.
4. Keep an explicit lineage record linking the exact source identity, authorized import/save operation, host/build, output identity, timestamps, and operator witness. The current UXP transport report cannot independently prove this lineage; a separately trusted observer or human-reviewed evidence is required before any native-identity claim.
5. A later read-only Stage 1 attempt may target only the saved derivative, with exact path and state confirmed before ticket issue. It must not save or export during that attempt.

Whether an IDML opened by the actual target runtime can instead satisfy the current `saved` and path conditions is a runtime measurement and remains **NOT MEASURED**. No INDD was created in this goal.

## Synthetic negative regression matrix

| Case | Candidate behavior | Server behavior/evidence |
|---|---|---|
| IDML represented as `Untitled-1` | No request | Rejected by exact path/state gate |
| `saved === false` | No request | Rejected |
| `modified === true` | No request | Rejected |
| `modified === false` | Required; allowed only with all other checks satisfied | Accepted only within the unchanged untrusted transport contract |
| `fullName`/`filePath` null | No request | Null path claim rejected |
| UXP-like File objects, even with path-looking `toString()` | No request; no coercion | Object values rejected by the report string schema |
| Promise-based path properties | No request; no implicit promise coercion or unmeasured awaiting | Promise serialization does not produce a valid path string and is rejected |
| File-like values without a usable path | No request | Object values rejected |
| Wrong full path / same basename | No request | Rejected by exact path comparison |
| Multiple open documents / unexpected extra document | No request; panel does not select a frontmost document | Rejected unless exactly one report document is present |
| Changed or unrelated non-null host document ID | Candidate reports only the bounded claim when other checks pass | No expected host ID exists to compare. A fresh non-null value remains untrusted and cannot produce native inspection/proof; changed-ID replay is refused |

All cases use synthetic JavaScript/client reports only. No result establishes host behavior.

## Six evidence-driven refinement cycles

1. **Prior-goal reconciliation:** Read the Goal A3 readiness report and private A3.2/A3.3 reports. Preserved the NO-GO and untrusted-report boundary; did not touch A3.2 evidence.
2. **Source-contract trace:** Compared the ticket target, protocol schemas, resolver, server acceptance conditions, and UXP candidate. Found that the backend is strict but the candidate directly stringifies `File`/Promise-like fields and could dispatch with multiple documents.
3. **Adobe-document reconciliation:** Read current InDesign Document DOM and IDML references plus release documentation. Corrected the assumption that all current IDML opens necessarily appear Untitled: filename retention is documented since 2017, but it does not prove saved-state/path values.
4. **Community/runtime uncertainty:** Compared the older Untitled report with current community reports of Promise-based `fullName`, path access differences, and saved-only behavior. Marked the actual release behavior unmeasured instead of choosing `.nativePath` or `.fsPath` speculatively.
5. **TDD hardening:** Added synthetic candidate cases, observed the original code dispatch for Untitled and multiple documents, then implemented strict pre-dispatch checks. Extended server regression coverage for null/File/Promise/path/state/multiple-document inputs and host-ID claim limits.
6. **Security/review gate:** Rechecked that document-inspection acceptance, target resolution, one-use/expiry/replay handling, no-retry behavior, loopback restrictions, and no-proof/no-mutation classification are unchanged. Ran full requested verification and independent review before finalizing this report.

## Verification record

- Focused native channel/protocol/session/candidate tests: **25 passed, 0 failed**.
- Full `npm test`: **362 passed, 0 failed, 0 skipped**.
- `npm run e2e`: **10 Chromium tests passed**.
- `npm run lint` (`tsc --noEmit`): **passed**.
- `npm run build`: **passed**.
- TDD red check: candidate tests failed against the original code for `Untitled` dispatch and multiple-document dispatch; the fixed candidate passed all seven candidate tests.
- Independent read-only Code Reviewer review: **no findings** in the candidate guard, regression tests, or Stage 0/Stage 1 security boundaries.
- `git diff --check`: **passed** after review.
- No Adobe/UXP runtime test, live ticket, or host communication was performed.

## Updated authorization requirements

Live InDesign remains **NO-GO**. A future owner packet must add:

- Exact licensed InDesign and UXP versions/builds, actual `Document.fullName`/`filePath` type and timing, and saved/modified values observed on the approved synthetic target.
- Actual target-runtime behavior for IDML name/path/state and whether path access yields a usable path without string coercion.
- Confirmation that exactly one intended document is open; no active/frontmost fallback. Any additional document or mismatched/ambiguous property stops before request dispatch.
- Explicit owner approval for any prior IDML import and, if used, saving a distinct `.indd` derivative. Include source before/after hash and filesystem identity, derivative hash and filesystem identity, and independently reviewed lineage.
- Explicit acknowledgment that host document ID and all UXP-reported values remain untrusted claims unless separately corroborated by a trusted observer.
- The existing machine/OS, plugin source/package identity, exact loopback destination, allowed operation, one-shot 60-second ticket, no-retry/reconciliation, and dated owner authorization fields.

No ticket was issued in A3.4. No save/export, native proof, or source mutation was performed.
