# Goal I — Reliability and Hardening Review

**Date:** 2026-10-25
**Branch:** `goal/i-reliability-2026-10-25`
**Base:** `ab1cde5c8a04a6f3031b06d4a31882d434ed946a` (PR #15 merged)
**Scope:** Composer recovery, existing persistence/security controls, build warnings, and product documentation. Synthetic artifacts only; no InDesign or private editorial files were opened.

## Eight refinement cycles

These are eight successive evidence-led review passes. The cycles are not claimed as eight separate runtime campaigns.

### Cycle 1 — Checkout, scope, and ownership

**Evidence:** Fetched `origin/main` resolved to the specified PR #15 baseline. Work ran in an isolated worktree on `goal/i-reliability-2026-10-25`. The separate primary checkout had pre-existing changes in Goal A/B/D-owned paths and was left untouched. The Goal I diff is limited to README, Composer recovery tests, Vite config, the Composer design clarification, and Goal I plan/review documents.

**Decision:** No Composer feature reimplementation or shared contracts, core packages, renderer, dependency manifest, or CI changes.

### Cycle 2 — Recovery evidence inventory

**Evidence:** `tests/issue-composition-service.test.ts` already had a 14-point fault table backed by in-memory doubles. `tests/issue-composition-recovery.test.ts` exercised real stores at `after-derivative`; `tests/issue-composition-service.test.ts` separately exercised a durable succeeded-job append failure. A read-only independent plan review confirmed that the in-memory cases did not establish restart behavior at the later cross-store boundaries.

**Decision:** Keep the unit-double coverage and add real-store, restart-based tests for the uncovered boundaries rather than replacing the existing stores or building a new persistence abstraction.

### Cycle 3 — Job and derivative publication

**Evidence:** Real `ProjectRepository`, `NativeJobStore`, and `LocalArtifactStore` tests inject failure after durable job creation, after derivative publication, after the artifact link becomes visible but before its manifest, and after manifest rename. The job-create case resumes from the journal. Manifest-visible derivative cases recover after process restart without publishing a second derivative.

**Decision:** Document the unmanifested-file case separately: the job and composition remain `reconciliation-required`; store audit reports an orphan; retry fails closed because no manifest-visible output identifies a safe reusable artifact.

### Cycle 4 — QC and composition record durability

**Evidence:** Real-store fault cases cover after QC publication, before and after saving the pending record, and after the completed-record manifest rename encounters directory-sync failure. Missing QC is not recorded as complete. When a full derivative/QC pair is already present, restart verifies it and completes without recomposing or republishing. A completion record renamed before a directory-sync error is loaded as completed after restart.

**Decision:** Preserve the existing lifecycle model. An `artifacts-published` record plus a succeeded job remains an incomplete, retryable state until the completed record is durable; a post-commit caller error is resolved by idempotent retry.

### Cycle 5 — Job success, idempotency, and source integrity

**Evidence:** Tests inject job success transition faults before and after journal append and service faults immediately after success and around completion. Same-key/same-proposal retries return the same composition and retain one derivative/QC pair. Same-key/changed-proposal requests fail with idempotency conflict. Deterministic recompose cases compare output SHA-256 across a delay. Every successful recovery case compares the source IDML and all three source DOCX byte buffers unchanged; the orphan case checks the same after its fail-closed retry.

**Decision:** No service implementation defect was demonstrated. Retain the existing recovery behavior and record the fault coverage as the main reliability improvement.

### Cycle 6 — Security, privacy, and restart review

**Evidence:** Focused existing tests passed **61/61** across artifact storage, manifest recovery, cleanup safety, approval gates, request-origin policy, native job journal, and project persistence. They exercise hash-on-read, traversal IDs, symlink/hardlink rejection, immutable sources, atomic persistence failures, corrupt/torn journals, approval scope/expiry/revocation/consumption, cross-origin rejection, and restart. Targeted source inspection confirmed generated artifact paths and digest checks, private persisted roots, and approval records are bound to operation/source/plan scope. A bounded logger search found only server startup/fatal errors and recovery messages without manuscript text. No reproducible security or private-data leakage defect was found.

**Decision:** No security-control changes. No private documents or originals were read or modified.

### Cycle 7 — Reproducible install and build warnings

**Evidence:** `bun install --frozen-lockfile` succeeded with Bun 1.4.0 and did not change the lockfile. Baseline Vite 8.3.5 build reproduced the `__dirname` native-loader warning and a 501.09 kB minified chunk warning (141.06 kB gzip). Replacing `__dirname` with an ESM URL-derived project root removed the native-loader warning on rebuild. The 501.09 kB chunk warning remains; it is only 1.09 kB over Vite's default 500 kB threshold. Vite documents manual chunking as capable of changing side-effect execution behavior, so no code-splitting behavior or warning threshold was changed for this marginal overage.

**Decision:** Keep the measured, low-risk `vite.config.ts` correction; leave the bundle warning visible and report it as residual technical debt. [Vite build configuration](https://v8.vite.dev/config/build-options) exposes Rolldown chunking controls, and [Rolldown's code-splitting documentation](https://rolldown.rs/reference/OutputOptions.codeSplitting) warns that manual chunking can affect application behavior.

### Cycle 8 — Documentation, privacy, and delivery gate

**Evidence:** README now describes one or more DOCX articles placed into a new editable IDML derivative, the bounded text/formatting subset, structural QC and provenance, retry/idempotency behavior, and the native compatibility/export boundary. The Composer design doc was corrected to say that run boundaries are unavailable in the current article projection rather than claiming the fidelity ledger retains them. A read-only final code review by GPT-6 Luna Medium found no actionable issues. `npm test` passed **294/294**; the expanded real-store recovery file passed **14/14**; focused security tests passed **61/61**; `npm run lint -- --pretty false`, `npm run build`, and `git diff --check` passed. The build now emits only the large-chunk warning.

**Decision:** The staged-path/privacy review is complete. PR #19 is open against `main` and remains unmerged. No merge is authorized.

## Recovery matrix exercised

The 14 real-store cases cover durable job creation; derivative and QC publication; pending and completed record saves; job success transition before/after append; restart; same-key replay; conflicting-key retry; and the ambiguous artifact cases around object and manifest publication. Assertions cover truthful lifecycle status, artifact counts, QC completeness, output hash stability where the writer is rerun, immutable source bytes, and recovery or fail-closed behavior.

## Remaining risk and limitations

- An object linked to disk before its artifact manifest is published is visible only as an orphan to artifact audit, with no manifest lineage to the composition job. The job is left reconciliation-required and same-key retry refuses to publish again; operator inspection of the audited orphan is required.
- The production JS chunk remains 501.09 kB minified (141.06 kB gzip), slightly above the default warning threshold. It is reported rather than suppressed or split without a measured, low-risk plan.
- Adobe InDesign compatibility, live typography, overset, and native PDF/INDD export remain **NOT TESTED / UNAVAILABLE**.

## Hosted CI at initial publication

For commit `5ca3f69a569cb845f406fb242296b2c3dcdfd894`, both the push run [40144928012](https://github.com/Centaurioun/FolioWeave/actions/runs/40144928012) and pull-request run [40144936907](https://github.com/Centaurioun/FolioWeave/actions/runs/40144936907) passed typecheck, deterministic unit/contract tests, and production build. GitHub attached non-failing runner annotations: the pinned checkout/setup-node actions target Node.js 20 while the runner forces Node.js 24, and `ubuntu-latest` is scheduled to migrate to Ubuntu 26.
