# Goal A — Task 02: Native read-only metadata inspection

**Disposition: BLOCKED — NATIVE METADATA NOT VALIDATED.** An inspection-only UXP panel is implemented and passes local mocked/static checks. UXP Developer Tools loaded and then unloaded the panel successfully. No InDesign document could be safely prepared in the session, so no native Story, TextFrame, page, style, or document metadata JSON was captured or validated. Task #02 is **not complete**.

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
- The report contains bounded document, spread, page, TextFrame, Story, style, and link-state metadata. It omits editorial text, source bytes, link paths, and font data. Story active/unplaced context is derived from inspected frame membership; the output explicitly labels the report as `native-host-reported-untrusted`.
- The panel is one-shot per loaded instance, caps each collection at 5,000 records and output at 256 KiB, and emits no report on target mismatch or unsupported collection access.
- Master-item override relationships are explicitly listed as not measured. The panel reports supplied source/derivative fingerprints but does **not** hash document bytes inside UXP or authenticate the loaded plugin/host. Its custom JSON is not yet transformed to or validated as the shared `NativeInspectionEnvelope` / `NativeInspectionExtension` schema.

Focused local coverage is in `tests/native-a4-inspection-candidate.test.ts`. It checks target refusal, ambiguous/modified document refusal, JSON identity binding, bounded metadata omissions, no second report, and absence of network, filesystem, evaluator, save, export, placement, or delete calls.

## Six refinement cycles

1. **Scope audit:** mapped requested fields to existing contracts and fixtures; found the existing UXP ticket/server only support untrusted identity/state. Reused the existing contracts and kept the A4 candidate separate.
2. **Privilege review:** chose a no-network, no-filesystem panel with one explicit inspection click; the manifest adds no permissions.
3. **Target binding:** required a single open, saved, unmodified document and exact path/native ID match against the pasted target; no frontmost fallback.
4. **Data minimization and bounds:** omitted story contents, source bytes, link paths, and fonts; bounded records, strings, input, and serialized report size. Explicitly labelled host observations untrusted.
5. **Failure-path testing:** mocked exact, wrong-ID, multiple-document, modified-document, and malformed-target cases. The first focused run exposed an input validator bug treating plan version as a string; corrected the check and reran successfully.
6. **Host gate and final review:** checked the relevant Adobe DOM reference entries, loaded the reviewed candidate in UXP Developer Tools, and unloaded it. InDesign's menus became disabled during a misdirected New Book UI flow; no synthetic document was created, no inspection action was invoked, and host validation stopped at that concrete gate.

## Test and host action record

- `tests/native-a4-inspection-candidate.test.ts`: **3 passed**.
- Existing focused baseline tests (`native-readonly-inspection`, `native-inspection-fixture`, and `native-channel-candidate-static`): **17 passed**. Combined command: **20 passed, 0 failed**.
- Typecheck attempt (`tsc --noEmit`): **blocked** because the supplied primary checkout dependency tree lacks `@playwright/test` and `@axe-core/playwright`; it consequently reports unresolved imports and downstream implicit-`any` diagnostics in existing Playwright tests. No dependencies were installed.
- `git diff --check` and JavaScript syntax check are recorded below after final review.
- Adobe InDesign 2026 was initially at its Home/empty-document workspace. UXP Developer Tools accepted the panel manifest, reported **Plugin Load Successful**, and later **Plugin Unload Successful**. On reopening Developer Tools, the new panel registration was no longer listed; the existing discovery candidate remained not loaded.
- Temporary setup error and cleanup: a UI menu-index shift selected **New Book** instead of **New Document**. The resulting blank book save sheet briefly created `Book 1.indb` in A-01's ignored task directory; that file was removed. The A-01 `source-minimal-valid.idml` and `derivative-minimal-valid.idml` were not selected or opened.
- After my session, the orchestrator made a bounded UI-only attempt from InDesign Home: **Cmd+N**, then **Return**, created a blank `Untitled-2`. **Cmd+S** opened Save As, but the CUA accessibility tree exposed no save fields or location controls. A bounded **Cmd+Shift+G** path attempt could not be verified. The orchestrator canceled with **Cmd+period**, closed the unsaved blank document with **Cmd+W**, and confirmed there were no files under `.local/artifacts/goal-a/task-02/`. No existing or recent user file was opened, and no artifact was saved.
- These were separate UI episodes: my earlier menu-index error briefly created `Book 1.indb` under A-01's ignored task directory and I removed that temporary file; the later orchestrator attempt created only an unsaved blank document, then closed it without saving. No UXP inspection click was made, no metadata report was produced, and no native source/derivative hash or host JSON was observed.
- The disposable task directory `.local/artifacts/goal-a/task-02/` is ignored by `.gitignore:22:/.local/`; it remained empty after the orchestrator's cleanup.

## Acceptance criteria

| Criterion | Result |
|---|---|
| Implement a bounded, read-only native inspection path for Story, TextFrame, page, style, and document metadata | **PARTIAL** — candidate code added; its DOM field behavior has only mocked validation |
| Bind the report to the exact requested document identity and target metadata | **PARTIAL** — candidate enforces caller-supplied path and host document ID; hashes and host/plugin identity are unverified claims |
| Preserve explicit uncertainty and avoid editorial text / filesystem disclosure | **PASS for candidate shape** — no Story contents, link paths, or file bytes are emitted; unsupported host fields remain limitations |
| Validate the native metadata JSON in Adobe InDesign on an ignored synthetic disposable document | **NOT MET** — no disposable document was prepared and no metadata JSON was emitted in the host |
| Validate output against the shared native inspection Zod schema | **NOT MET** — current custom panel output is not an A4 shared-envelope response |
| Do not inspect or mutate a real user document | **PASS** — no user document was opened or changed |
| Task #02 completion gate | **NOT MET** — do not mark complete |

## Blocker and limitations

The native document generation gate is blocked by the UI automation surface: although **Cmd+N** created a blank unsaved document, the Save As window exposed no path/name controls through the CUA accessibility tree, and the bounded **Cmd+Shift+G** navigation could not be verified. The unsaved blank document was canceled and closed; no artifact exists in the task directory. Without a saved synthetic target, the shared contract validator could not be exercised against host output. The successful UXP plugin load proves only that Developer Tools accepted and loaded the panel; it does not prove that its InDesign DOM accessors work.

The immediate next gate is to regain an interactive InDesign Home state, create and save a new synthetic-only `.indd` under `.local/artifacts/goal-a/task-02/`, record its hash and native document ID, re-review/reload the panel at the final source digest, inspect once, and validate the captured JSON against the shared strict schema. Until those steps pass, these records are an offline candidate shape, not native inspection evidence.

The UXP fields used for page/spread/frame/story and style collection reads were checked against Adobe's official [InDesign UXP DOM references for Spread](https://developer.adobe.com/indesign/uxp/dom/api/s/spread/), [TextFrame](https://developer.adobe.com/indesign/uxp/dom/api/t/text-frame/), [Document](https://developer.adobe.com/indesign/uxp/dom/api/d/document/), and [Story](https://developer.adobe.com/indesign/uxp/dom/api/s/story/). This source review does not establish runtime compatibility for every property.

## Commit

Implementation/test commit SHA: `3dd764c7f51177a944634bc4eb8fade38e71183d`. This task remains blocked regardless of the offline implementation commit.
