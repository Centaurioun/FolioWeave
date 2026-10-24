# Editable Issue Composer — Six-Cycle Implementation Review

**Date:** 2026-10-25
**Branch:** `feat/editable-issue-composer` (PR #15; no merge performed)
**Base:** `main@4603287c7d54349eb8626194e6fb95bd01cabc9e`
**Scope:** Offline structural composition of multiple synthetic DOCX manuscripts into one derivative IDML, with approval, persistence, QC and browser workflow. No private editorial documents were used.

## Six refinement cycles

These six cycles are successive engineering review passes through requirements and implementation. They are not six independent runtime trials. Nine delegated work lanes were used (contracts, IDML writer, UI, service/persistence, DOCX fidelity, geometry, IDML paragraph handling, QC acceptance, independent review). The review lane was assigned Luna Medium. Peak simultaneous execution count was **NOT OBSERVED** in the retained run evidence.

### Cycle 1 — Define one issue transaction

**Risk:** Treating multi-article composition as a loop around the single-Story endpoint could publish partial or duplicate output.
**Decision:** A batch request binds all articles, source hashes, distinct active Story targets, styles, block ledgers, plan version, proposal digest and idempotency key. One job yields one IDML derivative and one QC artifact. The one-article path uses the same service.
**Evidence:** Contract tests and service/API tests cover issue/single cardinality, duplicate identities, digest mismatch and idempotency conflict.

### Cycle 2 — Preserve lexical and package identity

**Risk:** Sequential edits based on the wrong archive snapshot could erase earlier replacements or alter unrelated IDML parts.
**Decision:** Validate all targets against one source snapshot, prepare replacements, rebuild a derivative and reopen it for comparison. Preserve `mimetype` ordering/compression, unchanged Stories and all untouched decompressed entries.
**Evidence:** The synthetic three-active-Story fixture includes an orphan Story; composer and QC tests verify target output and byte identity for unaffected entries. The writer uses validation intermediates before final generation, so the stronger “build ZIP exactly once” optimization remains unmet.

### Cycle 3 — Bound the supported DOCX subset

**Risk:** Flattened paragraph text can silently discard inline emphasis, links, footnotes, revisions, tables or ambiguous formatting.
**Decision:** Preserve ordered complete paragraphs and Unicode only where fidelity is explicit. Refuse unsupported constructs and require explicit character styles for supported uniform emphasis.
**Evidence:** DOCX fidelity and service refusal tests cover partial formatting and unsupported content. Full rich run reconstruction, tables, images, tracked revisions, links and footnotes are not implemented; they fail closed.

### Cycle 4 — Make retries and persistence truthful

**Risk:** An artifact may be written while job or repository state fails, making a retry publish duplicate output or report success prematurely.
**Decision:** Use the existing job journal for idempotency, persist lifecycle and artifact identities, verify lineage on replay, and return success only for a succeeded job plus completed record with mandatory structural QC.
**Evidence:** Restart/replay tests and injected transition/persistence faults cover recovery and no-republish behavior. The complete fault matrix named in the implementation plan—every artifact/job/record durability boundary—has not been exercised; it remains open.

### Cycle 5 — Bind human approval to the complete proposal

**Risk:** A confirmation could survive a changed article, source, target, style or plan version; a narrow preview could hide text from review.
**Decision:** The UI displays the full proposal and all article blocks. Any proposal change invalidates the exact digest confirmation; the server recomputes and checks it. Completion presents a single issue artifact and QC report, and completed records can be reopened.
**Evidence:** Focused UI browser exercise completed the multi-article flow and downloaded the derivative. The browser extension blocked direct file-URL upload; the synthetic source files were loaded into an isolated local project through its loopback API, then mapped, reviewed, confirmed, composed and downloaded through the actual browser UI.

### Cycle 6 — Separate structural proof from native layout proof

**Risk:** A structurally valid IDML might be presented as an InDesign render or as proven fit.
**Decision:** Label output as structural, keep overset `not-measured`, and native layout verification false. Do not imply native app compatibility from XML/package checks.
**Evidence:** Independent Luna Medium review found no remaining concrete blocker after fixing its earlier emphasis-style omission finding; it confirmed the prior paragraph-boundary and full-review findings were addressed. InDesign opening/rendering is **NOT TESTED**.

## Verification record

- `npm test`: **281 passed, 0 failed** after deterministic retry regression was added.
- `npm run lint -- --pretty false`: passed (`tsc --noEmit`).
- `npm run build`: passed. Vite emitted an existing config warning about `__dirname` under the native config loader and a chunk-size warning for the 501 kB minified JavaScript bundle.
- `git diff --check`: passed on the complete staged change set, including this report.
- Browser workflow: one three-article composition completed and downloaded. Downloaded synthetic IDML SHA-256: `c4f3123e752140aa12ecbc723a5f1e1bf4ccd58c8352ab04748c0f54036b2e29`. Source IDML SHA-256: `7c467b44687569d4146b8f3458490311cdea7c45b20d30267fcd115680efeb16`. Verified targets: `batch_a`/`frame_batch_a`, `batch_b`/`frame_batch_b`, `batch_c`/`frame_batch_c`; three source blocks each. Eight untouched decompressed entries matched. This browser artifact predates the final mandatory detailed QC-report contract; the later API acceptance tests passed against that contract.
- Earlier PR-head GitHub Actions and GitGuardian checks passed. The deterministic retry follow-up is awaiting its own final-head CI run.

## Remaining limits

1. Exhaustive injected-failure coverage at every cross-store boundary is incomplete.
2. The batch writer builds validation intermediates before the final ZIP rather than exactly one archive build.
3. DOCX complex content listed above is refused rather than reconstructed.
4. Browser file upload automation required local API fixture setup because Brave blocked file URL access; the core composition/editor workflow itself ran in the browser.
5. Adobe InDesign was not opened. Overset, fonts, live layout and PDF proof remain **NOT TESTED**.

## Disposition

Suitable to update the existing PR after final diff/path/privacy inspection and a final PR-state check. Do not merge. Report only the verified synthetic structural workflow; do not claim publication readiness or native rendering.

## Deterministic Retry Follow-up (2026-10-25)

The first implementation fixed per-file XML content but allowed JSZip to assign current timestamps to non-`mimetype` entries and to synthesize implicit directory entries. A retry after derivative publication could therefore regenerate different bytes and collide with the existing job artifact identity. The writer now pins the timestamp on every emitted file and passes `createFolders: false` so no clock-dependent folder entries are added. `mimetype` remains first and stored; IDML is reopened and validated after generation.

The regression in `tests/issue-composition-recovery.test.ts` uses the real `composeIdmlStories`, `ProjectRepository`, `NativeJobStore` and `LocalArtifactStore`. It injects failure at `after-derivative` before QC publication, verifies a reconciliation-required job with exactly one retained derivative and no QC, restarts all stores after a delay, recomposes the same proposal, confirms identical output SHA-256, reuses the same derivative artifact, publishes exactly one valid QC report, completes the record/job and verifies source IDML/DOCX bytes remain unchanged. No ambiguous state is reported as success.

The composer regression waits across a ZIP timestamp boundary, compares output hashes, checks stable entry timestamps and confirms there are no synthesized folder entries. Follow-up verification: `npm test` **281 passed, 0 failed**; `npm run lint -- --pretty false` passed; `npm run build` passed with the two noted Vite warnings; `git diff --check` passed. GitHub Actions Typecheck/Unit/Contract Tests/Production Build passed on code commit `c09f21f5607a5e74b342078f9a672eba48ec5bcf` (both jobs); GitGuardian passed. The PR remains open and unmerged.
