# Goal A — Task 02: Native read-only metadata inspection

**Disposition: BLOCKED — NATIVE METADATA NOT VALIDATED.** The separate inspection-only UXP panel, plugin-temp-only synthetic fixture setup panel, and bounded offline report normalizer/validator are implemented and pass focused offline tests. My latest authorized A-02R attempt stopped before host interaction after two CUA app-selection timeouts, leaving host state ambiguous; the orchestrator subsequently made a separate read-only app-selection attempt that timed out as well. No creator/inspector action occurred in these attempts. The A4 inspector has not produced an actual host report. No actual native Story, TextFrame, page, style, or document metadata JSON has been captured or validated. Task #02 is **not complete**.

## Scope and baseline

- Checkout: `/Users/yusuf/Repos/FolioWeave-goal-a`.
- Branch: `goal/a-native-sequential-2026-10-26`.
- Starting HEAD: `d0c3ace29376590076eb39afd82d096b0b29ccda` (accepted A-01 report base).
- Task: add and validate read-only native Story, TextFrame, page, style, and document inspection, with metadata JSON bound to the exact open target.
- Root `AGENTS.md`, the A-01 closeout, G1 native read-only oracle closeout, native inspection extension spec, transport/targeting plan, and the task's cited shared contracts, transport, resolver, candidate, and tests were reviewed before edits.
- Existing shared Zod envelopes, synthetic metadata fixture, target resolver, and local transport seam were reused. The existing `channel-candidate` was statically reviewed: its one-use ticket allows only document identity and state, and the server schema accepts no inspection records. `inspectResolvedNativeTarget` refuses to promote unauthenticated `host-observed` payloads. That candidate could not safely serve as an A4 metadata channel without changing its authorization and server contracts.

## Implementation

Added a separate project-owned UXP panel at `tools/native-inspector/a4-read-only-candidate/`:

- The manifest declares only the InDesign panel entrypoint and no network or filesystem permission.
- It requires an explicit user click and accepts a bounded target binding with project/source/derivative IDs and hashes, plan identity/version, request ID, exact path, and expected native document ID.
- Before inspection it requires exactly one open document and exact document ID/path plus `saved === true` and `modified === false`. It does not choose the active/frontmost document.
- The report contains bounded document, spread, page, TextFrame, Story, paragraph/character/object-style ID, and link-state metadata. It omits editorial text, source bytes, frame and page names, applied-master and style display names, story style-name lists, link paths, and font data. Story active/unplaced context is derived from inspected frame membership; the output explicitly labels the report as `native-host-reported-untrusted`.
- The panel is one-shot per loaded instance, caps each collection at 5,000 records, caps aggregate collection traversal at 8,000 items, and caps serialized output at 256 KiB. It emits no report on target mismatch, unsupported collection access, or budget overflow.
- Master-item override relationships are explicitly listed as not measured. The panel reports supplied source/derivative fingerprints but does **not** hash document bytes inside UXP or authenticate the loaded plugin/host. Its custom JSON is converted by the offline normalizer into the shared strict `NativeInspectionExtension` shape; only panel-shaped test data has passed this validation, not an actual host response.

Focused local coverage is in `tests/native-a4-inspection-candidate.test.ts`. It checks target refusal, ambiguous/modified document refusal, JSON identity binding, bounded metadata omissions, no second report, and absence of network, filesystem, evaluator, save, export, placement, or delete calls.

## Six refinement cycles

1. **Scope audit:** mapped requested fields to existing contracts and fixtures; found the existing UXP ticket/server only support untrusted identity/state. Reused the existing contracts and kept the A4 candidate separate.
2. **Privilege review:** chose a no-network, no-filesystem panel with one explicit inspection click; the manifest adds no permissions.
3. **Target binding:** required a single open, saved, unmodified document and exact path/native ID match against the pasted target; no frontmost fallback.
4. **Data minimization and bounds:** omitted story contents, source bytes, link paths, and fonts; bounded records, strings, input, and serialized report size. Explicitly labelled host observations untrusted.
5. **Failure-path testing:** mocked exact, wrong-ID, multiple-document, modified-document, and malformed-target cases. The first focused run exposed an input validator bug treating plan version as a string; corrected the check and reran successfully.
6. **Host gate and final review:** checked the relevant Adobe DOM reference entries, loaded the reviewed candidate in UXP Developer Tools, and unloaded it. A later bounded attempt created only an unsaved blank document; Save As exposed no save fields/location in the CUA accessibility tree and path navigation could not be verified. The blank document was canceled and closed without saving; no inspection action was invoked.

## Test and host action record

- Earlier candidate and baseline tests: `tests/native-a4-inspection-candidate.test.ts` — **3 passed**; focused baseline tests — **17 passed**; combined prior command — **20 passed, 0 failed**.
- Resumed focused group: `native-inspector-report-normalizer`, `native-synthetic-fixture-creator`, `native-a4-inspection-candidate`, `native-readonly-inspection`, `native-inspection-fixture`, and `native-channel-candidate-static` — **31 passed, 0 failed**. The A4 tests also cover a UXP `File.nativePath` fullName. The already-present primary-checkout dependency tree was reached through a temporary worktree symlink; no dependencies were installed.
- Typecheck attempt (`tsc --noEmit`): **blocked** because the supplied primary checkout dependency tree lacks `@playwright/test` and `@axe-core/playwright`; it consequently reports unresolved imports and downstream implicit-`any` diagnostics in existing Playwright tests. No dependencies were installed.
- `git diff --check` and JavaScript syntax check are recorded below after final review.
- Adobe InDesign 2026 was initially at Home with no open document visible. The A4 inspector had previously loaded and unloaded successfully. In the controlled synthetic attempt below, UXP Developer Tools also accepted the creator manifest and reported load/unload success, but the creator was not invoked.
- Temporary setup error and cleanup: a UI menu-index shift selected **New Book** instead of **New Document**. The resulting blank book save sheet briefly created `Book 1.indb` in A-01's ignored task directory; that file was removed. The A-01 `source-minimal-valid.idml` and `derivative-minimal-valid.idml` were not selected or opened.
- After my session, the orchestrator made a bounded UI-only attempt from InDesign Home: **Cmd+N**, then **Return**, created a blank `Untitled-2`. **Cmd+S** opened Save As, but the CUA accessibility tree exposed no save fields or location controls. A bounded **Cmd+Shift+G** path attempt could not be verified. The orchestrator canceled with **Cmd+period**, closed the unsaved blank document with **Cmd+W**, and confirmed there were no files under `.local/artifacts/goal-a/task-02/`. No existing or recent user file was opened, and no artifact was saved.
- These were separate UI episodes: my earlier menu-index error briefly created `Book 1.indb` under A-01's ignored task directory and I removed that temporary file; the later orchestrator attempt created only an unsaved blank document, then closed it without saving. No UXP inspection click was made, no metadata report was produced, and no native source/derivative hash or host JSON was observed.
- The disposable task directory `.local/artifacts/goal-a/task-02/` is ignored by `.gitignore:22:/.local/`; it remained empty after the orchestrator's cleanup.
- Latest A-02R preflight: the CUA inventory listed InDesign as running, but two `getApp("com.adobe.InDesign")` calls timed out (`-10005`, `timeoutReached`). I could not determine whether the previous IDML error dialog remained visible or independently verify the open-document state. Per the explicit ambiguous-state stop rule, I did not dismiss a dialog, load either panel, click the creator, or interact with any document. No host operation occurred in this latest attempt.
- Separate orchestrator follow-up after the preceding report commit: one additional read-only `cua.getApp("com.adobe.InDesign")` call also timed out (`-10005`, `timeoutReached`). No app state was obtained, and no UI interaction occurred in that follow-up. This is separate from my two timeouts above and from earlier host episodes.
- Read-only continuation check (2026-10-26): `cua.getState()` reported InDesign as running. `getApp("InDesign")` returned `Invalid app`; retrying `getApp("com.adobe.InDesign")` timed out with `-10005` / `timeoutReached`. No InDesign window state was obtained and no UI interaction occurred. This is not a successful host inspection or a new host validation; Task #02 remains blocked.
- Offline verification on this resume: focused native-inspection group **31 passed, 0 failed**; full `npm test` **438 passed, 0 failed**; `npm run build` passed; `git diff --check` and `node --check` for both UXP panel entrypoints passed. `npm run lint` failed because `@playwright/test` and `@axe-core/playwright` are missing from the pre-existing dependency tree, with downstream implicit-`any` diagnostics in existing E2E specs. `npm run e2e` failed before test execution because `@playwright/test/cli.js` is missing. No dependencies were installed. A redacted gitleaks scan of repository history reported three `generic-api-key` findings in `tests/issue-composition-recovery.test.ts` (2) and `tests/issue-composition-service.test.ts` (1); matched values were not printed. These are existing synthetic-test paths outside this task's diff; no secret scan finding was added by this report-only update. The scan report is ignored under `.local/`.

## Acceptance criteria

| Criterion | Result |
|---|---|
| Implement a bounded, read-only native inspection path for Story, TextFrame, page, style, and document metadata | **PARTIAL** — candidate code added; its DOM field behavior has only mocked validation |
| Bind the report to the exact requested document identity and target metadata | **PARTIAL** — candidate enforces caller-supplied path and host document ID; hashes and host/plugin identity are unverified claims |
| Preserve explicit uncertainty and avoid editorial text / filesystem disclosure | **PASS for candidate shape** — no Story contents, link paths, or file bytes are emitted; unsupported host fields remain limitations |
| Validate the native metadata JSON in Adobe InDesign on an ignored synthetic disposable document | **NOT MET** — creator was unloaded before its click; no synthetic document or metadata JSON was created |
| Validate output against the shared native inspection Zod schema | **PARTIAL** — offline normalizer maps panel-shaped input through the shared strict schema; **NOT MET for actual host output**, which has not been captured |
| Do not inspect or mutate a real user document | **PASS** — no user document was opened or changed |
| Task #02 completion gate | **NOT MET** — do not mark complete |

## Blocker and limitations

Native validation has not passed its zero-open-document gate. In the earlier controlled setup attempt, InDesign showed Home initially; after loading the reviewed creator, the Window menu exposed an entry labeled `Book 1.indb`. I did not select or interact with that entry; the creator's explicit click was not made, and it was unloaded. That label resembles the earlier temporary setup item, but its live provenance was not inspected. A later separate orchestrator attempt created only an unsaved blank `Untitled-2`; Save As exposed no accessible path/name controls, the bounded **Cmd+Shift+G** attempt was unverifiable, and the orchestrator canceled and closed that blank document without saving. In my latest A-02R attempt, CUA reported InDesign running, but `getApp("com.adobe.InDesign")` timed out twice. The orchestrator made one separate subsequent read-only attempt, which timed out too. Therefore the prior IDML error dialog and current document state could not be checked; nothing was dismissed or loaded in these timeout attempts. No synthetic `.indd` was created, no hash/receipt/report was produced, and no A4 inspection or normalizer validation of host data occurred. The ignored task artifact directory is empty.

The creator candidate passed the orchestrator's static review and loaded/unloaded in the earlier attempt, but it was not run. Its mocked receipt cannot establish that UXP saves into plugin temporary storage, that the exact path/document ID is usable by the read-only panel, or that the DOM accessors work in InDesign 2026. The offline normalizer validates panel-shaped test input against the shared strict schema but cannot establish that an actual host response will normalize successfully. No native host output validation has occurred. The current concrete gate is repeated CUA timeouts while acquiring InDesign app state, preventing safe confirmation of dialog and document state.

The creator and normalizer both passed static review, and the one-shot run was authorized. The earlier attempt stopped when the Window menu exposed `Book 1.indb`; my latest attempt stopped even earlier because InDesign selection timed out and the state was ambiguous. The orchestrator's separate later read-only selection attempt timed out as well. No document was selected or changed in either timeout attempt. If a later controlled attempt proceeds, re-establish a verifiable zero-document state, create only the synthetic fixture, record its path/native ID, hash it where safely possible, unload the creator, then load the separate inspector and validate its untrusted report through the normalizer. Until then, task #02 remains incomplete.

## A-02 review-fix batch (offline only)

An independent code review identified that TextFrame names could contain user-authored text, object styles were reported on frames but omitted from the style collection/normalized frame-style IDs, and nested Story paragraph/style-range traversal was only bounded per collection. These findings were addressed without invoking Adobe or changing the host authorization state:

- Frame names are now emitted as `null`, and a regression fixture uses a prose-like frame name to verify it cannot appear in the report.
- The UXP report includes document object styles; the strict panel report schema accepts `kind: 'object'`, and the normalizer associates each TextFrame with a unique matching object-style ID. Story paragraph/character style mapping is scoped to its corresponding style kind so a same-named object style cannot be misattributed.
- Every collection traversal shares an aggregate 8,000-item budget in addition to the per-collection 5,000-item ceiling. A test with paragraph and text-style-range collections that are individually below the per-collection limit verifies fail-closed refusal when their combined traversal exceeds the aggregate ceiling.
- TDD evidence: the new privacy, aggregate-budget, and object-style assertions failed against the prior code (3 expected failures); after the implementation they passed in the focused group (**11/11**).
- Fresh verification after the implementation: full `npm test` **439 passed, 0 failed**; `npm run build` passed; `node --check` passed for both UXP entrypoints; `git diff --check` passed; `gitleaks detect --no-git --source . --redact` reported no leaks.
- `npm run lint` remains blocked by missing `@playwright/test` and `@axe-core/playwright` in the existing dependency tree; the reported diagnostics are unresolved imports and consequent implicit-`any` errors in existing E2E files. No dependencies were installed. E2E tests were not run in this batch; the existing report records the missing Playwright CLI blocker.
- These changes establish offline candidate behavior only. The UXP host report, saved synthetic INDD, file hash, and actual metadata-schema validation remain unavailable; Task #02 remains blocked and incomplete.

## A-02 display-name privacy refinement (offline only)

A second independent review identified that page names, applied-master names, style names, and per-Story style-name lists are document-controlled text. The panel and strict normalizer were revised to emit native IDs and style kinds while omitting those display strings:

- Page names are emitted as `null`; the Page's applied MasterSpread ID is retained as `appliedMasterId`, while its display name is omitted.
- Paragraph, character, and object style records retain ID and kind but set `name: null`. Stories carry paragraph/character style ID lists, and TextFrames carry `objectStyleId`; normalized Story/Frame style IDs are checked against the corresponding style kind.
- Native page records optionally carry page-name, applied-master-ID, and applied-master-name availability fields. The normalizer marks omitted page and master display names `not-measured`, retains a reported master ID as a measured host-reported field, and records each status in strict `fieldAvailability`. Style display names and `style.name` coverage are also `not-measured`.
- A synthetic runtime fixture supplies prose-like frame, page, master, paragraph, character, and object-style names. Regression checks assert none enter the panel report or normalized envelope; additional cases reject old name-bearing report shapes.
- TDD evidence: the expanded regression tests failed against the previous name-bearing schema/output before the panel, normalizer, and shared page-record availability contract were changed. The focused group then passed (**11/11**).
- These changes remain offline-only. They do not change the InDesign host timeout or produce an actual host report, synthetic INDD, file hash, or native schema validation; Task #02 remains incomplete.

The UXP fields used for page/spread/frame/story and style collection reads were checked against Adobe's official [InDesign UXP DOM references for Spread](https://developer.adobe.com/indesign/uxp/dom/api/s/spread/), [Page](https://developer.adobe.com/indesign/uxp/dom/api/p/page/), [TextFrame](https://developer.adobe.com/indesign/uxp/dom/api/t/text-frame/), [ObjectStyle](https://developer.adobe.com/indesign/uxp/dom/api/o/object-style/), [Document](https://developer.adobe.com/indesign/uxp/dom/api/d/document/), and [Story](https://developer.adobe.com/indesign/uxp/dom/api/s/story/). This source review does not establish runtime compatibility for every property.

## Separate synthetic fixture setup candidate

The test-only setup panel in `tools/native-inspector/synthetic-fixture-creator/` is separate from the A4 inspector and declares only `localFileSystem: "plugin"`; it requests neither `request` nor `fullAccess`, and has no network, shell, Node filesystem, evaluator, export, or generic command surface. On explicit click only, it checks that no documents are open, creates a new document with one default page, a synthetic TextFrame/Story and paragraph style, then saves that new document to a uniquely named entry in UXP plugin temporary storage. Its bounded receipt includes the exact saved path (`fullName`) and native IDs for the document, Story, frame, and style. The setup panel must be unloaded before the separate A4 read-only panel is loaded. The A4 inspector remains separate from the creator and has no create/save operations.

The creator was covered by `tests/native-synthetic-fixture-creator.test.ts`; its four tests exercise the manifest permission, no setup before explicit click, refusal with any existing open document, and bounded synthetic create/save in a VM harness. These are offline mock results, not UXP host evidence. The orchestrator passed static review; the creator was loaded and unloaded but never clicked. No file exists under `.local/artifacts/goal-a/task-02/`, and no target binding, file hash, actual host receipt, or schema-validated host metadata JSON exists.

### Six-cycle fixture-creator refinement

1. **Separate authority:** kept creation in a test-only panel and did not add file or document mutation to the A4 inspector.
2. **Permission boundary:** declared only UXP's plugin-local filesystem permission; no user-chosen path, network, shell, or full filesystem permission is present.
3. **Explicit gating:** required a button click and refused if any document was open before creating anything; one setup attempt after an empty-document check consumes the panel instance.
4. **Synthetic content:** limited the new document to a synthetic page, text frame/story, and named paragraph style; no source or recent user document is selected or opened.
5. **Storage and identity:** chose a unique filename in the plugin temporary folder, verifies the native path remains beneath that folder, saves only the newly created document, and returns bounded exact path/native-ID receipt fields.
6. **Offline verification and execution gate:** wrote focused VM tests first and observed a missing-candidate failure; corrected harness/implementation mismatches and ran the focused group. Orchestrator static review passed, but the host run is blocked by repeated CUA state-acquisition timeouts; no native compatibility or metadata-schema result is claimed.

## Bounded offline report normalizer

Added `packages/renderer-contracts/src/native-inspector-report-normalizer.ts`. It accepts serialized JSON for the A4 panel report and its bounded inspection request, validates strict report shape and limits, and cross-checks source/derivative/plan/request fields, expected path, saved/unmodified state, and native document ID against the exact request. It constructs the shared extension shape using the caller-bound target and validates it with `safeParseNativeInspectionExtension`. The result stays labeled `host-reported-untrusted` with `host-observed` provenance: these are panel claims, not authenticated evidence. Story text and link paths are excluded by the accepted report schema. Unsupported fonts, links, and master overrides remain explicit with zero fabricated records. The A4 report does not bind frames to spreads for multi-spread documents, so the normalizer refuses that topology rather than inferring ownership. Coordinate basis, frame page association, hidden state, master context, story display name/context, and unavailable style ancestry remain unknown.

Focused tests are in `tests/native-inspector-report-normalizer.test.ts`: strict-envelope normalization of panel-shaped test data; malformed, over-limit, and schema-invalid reports; Story text rejection; path/native ID/fingerprint mismatch; ambiguous multi-spread refusal; explicit unsupported capabilities; and record-limit enforcement. `tests/native-a4-inspection-candidate.test.ts` now also extracts bounded `nativePath` when UXP's `Document.fullName` is a File entry. These offline tests do not constitute actual InDesign metadata validation.

### Six-cycle normalizer refinement

1. **Input boundary:** accepted serialized JSON only, with bounded request/report sizes, strict keys, and validated shared request; rejected malformed input.
2. **Exact binding:** compared every legacy panel target field to the validated request and expected path, then required reported fullName/filePath, native ID, and saved/unmodified state to match.
3. **Strict output:** mapped bounded records through the shared extension shape and `safeParseNativeInspectionExtension`; no shared contracts were changed.
4. **Uncertainty handling:** left coordinate system, hidden state, page ownership, master context, and story context explicitly unavailable; Story text is never included.
5. **Capability refusal:** left fonts/links/master overrides unsupported when requested because the panel report cannot safely attribute those records; refused multi-spread mapping without frame ownership data.
6. **Adversarial verification:** added cases for malformed, oversized, schema-invalid, identity-mismatched, Story-text-bearing, topology-ambiguous, and over-record-limit inputs, then reran the focused inspection tests. No host execution occurred.

## Commit

Implementation/test commit SHA: `3dd764c7f51177a944634bc4eb8fade38e71183d`; initial closeout report SHA: `7d6bd932f8f54615a570769394486f8c66c8a88e`; prior host-blocker correction SHA: `e1b3dfb9d9621dcb4c76581a83835f59fdf59cb5`; synthetic fixture creator and tests: `36d33442d48ae9e8190fd69e31284c856c125d45`; bounded untrusted-report normalizer and tests: `e3b5f9aac89f6b7ea272a8f8db990801cb474dfd`. Task #02 remains incomplete regardless of offline test results.

## Independent offline review follow-up: exact path binding

At commit `0aef855eb649fd4466a169e876581424d340d48`, an independent review found that the panel truncated exact paths to 256 characters before comparison. The reviewer reproduced acceptance of two different paths whose first 256 characters matched but whose suffixes differed (271 characters total). The narrow fix preserves the full path for equality checks and rejects paths longer than 2,048 characters, matching the strict normalizer schema's path limit. Regression tests verify refusal of the mismatched-suffix path and acceptance of an exact matching long path. Independent code review accepted this fix.

Verification recorded for that commit: focused inspection suite **13/13 passed**; full `npm test` **441/441 passed**; `npm run build` **passed**. `npm run lint` remained blocked by missing Playwright dependencies. This is offline security and test evidence only. **A-02 remains PARTIAL / native metadata NOT VERIFIED** until an authorized host output is captured and exact document identity, source/derivative hashes, and strict schema validation are evidenced.
