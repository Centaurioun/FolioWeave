# Qualification and Residual Register

Checkpoint date: 2026-12-26. Results below preserve the evidence type and do not claim integration.

## Accepted candidates

### #163 — archive security

Accepted exact head `78eec63debdf45fc07f3802a237a1959abada756`, target `c6e644f7d07546173fe8bef410967950529b704a`. Acceptance was previously recorded by the campaign. Integration-time archive/DOCX/IDML compatibility and target-specific regression checks remain required. This register does not restate unobserved local test counts.

### #152 — DOCX structural and lexical fidelity

Accepted exact head `f68aaa2449781d4723e1eb687e1b1ec001544648`, target `c6e644f7d07546173fe8bef410967950529b704a`. Hosted runs 51877905918 and 51877900591 passed; hosted E2E 24/24. Isolated local evidence: unit 1,268/1,268; focused DOCX 18/18; lint and build passed. Ten generated full-archive/parser differential cases succeeded. Three malformed/unknown references stayed literal in both baseline and candidate; two cases changed from baseline: `&amp;#65;` became literal `&#65;` after one decode, and `&#x1F9F5;` became 🧵.

Scope includes shared ordered OOXML traversal, semantic leaf decoding, and expanded fidelity handling. Resource review found bounded archive caps and a non-amplifying entity pass; timing was not used to claim linear complexity. Residual `FW-STITCH-RESIDUAL-DOCX-001`: malformed and unknown character references remain literal. Acceptance does not establish strict XML well-formedness, universal DOCX support, complete fidelity across all OOXML constructs, or native InDesign rendering. #137/#141/#160 stay open until #152 is integrated and verified.

### #131 — asynchronous workspace lifecycle

Accepted exact head `b56d8d0204963596b015c975a744dc52060ba28c`, target `c6e644f7d07546173fe8bef410967950529b704a`. Hosted checks passed. Isolated local evidence: focused Playwright 4/4, unit 1,263/1,263, lint/build passed, full E2E 29/29. An independent replay of the original delayed-A stale-success defect passed; additional coverage includes stale failures, loading ownership, A→B→A, and clear transitions. Acceptance is limited to the qualified lifecycle behavior, not all possible asynchronous UI defects.

### #119 — storage writer authority — partial qualification; architectural hold

Returned R2 head `9c7b2d0958314933c1163b0cdcdeb8113b9b316c`; hosted exact-head run 51883380497 passed all steps. Isolated local unit suite passed 1,273/1,273, focused MCP/persistence tests passed 36/36, and lint/build passed. Independent read-only final review confirmed `startStdioMcpServer` constructs a read-only `ProjectRepository`, requires existing workspace state, and refuses repository writes. The reviewed initialization path does not create directories, seed demo data, repair permissions, or mutate persisted records. This is partial technical qualification only; the entire PR is not integration-ready.

The normal `startServer()` entrypoint acquires a local POSIX lock lease, but `createAppServer()` and direct repository instances do not acquire it. The lease therefore does not prove exclusivity for arbitrary programmatic writers. We replayed the same non-destructive synthetic stale-instance case on base `c6e644f7d07546173fe8bef410967950529b704a` and candidate R2. Both accepted two 4 MiB writes under a 6 MiB quota, stored 8,401,426 physical bytes, and left one accepted record absent from the final manifest. The reproduced failure appears inherited and was not materially aggravated in this scenario. It remains a serious pre-existing consistency hazard and the candidate documents no cross-process writer coordination. No generic multi-instance writer exclusion or physical quota enforcement is established.

Independent comparison review confirms that the identical two-writer probe outcome appears inherited, not materially aggravated by R2: the candidate adds per-instance accounting but has no cross-process lock and stale instances are not serialized. The STDIO `stdio.ts` hunk and MCP test intent are logically separable, but not a clean direct cherry-pick: the repository read-only path shares extracted persisted-workspace loading and accounting code from the broader persistence work. A standalone fix against base would need a newly scoped shared read path and guard, followed by its own tests and review. No live MCP or native operation was performed.

### FW-STITCH-INCIDENT-002 — repository force-push policy violation

On 2026-12-26 the governance branch `codex/fw-adaptive-governance-v2` was updated after PR #185 creation using `git push --force-with-lease`, contrary to the root `AGENTS.md` prohibition on force-pushes. The operation was limited to this isolated governance branch. No user or candidate branch was touched; material data loss was not established. At containment the branch was at `9ebdae11966fafb5d3e2aede076cbca3089dac85`; subsequent corrective documentation used forward commits and the current recorded head is tracked in PR #185. No attempt will be made to undo the rewrite with another force-push.

Preventive control: before any history-altering Git operation, inspect the current repository's root and applicable nested instructions, even when updating an isolated branch. Use forward commits for reviewable PR corrections. This record and control are a forward documentation commit.

### #179 / #180 / #182 — restore publication rollback family

The family disposition is `#179 SUPERSESSION_READY`, `#180 ACCEPTED_BOUNDED — TARGET_REQUALIFICATION_REQUIRED`, and `#182 DEFERRED` under Co-Owner ruling `FW-STITCH-R18-A` (exchange 0032). #179 remains open; its closure as superseded is contingent on #180 integration and verification. The register's “accepted candidates” total includes #180, but it is not integration-ready until blocker removal and target requalification.

All three exact candidate heads are based on `c6e644f7d07546173fe8bef410967950529b704a`; all reported hosted workflows passed. Isolated frozen-lockfile worktrees ran `tests/local-backup.test.ts` and `tests/local-application-backup.test.ts`: #179 passed 26/26, #180 29/29, and #182 27/27.

**#179** (`42c5988745b07f9ff27ec9b21632d8ba8cc61ade`) fixes empty-directory cleanup using `rmdir`, verifies reserved target inode/device identity and emptiness, and reports rollback errors alongside rename errors. It still pre-creates the final target directory. If rollback removal itself fails, the target remains empty and future restore is blocked until cleanup.

**#180** (`29be325f8e97faab6418861a889676bfc5065c69`) is accepted for the bounded empty-target rollback defect, with target requalification required before integration: it does not reserve the final target, synchronizes and secures staging, then publishes it with one directory rename. A post-rename parent sync failure raises `RestorePostPublishSyncError` and explicitly preserves the already-published target. It rechecks the parent identity and target existence before rename while holding the applicable data lease. On Darwin, a synthetic fault-hook test created an empty destination immediately before `rename`; publication replaced that empty directory. A second synthetic test created a non-empty destination and confirmed its sentinel remained and the restore rejected publication. The underlying `rename` replacement behavior existed in the base reservation flow if a non-cooperating actor first removed the reservation, but #180 makes replacement of a newly-created empty target easier to reach by removing that reservation. This is a residual race against non-cooperating same-user filesystem mutation. The tests demonstrate replacement of an empty directory, not loss of files in a non-empty directory. Its pre-publication cleanup can still leave a hidden staging directory if that cleanup itself fails; the existing tests do not inject this second failure. Acceptance covers the identified rollback defect and current contract, not crash durability or these residual risks.

**#182** (`788e8ad1e93e8276e5944b57e4bdbc5c58fd217b`) adds a private transaction journal and pre-restore reconciliation to remove stale staging and clean up journal state. Its tests cover synthetic valid, malformed, oversized, loose-permission, and symlinked journal states. Independent source review found that its pre-publication catch path suppresses staging-removal, journal-unlink, and parent-sync failures; if stage removal fails but journal unlink succeeds, residue loses its recovery record. After publication, journal unlink or parent-sync errors throw without an explicit already-published error type. Tests manually plant recovery states and do not simulate abrupt process termination or power loss; no actual OS crash qualification was performed. Defer this broader state machine pending a bounded correction and crash-boundary evidence.

**Independent comparison and disposition:** #179 is `SUPERSESSION_READY` for this defect because its `rmdir` rollback improves error reporting but can still leave the reserved destination empty. Its PR remains open and must not be closed until #180 is integrated and verified. #180 is accepted for the bounded defect, subject to target requalification; its raced publication replaces an empty but not non-empty target in tested Darwin behavior. The applicable lease serializes cooperating writers only. Register `FW-STITCH-RESIDUAL-RESTORE-001 — FAILED_STAGE_CLEANUP` and `FW-STITCH-RESIDUAL-RESTORE-002 — CONCURRENT_TARGET_PUBLICATION_RACE`. No restore ran against user data; local tests use temporary synthetic directories.

## Active lanes

### #113 — CI trigger efficiency — integrated

Accepted exact head `0aa12bd39ed6fba0f82fd57a63c892860573e598`, target `c6e644f7d07546173fe8bef410967950529b704a`; acceptance comment 8082480821. Hosted run 51883578132 was a `pull_request` event on the exact head and passed all steps. The v4.3.0 action tag was verified to resolve directly to pinned commit `0057852bfaa89a56745cba8c7296529d2fc39830`. Static concurrency groups use distinct PR merge refs and `refs/heads/main`; actual cancellation behavior and cache speedup were not measured.

FW-STITCH-R19 authorized qualification of the existing authenticated GitHub CLI as the canonical integration executor. `gh auth status` showed the active account `Centaurioun`, keyring authentication, and existing `repo` scope; no credential was printed. Immediately before merge, #113 was OPEN, non-draft, `MERGEABLE`/`clean`, at the exact accepted head above, with `main` at the exact accepted target. Its exact-head CI run passed. The repository API and rulesets query showed no branch protection/ruleset or required status checks; this existing repository setting was not changed. The passing exact-head CI was retained as the qualification evidence.

Normal merge command: `gh pr merge 113 --merge --match-head-commit 0aa12bd39ed6fba0f82fd57a63c892860573e598`. GitHub reports merge SHA `262d4227b466be0bcf39206c970376fe6224547a`, parents `c6e644f7d07546173fe8bef410967950529b704a` and `0aa12bd39ed6fba0f82fd57a63c892860573e598`, and tree `e811c3e8d612b519ec2ad6f064594c1138154703`. Before the operation, an isolated scratch repository computed that same tree with `git merge-tree --write-tree`. The `main` ref and PR merge record were re-read after merge and matched.

Post-merge Actions run 51890669572 on exact merge SHA `262d4227b466be0bcf39206c970376fe6224547a` passed typecheck, deterministic unit/security/contract tests, production build, Playwright version resolution, Chromium cache-miss installation, OS dependencies, and E2E. The normal CLI merge succeeded, demonstrating that the prior connector HTTP 403 was not a repository-wide prohibition on this operation. Its connector-specific cause remains unknown. `FW-STITCH-BLOCKER-001` is retired as a campaign integration hold after this verified path. No admin bypass, alternate credential, force-push, branch-protection change, or user-data operation was used.

The first post-merge duplicate-trigger counterexample was explained by branch ancestry, not by the workflow currently on `main`: #185 head `268f0fd29280137c87ffaeda529b6676a0fa2176` had merge base `c6e644f7d07546173fe8bef410967950529b704a`, did not contain #113 merge `262d4227b466be0bcf39206c970376fe6224547a`, and carried the old workflow (`push.branches: ['**']`, `pull_request.branches: ['*']`). Current `main` carries the revised workflow (`push.branches: ['main']`, unfiltered `pull_request`). The old #185 branch produced push run 51891506337 and pull_request run 51891511247 for the same head three seconds apart; both runs passed.

Register `FW-STITCH-FINDING-CI-001 — TRANSITIONAL_OLD_BRANCH_WORKFLOW_CONFIRMED`. The corrected governance head `c651cf800db5310b5a4c8db7246b01ee91c92a9e` contains #113 merge `262d4227b466be0bcf39206c970376fe6224547a`; its `.github/workflows/ci.yml` matches current `main`. One subsequent push to that head produced a single `pull_request` run, 51892325419; the run list contained no `push` event for that SHA. The run passed typecheck, unit/security/contract tests, production build, Playwright cache-hit resolution, OS dependency setup and E2E. This is one bounded observation of the intended trigger filter, not a multi-commit concurrency-cancellation or performance benchmark. Before interpreting future run counts, check exact event-head ancestry and workflow blob. A stale branch may legitimately run both events under its old workflow.

Residual: no measured cache performance claim, and actual concurrency cancellation behavior remains unmeasured. Implementation, integration and one corrected-branch trigger observation are verified; no broad runner-time or cancellation benefit is claimed.

### #126 / #129 — HMAC child-process isolation

Exact current heads: #126 `ef1d86169e5533724b6525d041cecaa50ca865ff`; #129 `b34d41ad0c667c2e0684355d8bb691076dc04d1f`. Hosted checks passed for #129 (runs 51885149084 and 51885152721). #126 passes a verifier closure/key to the coordinated engine but does not establish coverage of every helper child process. #129 adds a shared allowlisted child environment defaulting to `PATH=/usr/bin:/bin`, with explicit uses for AppleEvent, Poppler, `plutil`, and the synthetic readiness child. It also leaves legacy environment export opt-in. Independent source review found all four changed production child-launch areas use the scrubber and the server's production verifier closes over the key.

The #129 test file exercises environment redaction, Poppler, `plutil`, AppleEvent, key closure behavior, and synthetic worker cases. Exact candidate local run on Darwin passed 7/8: the real-child PDF test expects effective `process.env` to equal PATH only, but macOS adds `__CF_USER_TEXT_ENCODING` even when Node was spawned with `{ PATH: '/usr/bin:/bin' }`. An `env -i` reproduction confirmed this platform-injected variable; the HMAC and pairing secrets remain absent. Independent security review found no production child-environment leak and recommended preserving exact fake-spawn option assertions while allowing only this documented Darwin injection in the effective child test, plus an unrelated synthetic sentinel check. Feedback comment 8083309503 requests this bounded portability correction and exact-head CI. No native InDesign process was launched. Disposition remains pending that test correction and requalification.

### #121 / #154 — approval canonicalization

Exact current heads: #121 `9fa567c4b691868fd52fc1091e838184a33ff738`; #154 `f3645eaf350bdcd6c718c7388b367648295bc3a3`. Hosted checks passed for #154 (runs 51885257675 and 51885261323). #121 installs strict JSON preflight middleware on approval and execution-authority routes, preserving raw body text so duplicate keys are detected before parsed-object use. #154 adds NFC JSON canonicalization and duplicate-key checking in route/store paths and tests parity across approval issuance, admission, execution authority, and native signing. Its exact-head focused suite passed 5/5 locally, including malformed UTF-8 sequences and UTF-16 rejection with zero synthetic records/rows.

The family comparison remains open: determine whether #154 covers all application/route ingress cases that #121 centralizes, and whether #121's middleware changes failure ordering or blocks unsupported inputs earlier. The returned #154 head still lacks the requested positive control for valid UTF-8 U+FFFD bytes `EF BF BD`; feedback comment 8083309755 asks for an accepted synthetic approval-route request carrying U+FFFD while retaining malformed-byte rejection. No real approval issue/consume/replay/mutation is authorized.

## Compatibility queue

Changed-file intersections against the common `c6e644f7d07546173fe8bef410967950529b704a` target:

| Pair / group | Observed intersection | Required qualification |
| --- | --- | --- |
| #163 + #152 | `packages/idml-core/src/index.ts`, `tests/fw-local-security-hardening.test.ts` | Archive adversarial suite plus DOCX parser matrix; check changed security contracts and fixture behavior together. |
| #163 + #131 | None in observed changed paths | Full interaction qualification still needed because #131's E2E exercises upload and workspace switching. |
| #152 + #131 | None in observed changed paths | Run DOCX import plus project-switch/export lifecycle cases on combined target. |
| #131 + #123 | `src/App.tsx`, `src/components/LayoutWorkspaceView.tsx`, `src/hooks/useFolioWeaveWorkbench.ts`, `tests/e2e/editorial.spec.ts` | Merge-tree conflicts plus focused E2E showed #131 fixes the stale project switch while preserving PDF preview mode; #123's key remount resets that view preference. #123 closed as redundant (comment 8082882638); no combined candidate required. |

This is a path-intersection inventory, not semantic compatibility proof. No combined branch has been published and no merge is authorized by this record.

## Outstanding blockers and uncertainty

- `FW-STITCH-BLOCKER-001` is retired for this campaign after the verified #113 CLI merge and post-merge CI; the prior connector HTTP 403 remains an unresolved historical incident.
- `FW-STITCH-FINDING-CI-001`: the two same-head runs were from a stale pre-#113 branch. Its workflow blob and ancestry explain the observation; one corrected-branch push then produced only the PR event. General cancellation and performance benefits remain unmeasured.
- Exact current portfolio total is dynamic; the reconciled query `gh pr list --state all --limit 500`, at 2026-12-26T03:34Z after #113 merge, returned 184 PRs (103 open, 78 merged, 3 closed), including 71 open Stitch PRs. #46 is an issue, not a PR.
- FW-STITCH-INCIDENT-001 was acknowledged by the Owner as `OWNER_ACKNOWLEDGED — CONTAINED — NO_REMEDIATION_REQUIRED`; no restoration is required. Candidate dependencies were installed in isolated environments.
- Independent read-only critic reviews were completed for #126/#129, #121/#154, and #119. They found uncovered child launch-site tests and malformed UTF-8 ingress handling in the first two families; #119 review confirmed the read-only boundary, the inherited stale-writer limitation, and that a standalone MCP fix would require a newly scoped repository read path rather than a clean direct cherry-pick. GitHub CLI is now the verified canonical integration executor under R19.
- Documentation in this branch is a proposed durable record until the commit and draft PR are verified.
