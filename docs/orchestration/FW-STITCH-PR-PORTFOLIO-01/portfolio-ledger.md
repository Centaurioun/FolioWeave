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
| Archive security #163 | `78eec63debdf45fc07f3802a237a1959abada756` | `c6e644f7d07546173fe8bef410967950529b704a` | INTEGRATED_VERIFIED | Merge `98792864ca4a40d54a7743592b45af718ee013ad`; expected/actual tree `ffe09505292544f66514b97d318f69de47ff7678`; post-merge CI 51893501166 passed. Residual: `.rels` declaration safety is covered, but relationship target scheme/path semantics are not validated. |
| DOCX fidelity #152 | `f68aaa2449781d4723e1eb687e1b1ec001544648` | `c6e644f7d07546173fe8bef410967950529b704a` | INTEGRATED_VERIFIED | Merge `7aa5d5d46d8525bdb749afe759705e80d4e82d45`; expected/actual tree `ecb5ec13a9f736ceb79135acb595bf17d75c3fc2`; post-merge CI 51895673396 passed. Residuals: tolerant malformed/unknown XML references and image relationship metadata can be inaccurate for external/wrong-type/duplicate IDs; no code currently opens those targets. #137/#141/#160 remain supersession-ready only after successor integration and verification. |
| Workspace lifecycle #131 → #186 | Accepted #131 head `b56d8d0204963596b015c975a744dc52060ba28c`; merged PR #131 head `1765890d93b05331488494573baccdfbe1794a95`; successor #186 head `83295f8d6992ee80b58db086659844c734fc88be` | `c6e644f7d07546173fe8bef410967950529b704a` | SUCCESSOR_INTEGRATED_VERIFIED | PR #131 is MERGED as `baec7087be329ea249c0de674813fa53e682477b`; PR #186 is MERGED as `b913b8eaff60cc6b23dae4edc754e333d7c8ac42`. Preserve the R21 counterexample; #186 enforces active-project snapshot ownership and preserves preview selection. Independent review PASS, expected/actual tree `188e81aea57dcb8b2b91889fa7177d0258967cb8`, post-merge CI 51896644802 PASS. |
| CI efficiency #113 | `0aa12bd39ed6fba0f82fd57a63c892860573e598` | `c6e644f7d07546173fe8bef410967950529b704a` | INTEGRATED_VERIFIED; one corrected-branch trigger observation passed | Merged as `262d4227b466be0bcf39206c970376fe6224547a`; parents are exact target and head; merged tree equals precomputed expected tree `e811c3e8d612b519ec2ad6f064594c1138154703`. Post-merge run 51890669572 passed. A push to corrected #185 head `c651cf800db5310b5a4c8db7246b01ee91c92a9e` produced a single pull_request workflow run 51892325419 and no push run for that head. No cache speedup or actual cancellation behavior measured. |
| HMAC isolation #126 / #129 | #126 `ef1d86169e5533724b6525d041cecaa50ca865ff`; #129 `292ac7f021137a9720d6aa4e2ff85552d274ed00` | #129 target `b913b8eaff60cc6b23dae4edc754e333d7c8ac42` | #129 INTEGRATED_VERIFIED; #126 comparative disposition pending | #129 merged as `c51e165405cb2365268735fbfb33af7da7b91b0c`; expected/actual tree `e2a47b06acd4f35c69ebfa041f8ebc0449a01ac7`. Current-target suite 1,285/1,285; lint/build PASS; independent review and exact-head CI PASS; post-merge CI 51897448747 PASS. No live native execution. |
| Approval canonicalization #121 / #154 | #121 `9fa567c4b691868fd52fc1091e838184a33ff738`; #154 `7c667a17f92dda74128c18a0473903fb41f61d94` | #154 target `c51e165405cb2365268735fbfb33af7da7b91b0c` | INTEGRATED_VERIFIED | Merge `e1f25c40aac92c2b6e61c9899be9a8e0b02fe6bf`; exact parents target/head and expected/actual tree `a372ff922b23f0e439f04eee0470690e80ffda46`. Full unit suite 1,291/1,291, lint/build PASS, exact-head CI runs 51889851789 and 51889845370 PASS, independent review PASS, post-merge CI 51897915324 PASS. Synthetic inputs only; no real approval operation. |
| Storage writer authority #119 | `9c7b2d0958314933c1163b0cdcdeb8113b9b316c` (R2 return) | `c6e644f7d07546173fe8bef410967950529b704a` | PARTIALLY_QUALIFIED; ARCHITECTURAL_HOLD | Bounded STDIO MCP read-only behavior is qualified; whole-PR integration readiness is not accepted. Identical synthetic stale two-writer probes on base and candidate both accepted two 4 MiB writes under a 6 MiB quota, stored 8,401,426 bytes, and omitted one accepted record from the final manifest. This reproduced path appears inherited, with no observed aggravation, but leaves a serious consistency risk. No cross-instance writer exclusion or physical quota guarantee is established. |
| Layout workspace #123 | `5e85c661af0465477b9b82f05e5031ba7b780d49` | `c6e644f7d07546173fe8bef410967950529b704a` | CLOSED as redundant after comparative qualification | Comment 8082882638. The baseline failed the project-switch test; #123 passed; #131 passed IDML/PDF selection checks when the invalid expectation that structural canvas must replace an active source-PDF preview was removed. #131's explicit project-selection reset covers the remaining contribution without remounting the component. Closed unmerged at 2026-12-26T02:52:38Z. |
| Restore publication #179 / #180 / #182 | #179 `42c5988745b07f9ff27ec9b21632d8ba8cc61ade`; accepted #180 `645fd733e9fe6a9b0d3573a71d80a610518da34a`; closed #182 head `5462660d984d1824f8fec5ee1114bef236d0334c` | #180 target `3b910902badc0263c663e42fec599e9961c1aa11`; #182 recheck target main `45305e9128696da074444b604848c01ae156d63c` | #180 INTEGRATED_VERIFIED — BOUNDED; #179 CLOSED_UNMERGED — SUPERSEDED; #182 CLOSED_UNMERGED — NOT_ACCEPTED, JOURNAL RESEARCH RETAINED | #180 merged as `45305e9128696da074444b604848c01ae156d63c`, exact parents and expected/actual tree `7a472ce9281152c791a337990c8c1f69878cdb3a`; exact-head CI 51898056949 and post-merge CI 51921398742 passed; independent current-target review and 39/39 focused tests passed. Residuals: hidden staging if cleanup fails, non-cooperating empty-target race, and unproven power-loss durability. #179 closed 08:32:47Z because its reservation can still remain after rollback failure. #182's post-R33 head incorporates current main, restores #180's post-publication error type and tests, and leaves journal cleanup-pointer and durability-ordering gaps. Independent exact-head review confirmed no adequate crash-recovery qualification; CI 51921912745 passed but did not resolve those source-level findings. #182 closed 08:34:27Z; preserve its journal architecture as research, not accepted code. |
| Backup memory #181 / #183 / #184 | #181 `19da8bbfa447e67c61d0036bed4929ffcbb05b54`; #183 `38f2f7fa93f24e1e5c5893e026b6814c5f569504`; #184 `8df357b17828a292416305fa09fb28a86a80e7b0` | `c6e644f7d07546173fe8bef410967950529b704a` | Family review queued after restore-integrity lane | Hosted checks pass on all three. Architectures vary across in-place streaming/pre-indexing, bounded worker pipeline, and standalone verifier. Compare integrity parity, archive validation, cancellation/cleanup, actual memory bounds, and verifier independence before selection. |

## Newly discovered families

| PRs | Problem family | Current action |
| --- | --- | --- |
| #179, #180, #182 | Restore publication can leave empty targets after rollback failure | #180 is integrated and verified for the bounded defect with residual race/cleanup/durability limits. #179 is closed unmerged as superseded after #180 verification. #182's root fix is redundant; its journal implementation is not accepted, with architectural research retained under FW-RESTORE-CRASH-RECOVERY-RESEARCH-01. |
| #181–#184 | Backup/restore buffers complete corpora in RAM; streaming and standalone verification proposals | Compare memory bounds, stream integrity, archive validation parity, and verifier independence. |
| #178 | Compiled DOCX IR composition pipeline | Relate to accepted #152 and composition contracts; avoid inferring supersession from title alone. |
| #187 | Production packaging breaks stripped installs and offline loading | Current-target suite 1,298/1,298, lint and build passed after serial rerun; first concurrent run had one timing-sensitive probe timeout. No independent final review/integration; keep concurrency counterexample open. |
| #188–#189, #192 | Unused dependencies, unpinned runtimes, and stale scripts | #188 `INTEGRATED_VERIFIED`; merge `4a0164e119d143be5c049dffcbf6e3c184317f54`, post-merge CI 51901173861 passed. #189 lockfile-only fix passes exact-head CI but needs current-target qualification; #192 is unqualified. Compare toolchain contracts before disposition. |
| #190 | Workspace snapshot recomputes and ships unbounded payloads | INTEGRATED_VERIFIED — SYNTHETIC_WARM_PATH_BENEFIT_OBSERVED; merge `bec4073f322de01ab0debbce559feee5a8eda702`, post-merge CI passed. Resource concerns remain separate open findings. #194 requires direct successor remediation. |
| #191, #193 | Production packaging breaks stripped installs and offline loading | Competing broad proposals with UI component splits; no qualification yet. Compare runtime packaging fix against UI behavior, accessibility, and architectural scope. |
| #192 | Unused dependencies, unpinned runtimes, and stale scripts | Toolchain cleanup variant; exact head `ac431a56d045243354239cd6b228a808d73b8074`; hosted CI passed on prior base; current-target review pending. Compare with #188 and refined #189. |
| #194 | Workspace snapshot recomputes and ships unbounded payloads | Exact head `e66a3a44889c0f8d1c26a52c543c982a8962d053`; broad server/repository/MCP/API change. No qualification, independent review, or verified CI yet. |

## Dated portfolio amendment — FW-STITCH-R25 (2026-12-26T05:11Z)

The actual R25 controller ruling authorizes direct bounded remediation for #194 and conditional integration of #188 after final current-target gates. Current `main` is `4a0164e119d143be5c049dffcbf6e3c184317f54`; current portfolio observation remains 193 PRs from the 05:02Z query. #188 merged from exact head `0ae2f7cce5e469a7f673ea0b46e17d46b2e452d7`, exact parents target `bec4073f322de01ab0debbce559feee5a8eda702` and candidate, and expected/actual tree `6a04e29df540d7286f6cd6e87966a06e95d0f5f0`. Post-merge CI 51901173861 passed; #188 is `INTEGRATED_VERIFIED`.

R25 portfolio status: #187 serial current-target checks passed after a first single timeout during concurrently running full suites; retain this counterexample and test the contention hypothesis without weakening timeout assertions. #189's lockfile-only refinement exact CI passed; current target/review remain. #191/#193 require component/packaging decomposition; #192 remains unqualified. #194 is blocked on the three snapshot findings listed in R25; authorized direct successor remediation has not started pending contract/size/consumer design evidence. Do not let #194 block qualified unrelated candidates. No backup/restore candidate was exercised with user data.

PR #181 is in both problem clusters by title metadata; family membership is not a mutually exclusive bucket. Inspect exact changed files and lineage before disposition. #170/#171 (loopback Host/Origin security) and #122 (story-flow benchmark methodology) remain active review lanes. Other PRs remain undisposed until grouped and qualified.

## #123 / #131 disposition

The temporary merge-tree assessment found conflicts in `src/components/LayoutWorkspaceView.tsx`, `src/hooks/useFolioWeaveWorkbench.ts`, and `tests/e2e/editorial.spec.ts`; `src/App.tsx` auto-merged. Focused synthetic E2E on base c6 failed after switching to Project B because a stale spread selection remained. #123 exact head passed its test 1/1. #131 exact accepted head passed 1/1 after removing only the expectation that the structural canvas must appear while the source-PDF preview mode remains selected. The remaining assertions confirmed Project B's IDML spread/story and the correct Project B PDF/link, plus multi-PDF selection. #131 preserves preview mode while resetting project-specific file and designer selections. Thus #123's remount is unnecessary for the observed fix, and its remaining fallbacks/selection clearing duplicate #131. PR #123 was closed unmerged after comment 8082882638. No combined candidate was published or tested.

## Dated portfolio amendment — FW-STITCH-R21 (2026-12-26T04:23Z)

The earlier 03:34Z inventory and R21 dispositions above are retained as historical snapshots. A complete live `gh pr list --state all --limit 300` query after #131, #186, and #129 merged returned 185 PRs: 99 open, 83 merged, and 3 closed; 67 open Stitch-authored, 32 other open, and 26 open drafts. Highest PR number is #186. Counts are observations at 04:36Z and can change.

Current `main` is `c51e165405cb2365268735fbfb33af7da7b91b0c`. #131's merged PR record and the R21 ownership counterexample are both preserved; successor #186 is integrated and verified. #129 is integrated with exact parent/tree checks and its post-merge CI pending at the checkpoint. #154 is requalified against #129-integrated main and awaits the prior post-merge CI plus final integration checks. #113's stale-branch explanation is supported by branch workflow blobs, ancestry, run event metadata, and one corrected-branch push observation, but generalized trigger cancellation and performance outcomes remain unmeasured. `FW-STITCH-FINDING-CI-001` remains open for that outcome qualification.

## Dated portfolio amendment — FW-STITCH-R23 (2026-12-26T04:40Z)

Current `main` is `e1f25c40aac92c2b6e61c9899be9a8e0b02fe6bf`. The complete live inventory query returned 189 PRs: 102 open, 84 merged, and 3 closed; 70 open Stitch-authored, 32 other open, and 27 open drafts. Highest PR number is #190. Newly discovered #187–#190 candidates were not yet technically reviewed. #154 is `INTEGRATED_VERIFIED`; post-merge CI 51897915324 passed. This is the R23 historical snapshot; see R24 below.

## Dated portfolio amendment — FW-STITCH-R24 (2026-12-26T05:02Z)

Current `main` is `bec4073f322de01ab0debbce559feee5a8eda702`. The fresh complete inventory query returned 193 PRs: 105 open, 85 merged, 3 closed, 27 drafts, and 73 open Stitch-authored (32 other open); highest PR is #194. #190 merged at that exact main SHA, with tree `d925b5b6dd808fdd713090e592d83d6a6da7d0ea` and post-merge CI 51899638384 successful. Its measured warm snapshot path is materially faster in a synthetic microbenchmark, but the serialized snapshot remains unbounded and synchronous gzip does not bound memory or event-loop impact. Keep the underlying finding active.

Current open candidates newly triaged: #187 (head `7f087a5b860b4f687078f52244ca7410e5885e4f`) and #191 (`d69ae886246d9fc9f48b661a1b32b9260286455b`) and #193 (`a9998dbaf627d948eeda01bf3ca77f861fcfa7eb`) are packaging variants; #188 (`0ae2f7cce5e469a7f673ea0b46e17d46b2e452d7`), #189 (current live head `cf2ddd0e7b31d1f60272e3ff474091a8d429f279`), and #192 (`ac431a56d045243354239cd6b228a808d73b8074`) are toolchain variants; #194 (`e66a3a44889c0f8d1c26a52c543c982a8962d053`) is a workspace snapshot proposal. The families are provisional contribution groupings, not automatic mutual-exclusion decisions. #187 and #188 have prior-target tests/review as detailed in qualification register, but both need target requalification. #189's earlier exact CI failed frozen install due to missing lockfile update; the live head has since changed and must be inspected before judging the requested refinement. #191–#194 remain unqualified as of this amendment.

## Dated portfolio amendment — FW-STITCH-R26 (2026-12-26T05:28Z)

The complete paginated inventory now returns 194 PR records: 105 open, 86 merged, 3 closed, 27 open drafts, 73 open Stitch-authored and 32 other open; highest number #195. Current main is `4a0164e119d143be5c049dffcbf6e3c184317f54` after #188 integration. #195 is a newly discovered summary/on-demand detail proposal in the workspace snapshot family. Treat #190, #194 and #195 as related alternatives and possible complementary layers; do not accept any as a complete bounded-resource solution based on payload compression or default summary reduction alone. #194 current head `c18c678379c2fc42e0ae63759c2034d118476fd0` is not based on current `main` and requires target requalification.

#189 current exact head `cf2ddd0e7b31d1f60272e3ff474091a8d429f279` installs frozen and passes lint/build under pinned Node 22.23.3 in an isolated current-target overlay. The merge has a textual `package.json` conflict. Independent static review found the #189 `tsx` command invokes the same guarded CLI as #188's `node --import tsx` command without implicit arguments, so no authority weakening was found. The full suite and exact-target baseline each had one identical `SANDBOX_PREFLIGHT_FAILED` macOS test; all other tests passed (candidate 1,304/1,305; baseline 1,297/1,298). Out-of-range Node 26 runs produced intermittent R66 timing failures and are not qualification evidence. Wait for conflict resolution and current-target hosted CI; #191–#193 remain unqualified.

Independent comparison now confirms #194's `NEEDS WORK` resource-bound verdict remains unchanged despite hosted CI `51900729965` passing on its `bec4073` parent. #195 (head `73fbb72ebc5c8e689485896fd020996b3dd4a11e`) has current-main CI `51901833447` success and offers materially smaller initial UI responses with session-safe lazy loading. Its unbounded aggregate summary/detail size, unevicted detail caches, synchronous serialization/compression, and stale imperative export completion remain open findings. No candidate tests were run locally by the independent reviewer; do not disposition #195 as a complete resource-bound fix.

## Dated portfolio amendment — FW-STITCH-R27 (2026-12-26T05:58Z)

The refreshed complete inventory returns 194 PR records: 104 open, 87 merged, 3 closed, 26 open drafts, 72 open Stitch-authored, and 32 other open; highest number is #195. No newer PR appeared.

| Family / PR | Exact candidate head | Target | Disposition | Notes |
| --- | --- | --- | --- | --- |
| Toolchain and hygiene #189 | `93148c87a870c2f98e3e4893224ffba1a0968e7b` | `4a0164e119d143be5c049dffcbf6e3c184317f54` | INTEGRATED_VERIFIED | Merge `50f7fa4be400bf1618113af244bd743f3e62651c`; expected/actual tree `58de8898ab3f6761fc544f10dadcc2ca85dafa03`; exact-head CI `51903632673` and post-merge CI `51905668802` passed. Full local Node 22.23.3 suite had 1,304/1,305 pass, with only the same macOS `SANDBOX_PREFLIGHT_FAILED` as the matched target baseline 1,297/1,298. No new differential failure was observed. Independent exact-head review found no authority weakening. |
| Snapshot resource architecture #194/#195 | #194 `c18c678379c2fc42e0ae63759c2034d118476fd0`; #195 `73fbb72ebc5c8e689485896fd020996b3dd4a11e` | #194 merge parent `bec4073...`; #195 target `4a0164e...` | R27-BLOCKED / REFINEMENT-PENDING; staged successor authorized | Both remain research inputs. `FW-SNAPSHOT-RESOURCE-ARCH-01` is established; current-target contract and resource discovery is in [the architecture record](snapshot-resource-architecture.md). Do not integrate either current head or silently replace the full snapshot contract. |
| Packaging and offline loading #187 | `b52d0175a7c1d16f600df1a8be7d0d506be5e034` | `50f7fa4be400bf1618113af244bd743f3e62651c` | PARTIALLY_QUALIFIED; no integration disposition | Exact-head CI `51905891837` passed; isolated Bun frozen install, lint, build, and three production-only packaging checks passed. Local suite was 1,307/1,308; exact target baseline was 1,304/1,305, both with only the same `SANDBOX_PREFLIGHT_FAILED` test. Actual production server startup was not run. The live changed-file scope is `index.html`, `package.json`, `server.ts`, and `tests/production-packaging-offline.test.ts`; no MCP files changed. |

The current inventory supersedes R26 counts only. Original cohort identity and earlier candidate evidence remain historical.

## Dated portfolio amendment — FW-STITCH-R27 follow-up (2026-12-26T06:12Z)

PR #187 was requalified at exact head `b52d0175a7c1d16f600df1a8be7d0d506be5e034` on current target `50f7fa4be400bf1618113af244bd743f3e62651c`. Its actual topic is stripped production packaging and offline loading. It does not change MCP files. R27's separate reference to “#187 MCP qualification/resource-aware requalification” therefore does not match the live PR identity and is escalated for controller clarification; no MCP disposition is inferred from #187. See the qualification register for exact checks and limits.

## Dated portfolio amendment — FW-STITCH-R28 (2026-12-26T06:28Z)

Live inventory: 194 total, 103 open, 88 merged, 3 closed, 26 drafts, 71 open Stitch-authored, and 32 other open, through #195. Current `main` is `8917feec905ac3bd8f0edf3e00616ed73cbabd06`.

| Repository / PR | Exact head and current title | Changed-file domain / qualification scope | Target → merge | Disposition / evidence |
| --- | --- | --- | --- | --- |
| `Centaurioun/FolioWeave` #187 — `[Solution 2/3] Production packaging breaks stripped installs and offline loading` | `b52d0175a7c1d16f600df1a8be7d0d506be5e034` | `index.html`, `package.json`, `server.ts`, `tests/production-packaging-offline.test.ts`; production startup and offline assets; no MCP implementation | `50f7fa4be400bf1618113af244bd743f3e62651c` → `8917feec905ac3bd8f0edf3e00616ed73cbabd06`; tree `92e1850a314722990846418e0df2a5f51c36e1ab` | `INTEGRATED_VERIFIED`; candidate CI `51905891837` and post-merge CI `51908723135` passed. Fresh Bun production-only frozen install and supported Node 22.23.3 synthetic loopback startup passed; independent exact-diff review found no blocker. Full local suite has the same matched sandbox preflight limitation as target (1,307/1,308 vs 1,304/1,305). |

R28 registered `FW-STITCH-GOV-CORRECTION-001` for the erroneous prior MCP classification. The instruction to qualify #187 as MCP is withdrawn; no replacement PR is established. See the full receipt and present-state continuity ledger in the qualification register.

### Portfolio delta — #192 (2026-12-26T06:35Z)

- **Candidate:** #192, “Unused dependencies, unpinned runtimes, and stale scripts (Solution 1/3)”.
- **Exact head / target:** `da7fa4825db2fc935eafd9b510eb4fbaded2c09f` / `8917feec905ac3bd8f0edf3e00616ed73cbabd06`.
- **Net contribution:** add `tests/manifest-hygiene.test.ts`; the PR title's implementation changes were already in target.
- **Evidence/disposition:** focused tests 3/3, lint/hygiene pass, exact-head CI `51909195239` pass; merged at `4672fa3bbc12a358e2b0605c82e455f44c294184`, expected/actual tree `74214014141bf1f89878f0403623dbbd512cece8`.
- **Residual:** post-merge main CI `51910005821` pending at observation.

### SRA-02 — client project/session ownership (2026-12-26T06:59Z)

- **Candidate:** #196, exact head `2f7b40b94fff962df3be5b6b5f6e6b1c1cf153a1`, target `4672fa3bbc12a358e2b0605c82e455f44c294184`.
- **Contribution:** clears old project snapshot/proposal/selection references and aborts prior client-owned project reads on activation, retaining session/refresh guards; project-tags composition state to suppress stale display; preserves layout preview preference.
- **Evidence:** isolated full suite 1,313/1,313; E2E 30/30; focused 7/7; typecheck/hygiene/build passed; independent exact-head review no blocker.
- **State:** open draft, exact-head hosted CI in progress at observation. Residual AI proposal count/size within a single project is unbounded; no overall heap/RSS bound is claimed. See qualification register for detail.

## Dated portfolio amendment — FW-STITCH-R31 (2026-12-26T07:10Z)

Fresh inventory: 195 total PRs; 101 open, 91 merged, 3 closed-unmerged; 25 open drafts, 70 open Stitch-authored, 31 other open; highest #196.

| Candidate | Exact head | Integration target → merge | Disposition |
| --- | --- | --- | --- |
| #185 governance checkpoint | `11c996b22922f478edba77bf9631a41d453f3f6d` | `4672fa3bbc12a358e2b0605c82e455f44c294184` → `dcb4b91590ab12915dbd61206ea622b274244a4a`; expected/actual tree `1d725535d2b32189e7c8c58de446ee0e6c2c0597` | `INTEGRATED_VERIFIED — GOVERNANCE_CHECKPOINT`; exact-head CI `51912392569` and independent review passed; post-merge CI `51913389544` pending at observation. |
| #196 SRA-02 | `2f7b40b94fff962df3be5b6b5f6e6b1c1cf153a1` | Requalified against `dcb4b91590ab12915dbd61206ea622b274244a4a` → `1b1486eb7c0910a9e239b9eef73d35384f574a70`; expected/actual tree `54b95f69dd053596f093b8d827f4d30e714fa21f` | `INTEGRATED_VERIFIED — CLIENT_PROJECT_LIFECYCLE_ISOLATION`; exact-head CI `51912215768`, independent review and full local regressions passed; post-merge CI `51913554668` pending at observation. |

#196 residual `FW-STITCH-RESIDUAL-SNAPSHOT-004` is classified `REDUCED BUT NOT ELIMINATED`: base proposals persisted across project changes; candidate clears on project activation but preserves same-project insertion. No numerical within-project or RSS ceiling is claimed. #193's bounded production operator-entrypoint refinement was submitted at exact head `5e7ca544e101c29b04040bbceca2a085e917160a` in issue comment `8087225505`; its revised head remains pending.

### R31 CI follow-up (2026-12-26T07:11Z)

#185 post-merge CI `51913389544` passed. #196 post-merge CI `51913554668` was still running at this follow-up.

## Forward portfolio amendment — post-R31 inventory and backup families (2026-12-26T07:56Z)

Current `main` is `c90c27fc81c6d8ac3d808b688d607cc33d2c7742`. The live `gh pr list --state all --limit 500` query returned 227 records: 131 open, 93 merged, 3 closed, 25 open drafts, and 100 open Stitch-authored candidates; highest PR #228. Among open PRs, 31 are not Stitch-authored. This dated observation supersedes the R31 inventory counts only. The original #112–#178 cohort remains distinct from later discoveries.

| Problem family | Candidates and exact current heads | Contribution relationship | Current disposition |
| --- | --- | --- | --- |
| Production packaging and operator entrypoints | #226 `2f1436b14624369766fcb1613f157b55bfe6ff65` | Compiled production/admin entrypoints, canonical direct-entry identity, and guarded operator command packaging. | `INTEGRATED_VERIFIED` at `c90c27fc81c6d8ac3d808b688d607cc33d2c7742`; expected tree matched and post-merge CI `51918435974` passed. |
| Restore publication rollback | #179 `42c5988745b07f9ff27ec9b21632d8ba8cc61ade`; #180 `645fd733e9fe6a9b0d3573a71d80a610518da34a`; #182 `7fb9dbe82e6770748ed009e4940f969402fbf0d1` | #180 removes pre-creation of the target and publishes staged content with a single rename; #179 retains a reserved empty target and improves cleanup/error reporting; #182 adds a sibling transaction journal and reconciliation. The journal is a distinct crash-recovery layer and cannot be assumed equivalent to the narrower publication correction. All change `src/server/local-backup.ts` and its tests. | #179 NOT_SELECTED for the empty-target failure: rollback failure reporting still leaves the reservation. #180/#182 remain competing or potentially complementary and unqualified on current heads. Target race, durability, recovery, and adversarial behavior need comparative review. |
| Full-corpus backup memory and verification | #181 `19da8bbfa447e67c61d0036bed4929ffcbb05b54`; #183 `e1e598cc398e741482530dabf16dde1096df05aa`; #184 `886e9204e0b66ba70a327af85e9b01258e72bb67` | #181 introduces chunked file I/O and pre-indexing; #183 adds bounded-concurrency streaming and a stated in-flight memory budget; #184 separates transfer from a standalone verifier and claims parity with repository validation. These are ranked approaches with intersecting implementations, not proof that the later rank subsumes all earlier value. | UNQUALIFIED; compare actual bounds, cancellation/cleanup, repository parity, complexity, and large synthetic corpus behavior before disposition. |
| Authority and claim store backup semantics | #132 `2f0664b8e64ebeee73acd807ea2e02c2219a0c83`; #147 `4fef96e33cdcbbe5587b49f9d395d9c6db1fb89c` | #132 includes authority audit state and fences stores during restore; #147 excludes execution authority and claims, requires backup quiescence, and calls for fresh authority reprovision/reauthorization. These represent materially different replay and recovery semantics. | HIGH-RISK SECURITY REVIEW REQUIRED; no disposition. Explicitly determine which historical records may be preserved, which authority must be reset, and how restore fencing is maintained. |
| Orphan artifact audit and operator remediation | #124 `d9ca53c6645e04b75e35de71e88ee97faa74f7c7`; #139 `921035a55dcbd74f448794aebc1294d3b946bdbf` | #124 adds offline audit and guarded CLI remediation; #139 adds a read-only settings surface and CLI cleanup. Read-only UI visibility can complement a separately gated offline mutation command. | UNQUALIFIED; inspect authentication, lease ownership, offline preconditions, and delete scope. No cleanup command was executed. |
| Native host recovery barrier | #212 `87ed159dc416f3ee1530355b09b0b2bf88e8c2f2` | Typed error/lifecycle and durable-lock behavior in the native bridge, separate from local backup publication. It intersects recovery but is not a backup implementation. | UNQUALIFIED; separate high-risk native-host lifecycle review required. |

Newly discovered #224 (head `0e9aefa4c78397868c68ffbc7a4657c662573d25`), #225 (`c5c038ecf103588bd0108071905de08d6547e72a`), #227 (`61b51c294083109837e133a6cbfd27ea683e3081`), and #228 (`9c506433d9373fe68c04da9455408a1e40a42ec0`) were present in the live open inventory. Their composer/story mapping and multi-article UI contributions are not yet assigned to a problem family or technically qualified here.

## FW-STITCH-R32 effective authority and adaptive portfolio amendment (2026-12-26T08:12Z)

The actual controller response `FW-STITCH-EXCHANGE-0050` is the effective R32 ruling. It reaffirms the authenticated GitHub CLI as canonical under R19/R20 and subsequent R27–R30 rulings, resolves `FW-STITCH-BLOCKER-001`, accepts #226 as `INTEGRATED_VERIFIED — BOUNDED QUALIFICATION`, and requires no further Owner action. The temporary pause and Codex's disclosure remain in history, not as current restrictions.

| Family / PR | Current exact head or merge | R32 disposition / next gate |
| --- | --- | --- |
| Packaging integrity #226 | Candidate `2f1436b14624369766fcb1613f157b55bfe6ff65`; merge `c90c27fc81c6d8ac3d808b688d607cc33d2c7742`; tree `6fedd01f48f3e8888bd2fcee459b4bf297cdaebc` | `INTEGRATED_VERIFIED`. Preserve local suite `1314/1315` and `SANDBOX_PREFLIGHT_FAILED` limitation. Investigate squash-method policy separately; no revert, reset, rewrite, or compensating merge is authorized from that question alone. |
| Governance continuation #229 | Draft branch `codex/fw-stitch-r15-adaptive-governance-01`; exact live head recorded in the PR | Incorporate R32 authority register, #226 merge-method observation, and backup reviews; complete independent exact-head review, hosted CI, and target/tree checks before integration. |
| Restore publication #179/#180/#182 | #179 `42c5988745b07f9ff27ec9b21632d8ba8cc61ade`; #180 `645fd733e9fe6a9b0d3573a71d80a610518da34a`; #182 `7fb9dbe82e6770748ed009e4940f969402fbf0d1` | #180 is preferred narrow candidate for empty-target residue, subject to current-target requalification. #179 is not selected for that defect because failed rollback can still leave the reserved target. #182 remains a separate crash-recovery architecture review. |
| Backup streaming and verifier #181/#183/#184 | #181 `19da8bbfa447e67c61d0036bed4929ffcbb05b54`; #183 `e1e598cc398e741482530dabf16dde1096df05aa`; #184 `886e9204e0b66ba70a327af85e9b01258e72bb67` | Comparative qualification, not a linear succession. #183 bounds stream chunk buffers and workers, not total process memory. #184 is a verifier-separation alternative with a trusted-transfer-digest fast path. Require synthetic correctness, cancellation, memory and disk evidence. |
| Authority lifecycle #132/#147 | #132 `2f0664b8e64ebeee73acd807ea2e02c2219a0c83`; #147 `4fef96e33cdcbbe5587b49f9d395d9c6db1fb89c` | Keep blocked from integration pending semantic reconciliation of authority/claim preservation versus quiescence and fresh reprovision. No restore or provisioning operation. |

**Portfolio capacity:** The latest complete inventory has 228 PRs, 132 open, 93 merged, 3 closed, 26 open drafts, and 100 open Stitch PRs (32 other open); the prior complete inventory had 70 open Stitch PRs. This net increase is an input to adaptive screening, not evidence for indiscriminately increasing concurrent implementation. Track arrival, disposition throughput, unresolved risk, and backlog age before proposing workload changes. Do not alter external Stitch loop settings without applicable authority.

**Merge method:** repository settings allow merge commits, squash merges, and rebase merges. Main branch protection returned 404, and the rulesets query returned none. No mandatory merge-method clause was found in root `AGENTS.md` or searched campaign governance records. R32 prefers the previously qualified standard merge-commit command for future integrations while the merge-method preference is clarified.

## Forward inventory amendment — R33 closures and qualification receipt (2026-12-26T08:35Z)

After closing #179 and #182, the complete all-state query returned 229 PRs: 129 open, 95 merged, 5 closed, and 26 open drafts; 97 open Stitch-authored and 32 other open. #230 is highest. This includes the new draft governance receipt #230. #181, #183 and #184 remain open, conflict with the current source history, and are not yet current-target qualified.

## Forward portfolio amendment — FW-STITCH-R37 (2026-12-26)

The latest complete `gh pr list --state all --limit 500` query returned 232 PRs through #233: 128 open, 97 merged, 7 closed, and 27 open drafts; 95 open Stitch-authored and 33 other open. Current `main` is `dacb22dd18f3afa0521c3ba8cf0660bfef8a2491`. This supersedes prior inventory counts only; historical family identities and receipts remain intact.

| PR / family | Current evidence and exact identity | R37 disposition |
| --- | --- | --- |
| #231 SRA contract | Integrated at `dacb22dd18f3afa0521c3ba8cf0660bfef8a2491`; expected tree and pre/post-merge CI verified. | `INTEGRATED_VERIFIED — SRA-03/04 CONTRACT_ACCEPTED — NO_RUNTIME_RESOURCE_BOUND_ESTABLISHED`. |
| #184 backup integrity | Accepted R2 head `7369e32257b8bd4873ab98acd9d28da627bfef9d`; merge `6e63b0166567def33a2913b3a90b496a66dfe666`; expected tree `7c4f649fabd7c16b457d09823cbb5cb0730284bc`. | Integrated through the canonical exact-head CLI lane. Post-merge Node 22 CI `51933352430` passed. |
| #233 #184 threat-model clarification | Closed after target comparison showed its branch history would drop unrelated current documentation. | Wording preserved by fresh current-main comment-only PR #235 at `4136cc612f8e5e05f68e8187078289b65cd82928`; CI `51933471953` passed. |
| #232 read-only MCP successor | Exact accepted head `87352c670b7d0e888d7d2702c12bae24ee9bfe76`; merge `e22f10b30695012507dafe95874fc114783be86f`; hosted Node 22 CI `51931126364` passed, including stdio preflight tests; expected target tree `df1f58e21349a0e7b22255dce5d5fdb40e1639ff`. | Integrated and independently qualified. Post-merge CI `51933596846` passed. Residual `FW-MCP-READONLY-RESIDUAL-001` remains; OS-enforced read-only mount compatibility is unestablished. The earlier local Node 22 preflight failure remains unresolved; Node 26 evidence is supplementary only. |
| #193 packaging/UI alternative | Exact head `74566c11c5d3d1be841825d032e700ad23203152`; measured initial gzip closure reduction was about 2.05 kB / 2.4%, with no demonstrated startup or navigation benefit. | Closed unmerged under R37-D as `NOT_SELECTED — MODEST_INCREMENTAL_BENEFIT / INSUFFICIENT_OPERATIONAL_JUSTIFICATION`; not wholly superseded or classified defective. Preserve lazy-loading/UI split measurements as future research. |
| #183 backup alternative | Still requires comparison against the accepted #184 contribution. | `POST-SUCCESSOR CONTRIBUTION REVIEW`; defer until #184 integration can be performed through the authorized lane. |
| Original #119 | Contains upload-hardening/quota contributions beyond the #232 read-only extraction. | `PARTIAL SUCCESSOR — DISPOSITION PENDING`; reassess after verified #232 integration. |

R37 sets SRA implementation readiness as the highest strategic lane. The canonical architecture record now includes current-source writer-path and bounded-access findings; production routes and consumer migration remain unauthorized.

## FW-STITCH-R38 authority and portfolio amendment (2026-12-26)

R38 reaffirmed R19/R20, R32 and the authority reconciliation integrated by #229: authenticated GitHub CLI is the canonical executor; the historical connector HTTP 403 is not an active blocker. `FW-STITCH-GOV-FINDING-003 — REPEATED_EFFECTIVE_AUTHORITY_RESOLUTION_FAILURE` records the recurrence in treating the resolved restriction as active. Future blocker decisions must resolve the README authority summary and dated qualification receipts before asserting a current hold. No standalone authority-only PR is needed; this amendment is part of the batched SRA governance checkpoint.

The exact-head serialized lane integrated #184 and #232. #184 is `6e63b0166567def33a2913b3a90b496a66dfe666` with expected tree `7c4f649fabd7c16b457d09823cbb5cb0730284bc`; post-merge CI was running. #232 is `e22f10b30695012507dafe95874fc114783be86f` with expected tree `df1f58e21349a0e7b22255dce5d5fdb40e1639ff`; post-merge CI was pending. #233 was closed because its two-tree comparison against current main included stale documentation changes; its intended wording is in current-main PR #235, comment-only and under CI. #234 remains the SRA readiness checkpoint; its prior hosted CI passed, and this amendment needs updated branch CI.

After R38's comparative review, #183 was closed unmerged as `NOT_SELECTED — NO_MEASURED_INCREMENTAL_BENEFIT / CURRENT_CONTRACT_REGRESSION`. Its bounded worker pipeline remains research only pending a measured bottleneck and a design that preserves #184's persisted-file integrity and #232's current repository contract. The original PR's current-target merge tree had conflicts in `src/server/local-backup.ts`, `src/server/repository.ts`, and both backup test files.

The 2026-12-26T10:24Z all-state inventory query returned 234 PRs: 126 open, 99 merged, 9 closed, 26 open drafts, 93 open Stitch-authored and 33 other open; highest #235. This snapshot followed #183 closure, #184/#232 integration, #233 closure and #234/#235 creation. Re-query before later portfolio decisions.
