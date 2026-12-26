# PR Portfolio Ledger

As observed 2026-12-26T03:34Z. This ledger records exact known family identities and an inventory snapshot; it is not a claim that all PRs have received technical review.

## Inventory snapshot

| Population | Count | Evidence boundary |
| --- | ---: | --- |
| All PRs returned by `gh pr list --state all --limit 500` | 184 | Complete response under the 500-result limit at 03:34Z, after #113 merge and #123 closure |
| Open | 103 | Current state at query time |
| Merged | 78 | Current state at query time |
| Closed | 3 | Current state at query time |
| Open Stitch-authored | 71 | Author login matches Stitch app |
| Other open | 32 | Non-Stitch open PRs |
| Open drafts | 26 | Across authors |
| Original Stitch cohort #112–#178 | 67 | Historical campaign cohort |
| Newly discovered Stitch PRs #179–#184 | 6 | Includes backup/restore families |

The response has 184 PRs through #185, with #46 the only apparent gap through #185. #46 is not a PR: shared GitHub issue/PR numbering assigns it to an open issue, “Goal I #59 — Native publishing app integration and live-host acceptance.” The inventory is reconciled for this query. New PRs continue to arrive; rerun discovery at each material portfolio checkpoint.

## Dispositions

| Family / PR | Exact candidate head | Target | Disposition | Notes |
| --- | --- | --- | --- | --- |
| Archive security #163 | `78eec63debdf45fc07f3802a237a1959abada756` | `c6e644f7d07546173fe8bef410967950529b704a` | ACCEPTED; unintegrated | Duplicate ZIP entry and relationship validation. Requalify against current `main` before integration. |
| DOCX fidelity #152 | `f68aaa2449781d4723e1eb687e1b1ec001544648` | `c6e644f7d07546173fe8bef410967950529b704a` | ACCEPTED; unintegrated | Residual `FW-STITCH-RESIDUAL-DOCX-001`: tolerant malformed/unknown XML reference handling. #137/#141/#160 are supersession-ready only after successor integration and verification. |
| Workspace lifecycle #131 | `b56d8d0204963596b015c975a744dc52060ba28c` | `c6e644f7d07546173fe8bef410967950529b704a` | ACCEPTED; unintegrated | Corrected stale async workspace results and lifecycle ownership. Requalify against current `main`. #123 was closed after comparative qualification found no unique contribution; no combined candidate is needed. |
| CI efficiency #113 | `0aa12bd39ed6fba0f82fd57a63c892860573e598` | `c6e644f7d07546173fe8bef410967950529b704a` | INTEGRATED_VERIFIED; outcome qualification pending on updated branch | Merged as `262d4227b466be0bcf39206c970376fe6224547a`; parents are exact target and head; merged tree equals precomputed expected tree `e811c3e8d612b519ec2ad6f064594c1138154703`. Post-merge run 51890669572 passed, including browser install on cache miss, OS dependency install, and E2E. The only duplicate-trigger counterexample observed used #185's stale pre-integration workflow; see `FW-STITCH-FINDING-CI-001`. No cache speedup or actual cancellation behavior measured. |
| HMAC isolation #126 / #129 | #126 `ef1d86169e5533724b6525d041cecaa50ca865ff`; #129 `2de56f870ee3cf7b0596cffea367af6a37b259c7` | `c6e644f7d07546173fe8bef410967950529b704a` | Comparative qualification | Prefer broad child-path coverage only if every relevant launch is accounted for and the key remains parent-only. No live native execution. |
| Approval canonicalization #121 / #154 | #121 `9fa567c4b691868fd52fc1091e838184a33ff738`; #154 `46cab8a046c041d80ebc2db204b9deb9a004b135` | `c6e644f7d07546173fe8bef410967950529b704a` | Comparative qualification | Synthetic inputs only; compare raw duplicate rejection, NFC/number semantics, digest parity, and route/store coverage. No real approval operations. |
| Storage writer authority #119 | `9c7b2d0958314933c1163b0cdcdeb8113b9b316c` (R2 return) | `c6e644f7d07546173fe8bef410967950529b704a` | PARTIALLY_QUALIFIED; ARCHITECTURAL_HOLD | Bounded STDIO MCP read-only behavior is qualified; whole-PR integration readiness is not accepted. Identical synthetic stale two-writer probes on base and candidate both accepted two 4 MiB writes under a 6 MiB quota, stored 8,401,426 bytes, and omitted one accepted record from the final manifest. This reproduced path appears inherited, with no observed aggravation, but leaves a serious consistency risk. No cross-instance writer exclusion or physical quota guarantee is established. |
| Layout workspace #123 | `5e85c661af0465477b9b82f05e5031ba7b780d49` | `c6e644f7d07546173fe8bef410967950529b704a` | CLOSED as redundant after comparative qualification | Comment 8082882638. The baseline failed the project-switch test; #123 passed; #131 passed IDML/PDF selection checks when the invalid expectation that structural canvas must replace an active source-PDF preview was removed. #131's explicit project-selection reset covers the remaining contribution without remounting the component. Closed unmerged at 2026-12-26T02:52:38Z. |
| Restore rollback #179 / #180 / #182 | #179 `42c5988745b07f9ff27ec9b21632d8ba8cc61ade`; #180 `29be325f8e97faab6418861a889676bfc5065c69`; #182 `788e8ad1e93e8276e5944b57e4bdbc5c58fd217b` | `c6e644f7d07546173fe8bef410967950529b704a` | #180 ACCEPTED_BOUNDED; target requalification pending; #179 SUPERSESSION_READY; #182 deferred | Hosted checks pass on all three. Isolated local focused suites: #179 26/26, #180 29/29, #182 27/27. On Darwin, an isolated fault-hook reproduction confirmed #180's rename replaces an empty target created immediately before publish; a non-empty competing target is preserved and rename rejects. This race surface is easier to reach than in the base reservation flow, though it can replace only an empty directory in the tested OS behavior. #180 can also leave hidden staging if cleanup itself fails; #182's journal catch can discard recovery metadata after failed stage cleanup and its post-publish errors do not identify already-published state. None integrated. |
| Backup memory #181 / #183 / #184 | #181 `19da8bbfa447e67c61d0036bed4929ffcbb05b54`; #183 `38f2f7fa93f24e1e5c5893e026b6814c5f569504`; #184 `8df357b17828a292416305fa09fb28a86a80e7b0` | `c6e644f7d07546173fe8bef410967950529b704a` | Family review queued after restore-integrity lane | Hosted checks pass on all three. Architectures vary across in-place streaming/pre-indexing, bounded worker pipeline, and standalone verifier. Compare integrity parity, archive validation, cancellation/cleanup, actual memory bounds, and verifier independence before selection. |

## Newly discovered families

| PRs | Problem family | Current action |
| --- | --- | --- |
| #179, #180, #182 | Restore publication can leave empty targets after rollback failure | #180 accepted for the bounded defect with target requalification pending for empty-target replacement race; #179 is `SUPERSESSION_READY` pending #180 integration and verification; #182 deferred pending journal cleanup correction and stronger crash-boundary evidence. |
| #181–#184 | Backup/restore buffers complete corpora in RAM; streaming and standalone verification proposals | Compare memory bounds, stream integrity, archive validation parity, and verifier independence. |
| #178 | Compiled DOCX IR composition pipeline | Relate to accepted #152 and composition contracts; avoid inferring supersession from title alone. |

PR #181 is in both problem clusters by title metadata; family membership is not a mutually exclusive bucket. Inspect exact changed files and lineage before disposition. #170/#171 (loopback Host/Origin security) and #122 (story-flow benchmark methodology) remain active review lanes. Other PRs remain undisposed until grouped and qualified.

## #123 / #131 disposition

The temporary merge-tree assessment found conflicts in `src/components/LayoutWorkspaceView.tsx`, `src/hooks/useFolioWeaveWorkbench.ts`, and `tests/e2e/editorial.spec.ts`; `src/App.tsx` auto-merged. Focused synthetic E2E on base c6 failed after switching to Project B because a stale spread selection remained. #123 exact head passed its test 1/1. #131 exact accepted head passed 1/1 after removing only the expectation that the structural canvas must appear while the source-PDF preview mode remains selected. The remaining assertions confirmed Project B's IDML spread/story and the correct Project B PDF/link, plus multi-PDF selection. #131 preserves preview mode while resetting project-specific file and designer selections. Thus #123's remount is unnecessary for the observed fix, and its remaining fallbacks/selection clearing duplicate #131. PR #123 was closed unmerged after comment 8082882638. No combined candidate was published or tested.
