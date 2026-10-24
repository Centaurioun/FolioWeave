# Multi-Article Issue Composition Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Produce one durably recorded, QC-verified editable IDML issue derivative containing multiple approved manuscripts in distinct active Stories.

**Architecture:** A deterministic multi-article request binds all sources, mappings and blocks to one proposal digest. A batch IDML writer edits all selected Story XML from one source snapshot and rebuilds the archive once. The service uses the existing native-job journal, repository manifest and artifact store as a recoverable transaction; the UI submits only the exact proposal the editor reviewed.

**Tech Stack:** TypeScript, React, Express, Zod, JSZip, fast-xml-parser, existing repository/job/artifact stores, existing synthetic fixtures.

**Spec:** `docs/superpowers/specs/2026-10-25-multi-article-issue-composition-design.md`

## Global Constraints

- One source IDML, multiple DOCX manuscripts, distinct active Stories, one job, one final IDML and one QC report.
- Original IDML and DOCX bytes are immutable.
- Validate all assignment and content inputs before publishing output.
- Unmodified decompressed package entries and unselected Story XML remain byte-identical.
- Incomplete or ambiguous cross-store outcomes require reconciliation; never report success from a pending record.
- Confirmation binds the deterministic full proposal and resets on any proposal change.
- Use synthetic artifacts only. Do not run or modify InDesign documents.

## Review Focus

- Multiple output replacements are all based on source snapshots; no later edit can erase an earlier Story replacement. Test three targets in one archive.
- Idempotency-key conflict and restart cannot create duplicate artifacts. Test cross-request and persisted retry cases.
- Failure after any artifact/job/record durability boundary cannot yield success or lose reconciliation identity. Inject each boundary.
- Proposal digest changes with article order/set/source/story/style/block/plan version and stale confirmation is rejected. Test each dimension.
- Output QC covers all target content and verifies non-target Stories and untouched archive entries. Test exact source/output accounting.

---

### Task 1: Batch contracts and canonical proposal digest

**Files:**
- Modify: `packages/contracts/src/index.ts`
- Create/modify: `packages/contracts/src/issue-composition.ts`
- Test: `tests/issue-composition-contracts.test.ts`

- [x] Define `IssueCompositionArticleRequestSchema` and issue-level `IssueCompositionRequestSchema` with at least two articles for issue mode, all source identities, target Story, per-article role styles, ordered block ledger, issue version, proposal digest, and idempotency key.
- [x] Add canonical stable serialization/digest vectors proving relevant field mutations change the digest.
- [x] Add negative cases for duplicate article, target Story, block, role mapping, malformed hash/digest, and mismatched identities.

### Task 2: Atomic multi-Story IDML writer

**Files:**
- Modify: `packages/idml-core/src/composer/index.ts`
- Test: `tests/idml-composer.test.ts`

- [x] Add multi-replacement fixtures/tests and prove RED before implementation. (Synthetic three-active-Story acceptance fixture; no retained RED transcript.)
- [x] Implement `composeIdmlStories` that validates all targets/styles and lexical structures against the original archive, prepares selected Story edits from one source snapshot, and keeps single-Story composition as a wrapper. The implementation creates validation intermediates before the final ZIP; it does not strictly build the archive only once.
- [x] Reopen output and compare every selected story's parsed ordered text/paragraphs/style IDs/active frames, every unselected Story XML byte-for-byte, and every other decompressed entry byte-for-byte.

### Task 3: DOCX/article ledgers and full output QC

**Files:**
- Modify: `packages/docx-core/src/fidelity.ts`
- Create/modify: `src/server/issue-composition-qc.ts`
- Test: `tests/docx-fidelity.test.ts`, `tests/issue-composition-qc.test.ts`

- [x] Build an exact per-article ledger from ordered parsed segments, preserving text, paragraph boundary, Unicode and styles; reject unsupported or ambiguous segments. The supported subset is deliberately bounded; see review report.
- [x] Independently validate source/output SHA, full article accounting, target Story/frame identity, used style references, expected versus extracted text, untouched Story XML and package entries.
- [x] Ensure only complete QC receives `structurally-composed`; failure is explicit and does not publish a successful composition.

### Task 4: Recoverable durable composition service

**Files:**
- Modify: `src/server/issue-composition-service.ts`, `src/server/repository.ts`, `src/server/native-job-store.ts`, `src/server/artifact-store.ts`
- Test: `tests/issue-composition-service.test.ts`, `tests/project-persistence.test.ts`, relevant job/artifact-store tests

- [x] Establish job/idempotency before output publication; reject same key/different digest; recover same key/same digest from journal, pending record and artifacts after restart.
- [x] Persist lifecycle states and artifact identities in the existing repository manifest; return success only for job succeeded plus completed record.
- [ ] Inject failures at every listed cross-store boundary. Implemented fault/recovery coverage is narrower than this exhaustive matrix; see review report.
- [x] Ensure in-flight map cleanup in `finally`; no duplicate derivative publication for completed, running or reconciled retries.

### Task 5: Multi-article UI, routes and exact confirmation

**Files:**
- Modify: `src/components/EditableIssueComposerPanel.tsx`, `src/components/LayoutWorkspaceView.tsx`, `src/App.tsx`, `src/lib/api.ts`, `server.ts`
- Test: UI tests where available and `tests/issue-composition-server.test.ts`

- [x] Add multi-article selection, unique active Story assignment, per-article style review and full proposal view.
- [x] Reset checkbox/digest on article set, IDML, source identity, target Story, mapping or plan-version change. POST an exact computed digest and reject stale/mismatched confirmation on server.
- [x] Show one issue-level completion state, one consolidated `.idml`, QC report, and completed records after restart.

### Task 6: Three-article acceptance, review, CI and PR update

**Files:**
- Modify: synthetic fixture builders and `tests/issue-composition-server.test.ts`
- Modify: this plan with verified status

- [x] Build a synthetic source IDML with at least three distinct active Stories and three DOCX manuscripts with different roles/styles.
- [x] Run mandatory one-request acceptance: all three targets exact, no loss, no duplicate placement, unrelated Story/entries unchanged, sources unchanged, one download and QC, durable restart/reopen and idempotent no-republish. API acceptance and browser workflow are recorded in the review report.
- [x] Run conflicts, plan/source changes, unsupported formats, revoked confirmation and persistence faults. Exhaustive per-boundary fault injection remains open as stated under Task 4.
- [x] Run independent Luna Medium security/quality review and fix important/blocking findings.
- [x] Run `npm test`, `npm run lint`, `npm run build`, `git diff --check`; inspect final paths and CI on final PR head. GitHub Actions is pending on the pushed head; GitGuardian passed.
- [ ] Update only PR #15; do not create another PR or merge.

## Execution Evidence (2026-10-25)

Implementation and verification evidence, including six refinement cycles, is recorded in [the editable issue composer review](../../reviews/2026-10-25-editable-issue-composer-six-cycle-review.md). PR #15 is updated and remains unmerged; its GitHub Actions checks are pending.
