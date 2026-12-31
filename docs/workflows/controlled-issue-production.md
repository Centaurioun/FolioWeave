# Controlled issue production

FolioWeave uses an external client for orchestration. The desktop editor owns approvals, native execution and final delivery. There is no requirement to configure an AI provider in FolioWeave.

## Connect a local workspace

Use the repository's Node 22 version (`>=22.23.3 <23`) and dependency lock (`bun@1.4.0`). For automated one-shot Mac setup (runtime build, clean `0700` workspace initialization, `auto` local mode, MCP config merge, and skills), use `folioweave-setup`:

```sh
bun run folioweave-setup -- doctor --json
bun run folioweave-setup -- setup --client all --mode auto --install-skills --with-sample
```

See [INSTALL.md](../../INSTALL.md) and [clean-mac-onboarding.md](clean-mac-onboarding.md) for backup, upgrade, uninstall, and multi-version InDesign discovery details.

To inspect or print standalone configuration fragments without modifying user settings, use `setup:client`. It resolves Node 22 canonically and handles Node paths containing spaces (such as `Application Support` or nvm/Homebrew):

```sh
npm run --silent setup:client -- claude auto
npm run --silent setup:client -- claude read-only
npm run --silent setup:client -- codex auto
npm run --silent setup:client -- cli auto
```

Choose `auto` for standard single-user local execution (`FOLIOWEAVE_LOCAL_MODE=auto`, zero PIN/pairing friction while keeping final publication human-only), `read-only` for inspection-only sessions, or `proposals` for manual pairing mode (`FOLIOWEAVE_LOCAL_MODE=manual`). Set `FOLIOWEAVE_INBOX_DIR` only for an incoming folder outside both the checkout and `FOLIOWEAVE_DATA_DIR`. Keep native signing secrets and browser credentials out of client configuration. The CLI configuration is a launch description; pass only the listed variables plus essential runtime settings and clear variables listed in `unset`.

## First session

Use the MCP prompt `prepare_magazine_issue`, or call `get_production_guide` when a client does not expose prompts. The equivalent CLI commands from this repository are below.

```sh
npm run --silent fw -- doctor
npm run --silent fw -- guide
npm run --silent fw -- tools
npm run --silent fw -- describe preview_imported_issue
npm run --silent fw -- describe start_imported_issue
```

Use `call TOOL -` with a JSON object on standard input. Keep proof grants out of command history. Protect all responses as local project data. Never forward unpublished content to a remote provider without permission.

## One issue

1. Select a real project with list_project_page. For a new publication propose_project requires editor approval.
2. Read preview_inbox to the last page with the same snapshot. The listing includes nested folders up to eight levels. Read all review_inbox_manuscripts pages (CLI inbox manuscripts) with that snapshot. Keep every reference, including duplicate hashes and unreadable files. Use inspect_inbox_manuscript for positions and the first template preview hold. No preview grants transfer approval. For IDML, use inspect_inbox_links (CLI inbox links) with measure enabled to compare candidates against trusted prior measurements by frameRef, sha256 and mtimeNs. Never infer a relink from a filename. Select explicit references in batches of up to 40 with propose_inbox_import. Record the request key before each proposal. Keep applied receipt IDs.
3. Use preview_imported_issue with importRequests, projectId, issueTitle, issueNumber, targetPageBudget and defaultSection. Read every page. For multiple manuscripts supply order with every Word source hash once. Use sections for exceptions. Preview again. Folder enumeration does not define editorial order.
4. Use start_imported_issue with the same choices, expectedDigest and a fresh UUID requestKey. Select a layout by layoutFileId and layoutSha256 or supply two to six IDML references by fileId and sourceSha256. Assign images.sources by article position or explicitly record deferredImages. Number physical pages from one. Reserve ads with policy.reservedPages and pin article openings with policy.fixedStarts.
5. Keep projectId and runRef. Read resume_issue_run. Pass its expectedDigest to advance_issue_run for one intended proposal. Wait for the paired editor before advancing. A pending receipt means no change has been applied. The CLI command `issue auto -` accepts projectId, runRef, optional waitSeconds up to 900 and maxProposals up to four. It queues proposals only. A timeout leaves pending requests intact.
6. Resolve ambiguity with inspect_issue_run and the suggested previews. Use preview_issue_adjustment and adjust_issue_run for a new recipe based on the same current plan. A revision uses a new plan. Reusing a target requires fresh confirmation. Manual edits made in an external INDD have not been imported.
7. Review get_issue_content_ledger for structural evidence. Use the reviewFragment only on the paired local application's own URL. Select the matching publication and review the exact derivative. Check leftover template stories, captions, page furniture, font availability and image rights. Approve native composition in the editor. Tracking changes are optional and off by default.
8. With temporary sharing enabled, inspect review_native_proof and compare_native_pages using the original page policy. Page images require separate authorization. Compare printed folios against physical page numbers manually. A successful native run is still subject to visual and print review. Download the editable package from the editor.

## Recovery

After interruption use list_issue_runs and resume_issue_run. For an uncertain standalone proposal use lookup_proposal_key, list_interrupted_requests and inspect_proposal_effects. Do not create a new key to force a retry. Refresh native status in the paired editor before any further dispatch. Reopen an existing successful run with the same original image and tracking choices. Keep the extracted Links directory beside the INDD. Restore source dependencies locally and resolve font licensing before handoff.

## Repeat issues and returned documents

- Use `inspect_word_objects` with `view=readback` (CLI `word objects`) to inspect regenerated review RTF text, simple cells and note checks without exposing manuscript text. Return the edited document as a separate IDML file. Use `compare_returned_word_story` (CLI `word returned`) with projectId, fileId, sourceSha256, layoutFileId, layoutSha256 and an active storyRef. The result is a structural comparison for one story. Inspect field functions, links, images, complex tables, formatting and overset separately. Never convert a review attachment to production approval.
- On an existing plan, omit styleHistory from `preview_issue_style_history` (CLI `styles reuse`) for up to three recently applied plans in this project using the same template hash. Pin the returned history on subsequent pages. After reviewing the choices, pass styleProfile with an explicit layout and without styleHistory or overrides to a new recipe. Changed mappings require a fresh review. Set styleProfile to null in an adjustment to opt out.
- After measured overflow, use `review_measured_overflow` (CLI `issue overflow`) with the exact monitor grant, composition selection, page policy and optional count of 1–4. Reconcile uncertain jobs in the paired editor. An eligible tail preview is only a proposal. Review parent pages, budget and ads, approve a separate copy and recompose it in InDesign before checking the new output.
- For changes in paragraph count or order, preview the returned IDML with `preview_retouch_revision`. Only unambiguous plain paragraphs with matching styles can be aligned. A conflict blocks export. Approve the separate file in the editor and recheck its flow.
- Limit `issue auto` and `issue produce` with allowedStages. The CLI rechecks the first expected digest through run_controlled_issue for each proposal. Save projectId and runRef, resume with the same selection after interruption, and never use a new request key to bypass a pending decision.

## Recover an older delivery locally

For a package with a separately retained production folder containing manifest.json and Links, use the local CLI command `issue restore-reference -`. Supply a JSON object on standard input with the absolute ZIP path in `path`, its independently recorded `sha256`, the absolute canonical folder path in `referenceRoot` and the separately verified `manifestSha256`. The reference manifest needs fontsIncluded and printReady set to false and an expected list with name, sha256 and sizeBytes for one INDD, one PDF and the linked files. Never use an untrusted archive as its own reference.

The command verifies the reference files and archive, restores to a fresh temporary directory and applies reference modification times to Links. Keep the resulting folder private. Reopen only through authorized local InDesign controls. Recovery establishes inventory integrity only. It does not grant rights, validate native link resolution or approve publication. For new issue packages use `issue restore -` with the separately recorded package digest.
