# FolioWeave Studio — ChatGPT Continuity Handoff

**Snapshot date:** 2026-10-25 (Europe/Istanbul)  
**Purpose:** Transfer the **current FolioWeave conversation, product intent, implementation history, and immediately pending task** into a fresh ChatGPT conversation with no loss of operating context.  
**Repository:** https://github.com/Centaurioun/FolioWeave (private)  
**Handoff branch:** docs/chatgpt-handoff-2026-10-25 (documentation only; deliberately independent of PR #15)  
**Handoff file:** docs/handoffs/2026-10-25-folioweave-chatgpt-handoff.md  
**Important:** This document is a point-in-time record. GitHub live state must be checked again before acting. The repository's AGENTS.md and current source code remain authoritative for engineering operations.

---

## 0. INSTRUCTIONS TO THE NEXT CHATGPT — READ FIRST

The owner is opening a new ChatGPT conversation because the previous conversation reached its context limit. Continue naturally, in Turkish, from the exact point described here. The owner may paste the **latest Codex completion report for PR #15** as the next message; treat that as the current review task.

**DO NOT respond to this handoff by inventing or producing another Codex Goal, correction prompt, preflight prompt, or plan.** The complete *previous* Codex correction prompt is reproduced in Appendix A strictly for historical continuity. **That prompt has already been executed by Codex**, and its result is PR #15 at commit 24e32bcd299fc497a420ff57fe2e3fa63b5f38ca. The owner will give its result to the new chat and expects the assistant to evaluate that result, not restate the instructions.

**Immediate next action:** Independently review the updated, open and unmerged PR #15 at its *actual live HEAD*; verify GitHub CI, changed code, three-article single-IDML composition, QC, complete proposal authorization, cross-store recovery/idempotency, persisted records and source immutability, and the browser-flow evidence. Give a clear **merge GO or NO-GO** with real blockers, if any. If GO, **ask for explicit authorization before merging PR #15**. If material blockers remain, describe *one consolidated correction round on the same PR*—not a parade of new preparation milestones—and preferably avoid generating a lengthy Codex prompt until the owner requests one. The owner expressly wants to **build and use the application**, not endlessly run readiness tests.

Never merge PR #15 based on this handoff alone. PR #15 is not merged as of the snapshot. The owner's general enthusiasm for moving ahead does **not** erase the prior practice of explicit authorization for each repository merge or a separate permission boundary for executing InDesign.

**No live Adobe InDesign run is authorized here.** Offline editing of copied IDML archives is distinct from controlling Adobe's GUI/UXP host. Preserve the source files and classify offline output honestly.

**Handoff repository access:** the URL is in a private GitHub repository; use the connected GitHub app/connector to fetch it, rather than attempting to substitute public web results. If the branch is later merged, the file should also be accessible on main.

---

## 1. MOST IMPORTANT VERIFIED STATUS

At snapshot time, independently fetched from GitHub via the connected account Centaurioun:

| Item | State |
| --- | --- |
| Repository | Centaurioun/FolioWeave |
| Main HEAD | **4603287c7d54349eb8626194e6fb95bd01cabc9e** (PR #14 squash merge) |
| Current product PR | **#15 — feat(composer): generate editable IDML issues from DOCX** |
| PR URL | https://github.com/Centaurioun/FolioWeave/pull/15 |
| PR head branch | **feat/editable-issue-composer** |
| PR HEAD | **24e32bcd299fc497a420ff57fe2e3fa63b5f38ca** |
| PR state | **OPEN, not merged**, targets main, GitHub mergeable true |
| PR diff | 31 files, +3,462 / -25 at latest head |
| GitHub checks | Two Typecheck/Unit/Contract Tests & Production Build SUCCESS; GitGuardian SUCCESS |
| Tests | Owner/Codex reported **279/279 via npm test**; PR description asserts this and GitHub Actions succeeded. Read the actual CI job logs to confirm total if relying on a fresh independent test-count claim. |
| Typecheck/build | Reported passed locally and successful in CI |
| Live InDesign | **NOT TESTED**; no supported claim of Adobe-native compatibility, actual overset/fit, or PDF render |

The previous assistant used GitHub tools to fetch PR #15 and the check-runs at this exact HEAD and independently read the design, implementation, and six-cycle review. The assistant **had not yet issued its final independent GO/NO-GO decision** when the conversation handoff was requested. Do not retroactively claim such a decision.

Live check-runs returned SUCCESS:
- https://github.com/Centaurioun/FolioWeave/actions/runs/40138823484/job/121006005513
- https://github.com/Centaurioun/FolioWeave/actions/runs/40138819795/job/121005996079
- GitGuardian Security Checks SUCCESS.

**No merge action on PR #15 has been performed.**

---

## 2. OWNER INTENT, COLLABORATION STYLE AND COMMUNICATION CONTRACT

- Respond **in Turkish** in an expert, natural, conversational tone. The owner may occasionally write in English.
- Prioritize **one substantial, integrated product objective**, supported by parallel subagents (Superpowers) and TDD, rather than a sequence of tiny preflight/approval-gate PRs.
- The owner explicitly said, in substance: *Let us start building the actual application; if problems appear, fix them during the work. Analyze the larger Editable Issue Composer and give one substantial task instead of a thousand small trial phases.*
- Clearly distinguish actual GitHub code/CI evidence from Codex's self-report. Independently audit important claims.
- Use **Superpowers** skills as appropriate: using-superpowers, brainstorming, writing-plans, subagent-driven-development, dispatching-parallel-agents, using-git-worktrees, TDD, systematic-debugging, verification-before-completion, requesting/receiving-code-review, finishing-a-development-branch. Avoid invoking ceremony for its own sake.
- For significant delivery/review, use **Six Cycle Iterative Refinement**: requirements, adversarial challenge, observed evidence, defect corrections, integration, independent verification. Six passes are not six separate pilot PRs.
- Delegate independent coding tasks to ~4–6 agents with exclusive file ownership when practical; do not fabricate observed concurrency, agent models, or successful checks.
- When a new implementation Goal is **actually requested**, write it in **English** as a practical, complete Codex task (a ChatGPT WritingBlock is preferred in-chat) with specific files, acceptance criteria, full workflow, test and PR instructions. Follow through to a **single integrated PR**, not one PR per subtask.
- For *this current handoff and the next reply to the Codex result*, **DO NOT write a new Codex prompt**.
- Do not call a successful synthetic test a native InDesign verification; no fake PDF, INDD or font metrics.
- Protect private manuscripts, unpublished IDML/INDD, licensed fonts, secrets and local test corpora. Only synthetic/redistributable files in Git. Keep private results in git-ignored .local directories.
- Preserve existing worktrees and local state. User's macOS local repo: /Users/yusuf/Repos/FolioWeave; Composer worktree: /Users/yusuf/Repos/FolioWeave-composer. Those machine-specific paths cannot be accessed directly by a cloud-only tool unless it has authorized desktop/local access.
- Do not address the owner by name just for warmth.
- If reviewing a PR: state scoped GO/NO-GO; if approved by the owner, squash merge with expected-head guard and reverify main; without approval, do not merge.

---

## 3. PRODUCT VISION

**Product:** FolioWeave Studio — human-in-the-loop magazine/periodical issue composition and quality workbench.

Goal: Import previous magazine layouts as IDML, analyze their design structure and Story/frame/style references, import new DOCX editorial content, plan a new issue, map manuscripts into existing layouts, generate a **genuinely changed and editable IDML derivative** with exact source-text accounting, review structural preview/QC, save work locally and download output. Later, if explicitly authorized, validate a disposable derivative in actual Adobe InDesign to measure live fit, overset and render quality.

The first end-to-end release is intentionally **template-based**: reuse an existing publication IDML as a structural template. It is not yet an autonomous layout-generating or press-ready publishing engine. A handoff ZIP containing originals, JSON content ledgers and mappings is a useful *separate* output, not the edited magazine file.

Terminology:
- **IDML:** InDesign Markup Language, ZIP/XML exchange format that InDesign can normally import for editing.
- **INDD:** Adobe InDesign native project file; Node-generated IDML must NOT be presented as INDD.
- **Story:** InDesign's textual flow content, linked to one or more TextFrames; identified by Story Self and TextFrame ParentStory, often stored as Stories/Story_*.xml.
- **DOCX:** imported Word manuscript; original bytes and SHA-256 must remain untouched.
- **Structural preview:** offline approximate geometry/content reconstruction; NOT Adobe-rendered page proof.
- **QC:** deterministic package, target, paragraph, style and byte-integrity checks. Does NOT measure actual typeset overflow.
- **Overset:** text overflow in native InDesign; currently **not measured**.
- **Native proof:** only when an authorized actual host verifies the exact derivative and its document identity.

The UI is a **nine-section Turkish editorial workbench**. Existing components must be extended, not replaced with a separate prototype. The design system uses a warm editorial palette; Fraunces headlines, Plus Jakarta Sans UI and IBM Plex Mono for technical identifiers.

---

## 4. DECISIONS AND PREVIOUS MERGED HISTORY

**2026-10-23 to 2026-10-25** saw a staged development process. Many early tasks were deliberately cautious, but owner priority then pivoted decisively toward real product output.

All below PRs were merged to main in the previous conversation after explicit owner approval; their merge SHAs were previously verified:

| PR | Scope | Main merge commit |
| --- | --- | --- |
| #4 | Architecture/research documentation | 70702077476a67c053074c76d9a6fd6e13a06622 |
| #5 | G0-CI reproducible workflow | f38511a2210e523ec1d8d7c320bdebd39372bf84 |
| #6 | G0-POLICY scoped approvals and operation preconditions | e8e0784b8553f19e756fcb5e96d107b54d39d374 |
| #7 | G0-STATE durable native job/artifact storage | a46ba2ec98a55bed657bb2907df28b77f80018b4 |
| #8 | G1.1 read-only native schemas / mocks | 9b35a44337386edad2c52424343ab3250c18e98b |
| #9 | G1.2 exact, fail-closed native target selection | aa4b1784d5da92aad2054898b2b495a61f425960 |
| #11 | G1 native host-readiness synthetic worker infrastructure | 18a2f72c8a7a11c6cd45e841780bcff7eb9fa3b9 |
| #12 | Native pilot preflight contracts and statically reviewed UXP candidate | 71937e53eaeafb5533e3515d17b22290abbb2134 |
| #13 | Paired local UXP channel candidate | bc31b0495729ffee004df045fca9ede183deea4d |
| #14 | Persistent FolioWeave Studio working MVP | **4603287c7d54349eb8626194e6fb95bd01cabc9e** |
| #15 | Multi-article editable IDML composer | **OPEN, NOT MERGED**; latest HEAD 24e32bcd299fc497a420ff57fe2e3fa63b5f38ca |

Some PR numbers are absent from this table because their role is not verified here; do not invent entries.

### G0/G1 reusable architecture

- Immutable artifact bytes and hash-bound metadata, append-only native job journal, scoped permission/precondition checking.
- Private materializer for verified derivatives; fixed synthetic child process and bounded private stdin/stdout IPC.
- Trusted application catalog and same-origin loopback Express server.
- Synthetic native inspection evidence explicitly untrusted; **no host-origin proof from Node mock processes**.
- Paired one-shot UXP candidate with narrow loopback request and owner-issued ticket. InDesign runtime networking/port/CORS compatibility was never verified live.
- PR #14 established local persistent project/source/plan records, structural previews, DOCX-based recommendations, Story binding and downloadable source-preserving handoff ZIP, with 234 tests at that milestone.
- PR #15 adds actual changed IDML generation; was initially single article/single Story (253 tests), then expanded to a consolidated three-article issue (279 reported tests).

The previously authoritative long-term plan is:
- docs/superpowers/specs/2026-10-23-native-ground-truth-safe-publishing-design.md
- docs/superpowers/plans/2026-10-23-native-ground-truth-safe-publishing-implementation.md

That plan has G2 geometry, G3 backend comparison, G4 DOCX placement, G5 native audit, G6 design DNA. The user has **superseded the strategy of treating each as a new micro-gate**. Keep useful technical ideas, but optimize for integrated usable software.

---

## 5. CURRENT PR #15 — FULL TECHNICAL OVERVIEW

**URL:** https://github.com/Centaurioun/FolioWeave/pull/15  
**Branch:** feat/editable-issue-composer  
**Current HEAD at handoff:** 24e32bcd299fc497a420ff57fe2e3fa63b5f38ca  
**Base main:** 4603287c7d54349eb8626194e6fb95bd01cabc9e  
**State:** OPEN, CLEAN, unmerged.

### Initial PR #15 state and prior independent findings

At initial HEAD **9ff5c1ef699cf276db44381da1808519d04e49ce**, Github CI was green with 253 tests. The previous assistant inspected implementation and found three meaningful incomplete product concerns:

1. **Single-Story output only:** composeIdmlStory replaced just one target Story in an IDML; composing A and B separately produced separate derivatives rather than one new issue.
2. **Cross-store completion ambiguity:** IssueCompositionService saved a composition record before its job transition to succeeded; a retry could return a saved record without verifying durable success.
3. **Stale UI confirmation:** Changing article/Story/style mapping did not necessarily reset approval; server relied on a confirmed boolean rather than a digest of exactly what was reviewed.

The owner wanted all resolved **in the existing PR #15**, no new preflight work. The previous assistant issued one comprehensive correction prompt; its full substance appears as **Appendix A**. Codex executed it and updated PR #15.

### Updated PR #15 implementation at 24e32bcd...

Implemented product behaviors, corroborated through updated PR description, design/review documents and repository source inspection:

- A batch composition request binds one project, one immutable IDML file/hash, an issue-plan ID/version, **articles[]** of distinct imported DOCX files/hashes, ordered blocks, per-article style mapping, distinct active Story targets, a deterministic **proposalDigest**, explicit confirmation and idempotency key.
- New **composeIdmlStories** validates all target Stories/styles against source, changes requested Story XML contents, rebuilds a new IDML ZIP, and leaves the original IDML unchanged. Existing single-Story mode is compatible with the same service.
- For a supported subset of manuscript content, retain paragraph order, full Unicode characters, line breaks and selected existing paragraph/character styles.
- Reject ambiguous or unsupported DOCX features rather than silently flattening: **partial inline run formatting, tables, embedded images, tracked changes/revisions, hyperlinks, footnotes**, and other unsupported OOXML cases. Complex DOCX fidelity is NOT implemented.
- The independent QC module parses source and output, verifies modified Story text and style references, explicit paragraph boundaries, active frame identity, untouched decompressed ZIP entries and SHA-256. Classify success as **structurally-composed**, NOT native verified. File remains editable in principle as IDML exchange format, but actual Adobe opening was not tested.
- React Composer panel now selects multiple articles; maps each to a distinct supported Story; presents full text review; binds confirmation to exact digest so relevant proposal changes revoke approval; displays one output IDML and one QC report; persists records.
- Express endpoint connects the UI to durable application-owned repository/artifact and job stores. Job journal is idempotency authority. Same key/different digest conflicts; same key/same completed digest reuses confirmed artifacts. Incomplete/uncertain multi-store outcomes should be reconciliation-required, not silently treated as success.
- One **source-preserving handoff ZIP** from PR #14 remains a different workflow and must not be conflated with edited IDML.

Important updated implementation files (fetch latest HEAD rather than assuming code shape):
- packages/contracts/src/index.ts — batch issue composition schemas + digest.
- packages/idml-core/src/composer/index.ts — batch Story writer.
- packages/docx-core/src/fidelity.ts — constrained text fidelity.
- src/server/issue-composition-service.ts — workflow/journal/artifacts, reconciliation/retry.
- src/server/issue-composition-qc.ts — independent QC.
- src/server/repository.ts — persistent records and uncertain-write policy.
- src/server/native-job-store.ts — job lifecycle.
- src/server/artifact-store.ts — source/derivative/report integrity.
- server.ts — Express integration.
- src/App.tsx, src/components/EditableIssueComposerPanel.tsx, src/components/LayoutWorkspaceView.tsx, src/lib/api.ts — UI.
- packages/fixtures/src/index.ts and tests/issue-composition-server.test.ts — three-article fixture / acceptance.
- docs/superpowers/specs/2026-10-25-multi-article-issue-composition-design.md
- docs/superpowers/plans/2026-10-25-multi-article-issue-composition.md
- docs/reviews/2026-10-25-editable-issue-composer-six-cycle-review.md

**Precisely observed code:** The updated IssueCompositionService checks proposalDigest against canonical request digest, uses the existing NativeJobStore for idempotency, persists an artifacts-published record, transitions the job to succeeded, then completes the record; on uncertainty it attempts reconciliation. The QC module uses fresh IDML parsing and compares expected Story paragraphs/used styles, active frame identities and untouched package entries. These are positive architectural observations, **not substitutes for an independent review of all failure paths**.

### Codex's latest completion report — facts and limits

Codex reported:
- 279/279 npm tests; lint, build and git diff --check successful.
- 3/3 GitHub checks green on updated HEAD (independently verified).
- Synthetic 3-article issue in one IDML, each target with 3 blocks.
- Browser mapping/review/confirm/compose/download performed; Brave blocked direct file-URL upload, so test fixtures were loaded into isolated project through loopback API. Browser workflow succeeded *after setup*.
- Single and multi-article composition, supported source-fidelity, durable restart/replay all GO within synthetic coverage.
- Real Adobe InDesign open/render NOT TESTED. Native overset NOT MEASURED.
- **Incomplete exhaustive fault injection across every cross-store persistence boundary**; acknowledge as real residual risk.
- **Batch writer builds validation intermediates before final ZIP**, so the strict "generate archive exactly once" optimization wasn't met; evaluate whether this is a genuine correctness/blocking issue rather than blindly creating another task.
- Existing Vite __dirname warning and ~501 kB JS chunk warning.
- Six review passes, nine delegated lanes, actual peak parallelism **NOT OBSERVED**.

**Synthetic example artifact** recorded on user's local Mac, not committed to Git:
- /Users/yusuf/Downloads/folio-art_322b373e-9897-4972-847e-a80cb1d4219e.idml
- Downloaded IDML SHA-256: c4f3123e752140aa12ecbc723a5f1e1bf4ccd58c8352ab04748c0f54036b2e29
- Original IDML SHA-256: 7c467b44687569d4146b8f3458490311cdea7c45b20d30267fcd115680efeb16
- Changed Stories/frame identities: batch_a/frame_batch_a, batch_b/frame_batch_b, batch_c/frame_batch_c.
- Three source blocks per target; eight untouched decompressed ZIP entries were byte-identical.
- **Nuance from six-cycle report:** this downloaded browser artifact was generated **before the final detailed QC-report contract revision**. Later API acceptance tests passed against the newer contract; do not claim the exact browser-downloaded artifact independently demonstrates the final QC payload shape.
- The artifact is local only; GitHub cannot be used as evidence that the file exists today without authorized local inspection.

### Six-cycle report

https://github.com/Centaurioun/FolioWeave/blob/feat/editable-issue-composer/docs/reviews/2026-10-25-editable-issue-composer-six-cycle-review.md

Summaries of the six completed engineering passes:
1. **Issue transaction:** one job, multiple articles, one derivative and one QC, single-item backward compatibility.
2. **Lexical/package integrity:** prepared Story edits from same source, validation of untouched XML parts.
3. **Supported DOCX subset:** explicit refusals for unsupported formatting/content.
4. **Persistence/retry:** durable job, record, artifact checking and some injected failures; exhaustive matrix incomplete.
5. **Review/approval:** exact digest and full-text review; browser flow run with API-assisted fixture upload.
6. **Native truthfulness:** structural-only claims; independent Luna Medium code review found no final blocker, no actual Adobe test.

The PR's six-cycle report contains an outdated line saying GitHub Actions checks "pending" from its writing time. Later GitHub API inspection confirms all three checks SUCCESS at the latest HEAD. Use live GitHub status over historical prose.

---

## 6. IMMEDIATE NEXT REVIEW — SPECIFIC CODE AND EVIDENCE CHECKLIST

**Your next user message will likely repeat the last Codex completion report above. Do not generate another implementation prompt as your reply. Review, decide, ask to merge if appropriate.**

1. Fetch live PR #15 and compare HEAD with expected 24e32bcd... If HEAD differs, inspect the new changes.
2. Fetch CI check runs and actual logs for test total, lint/build; do not rely only on PR body.
3. Review the **delta from 9ff5c1ef... to 24e32bcd...**, focusing on source content extraction fidelity and batch writer behavior.
4. Check **multi-article correctness:** no duplicate Story IDs or article IDs; no loss of earlier Story replacement; no accidental source mutation; exact text/Unicode/paragraph/style QC for all targets; source and untouched entry comparisons.
5. Check **UI approval digest**: confirm the *same* canonical request fields and article order are used in client and server; all relevant changes revoke confirmation; no stale plan/data can be silently approved; user actually reviewed the full source blocks.
6. Check **durable completion and retries:** return completed only when journal succeeded + record completed + valid artifacts; confirm the same idempotency key reused for different digest is rejected and the same request after restart doesn't republish. Review failure windows before/after each write, journal transition and record completion; incomplete exhaustive fault injection might warrant a narrowly scoped test addition if a concrete unsafe path exists.
7. Check **privacy/API**: loopback-only, no external content upload, no path traversal / unbounded payload, original files immutable, no unapproved Adobe execution, download integrity.
8. Check **browser test provenance**: real UI path exercised after fixtures were seeded via loopback API; don't claim full native OS file-chooser upload path passed.
9. Separate **MVP merge readiness** from **Adobe/open/overset/baskı readiness**. The latter is NOT TESTED, not automatically a reason to block merging a clearly labeled offline structural composer.
10. If a **genuine correctness/security blocker** exists, clearly identify code/evidence and propose **one consolidated fix in PR #15**. Avoid speculative extra rounds.
11. If no blocker, state **PR #15 merge GO** and ask the owner to authorize squash merge. When approved, merge with an expected SHA check and verify main HEAD.
12. After merge, move product forward: actual InDesign open/manual test of a known synthetic derivative with explicit bounded permission, product UX and format fidelity expansion. Do NOT fall into another long chain of G1 readiness or small prep PRs.

Recommended tools: connected GitHub app (mcp__GitHub__fetch_pr / fetch_pr_patch / fetch_file / check-runs / job logs / compare_commits). Private source: do not attempt to find through public web. If tools require explicit link_id, use the Centaurioun account linked to the repo.

---

## 7. TECHNICAL AND SECURITY INVARIANTS

1. Source IDML, DOCX, PDFs and images immutable; SHA-256 recorded; never overwrite original. Derivative gets new artifact ID and SHA.
2. Never rewrite editorial prose with AI without explicit authorization; preserve source ordered blocks and characters.
3. Target Story must be active, visible on a document spread, editable, not orphan/master-only/hidden-only, and document fingerprint and selected plan verified. Orphan Story Self="uc29" is a known regression guard.
4. Reject unsupported Story structure or broken frame thread; no active/frontmost-document fallback; no basename-only target selection.
5. Harden IDML/DOCX ZIP/XML input (ZIP Slip, bombs, XXE/DOCTYPE), preserve untouched package parts.
6. Source-backed recommendations and structural geometry are approximate; style roles must be mapped to real existing styles.
7. No fabricated native-app-verified output or InDesign-rendered PDF/INDD from Node/browser.
8. A private stdio synthetic child exit is not proof the Adobe host finished anything.
9. Paired local UXP report proves at best a credentialed local session, not Adobe process identity or exact host-opened bytes.
10. Do not upload private manuscript materials, fonts, secrets or proprietary binary fixtures to GitHub/CI; do not commit .local contents.
11. Production output success must be tied to durable journal/artifact/record evidence, with uncertain cross-store outcomes requiring reconciliation.
12. Explicit human approval for actual live InDesign/plugin/document interaction; offline derivative composition is already in product scope and does not require Adobe launch.
13. Existing PRs should not be silently merged. The documentation handoff PR is separate from application PR #15.

---

## 8. CURRENT AND FUTURE PRODUCT PLAN (AFTER THIS PR REVIEW)

**Current milestone:** Merge a sufficiently verified PR #15: the unified Editable Issue Composer, with one structurally valid changed IDML containing 3 synthetically tested articles. Do not jump to future roadmap before reviewing PR #15.

**Near term after merge:**
- Run FolioWeave app locally; exercise importing authorized own IDML/DOCX and managing issue-level compositions.
- Verify an exact disposable synthetic output IDML **opens correctly in real Adobe InDesign** with the owner explicitly approving the exact file and operations (manual open; no broad scripts).
- Inspect native Story text, style application, font links, geometry and **overset** and log mismatches. Native tests cannot retroactively convert old synthetic tests into host proof.
- Fix real compatibility problems in the product integrated branch/PR, not endless standalone preflight-only PRs.
- Improve high-value document fidelity (mixed inline styles, tables, footnotes, images, hyperlinks and revision policy) based on actual user sample needs; fail closed where unsupported.
- Improve design/page fidelity using real opened documents and geometric reference pairs; Design DNA once source and native evidence justify it.
- Enhance layout/page-budget controls, native proof PDFs, reusable design archetypes and eventually automated publication quality, always without overwriting original sources.

**Do not prematurely claim:**
- Live Adobe native adapter works.
- IDML opens in InDesign.
- Text fits frames.
- Layout is press-ready.
- A full book/issue can be composed with *every possible* DOCX feature.
- Automated native output or PDF export is enabled.

The owner explicitly asks for substantive progress in the usable FolioWeave application, and is frustrated with endless micro-decision loops. Keep feedback precise and engineering-led.

---

## 9. SUPERPOWERS BRAINSTORMING AND SIX-CYCLE HANDOFF REFINEMENT

This handoff itself was prepared as an evidence-based continuity artifact, not a product implementation. The owner specified the output and opted out of more questions; the assistant selected a **single comprehensive repo Markdown handoff** rather than a generic conversation summary or a new Codex Goal.

**Brainstorming options evaluated:**
- **A. Plain chat summary only:** rejected; the next chat cannot reliably locate a stable canonical source.
- **B. Change PR #15 by adding conversational documentation:** rejected; mixes documentation-only cross-session continuity with an unmerged product feature and changes its reviewed HEAD.
- **C. A dedicated handoff document in a separate GitHub branch and documentation-only PR:** selected. It gives the next chat a stable linked file without silently merging application changes.

**Six consecutive refinement passes (editorial review, not six independent AI-agent trials):**

1. **Current-state accuracy:** Compare main commit, PR #15 HEAD, OPEN/unmerged state, live CI conclusions and code source paths to fetched GitHub state. Do not label local self-reported test counts as independently re-run.
2. **User intent:** Preserve preference for Turkish, deep technical independent audits, single integrated implementation Goals, no repetitive preflight micro-PRs, explicit merge/live-native authorization.
3. **Architecture:** Map actual IDML/DOCX parsing, composition, QC, UI and storage modules; separate structurally generated IDML from handoff ZIP and native proof.
4. **Pending action:** Distinguish the **already executed** correction prompt (Appendix A) from the **current pending review** of Codex's updated PR #15 result. Exclude any instruction to regenerate a Codex Goal now.
5. **Limitations and adversarial checks:** Preserve warnings about incomplete cross-store fault-injection, intermediate ZIP validation, browser fixture-upload nuance, missing Adobe live evidence and synthetic output provenance; avoid false completion claims.
6. **Handoff usability:** Place immediate instructions first, actionable links and exact SHAs near the top, previous correction text in an appendix, and a short starter prompt in the assistant's chat response outside this document.

**Review outcome:** Continuity-ready after GitHub write/readback verification. The handoff does **not** certify PR #15 merge readiness; that is the next conversation's review task.

---

## 10. CANONICAL REPOSITORY REFERENCES

Repository:
- https://github.com/Centaurioun/FolioWeave

Open product PR:
- https://github.com/Centaurioun/FolioWeave/pull/15

Latest PR #15 review report (branch):
- https://github.com/Centaurioun/FolioWeave/blob/feat/editable-issue-composer/docs/reviews/2026-10-25-editable-issue-composer-six-cycle-review.md

Latest multi-article design:
- https://github.com/Centaurioun/FolioWeave/blob/feat/editable-issue-composer/docs/superpowers/specs/2026-10-25-multi-article-issue-composition-design.md

Latest implementation plan:
- https://github.com/Centaurioun/FolioWeave/blob/feat/editable-issue-composer/docs/superpowers/plans/2026-10-25-multi-article-issue-composition.md

Root engineering contract:
- https://github.com/Centaurioun/FolioWeave/blob/main/AGENTS.md

Prior persistent MVP design (merged):
- https://github.com/Centaurioun/FolioWeave/blob/main/docs/superpowers/specs/2026-10-24-working-mvp-design.md

Original architecture:
- https://github.com/Centaurioun/FolioWeave/blob/main/docs/superpowers/specs/2026-10-23-native-ground-truth-safe-publishing-design.md

**If links to this handoff use the handoff branch, remember that it is deliberate: the handoff PR may still be unmerged to main, while application PR #15 remains separately unmerged.**

---

# APPENDIX A — LAST CODEX CORRECTION PROMPT (ALREADY EXECUTED)

**Status: HISTORICAL. DO NOT REISSUE.**

The following is the full prior task instruction, preserved so the new assistant can see exactly what Codex was asked to accomplish. The owner has **already received and will paste Codex's completion report for this task**.

## FOLIOWEAVE — COMPLETE EDITABLE ISSUE COMPOSER IN PR #15

### Mission

You are Codex, acting as Lead Engineer and Multi-Agent Orchestrator.

Repository: /Users/yusuf/Repos/FolioWeave

Existing PR: https://github.com/Centaurioun/FolioWeave/pull/15

Reviewed head: 9ff5c1ef699cf276db44381da1808519d04e49ce

**Continue the existing PR #15. Do not create additional PRs. Do not merge.**

The current implementation can generate a modified IDML derivative for one article and one Story, but the product objective is an **editable magazine issue containing multiple approved manuscripts within the same IDML derivative**.

Complete that product objective now.

The owner does not want another sequence of preflight or readiness milestones. Make implementation decisions, run tests, repair defects and integrate everything within this single work cycle.

#### 1. Correct the core product workflow

Implement an atomic, issue-level composition operation:

- One approved source IDML layout.
- Multiple DOCX articles.
- Multiple distinct, existing editable Stories.
- Explicit article-to-Story and style mappings.
- One composition request and durable job.
- **One final .idml derivative containing all approved replacements.**

A separate IDML file per article is not acceptable for the issue-level operation.

Keep the existing single-Story composer as a reusable lower-level operation if appropriate.

Use a batch XML rewrite and rebuild the archive once, or another proven approach that preserves all previous replacements.

Reject duplicate targets, missing manuscripts, conflicting assignments, stale plans, unsafe Stories and unsupported source content before publishing the output.

Preserve all untouched XML package entries byte-for-byte after decompression.

Do not alter immutable original IDML or DOCX source bytes.

#### 2. Correct durable job and record consistency

Inspect:

- src/server/issue-composition-service.ts
- src/server/repository.ts
- src/server/native-job-store.ts
- src/server/artifact-store.ts

The current implementation persists a composition record before the job reaches succeeded.

Fix the failure path where a later job transition fails but a subsequent request receives the previously saved record as if composition had completed successfully.

Requirements:

- Publish a successful composition only after all required durable conditions are established.
- Treat ambiguous cross-store outcomes as reconciliation-required.
- Never return success solely because an incomplete composition record exists.
- Preserve idempotency across retries and restarts.
- Reject conflicting requests sharing an idempotency key.
- Prevent duplicate output publication.
- Clean the in-flight request registry after success and failure.
- Preserve uncertain output artifacts for reconciliation.
- Add fault-injection tests for every meaningful persistence boundary.

Reuse existing stores and journals. Do not build another database.

#### 3. Bind user confirmation to exact composition intent

Inspect the Composer React components.

The confirmation must be invalidated when any relevant input changes:

- Selected article or article set.
- Selected IDML source.
- Target Story.
- Paragraph or character style mapping.
- Source identity.
- Issue-plan version.

Do not reuse an old checkbox confirmation after a mapping changes.

The server must validate a deterministic digest or equivalent exact authorization of the confirmed composition proposal, not merely a client boolean that can outlive the user's review.

Ensure UI labels and result screens clearly distinguish single-article placement from complete issue composition.

#### 4. Strengthen real output QC

For the final generated IDML:

1. Reopen it through the hardened parser.
2. Extract every modified Story's ordered content.
3. Compare extracted text with the approved manuscript ledger.
4. Check paragraph boundaries, whitespace and Unicode fidelity.
5. Verify style references actually used.
6. Verify all target Story and frame identities.
7. Confirm all unrelated Stories remain unchanged.
8. Confirm all other package entries remain unchanged.
9. Verify source and output SHA-256 hashes.
10. Validate block accounting across every included article.

Do not call an output structurally-composed unless all required checks pass.

Use explicit failures for missing or unsupported content; never silently omit it.

Keep overset not-measured and native compatibility NOT TESTED until independently verified.

#### 5. Complete the product interface

Build the actual multi-article issue composition workflow in the existing Turkish React interface.

The user must be able to:

- Choose the IDML source.
- Select multiple DOCX articles.
- Assign each article to a suitable Story.
- Review existing paragraph/character style mappings.
- Review the complete proposed issue.
- Confirm exact assignments.
- Generate one consolidated derivative.
- Download the .idml and its QC report.
- Reopen a saved composition after restarting FolioWeave.

Preserve the existing single-article flow only if it remains useful and clearly labeled.

Do not require manual CLI steps for normal use.

#### 6. End-to-end acceptance tests

Test the real application API with synthetic IDML/DOCX artifacts.

Mandatory acceptance scenario:

**A three-article magazine issue**

- Three manuscripts with different text and style roles.
- Three distinct active Stories in one source IDML.
- One approved issue composition.
- One generated output IDML.
- All three articles present in their assigned Stories.
- No source text loss.
- No unrelated Story modification.
- No duplicate placement.
- Structural QC passes.
- Original documents remain unchanged.
- Download works.
- Record and artifacts survive restart.
- Repeated idempotent requests do not regenerate the output.

Also test multi-article conflicts, changed plans, failed persistence transitions, wrong target identities, unsupported formatting and revoked confirmations.

Include meaningful browser interaction testing where the available environment supports it. If a browser runner is unavailable, disclose that limitation rather than claiming UI E2E verification.

#### 7. Engineering execution

Use applicable Superpowers skills:

- Brainstorming and writing-plans for a short, actionable design.
- Subagent-driven development.
- Parallel agents with exclusive file ownership.
- Test-driven development.
- Systematic debugging.
- Independent security and quality review.
- Verification before completion.
- Six Cycle Iterative Refinement.

Use 4–6 parallel agents where tasks genuinely permit it.

Suggested domains:

1. Multi-Story IDML writer.
2. Multi-article contracts and content accounting.
3. Durable jobs, recovery and idempotency.
4. Composer React workflow and confirmation integrity.
5. Real output QC and end-to-end integration.
6. Independent reviewer.

Perform internal integration continuously. Do not pause for separate owner approvals on ordinary implementation decisions.

Fix all blocking review findings in this PR.

#### 8. Verification and deliverables

Run:

- Focused multi-Story IDML tests.
- DOCX fidelity tests.
- UI workflow tests where available.
- API and persistence fault-injection tests.
- Complete regression suite.
- npm test or pinned Bun equivalent.
- npm run lint.
- npm run build.
- git diff --check.

Verify GitHub CI on the final PR head.

Document the supported editorial subset and unsupported cases accurately.

Update **PR #15** with the implementation and results.

Provide a concrete synthetic three-article output example, including derivative SHA, affected Story IDs, textual verification results and exact native-verification limitations.

#### Final decisions

Report separately:

- Single-article composition: GO/NO-GO.
- Multi-article consolidated issue composition: GO/NO-GO.
- Source fidelity and structural QC: GO/NO-GO.
- Durable persistence and restart: GO/NO-GO.
- Browser UI validation: PASS/NOT TESTED/FAIL.
- Live Adobe InDesign compatibility: NOT TESTED unless separately authorized.

Do not run or modify a real InDesign document without exact-target approval.

**Finish the working application feature, update PR #15 and stop. Do not merge the PR.**

---

# APPENDIX B — EXACT LAST OWNER/CODEX RESULT TO EXPECT

The owner has already reported these assertions (repeated here so a future context window knows what to review):

- PR #15 updated, OPEN/unmerged, latest commit 24e32bcd299fc497a420ff57fe2e3fa63b5f38ca.
- GitHub Actions checks and GitGuardian passed.
- npm test 279/279, TypeScript lint, build and diff check succeeded.
- One source IDML + different DOCX manuscripts + distinct active Story targets => one request, one derived IDML, one QC.
- Digest-bound confirmation; restarted idempotent replay and completed persistence tested.
- Three-article browser artifact downloaded, hashes and target Story/frame IDs as in section 5.
- Browser tested except direct file-URL fixture upload (Brave blocked).
- No real InDesign compatibility/overset/native PDF measurement.
- Unsupported rich DOCX constructs rejected.
- Not every persistence boundary has an exhaustive fault-injection test.
- ZIP validation intermediates mean the writer did not strictly build once.
- Six-cycle review file committed; nine delegated lanes; peak concurrency unobserved.

**Now read the user's next message and evaluate PR #15; do not regenerate Appendix A as instructions.**
