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

On 2026-12-26 the governance branch `codex/fw-adaptive-governance-v2` was updated after PR #185 creation using `git push --force-with-lease`, contrary to the root `AGENTS.md` prohibition on force-pushes. The operation was limited to this isolated governance branch. No user or candidate branch was touched; material data loss was not established. The corrected branch is at `9ebdae11966fafb5d3e2aede076cbca3089dac85`. No attempt will be made to undo the rewrite with another force-push.

Preventive control: before any history-altering Git operation, inspect the current repository's root and applicable nested instructions, even when updating an isolated branch. Use forward commits for reviewable PR corrections. This record and control are a forward documentation commit.

## Active lanes

### #113 — CI trigger efficiency — accepted

Accepted exact head `0aa12bd39ed6fba0f82fd57a63c892860573e598`, target `c6e644f7d07546173fe8bef410967950529b704a`; acceptance comment 8082480821. Hosted run 51883578132 was a `pull_request` event on the exact head and passed all required steps. It used the cache hit. The previous cold-cache run 51749087329 passed browser install, dependency install, and E2E on the same workflow except for the action reference. The v4.3.0 tag was verified to resolve directly to pinned commit `0057852bfaa89a56745cba8c7296529d2fc39830`. Static concurrency groups use distinct PR merge refs and `refs/heads/main`; actual cancellation behavior and cache speedup were not measured.

Residual: no measured cache performance claim. Integration remains blocked by the shared executor restriction.

### #126 / #129 — HMAC child-process isolation

Exact heads: #126 `ef1d86169e5533724b6525d041cecaa50ca865ff`; #129 `2de56f870ee3cf7b0596cffea367af6a37b259c7`. Both hosted workflows were observed passing. #126 passes a verifier closure/key to the coordinated engine but does not establish coverage of every helper child process. #129 adds a shared allowlisted child environment defaulting to `PATH=/usr/bin:/bin`, with explicit uses for AppleEvent, Poppler, `plutil`, and the synthetic readiness child. It also leaves legacy environment export opt-in.

The #129 test file exercises environment redaction, Poppler, `plutil`, key closure behavior, and synthetic worker cases. Before disposition, map every production child-process launch path and its contract, test all secret-bearing paths with synthetic keys, and inspect environment requirements for each child. Do not claim that all possible child processes are protected merely because a subset passes tests. No native InDesign process was launched.

### #121 / #154 — approval canonicalization

Exact heads: #121 `9fa567c4b691868fd52fc1091e838184a33ff738`; #154 `46cab8a046c041d80ebc2db204b9deb9a004b135`. Both hosted workflows were observed passing. #121 installs strict JSON preflight middleware on approval and execution-authority routes, preserving raw body text so duplicate keys are detected before parsed-object use. #154 adds NFC JSON canonicalization and duplicate-key checking in route/store paths and tests parity across approval issuance, admission, execution authority, and native signing.

The family comparison remains open: determine whether #154 covers all application/route ingress cases that #121 centralizes, and whether #121's middleware changes failure ordering or blocks unsupported inputs earlier. Use an independent canonical serialization oracle plus raw synthetic fixtures for duplicate keys, non-NFC strings, negative zero, forbidden keys, and digest consistency. No real approval issue/consume/replay/mutation is authorized.

## Compatibility queue

Changed-file intersections against the common `c6e644f7d07546173fe8bef410967950529b704a` target:

| Pair / group | Observed intersection | Required qualification |
| --- | --- | --- |
| #163 + #152 | `packages/idml-core/src/index.ts`, `tests/fw-local-security-hardening.test.ts` | Archive adversarial suite plus DOCX parser matrix; check changed security contracts and fixture behavior together. |
| #163 + #131 | None in observed changed paths | Full interaction qualification still needed because #131's E2E exercises upload and workspace switching. |
| #152 + #131 | None in observed changed paths | Run DOCX import plus project-switch/export lifecycle cases on combined target. |
| #131 + #123 | `src/App.tsx`, `src/components/LayoutWorkspaceView.tsx`, `src/hooks/useFolioWeaveWorkbench.ts`, `tests/e2e/editorial.spec.ts` | Temporary merge-tree assessment found conflicts in the latter three paths; `src/App.tsx` auto-merged. #131 already resets project-sensitive workspace state and protects asynchronous transitions. The key remount is not established as necessary. No combined tests were run because the candidates conflict in state ownership. |
| #152 + #123 / #163 + #123 | None in observed changed paths | Check combined project behavior and shared test fixture effects. |
| All #163/#152/#131 plus #123 | No broad package dependency additions observed in candidate changes | Verify dependency manifests at exact heads and run combined target-specific suites after the synthetic tree is assembled. |

This is a path-intersection inventory, not semantic compatibility proof. No combined branch has been published and no merge is authorized by this record.

## Outstanding blockers and uncertainty

- `FW-STITCH-BLOCKER-001`: GitHub merge executor returned HTTP 403; integration is not authorized through an alternate path.
- Exact current portfolio total is dynamic; the reconciled query returned 183 PRs through #184. #46 is an issue, not a PR.
- FW-STITCH-INCIDENT-001 was acknowledged by the Owner as `OWNER_ACKNOWLEDGED — CONTAINED — NO_REMEDIATION_REQUIRED`; no restoration is required. Candidate dependencies were installed in isolated environments.
- Independent read-only critic reviews were completed for #126/#129, #121/#154, and #119. They found uncovered child launch-site tests and malformed UTF-8 ingress handling in the first two families; #119 review confirmed the read-only boundary, the inherited stale-writer limitation, and that a standalone MCP fix would require a newly scoped repository read path rather than a clean direct cherry-pick. No independent integration executor exists.
- Documentation in this branch is a proposed durable record until the commit and draft PR are verified.
