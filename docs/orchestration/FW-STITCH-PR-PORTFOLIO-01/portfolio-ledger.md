# PR Portfolio Ledger

As observed 2026-12-26. This ledger records exact known family identities and an inventory snapshot; it is not a claim that all PRs have received technical review.

## Inventory snapshot

| Population | Count | Evidence boundary |
| --- | ---: | --- |
| All PRs returned by `gh pr list --state all --limit 500` | 183 | Complete response under the 500-result limit; before governance PR #185 was created |
| Open | 104 | State before governance PR #185 was created |
| Merged | 77 | Current state at query time |
| Closed | 2 | Current state at query time |
| Open Stitch-authored | 73 | Author login matches Stitch app |
| Other open | 31 | Non-Stitch open PRs, before governance PR #185 was created |
| Open drafts | 25 | Across authors, before governance PR #185 was created |
| Original Stitch cohort #112–#178 | 67 | Historical campaign cohort |
| Newly discovered Stitch PRs #179–#184 | 6 | Includes backup/restore families |

The response has 183 PRs through #184. The apparent missing #46 is not a PR: shared GitHub issue/PR numbering assigns it to an open issue, “Goal I #59 — Native publishing app integration and live-host acceptance.” The inventory is reconciled for this query. New PRs continue to arrive; rerun discovery at each material portfolio checkpoint.

The governance branch's draft PR #185 was created after this snapshot. The live portfolio therefore has one additional open non-Stitch draft beyond the counts above.

## Dispositions

| Family / PR | Exact candidate head | Target | Disposition | Notes |
| --- | --- | --- | --- | --- |
| Archive security #163 | `78eec63debdf45fc07f3802a237a1959abada756` | `c6e644f7d07546173fe8bef410967950529b704a` | ACCEPTED; integration blocked | Duplicate ZIP entry and relationship validation. Requalify against the integration target. |
| DOCX fidelity #152 | `f68aaa2449781d4723e1eb687e1b1ec001544648` | `c6e644f7d07546173fe8bef410967950529b704a` | ACCEPTED; integration queued | Residual `FW-STITCH-RESIDUAL-DOCX-001`: tolerant malformed/unknown XML reference handling. #137/#141/#160 are supersession-ready only after successor integration and verification. |
| Workspace lifecycle #131 | `b56d8d0204963596b015c975a744dc52060ba28c` | `c6e644f7d07546173fe8bef410967950529b704a` | ACCEPTED; integration queued | Corrected stale async workspace results and lifecycle ownership. #123 remains complementary and needs combined assessment. |
| CI efficiency #113 | `0aa12bd39ed6fba0f82fd57a63c892860573e598` | `c6e644f7d07546173fe8bef410967950529b704a` | ACCEPTED; integration queued | Exact-head hosted run 51883578132 passed all required steps. The v4.3.0 action tag resolves directly to pinned commit `0057852bfaa89a56745cba8c7296529d2fc39830`; acceptance comment 8082480821. Prior cold-cache run 51749087329 passed install and E2E; current run hit cache. No cache speedup or actual cancellation behavior measured. |
| HMAC isolation #126 / #129 | #126 `ef1d86169e5533724b6525d041cecaa50ca865ff`; #129 `2de56f870ee3cf7b0596cffea367af6a37b259c7` | `c6e644f7d07546173fe8bef410967950529b704a` | Comparative qualification | Prefer broad child-path coverage only if every relevant launch is accounted for and the key remains parent-only. No live native execution. |
| Approval canonicalization #121 / #154 | #121 `9fa567c4b691868fd52fc1091e838184a33ff738`; #154 `46cab8a046c041d80ebc2db204b9deb9a004b135` | `c6e644f7d07546173fe8bef410967950529b704a` | Comparative qualification | Synthetic inputs only; compare raw duplicate rejection, NFC/number semantics, digest parity, and route/store coverage. No real approval operations. |
| Storage writer authority #119 | `9c7b2d0958314933c1163b0cdcdeb8113b9b316c` (R2 return) | `c6e644f7d07546173fe8bef410967950529b704a` | ACCEPTED for bounded STDIO MCP read-only behavior; generic writer/quota claim rejected | Exact-head hosted CI 51883380497 passed all steps. Isolated local unit suite 1,273/1,273 and focused MCP/persistence suite 36/36 passed; lint and build passed. Independent final review supports that STDIO MCP reads an initialized workspace without mutating persisted state and refuses repository writes. A synthetic two-writer stale-instance replay still allowed both 4 MiB writes under a 6 MiB quota, stored 8,401,426 bytes, and left one accepted record absent from the final manifest. No cross-instance writer exclusion or physical quota guarantee is established. |
| Layout workspace #123 | `5e85c661af0465477b9b82f05e5031ba7b780d49` | `c6e644f7d07546173fe8bef410967950529b704a` | COMPLEMENTARY_CANDIDATE; contribution qualification required | Assess remount/state-loss tradeoff and narrower fallback/deep-link contribution against #131. |

## Newly discovered families

| PRs | Problem family | Current action |
| --- | --- | --- |
| #179–#182 | Restore publication can leave empty targets after rollback failure | Prioritize exact failure ordering, recovery guarantees, and non-destructive synthetic failure injection. |
| #181–#184 | Backup/restore buffers complete corpora in RAM; streaming and standalone verification proposals | Compare memory bounds, stream integrity, archive validation parity, and verifier independence. |
| #178 | Compiled DOCX IR composition pipeline | Relate to accepted #152 and composition contracts; avoid inferring supersession from title alone. |

PR #181 is in both problem clusters by title metadata; family membership is not a mutually exclusive bucket. Inspect exact changed files and lineage before disposition. #170/#171 (loopback Host/Origin security) and #122 (story-flow benchmark methodology) remain active review lanes. Other PRs remain undisposed until grouped and qualified.

## #123 / #131 compatibility finding

The #123/#131 temporary merge-tree assessment found conflicts in `src/components/LayoutWorkspaceView.tsx`, `src/hooks/useFolioWeaveWorkbench.ts`, and `tests/e2e/editorial.spec.ts`; `src/App.tsx` auto-merged. #131 already supplies project-sensitive lifecycle resets, selected-file handling, and stale-request guards. #123's key remount is therefore not established as necessary, and adopting it wholesale would collide with #131's parent-owned state flow. Keep #123 classified as complementary pending integration-time or narrow contribution evidence. No combined candidate was published or tested.
