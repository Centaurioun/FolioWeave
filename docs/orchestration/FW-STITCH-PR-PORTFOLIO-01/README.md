# FolioWeave Stitch Portfolio Governance

Campaign: `FW-STITCH-PR-PORTFOLIO-01`
Protocol: Adaptive Engineering Governance v2
Status date: 2026-12-31

This directory is the durable campaign record for portfolio discovery, candidate decisions, qualification receipts, integration blockers, and current handoff. It supplements the repository's existing security and architectural records; it does not replace them. Historical decisions remain in their original records and are superseded only by dated entries here.

## Current authority and boundaries

Under Owner directive FW-STITCH-R15 (FW-STITCH-EXCHANGE-0026), as explicitly amended by FW-STITCH-R41 (FW-STITCH-EXCHANGE-0068) and FW-STITCH-R42 (FW-STITCH-EXCHANGE-0070), delegated Co-Owner authority is active for routine in-scope investigation, qualification, documentation, candidate decisions, and bounded independent-agent work. Codex remains accountable for delegated work; agents cannot expand authority or execute protected operations. This campaign delegation does not reactivate the historical product-delivery controller, which remains suspended; resuming that controller requires a separate recorded Owner ruling. Security, persistence, concurrency, authority, and architecture changes require evidence proportional to their risk and a separate acceptance gate. Protected native InDesign execution, production mutation, real approval issuance or replay, and destructive operations against user data remain outside this campaign's authority.

The root [AGENTS.md](../../../AGENTS.md) and existing R67, #110, and #111 records remain governing historical authority and evidence; this campaign makes no change to them. If this handoff conflicts with those records, the repository instructions and applicable historical ruling control until a specific superseding authority decision is recorded.

Candidate acceptance is separate from integration. Integration uses the authenticated GitHub CLI, exact-head and target guards, impact-based requalification, expected-tree checks, and post-integration verification. FW-STITCH-R32 definitively reconciles the R15-era blocker with R19/R20 and later R27–R30 reaffirmations: `FW-STITCH-BLOCKER-001 = RESOLVED — AUTHENTICATED_GITHUB_CLI_QUALIFIED`. R38 reaffirmed this effective state after the #184 and #232 integrations; the historical connector 403 does not supersede the separately qualified CLI. Routine qualified integrations remain delegated under their technical gates. The #226 squash-method question is tracked separately; future integrations should use the previously qualified standard merge-commit procedure while that preference is clarified.

The `Current authority and boundaries` section in this README is the stable operational authority summary, now amended by R76. Its dated evidence and supersession history are maintained in [the qualification register](qualification-register.md); the portfolio ledger carries the latest inventory and candidate dispositions. PR #185 is an earlier historical governance checkpoint. PR #229 consolidated the R32 authority reconciliation and is integrated at `3b910902badc0263c663e42fec599e9961c1aa11` with verified tree `e00da7bbbbd1eaed8637c81a819d874f225bc85d`; its exact-head CI `51920251603` and post-merge CI `51920807341` passed. Neither PR number is itself the current authority source.

## Canonical records

- [Portfolio ledger](portfolio-ledger.md): discovered cohort, current candidates, and dispositions.
- [Operating protocol](operating-protocol.md): risk-adaptive workflow, evidence reuse rules, and communication checkpoints.
- [Qualification and residual register](qualification-register.md): exact identities, evidence, limitations, and unresolved risks.

Authority provenance: Owner directive `FW-STITCH-R15` / `FW-STITCH-EXCHANGE-0026`, restore and governance review `FW-STITCH-R18` / `FW-STITCH-EXCHANGE-0032`, CLI integration authorization `FW-STITCH-R19` / `FW-STITCH-EXCHANGE-0033`, later dated amendments, and current `FW-STITCH-R42` / `FW-STITCH-EXCHANGE-0070` in the [authorized FolioWeave campaign conversation](https://chatgpt.com/g/g-p-6b1696ea49ac819181dbb531720c1528-folioweave/c/6b2dc095-4758-83ed-8242-76a33d663fef). These records are authority inputs; this repository ledger is evidence and a handoff, not an independent source of Owner authority.

## Current checkpoint

**FW-STITCH-R121 / Exchange 0223.** The [portfolio ledger](portfolio-ledger.md) records the 2026-12-31 decisions on `48bd3ee345315eed7e1799e3860b95279713326a`. The [qualification register](qualification-register.md) records the supporting evidence and limits. R117 / Exchange 0216 used `62f055b3dd90f3494f576d8fb706ca323d2901f0`. Earlier counts, acceptance decisions and open items below describe their own dates.

Apply the [current product architecture](../../product/ARCHITECTURE_DECISIONS.md) and [teamwork plan](../../product/TEAMWORK.md) when assessing an older candidate. R121 permits an individually evaluated manual merge of #347 or #348 only after the R68/R105 gates and independent review. Do not enable automatic merging or bypass any required review.

The complete paginated inventory query `gh pr list --state all --limit 500` at 2026-12-26T03:34Z returned 184 PRs: 103 open, 78 merged, and 3 closed. It found 71 open Stitch-authored PRs, 32 other open PRs, and 26 open drafts. The original Stitch cohort is #112–#178 (67 PRs); later discoveries are recorded in dated amendments. #46 is an issue in GitHub's shared issue/PR number sequence, not an omitted pull request. These totals are dated observations, not a permanent portfolio boundary.

Five candidates have bounded technical acceptance: #163, #152, #131, #113, and #180. #113 is the first campaign integration. Its merge and repository integrity are verified, and one push to a branch containing the merged workflow produced only the expected PR CI run. Concurrency cancellation and cache performance remain unmeasured. The other four remain unintegrated and need impact-based requalification against current `main`. #119 is partially qualified for STDIO MCP read-only behavior and remains on architectural hold. #123 is closed as redundant after comparative tests showed no unique contribution beyond #131 under the correct preview contract. #180 additionally requires target requalification for its publication-race residual. The complete family evidence and residual limits are in the qualification register.

## Current checkpoint amendment — FW-STITCH-R21 (2026-12-26T04:23Z)

The original checkpoint above is the 03:34Z baseline and is superseded for current state by this dated amendment. `main` is now `7aa5d5d46d8525bdb749afe759705e80d4e82d45`; #113, #163, and #152 are integrated with post-merge CI passing. #131's technical acceptance was reopened after a reproducible A-under-B snapshot window; its direct-engineering successor is draft [PR #186](https://github.com/Centaurioun/FolioWeave/pull/186), head `83295f8d6992ee80b58db086659844c734fc88be`, with hosted CI run 51896011408 in progress. The exact snapshot fix has an independent PASS review, and local combined tests passed before a whitespace-only cleanup.

The fresh complete PR query returned 185 total: 102 open, 80 merged, 3 closed, 69 open Stitch-authored, 33 other open, and 27 drafts. #152's merged DOCX parser and the #131 successor were locally qualified together; #152 post-merge CI 51895673396 passed. #152 retains a non-blocking image relationship metadata caveat, recorded in the qualification register. #113's stale-branch duplicate-run explanation is supported by the observed workflow files, ancestry, run event metadata, and one corrected-branch push. Cancellation and performance outcomes remain unmeasured, so `FW-STITCH-FINDING-CI-001` remains open.

## Current checkpoint amendment — FW-STITCH-R22 (2026-12-26T04:37Z)

Live `main` is `c51e165405cb2365268735fbfb33af7da7b91b0c`. #186 is integrated with post-merge CI 51896644802 passing. #129 has been integrated through the connected GitHub executor, exact parent/tree checks passed, and post-merge CI 51897448747 was still in progress at this checkpoint. #154 has been requalified on top of #129's exact merged tree: 1,291/1,291 unit tests, typecheck, and build passed; its integration waits for #129 post-merge CI and final state revalidation.

The live inventory is 185 total PRs: 99 open, 83 merged, 3 closed, 26 open drafts, 67 open Stitch-authored, and 32 other open. The earlier R21 inventory remains a dated snapshot. Live GitHub metadata reports #131 MERGED at head `1765890d93b05331488494573baccdfbe1794a95`, while its accepted candidate was `b56d8d0204963596b015c975a744dc52060ba28c`; preserve that distinction. The #131 ownership counterexample and #186 verified successor remain recorded.

## Current checkpoint amendment — FW-STITCH-R23 (2026-12-26T04:40Z)

`main` is now `e1f25c40aac92c2b6e61c9899be9a8e0b02fe6bf`. #154 merged with expected tree `a372ff922b23f0e439f04eee0470690e80ffda46`; its post-merge CI run 51897915324 passed, completing its integration gate.

The live inventory now returns 189 PRs: 102 open, 84 merged, 3 closed, 27 open drafts, 70 open Stitch-authored and 32 other open; highest number is #190. Four new Stitch PRs #187–#190 appeared since the prior query. They concern stripped/offline production packaging, dependency/runtime cleanup variants, and unbounded/recomputed workspace snapshots; exact file and contract reviews are still pending.

## Current checkpoint amendment — FW-STITCH-R24 (2026-12-26T05:02Z)

Current `main` is `bec4073f322de01ab0debbce559feee5a8eda702`, the #190 merge. Its merge commit tree and post-merge CI run `51899638384` are verified; CI concluded success. The fresh `gh pr list --state all --limit 300` query returned 193 PRs: 105 open, 85 merged, 3 closed, 27 open drafts, and 73 open Stitch-authored PRs (32 other open). Highest PR is #194. These totals supersede R23 only for the observed time.

Newly discovered #191–#194 extend three open families: packaging (#187, #191, #193), toolchain cleanup (#188, #189, #192), and workspace snapshot performance/payload size (#190, #194). They are related proposals, not presumed mutually exclusive. #187 and #188 have prior-target evidence described in the qualification register and have now each been merged into isolated current-target `bec4073` worktrees; full candidate suites, lint, and build are running with Bun 1.4.0 from an isolated npm exec cache. #189's exact CI failed during frozen install because its original candidate omitted `bun.lock`; the bounded response is now exact head `cf2ddd0e7b31d1f60272e3ff474091a8d429f279`, with only `bun.lock` changed in the refinement commit and hosted CI run `51899381263` successful. It still needs independent current-target qualification. #191 and #193 include broad UI component restructuring and remain unqualified. #192 is the third toolchain variant and remains unqualified. #194 is a broad workspace snapshot change with no verified CI result or independent review in this checkpoint.

#190 exact head `2bdf573f164e5f93626db362feb95bfe9fb20d2f` merged as `bec4073f322de01ab0debbce559feee5a8eda702` with expected tree `d925b5b6dd808fdd713090e592d83d6a6da7d0ea`; post-merge CI passed. Synthetic warm snapshot median/p95 improved from 0.68/0.77 ms on the baseline to 0.01/0.02 ms on candidate. Full JSON remained 1,307,878 bytes (gzip 46,581 bytes; 96.44% reduction); compression is synchronous. The change does not cap payload bytes or peak memory and may block the event loop. Therefore the family finding remains open, and #190 is recorded as an integrated performance optimization with a bounded residual, not as a complete payload-bound fix. #194 must be assessed against this current target and the remaining finding.

## Current checkpoint amendment — FW-STITCH-R25 (2026-12-26T05:11Z)

Actual controller response `FW-STITCH-R25` / exchange 0038 was read in the authorized conversation. It explicitly authorizes direct, bounded engineering remediation for #194, and #188 integration after its final current-target gate. It requires #194 design evidence before implementation: supported workspace contract, legitimate project sizes, existing limits and UI consumers; compare bounded LRU with active-project-only cache and pagination/genuine compact projection; limits must act before or during expensive materialization. Do not silently truncate editorial data. Acceptance also requires cache invalidation and ownership checks, encoding wildcard/q semantics, adversarial and legitimate large-workspace tests, memory and event-loop measurements, and independent final review. Keep original #194 history and use a successor from the qualified target.

#188 exact head `0ae2f7cce5e469a7f673ea0b46e17d46b2e452d7` passed current-target qualification on `bec4073f322de01ab0debbce559feee5a8eda702`: Bun 1.4.0 frozen install, 1,298/1,298 unit/contract tests, lint, production build, no merge conflicts; precomputed expected tree `6a04e29df540d7286f6cd6e87966a06e95d0f5f0`. The exact-head hosted CI run 51897607152 passed on its earlier base; independent review found no blocker. Exact CLI-guarded merge produced `4a0164e119d143be5c049dffcbf6e3c184317f54`, parents exactly `bec4073...` and #188 head, and tree exactly the expected tree. Post-merge CI run `51901173861` succeeded. #188 is `INTEGRATED_VERIFIED`. A current-target source review confirmed that provisioning requires an explicit initialization flag and a canonical private empty directory; recovery requires exact IDs and explicit confirmation flags. Neither operation was executed, and neither is invoked automatically at startup. The legacy `native:publish` script was removed.

#187 exact head `7f087a5b860b4f687078f52244ca7410e5885e4f` was merged without conflict into a fresh isolated `bec4073` target worktree. Bun 1.4.0 frozen install passed; a serial full suite passed 1,298/1,298, lint and production build passed. A first full run concurrent with #188's full suite passed 1,297/1,298; `tests/r66-codex-probe-protocol.test.ts` expected an `unexpected_request` failure but received `timeout`. The serial pass supports a resource-contention hypothesis but does not prove it. The test's synthetic child/process protocol has an 800 ms per-stage timeout; no timeout or assertion was changed. R25 asks to retain this observation and assess concurrency support instead of dismissing it as flakiness. No candidate integration is authorized by this test result alone.

#189 refinement head `cf2ddd0e7b31d1f60272e3ff474091a8d429f279` changes only `bun.lock` in the requested refinement commit; exact-head CI run 51899381263 succeeded, resolving the initial frozen-lockfile failure. Current-target qualification and independent review remain pending. #191/#193 require component/packaging scope separation; #192 remains a toolchain alternative without current-target qualification.

R25 records #194 findings as three open dimensions: `FW-STITCH-FINDING-SNAPSHOT-001` unbounded client snapshot retention; `FW-STITCH-FINDING-SNAPSHOT-002` unbounded server materialization; `FW-STITCH-FINDING-SNAPSHOT-003` encoding-negotiation contract defect. Independent review found a module-global Map retaining full project snapshots with no application clear caller; the compact response still returns complete project arrays and profile and creates full snapshot, JSON and compressed buffers without a resource ceiling. It found no demonstrated cross-project leak in the ownership indexes. These findings supersede the earlier title-only #194 triage. No implementation has begun: the contract/limits/consumer study remains the next bounded activity. #190 performance benefit and resource-bound concerns are recorded as separate dimensions.

### Continuity reconciliation

R22–R24 repository records preserve #131's merged-head identity mismatch and #186 successor receipt; #129 and #154 exact-head/parent/tree receipts; #154 post-merge CI; R23 inventory; R24 #190 receipt and #187–#194 triage. R21/R20 document #113 as integrated while the duplicate-trigger objective remains open after two same-head events on #185. #163 is integrated with its unresolved relationship-target scheme/path semantics caveat. #119 remains an architectural hold because an inherited stale two-writer path can exceed quota and omit an accepted write from the manifest; no cross-instance writer exclusion or physical quota guarantee is established. #180 remains bounded acceptance awaiting current-target requalification due publication-race residuals; #179/#182 remain alternatives with recorded cleanup/journal concerns. #181/#183/#184 are unselected alternatives: memory and integrity comparisons remain synthetic and do not establish a hard memory bound. No user-data restore was run. These states remain as described in their exact dated qualification entries; R25 does not resolve them or create new integration authority for them.

## Current checkpoint amendment — FW-STITCH-R26 (2026-12-26T05:28Z)

Current `main` is `4a0164e119d143be5c049dffcbf6e3c184317f54`, with #188 integrated and verified. A fresh complete paginated query returned 194 PR records: 105 open, 86 merged, 3 closed, 27 open drafts, 73 open Stitch-authored and 32 other open; highest PR number is #195. Newly discovered #195 is a summary plus on-demand article/IDML detail alternative in the #190/#194 snapshot family. It reduces the default payload by omitting large detail collections, but its submitted design does not establish a hard response or detail-size ceiling. #194's live head is now `c18c678379c2fc42e0ae63759c2034d118476fd0`; it contains a conflict-resolution merge from `bec4073...`, not current `main`, and has not been requalified against #188's `4a0164e...` target.

#189 exact head `cf2ddd0e7b31d1f60272e3ff474091a8d429f279` was applied in a detached isolated worktree on current `main`. Its merge has one textual `package.json` conflict: #188 uses `node --import tsx ...`; #189 uses `tsx ...`. Independent static review found both invoke the same guarded CLI without implicit flags and found no authority weakening. Bun 1.4.0 frozen install, Node 22.23.3 lint/build, and the hygiene check passed. On the declared Node 22.23.3 runtime, the full suite passed 1,304/1,305; the one failure was the macOS sandbox preflight test (`SANDBOX_PREFLIGHT_FAILED`). Current-main baseline under the same Node and Bun also failed only that same test (1,297/1,298). Earlier Node 26 runs showed intermittent R66 timing failures; Node 26 is outside the declared range and those runs are diagnostic only. Independent static review was PASS and did not run tests. Exact current-target PR acceptance remains pending a returned head that resolves the package conflict and current-target hosted CI; the local baseline comparison found no new candidate failure.

For #194 design, Trail and source review confirmed one active UI snapshot loader and broad use of the snapshot's full IDML report/article data. The client can use a single active-project cache slot, but async project-switch response ordering needs explicit protection. #195's summary/lazy-detail approach is a useful comparative input, not a server resource bound: summary collections can grow, and a single report/article detail can still be large. Multer caps each uploaded file at 25 MiB; IDML/DOCX archive limits are separate per-file safeguards. `MAX_WORKSPACE_MANIFEST_BYTES` (64 MiB) is enforced on workspace startup read, not on `persist()` writes. None of those existing limits establishes a bounded complete snapshot. Continue the R25 design gate before implementing a successor.

Independent read-only comparison confirmed #194 still has no response/resource bound (hosted CI 51900729965 passed on its `bec4073` base). #195's current-main hosted CI 51901833447 passed and its summary/detail flow has project-switch abort/session ownership checks; however, summary collections and single-detail responses remain unbounded, loaded detail caches have no eviction, and the imperative export detail fetch lacks a session guard. A bounded refinement request was posted to #195. Treat it as a payload-reduction candidate with residual resource and stale-export findings, not as a complete #194 resolution. No tests were run locally for either PR.

## Current checkpoint amendment — FW-STITCH-R27 (2026-12-26T05:58Z)

The refreshed complete inventory returns 194 PRs: 104 open, 87 merged, 3 closed, 26 open drafts, 72 open Stitch-authored, and 32 other open; highest number is #195. #189 is integrated at main `50f7fa4be400bf1618113af244bd743f3e62651c`; expected and actual tree are `58de8898ab3f6761fc544f10dadcc2ca85dafa03`. Post-merge CI `51905668802` subsequently passed.

R27 established `FW-SNAPSHOT-RESOURCE-ARCH-01` as a staged architecture program. [Its discovery record](snapshot-resource-architecture.md) captures the current full snapshot contract and consumers, eager materialization and synchronous response path, a synthetic baseline matrix, and explicit measurement limits. FW-SRA-01 remains in progress. No snapshot successor implementation, numeric product cap, or integration of #194/#195 is accepted.

R27 states that R22–R24 continuity reconciliation remains outstanding in the visible controller record. Repository summaries do not close that obligation. Carry it into the next controller checkpoint without inferring historical authority.

The R27 governance snapshot was published at head `ac731b9cd099b70c2dba3684c41debdf1986d141` on target `50f7fa4be400bf1618113af244bd743f3e62651c`; exact-head hosted CI `51907790397` passed. The later R28 amendment below supersedes its #187 partial status and adds the prospective continuity baseline.

## Current checkpoint amendment — FW-STITCH-R28 (2026-12-26T06:28Z)

The actual R28 controller response is recorded in the authorized FolioWeave conversation. It corrects its own prior #187 classification: live #187 is production packaging/offline loading, with no MCP implementation changes. The MCP qualification instruction associated with #187 in R25–R27 is withdrawn. No replacement PR identity is established. Historical rulings remain intact and are superseded only by this explicit correction.

#187 completed the R28 production-only startup gate on exact head `b52d0175a7c1d16f600df1a8be7d0d506be5e034`. A fresh Bun 1.4.0 `--production --frozen-lockfile` worktree resolved `tsx` and omitted Vite and both Vite plugins without changing `bun.lock`. Under Node 22.23.3, an isolated production server on `127.0.0.1` used a fresh temporary HOME and data root. The compiled UI and `/api/health` both returned 200, React rendered synthetic sample data, native mutation and pairing were false, all browser requests stayed local, and there were no browser errors or failed requests. SIGTERM shutdown released the temporary data lease. An independent exact-diff review found no blocker; it recorded stale dependency-category metadata in `bun.lock` as low priority. Candidate/target local suites retain the same one `SANDBOX_PREFLIGHT_FAILED` result (1,307/1,308 vs 1,304/1,305); no differential failure was observed. Exact-head CI `51905891837` passed.

Following R28's conditional authorization, #187 was merged as `8917feec905ac3bd8f0edf3e00616ed73cbabd06`, with exact parents `50f7fa4be400bf1618113af244bd743f3e62651c` and `b52d0175a7c1d16f600df1a8be7d0d506be5e034`, and expected/actual tree `92e1850a314722990846418e0df2a5f51c36e1ab`. Post-merge CI `51908723135` passed. #187 is `INTEGRATED_VERIFIED` for packaging/offline loading scope only.

The fresh complete inventory after this merge is 194 PRs: 103 open, 88 merged, 3 closed, 26 drafts, 71 open Stitch-authored, and 32 other open; highest is #195. This changes the R27 snapshot by #187's merge only.

`FW-STITCH-CONTINUITY-BASELINE-01` closes the operational continuity dependency under current R15/R28 authority. R21's last confirmed main is `7aa5d5d46d8525bdb749afe759705e80d4e82d45`; R28's requested reconciliation anchor is `50f7fa4be400bf1618113af244bd743f3e62651c`. The current post-R28 main is `8917feec905ac3bd8f0edf3e00616ed73cbabd06`. Repository event reconstruction and present-state dispositions are in the [qualification register](qualification-register.md). Original controller messages R22–R24 remain unavailable; this record does not claim they were recovered or infer their authority. Classification: `HISTORICAL_RECORD_UNAVAILABLE — PRESENT_STATE_RECONCILED`.

## Current checkpoint amendment — FW-STITCH-R28/#192 (2026-12-26T06:35Z)

After #192 merged, live main is `4672fa3bbc12a358e2b0605c82e455f44c294184`. The complete paginated PR inventory is 194 total: 102 open, 89 merged, 3 closed; among open PRs, 26 are drafts, 70 are Stitch-authored and 32 are other PRs. Highest PR number remains #195. #192 added manifest/runtime/script/lockfile regression tests only; implementation changes named in its title were already on the target. Exact-head CI `51909195239`, a clean Bun 1.4.0 frozen install, all three focused tests, and lint/hygiene passed. The merge tree was verified. Post-merge CI `51910005821` was still running at this checkpoint; see the qualification receipt for its pending status.

## Stable qualification checkpoint — FW-STITCH-R29 (2026-12-26T06:59Z)

R29 accepts #187 as integrated/verified for packaging and offline loading, and classifies #192 as `INTEGRATED_VERIFIED — TEST_HARDENING_CONTRIBUTION` after its post-merge CI `51910005821` passed on main `4672fa3bbc12a358e2b0605c82e455f44c294184`.

SRA-02 is submitted as draft PR #196 at exact head `2f7b40b94fff962df3be5b6b5f6e6b1c1cf153a1`, targeting that main. Full local unit/contract and browser regression suites, lint/hygiene and production build passed; independent exact-head review found no blocker. Its hosted CI was still running when this checkpoint was written. The within-project count and size of retained AI proposal metadata remain unbounded, and full snapshot memory remains unqualified; this record does not claim a quantitative client memory bound.

R29's continuity evidence location is [qualification-register.md](qualification-register.md), subsection `FW-STITCH-CONTINUITY-BASELINE-01`; the evidence is present in branch history at `dd993b639e72cb6ab07ea3cf9dbe1134c7a8c0cf` and carried forward. This closes the requested path/commit pointer without claiming recovery of original R22–R24 authority.

This checkpoint incorporates the current verified governance receipts and continuity evidence. The documentation PR should now receive final independent review at its exact head; later portfolio changes belong in forward amendments rather than moving this checkpoint indefinitely.

## Forward checkpoint — FW-STITCH-R31 (2026-12-26T07:10Z)

The R29 governance checkpoint was integrated as #185 at `dcb4b91590ab12915dbd61206ea622b274244a4a`; exact-head CI `51912392569` passed before merge and post-merge CI `51913389544` was pending at this observation. Its expected merge tree `1d725535d2b32189e7c8c58de446ee0e6c2c0597` matched the integration tree. The frozen checkpoint was not amended.

SRA-02 #196 was integrated at `1b1486eb7c0910a9e239b9eef73d35384f574a70`; exact-head CI `51912215768` passed, independent exact-head review found no blocker, and expected tree `54b95f69dd053596f093b8d827f4d30e714fa21f` matched. Post-merge CI `51913554668` was pending. The accepted scope is client project-lifecycle isolation; the within-project proposal accumulation residual is reduced but not eliminated, and no quantitative browser-memory or RSS bound is established.

Fresh paginated inventory at this checkpoint: 195 total PRs, 101 open, 91 merged, 3 closed-unmerged, 25 open drafts, 70 open Stitch-authored and 31 other open; highest #196.

PR #193 remains open at exact head `5e7ca544e101c29b04040bbceca2a085e917160a`, target `4672fa3bbc12a358e2b0605c82e455f44c294184`, with hosted CI `51910464014` passing. Refinement `FW-STITCH-REF-PACKAGING-01` was submitted as comment `8087225505` to preserve the production operator entrypoints after removing `tsx`; no revision had returned at this checkpoint. Do not execute backup, provisioning, recovery, native or live MCP operations while qualifying the distribution.

`FW-STITCH-CONTINUITY-BASELINE-01` is operationally closed as `HISTORICAL_RECORD_UNAVAILABLE — PRESENT_STATE_RECONCILED`. The evidence path remains [qualification-register.md](qualification-register.md); original R22–R24 messages remain unavailable and are not represented as recovered.

### R31 CI follow-up (2026-12-26T07:11Z)

Post-merge CI `51913389544` for #185 completed successfully on `dcb4b91590ab12915dbd61206ea622b274244a4a`. Post-merge CI `51913554668` for #196 remained in progress on `1b1486eb7c0910a9e239b9eef73d35384f574a70` at this follow-up.

## Forward execution checkpoint — after FW-STITCH-R31 (2026-12-26T07:56Z)

The current verified main is `c90c27fc81c6d8ac3d808b688d607cc33d2c7742`, the exact squash merge of #226 from candidate head `2f1436b14624369766fcb1613f157b55bfe6ff65` onto target `9aeb0c74845885f2047bc671cb1cf340f35336af`. The merge tree matched the precomputed expected tree `6fedd01f48f3e8888bd2fcee459b4bf297cdaebc`. Post-merge CI `51918435974` completed successfully on the merge commit. #226 is integrated for packaging and direct-entrypoint identity scope; see the qualification register for exact evidence and limitations.

The complete live all-state inventory is 227 PRs: 131 open, 93 merged, 3 closed, 25 open drafts, and 100 open Stitch-authored candidates; highest is #228. Newly surfaced #224, #225, #227, and #228 need problem-family assignment. Backup/restore families #179–#184, #124/#139, and #132/#147 are separately grouped in the portfolio ledger. No restore or destructive operation was run.

The documentation successor is isolated on `codex/fw-stitch-r15-adaptive-governance-01` from the verified #226 merge. It extends these existing canonical records rather than creating competing ledgers. This checkpoint does not claim that its files, commit, or PR are persistent until that PR is pushed and verified.

### Historical effective authority register — FW-STITCH-R32, amended by R41

R32 resolved the historical chronology at that checkpoint without rewriting earlier dated records. R41 is the current amendment and explicitly authorizes bounded independent-agent work.

| Authority dimension | Effective status | Governing ruling and limits |
| --- | --- | --- |
| Adaptive engineering governance | ACTIVE | R15, as amended by later valid controller rulings. |
| Integration executor | AUTHORIZED — AUTHENTICATED GITHUB CLI | R19 qualification, R20 integration evidence, R27–R30 reaffirmation, and R32 definitive reconciliation. Use exact-head and target guards. |
| `FW-STITCH-BLOCKER-001` | RESOLVED | The connector-specific HTTP 403 remains a historical diagnostic; it is not a repository-wide prohibition. |
| Routine qualified integrations | DELEGATED | Complete risk-appropriate qualification, applicable independent review, expected-tree checks, and post-merge verification. |
| Bounded direct successors and Stitch refinement management | DELEGATED | Preserve contribution provenance and protected boundaries. |
| Native execution, real authority provisioning, trust-root initialization, destructive user-data operations | PROTECTED | No campaign delegation authorizes these operations. |
| Historical authority reconstruction | NO INFERENCE PERMITTED | Preserve authentic source records; do not invent unavailable history. |

R32 accepts #226 as `INTEGRATED_VERIFIED — BOUNDED QUALIFICATION`. The reported CLI merge was authorized before integration; no revert, reset, history rewrite, or compensating merge is authorized merely because of the squash-method question.

**Merge-method observation for #226:** live repository settings report `allow_merge_commit=true`, `allow_squash_merge=true`, and `allow_rebase_merge=true`; `main` branch protection returned 404 and the repository rulesets query returned an empty list. The root `AGENTS.md` and searched campaign governance records contained no mandatory merge-method rule. No applicable policy requiring merge commits was found, and repository settings allowed squash. R32 still directs the previously qualified standard merge-commit procedure for future integrations until the preferred-method question is clarified. Treat #226's squash as a separate procedural observation, not a content-tree defect or an implied policy violation.

At the R32 checkpoint, governance continuation PR #229 was a draft. That status was later superseded: #229 is integrated at `3b910902badc0263c663e42fec599e9961c1aa11` with tree `e00da7bbbbd1eaed8637c81a819d874f225bc85d`; exact-head CI `51920251603` and post-merge CI `51920807341` passed.

## Current checkpoint amendment — FW-STITCH-R41 (2026-12-26T11:08Z)

Live `main` is `a6b6aa4970cf26b332ded1a9d83ddc47b7a5762e`. Exact portfolio receipts reconcile #235 at merge `b8d598ba473178f6e405317556c2711fd280cb09` (head `4136cc612f8e5e05f68e8187078289b65cd82928`, tree `5c9e8a17e2b809d8bd1b46a5e73ae281c9c89f47`, CI `51933471953` success) and #234 at merge `a6b6aa4970cf26b332ded1a9d83ddc47b7a5762e` (head `4e150d3815dada77a76fe11e7af7d102f281a35f`, actual integration target and first parent `b8d598ba473178f6e405317556c2711fd280cb09`, second parent the exact head, expected/actual tree `634a115b679ab6e8d36b3b54df5b0745ac4498a2`, CI `51934424072` success). The PR base was `e22f10b30695012507dafe95874fc114783be86f`; it is distinct from the actual integration target after #235. The complete all-state query at 2026-12-26T11:08Z returned 235 PRs: 125 open, 101 merged, 9 closed, 26 drafts, 93 open Stitch-authored and 32 other open. This is a dated observation.

At the R41 observation, #236 remained unintegrated pending exact-head CI and tree checks, and SRA-EXP-03 still needed a final bounded experiment. Those statuses are superseded by the dated R42 amendment below.

| Current authority dimension | Status | Effective rule |
| --- | --- | --- |
| Adaptive campaign governance | ACTIVE | R15, explicitly amended through R66; historical product-delivery controller remains suspended. |
| Authenticated GitHub CLI | AUTHORIZED — SERIALIZED | R19/R20/R32 and later receipts; integration remains subject to exact-head, target, tree, CI, review, and post-merge gates. |
| Candidate branch updates | AUTHORIZED WITH EXISTING PERMISSIONS | R42 permits ordinary non-force candidate updates through legitimate authenticated mechanisms; no credential scope, branch protection, or security-setting change. |
| Independent agents | DELEGATED — BOUNDED | Codex remains accountable; critics are read-only; writers have exclusive ownership. No protected operation or authority expansion. |
| #236 local single-user scope | ACCEPTED FOR QUALIFICATION | Same-origin checks are not authentication or per-project ACLs; record `FW-SECURITY-RESIDUAL-001`. |
| Native/protected operations | NOT AUTHORIZED BY CAMPAIGN | Native InDesign execution, live MCP, real approval authority, provisioning, and destructive user-data operations remain protected. |


## Current portfolio state — FW-STITCH-R42 (2026-12-26T11:38Z)

Current `main` is `f6ae3eaebd39f5a7b4d658b87be47e0567eb11af`. The latest complete all-state PR query returned 235 total, 124 open, 102 merged, 9 closed, 25 open drafts; open authors were 93 `app/google-labs-stitch` and 31 `Centaurioun`. See the [R42 portfolio amendment](portfolio-ledger.md#forward-portfolio-amendment--fw-stitch-r42-2026-12-26t1138z) and [qualification register](qualification-register.md) for current dispositions and exact evidence.


## Forward current-state amendment — FW-STITCH-R42 (2026-12-26T11:43Z)

`main` is `a6f298bf542cc3ef08a7ab4844d33bbb37fd4a10`. PR #170 is integrated and its post-merge CI passed; #121 has a new exact head on current main and remains under review. The full portfolio snapshot and receipts are in the [R42 execution amendment](portfolio-ledger.md#fw-stitch-r42-execution-amendment-2026-12-26t1143z).


## Forward current-state amendment — FW-STITCH-R42 (2026-12-26T11:49Z)

`main` is `e9d29ec7e9e9b9f43949d31c536942fe05bb9d58`. #170 is fully verified integrated; #121 is integrated with post-merge CI still running. The latest complete portfolio counts are 235 total, 122 open, 104 merged, 9 closed, and 25 open drafts. See the [latest execution amendment](portfolio-ledger.md#fw-stitch-r42-execution-amendment-2026-12-26t1149z).


### FW-STITCH-R42 integration completion (2026-12-26T11:55Z)

#121 post-merge CI `51943419694` passed on current `main` `e9d29ec7e9e9b9f43949d31c536942fe05bb9d58`. Both #170 and #121 are now `INTEGRATED_VERIFIED`; see their dated exact-head, parent, and tree receipts in the [portfolio ledger](portfolio-ledger.md) and [qualification register](qualification-register.md).


## Forward current-state amendment — FW-STITCH-R42 (2026-12-26T11:59Z)

Current `main` is `e9d29ec7e9e9b9f43949d31c536942fe05bb9d58`; #121 post-merge CI passed. Focused HMAC successor draft #237 is open at `3516eb504873a455c072627abfad6faf2b0ab7e8` with hosted CI in progress. The current portfolio snapshot is 236 total PRs: 123 open, 104 merged, 9 closed, 26 open drafts, with 91 open Stitch and 32 other. See the [latest R42 portfolio amendment](portfolio-ledger.md).


## FW-STITCH-R42 risk and dependency update (2026-12-26T12:03Z)

#119 is blocked by a current-main `server.ts` conflict and would drop #121 preflight files if merged as-is. #171 is stale, 39 paths wide, and its latest hosted CI failed; its merge candidate also removes #121 preflight and changes #236 download handling. #184's backup-integrity integration and post-merge CI are verified, with the same-account mutation window retained as a residual. Exact evidence and safe next gates are in the [R42 portfolio ledger](portfolio-ledger.md) and [qualification register](qualification-register.md).


## Current integration update — FW-STITCH-R42 (2026-12-26T12:04Z)

#237 is merged with exact tree verified; its post-merge CI is still in progress. #171 remains unaccepted after a current-head review found a failing approval test and deletion of #121 preflight files. Current `main` is `28ec74081be9644ca8a83d783701ba05d7688c33`. The latest inventory is 236 total PRs: 122 open, 105 merged, 9 closed, and 25 open drafts. See the [latest portfolio amendment](portfolio-ledger.md).


## FW-STITCH-R42 current state — 2026-12-26T12:09Z

`main` is `28ec74081be9644ca8a83d783701ba05d7688c33`. #237 post-merge CI passed and #126 is closed as superseded. The reviewed governance batch is draft PR #238 at `a483fc877fd2a9b46ddef2ba7d9ce0bb8189c79d`; its CI remains in progress. The latest complete inventory is 237 total PRs: 122 open, 105 merged, 10 closed, 26 open drafts, 90 Stitch and 32 other open.


## FW-STITCH-R43 current state — 2026-12-26T12:19Z

Governance PR #238 is integrated at `c29881850ac59e414b9da8e1866c99095c0f6805`, with actual tree equal to expected `9324d91687bf04b40a742a4c88237224c6d4fc3f`; post-merge CI `51946434389` is running. #131's accepted-versus-merged identity discrepancy is reconciled as a procedural deviation with product-code equivalence; its earlier snapshot-ownership defect was independently corrected by verified successor #186. See the R43 amendment in the [portfolio ledger](portfolio-ledger.md) and [qualification register](qualification-register.md). The latest observed inventory is 237 PRs: 121 open, 106 merged, 10 closed; 25 open drafts, 90 open Stitch and 31 other open.


## Current checkpoint amendment — FW-STITCH-R45 (2026-12-26T13:27Z)

The latest live `main` is `4c6b14c091939b73d2706c726d3e9ba87f23fa58` (tree `4c453ac5e5c8c8d24985ba8583fdf270a6862344`). The complete `gh pr list --state all --limit 500` inventory returned 239 PRs: 118 open, 110 merged, 11 closed-unmerged, and 26 open drafts. These counts include the original campaign cohort and later discoveries; they are timestamped, not a fixed portfolio boundary. #119, #153, #169 and #239 are integrated. #115 and #116 were closed as superseded after #153 post-merge CI succeeded; #128 was already closed as superseded by #169. #240 remains an open draft for synthetic EXP-02 evidence; exact head `6faceef27c8307afdf5f00f3fb130021f687b575`, hosted CI run `51952399050` passed.

R45 accepts #119's bounded storage-admission integrity result and #239's integration; #131's accepted-vs-merged identity difference is recorded as procedural identity deviation with technical equivalence limited to the seven product/test paths and historical post-merge CI `NOT_OBSERVED`. EXP-02 is accepted only as a synthetic local filesystem model; production architecture remains undecided and migration unauthorized. Editorial integrity is the largest current allocation. #178 is a proposed #136 successor but cannot be merged unchanged: current-main merge-tree conflicts with #169 and a user-facing loss-report review gap remain open. See the dated ledger and qualification entries for exact evidence and limitations.


## Current checkpoint amendment — FW-STITCH-R46 (2026-12-26T13:42Z)

The #240 research-only integration is `e8dc8b3254a9c29d82496faafe472f21b10c640a`, with expected tree `6e1c369c9697b5b3b1f4519823971afef4e6c304`, exact parents `4c6b14c...` and `6faceef27c8307afdf5f00f3fb130021f687b575`, and exactly four added research files. Post-merge CI run `51955337727` completed successfully. Latest complete all-state query returned 239 total, 115 open, 111 merged, 13 closed-unmerged, 25 open drafts, 84 open `app/google-labs-stitch` PRs and 31 other open PRs.

R46 accepts #153/#169 integration within structural/source-projection scope and requires a post-integration repeated-identical-paragraph identity regression. A local branch has that test; it passes 9/9 focused projection/overflow tests, but remains uncommitted because the configured 1Password SSH signer was unavailable at last attempt. The Owner has now said they will open/unlock 1Password; no signed retry has occurred yet. #119's reduced-limit result is supported by source inspection: admission and reopen use the same `maxManifestBytes` property, defaulting to the same 64 MiB constant; no full-size test is claimed. #175's revised exact head `d8c3ca9e615cba56f28557f927c0698443ef7d22` documents the current four-child QC allowlist and structural-only limitation; source comparison and exact-head hosted CI `51955710068` passed. Its documentation contribution is technically qualified, but not integrated because the established GitHub integration executor blocker remains active.

## Current checkpoint amendment — FW-STITCH-R51 (2026-12-26)

Current `main` is `d33890f53825a2e92938c5b576e31cd5042d415a`, tree `63b3b00bf109db5414779f023ad5b62e3edd9bb2`. After #244 integration, the complete all-state query returned 243 PRs: 111 open, 119 merged, 13 closed-unmerged, 25 open drafts, 80 open Stitch-authored, and 31 other open. These are observation-time counts. #244 is integrated and post-merge verified. #155 remains blocked on source-ingest persistence atomicity and project-bound Design DNA provenance. The writer architecture is still a conditional research recommendation; production migration is not authorized. #162/#166 remain a screened, complementary Turkish-style classification family without acceptance or integration. See the dated entries in the [qualification register](qualification-register.md) and [portfolio ledger](portfolio-ledger.md), and the [EXP-02 decision package](../../../research/sra-exp-02/DECISION-PACKAGE.md).


## Current checkpoint amendment — FW-STITCH-R66 (2026-12-26)

R66 preserves the campaign scope and records #223, #225, and #224 as integrated and verified; the exact receipts and intervening #224 candidate delta are in the dated portfolio ledger. The durable PR inventory at this observation is 249 total: 101 open, 132 merged, 16 closed-unmerged, 26 open drafts, and 69 open Stitch-authored PRs. Main is `a91063f53c291ed65c1bc20c96e3b50f3540a01a`. Counts are observation-time values.

#249's signed successor `49d490ac633952e5e6971e9a5cc2cfada4ac2a22` is published to the existing PR branch and verifies with the configured SSH fingerprint. Its current-target combined tree is `13105979321705253098f519ef3736f932aa1796`. An earlier reported tree `3326f5c7f373d2994e5113c2c1b0c23c41107c76` omitted the correction because the index tree was calculated before staging; that value is superseded. Tests were run against the corresponding corrected working-tree content. Hosted run `52004424042` was in progress at the initial observation and later completed successfully on the exact candidate head. No #249 merge is authorized or claimed.

The same checkpoint retains #249 independent lifecycle review PASS and local qualification (1507/1507 unit/contract, 32/32 E2E, lint and build pass, isolated EADDRINUSE cleanup check), with current-target requalification and the final integration gate as remaining requirements. The R55 scoring rubric is confirmed as 30/25/20/15/10 with minimum 8 and critical override; this is R65 authority confirmation, not recovered original R55 text, and remains distinct from R45.


## Rolling portfolio update after FW-STITCH-R66

The later live inventory is 250 total PRs (102 open, 132 merged, 16 closed-unmerged, 27 drafts, including #251, 69 open Stitch-authored and 33 other open). #113/#119/#121/#129/#154/#170/#171 are integrated; #126 is closed unmerged and superseded by #237. Exact merge and CI receipts are recorded in the portfolio ledger. Bounded review feedback is pending for #122/#141/#159/#165/#178.


Latest main is `921e9edfc8961ad3266a6cc3816b95220028a365` after #159 merged. Its post-merge CI is pending run `52008279671`; #141's exact head and CI passed against the preceding target, but requires impact-based qualification against the new tree. Current inventory is 250 PRs: 101 open, 133 merged, 16 closed-unmerged, 27 drafts (including #251), 68 open Stitch-authored and 33 other open.


Subsequent R66 update: #159 is now `INTEGRATED_VERIFIED` after post-merge run `52008279671` succeeded on `921e9edfc8961ad3266a6cc3816b95220028a365`. #141 was refreshed to that main at `e3df763f7733ec3fac4f9ba427d70d7f2313042d`, expected tree `b017b95781fc8b76145433525cba596b414e024c`; exact-head CI `52008782471` is pending.

## Current checkpoint amendment — FW-STITCH-R70 (2026-12-26)

#249 received R70 final technical acceptance and exact-target integration authorization. It is merged as `ad5edc885264dfded062243a2e244f452a82e898` with parents `b36084da44f3c6e4c6659c7bb31e163386a38ba2` and `215c41e1f91d75d319f27d7b4ac7452666762077`; resulting tree `291fab70905f36a2e9c91ea98be018d595e2fce7` matches the authorized expected tree. Exact-head CI `52016529399` passed; post-merge CI `52017336054` completed successfully across typecheck, deterministic unit/security/contract tests, frontend build and editorial browser regression. The accepted fail-closed shutdown residual is recorded in the detailed receipt. See the dated R70 entries in the portfolio ledger and qualification register.

## FW-STITCH-R70 follow-up — benchmark qualification and review findings

An independent current-target review found a real #118 regression: the default and `legacy` CLI paths created an unbound `ProjectRepository`, which the integrated writer-authority contract rejects. Reproduction returned `PROJECT_WRITER_AUTHORITY_REQUIRED`. The isolated candidate now binds its synthetic repository to a temporary writer lease, releases the lease before temporary cleanup, and has a direct regression test. `--mode=legacy --warm-runs=1` completed after the fix. The current multi-article benchmark evaluator now returns `inconclusive_missing_required_corpus` when required 50/100-story tiers are absent, requests a measured candidate comparison after measured latency or maximum-observed-after-stage RSS triggers, and does not treat hypothetical nested-ZIP recompression as evidence to promote archive-session reuse. RSS fields explicitly say that they are sampled after stages and do not claim a transient process peak. Exact identities and the final suite result are in the dated qualification entry.

## FW-STITCH-R71 rolling checkpoint — 2026-12-26T22:45Z

#118's independently reviewed benchmark correction is published as signed head `1614240068c77fe28a7798059f4fb07c9e20ac96`, tree `de21d34e4c8fac29c518531ff45736903b505666`, on current main `ad5edc885264dfded062243a2e244f452a82e898`; exact-head CI `52020088653` was queued. The R70 RSS and hypothetical ZIP-ratio interpretations are corrected in the dated ledger amendment. `FW-TEST-OBSERVATION-001` records two concurrent R66 protocol assertion failures on the candidate and their pass on an isolated, equivalently loaded baseline; no timeout or assertion changes were made. See the [R71 portfolio entry](portfolio-ledger.md) and [qualification entry](qualification-register.md) for exact scope and evidence.

## FW-STITCH-R72 rolling checkpoint — 2026-12-26T23:10Z

#118 exact-head CI `52020088653` succeeded. The authorized three-pair concurrent baseline/candidate qualification yielded a mixed result: pair 1 failed different R66 cases on each side; pairs 2 and 3 passed on both. No timeout or assertion was changed. Causal attribution remains inconclusive and requires independent review; #118 is not yet technically accepted or integrated.

#165 was updated forward-only to signed head `e593b80c3b2596e92894dbea25d885bb460e3492` after current-main reconciliation. A reproduced DOCX ledger identity-key collision is fixed by an unambiguous JSON tuple. The exact current-target combined tree is `f8318948f74a960191aa5897e9aaed124865e7da`. Local verification passed 1,544/1,544 tests, lint/toolchain hygiene, build, and diff check. Independent source review found no blocker for the scoped identity/cache behavior; it did not run tests. Exact-head hosted CI has not yet appeared. Final integrated-scope security acceptance remains open until CI and the independent final gate are recorded.

The complete all-state live inventory at the R72 observation was 251 PRs: 98 open, 137 merged, 16 closed-unmerged, and 26 open drafts; 66 open Stitch-origin and 32 other open. This 23:10Z observation preceded creation of #253 at 23:14Z. #123 was already closed unmerged; its earlier contribution may be historically complementary to the #131/#186 succession, but it is not an active candidate. #249 is `INTEGRATED_VERIFIED`. See the dated R72 entries in the [portfolio ledger](portfolio-ledger.md) and [qualification register](qualification-register.md).

## FW-STITCH-R73 rolling checkpoint — 2026-12-26T23:18Z

#165’s exact candidate `e593b80c3b2596e92894dbea25d885bb460e3492` passed hosted run `52022918462`, including editorial browser regression. Per R73, Package A is now technically accepted and closed; the future option-key completeness obligation is registered as `FW-ARCH-RESIDUAL-CACHE-003`. Packages B and C remain open; no #165 integration authorization is granted.

#118 CI `52020088653` passed. Independent source/log review found no attribution from the three paired experiment results, but identified a plausible discriminator: the candidate adds CPU-heavy benchmark tests under the unchanged Node test runner, which has no explicit concurrency cap; those may increase contention against R66’s 800 ms stage timeout. A bounded paired full-suite rerun without concurrent lint/build completed with 1,528/1,528 baseline and 1,533/1,533 candidate tests passing. This weakens the hypothesis that the benchmark tests alone reproduce the failure, but does not establish the prior mixed failures as harmless or clear the required causal assessment. No fourth concurrent three-pair experiment is planned without a new discriminating hypothesis.

The inventory captured at 23:10Z (251 PRs) preceded #253 creation at 23:14Z. A new paginated all-state query after creation returns 252 PRs: 99 open, 137 merged, 16 closed-unmerged, 27 open drafts, 66 open Stitch-origin and 33 other open. #123 is live `CLOSED`, `mergedAt=null`; it was closed unmerged on 2026-12-26T02:52:38Z and remains historically superseded by the #131/#186 succession. Register `FW-STITCH-GOV-FINDING-008 — HISTORICAL_DISPOSITION_AMBIGUITY` for the earlier phrasing that called it an active complementary candidate.

R73 also records `FW-STITCH-OPS-FINDING-001 — INDEPENDENT_FRONTIER_STARVATION`. The #228 long-content geometry defect is now submitted as a bounded exact-head refinement request. #227’s style-copy contribution is useful only with a source-consistency guard and is not safe to transplant as-is; selective incorporation should wait until shared composer changes no longer conflict. #178 passed exact-head hosted CI and independent static review on current main. #215 has no GitHub-visible Stitch response or newer head and remains stale against current main; no activity outside GitHub is inferred. See the R73 amendment in the [portfolio ledger](portfolio-ledger.md) and [qualification register](qualification-register.md).

## FW-STITCH-R74 rolling checkpoint — 2026-12-26T23:30Z

R74 accepts the #118 timing observation as `FW-TEST-OBSERVATION-001 — OBSERVED_CONCURRENT_TIMING_SENSITIVITY_WITH_UNRESOLVED_CAUSAL_ATTRIBUTION`. This is an explicit bounded risk disposition, not proof that the cause is environmental or harmless. Routine integration was authorized for exact head `1614240068c77fe28a7798059f4fb07c9e20ac96`, tree `de21d34e4c8fac29c518531ff45736903b505666`, against target `ad5edc885264dfded062243a2e244f452a82e898`. PR #118 merged as `6ac089a8f190e293f464d3f85dc2c85e273dc26f`, with exact parents [target, candidate] and expected tree. Post-merge run `52025109529` was queued; do not label integration verified until it succeeds.

R74 restores the effective integration authority recorded in R32/R38 and the earlier governance summary: `FW-STITCH-BLOCKER-001 = RESOLVED — AUTHENTICATED_GITHUB_CLI_QUALIFIED`. R73's statement that the blocker was active was a recurrence and is superseded; extend `FW-STITCH-GOV-FINDING-007 — HISTORICAL_INTEGRATION_BLOCKER_REINTRODUCTION`. No new permission failure was observed. Routine integrations remain subject to exact-head, target, expected-tree and post-merge gates. #165 Package A is closed and verified; Packages B/C remain open. #253 must carry a forward-only documentation correction, exact current target and passing exact-head hosted CI before its routine integration is considered.

## FW-STITCH-R74 continuation — 2026-12-26T23:50Z

#118 post-merge CI `52025109529` passed, so #118 is now `INTEGRATED_VERIFIED`; the bounded timing residual remains as documented. #178 exact candidate `7cbccee653faf649523b4740b3552c2f2278cb78` passed its exact-head CI and independent source review. Against main `6ac089a8f190e293f464d3f85dc2c85e273dc26f`, its conflict-free merge tree `1ee8a776d17e58ad8f16ef19a580e628fc8e77cc` passed the complete local test suite, lint and build in an isolated worktree. The guarded merge created `cb9b9224a97a5407bcd1fc644858665cb8359e18` with expected tree and parents `[6ac089a8f190e293f464d3f85dc2c85e273dc26f, 7cbccee653faf649523b4740b3552c2f2278cb78]`. Post-merge CI `52026781547` was still running at this observation; #178 is not yet marked `INTEGRATED_VERIFIED`.

#165 exact head `4e1cfcf6edfa2f53672687940328203f67865dd9` and hosted CI `52026145824` passed. Independent review accepts Package B's configured cache-entry accounting and eviction behavior, with actual heap/RSS limits unproven. For Package C, the repository has a production caller for package-level IDML caching, but no production caller for the server cache wrapper or DOCX-ledger warm path. Keep #165 unintegrated until the useful cache contribution is separated from or justified alongside that unconnected wrapper. #215's Stitch Loop UI now shows a completed refinement, but GitHub still reports exact head `28c4d92ea6d06dffbe31f7da1f87b272ba10f6ef`, stale base `cb5e5f95820716829437cabd6d34cee0f80d5dd3`, no comments or reviews, and no newer commit. Treat the UI result as a lead for qualification, not an accepted GitHub candidate. Exact receipts and limitations are in the dated portfolio and qualification entries.

## FW-STITCH-R76 rolling checkpoint — 2026-12-27T00:31Z

The live all-state inventory and the disposition of the current #254 successor are recorded in the dated [portfolio ledger](portfolio-ledger.md) and [qualification register](qualification-register.md). #165 is closed with a forward correction recording its later merge-only head. #178 and #253 are `INTEGRATED_VERIFIED`; exact post-merge evidence is recorded. #228 acquired a newer head after R76; its successful CI does not replace exact contribution review. #254 is a draft direct successor; exact-head CI passed, with controller review pending. The historical product-delivery controller remains suspended; this checkpoint does not change that authority boundary.

## Current checkpoint amendment — FW-STITCH-R97 (2026-12-27T10:08Z)

Live `main` remains `6c1f56a6b3d1dafd863b7d80cdb5fd1c040a41fc`. Complete `gh pr list --state all --limit 500` returned 335 PRs: 155 open (30 drafts), 156 merged, and 24 closed-unmerged; 119 open heads start with `stitch/`, and 36 other open PRs. These are observation-time counts and must be refreshed.

#280's instance-bound authority architecture passed exact-main local qualification and independent final review. Signed successor draft #335 is `17426a1be950ff588beb9d86409253b7d2aef983`, tree `a8abdaac5d0e440552ca49e37f26b2fdab24e441`; exact-head hosted CI `52091738336` passed. Final integration acceptance remains pending only the artifact residual disposition and the next controller ruling. The residual's supported-path assessment found no read/adopt/overwrite path and no supported cleanup; unbounded accumulation already existed on main, though writer-authority loss adds another cause. See R97 in the portfolio and qualification ledgers.

#297 is `INTEGRATED_VERIFIED` after its finite retrospective synthetic qualification; governance finding 011 is resolved by retrospective qualification while the premature integration sequence remains in the record. #332's bounded correction is an independently reviewed signed successor draft #336 at `6f9adee143c237351c307f410ac25df5ca24b5be`; its exact-head hosted run `52092339442` is in progress at this observation. #315's unique long-text wrapping behavior is included. No integration is claimed yet.

#333 remains `NOT_ACCEPTED — VERSIONED_SCHEMA_COMPATIBILITY_HOLD`. The aggregate content-role change is separable but no requirement for aggregate-over-1500 classification was demonstrated; preserve the previous per-thread predicate. Retain the nullable-margin v1 compatibility finding. No geometry migration is authorized.

#281/#282/#283/#298 remain integrated and verified; native InDesign and production recovery boundaries remain unqualified. Campaign remains active; no completion or Enter authorization is asserted.

## FW-STITCH-R98 rolling checkpoint — 2026-12-27

Live main is `ca474b748df3cacef42bf436f6f297cf4a46675f`. The complete all-state inventory observed after #337 opened is 336 PRs: 154 open (30 drafts), 157 merged, 25 closed-unmerged; 118 open `stitch/` heads and 36 other open PRs. Counts are time-bound.

#280 was requalified on current main. Signed #335 head `4ae08d47d7d0db44eaa623c75686c398aa21f251` has parents `[17426a1be950ff588beb9d86409253b7d2aef983, ca474b748df3cacef42bf436f6f297cf4a46675f]` and tree `29ef77877015c00c4724e431ee38069a144bf75f`. The current-target overlay passed 1630/1630 tests, lint, build and diff check; independent static review found no #336 interaction. Exact-head CI `52094083347` passed. The orphan residual is accepted as a bounded existing limitation: repeated post-publication failures can accumulate inaccessible blobs, but no materially worsened exhaustion path was demonstrated. Final controller integration authorization remains pending; #335 is draft and unmerged.

#336 is integrated at `ca474b7`; post-merge main CI `52092930105` passed. #332's current head had an empty diff and CI `52093143390` passed; #332 is closed as superseded. #315 remains open at head `1850cd412111dcd951597474abc8ff6dee466d71`, with CI `52093710929` passed. Independent review rejected wholesale reuse because its sidebar recovery alert duplicates #336 and its settings security notice repeats the existing panel. A selective Settings text-wrapping successor is draft #337 at signed head `f4fd2bcbd8edd3917cc4d0bdb7b9a90f6c8a1931`, tree `883e9cc9dda2318e3bf6ab0c1c4de97e8124a6e4`; local 1619/1619 tests, 8/8 focused tests, lint/build and 34/34 E2E passed. Independent review found no blocker; exact-head CI `52094981966` was in progress at this checkpoint. #315 stays open until the selected contribution's integration and reconciliation gates complete.

New open backup/artifact candidates #132/#147 and #124/#139 are under read-only family review. No restore was run against user data. See the dated R98 entries in the portfolio ledger and qualification register.

R98 read-only review is complete: #147 has a schema-v1 compatibility blocker; #132 can leave a published restore target after post-publish authority rebinding failure; #124 is the strongest narrow CLI successor basis but is 96 commits behind and needs current-target qualification; #139 overlaps #336 and has weaker source-identity checking before orphan unlink. No backup candidate is integration-ready. #337 exact-head CI remains in progress at run `52094981966`.

### R98 follow-up — #337 integration and final backup disposition (2026-12-27T10:34Z)

Main advanced to `d9f52cc382454f60f508c3de7d2cb39af0116aeb` through #337. The complete inventory is 336 PRs: 152 open (29 drafts), 158 merged, 26 closed-unmerged, 117 open `stitch/` and 35 other open. #337 exact-head CI passed and it was merged after expected-tree checks and independent review; post-merge main CI `52095511328` remains in progress, so post-merge verification is pending. #315 is closed as superseded after selecting its non-duplicative Settings wrapping contribution. #335 remains draft and unmerged pending final controller integration acceptance.

The backup family screen is complete. #147 has a v1 manifest compatibility blocker; #132 can report restore failure after destination publication if authority rebinding fails; #124 is the strongest narrow successor basis after current-target requalification; #139 overlaps #336 and lacks a pre-unlink source identity recheck. No backup candidate is integration-ready and no restore or cleanup ran against user data.


## FW-STITCH-R100 current checkpoint — 2026-12-27T11:10Z

Canonical main is `7f247958cf7be62c13d5d9c4a8a7badcc3c582df`. #335 is `INTEGRATED_VERIFIED`: its exact-head CI passed, the standard guarded merge produced exact parents `[d9f52cc382454f60f508c3de7d2cb39af0116aeb, 80f1a7a186b460cce94c68a5fb83ae1ff60f4dbb]` and tree `d2894f999ac159c505ee673052dda6993fb1ed21`, and post-merge CI `52098330883` passed. The PR metadata’s stale changed-file projection was resolved against the immutable merge commit and generated merge ref; no #337 UI files entered the merge. Keep `FW-WRITER-RESIDUAL-ARTIFACT-001` open as technical debt.

R100 authorizes a separate, lease-free, strictly read-only artifact observation layer. It must not initialize or repair a store, create even temporary coordination files, quarantine, delete, or change permissions. A stable observation is not linearizable snapshot isolation, and findings are provisional; any future remediation must independently acquire authority and revalidate exact identity and manifest membership. The original #124 quarantine partial-outcome defect is recorded as `FW-ARTIFACT-FINDING-RECOVERY-003`; remediation implementation is not authorized.

#324 is the selected Composer foundation after local qualification. Its exact tree has not yet been requalified against current main containing #335, and #317/#322 unique contributions remain under review. #338 remains a documentation-only draft pending review; this amendment updates its state without merging it. Full portfolio counts have not been refreshed after #335.


## FW-STITCH-R100 execution follow-up — Exchange 0183

#335 is integrated and verified at `7f247958cf7be62c13d5d9c4a8a7badcc3c582df`. #339 is an open draft with signed head `f1ca788b`; its lease-free Layer 1 observer passed 9 focused tests, 1640 full tests, lint, build, diff check and final independent review. Hosted gates remain pending. #324 was requalified on this main (expected tree `16d2dbf360a09e5145ed97a410c8f9ee0bb163ca`, 1636 tests plus lint/build/diff check), but independent review found a named-style plus direct-emphasis fidelity gap. Keep #324 publication/integration held pending an explicit fixture and disposition. Campaign remains active; portfolio-wide counts need a fresh paginated reconciliation.

## FW-STITCH-R101 execution follow-up — 2026-12-27

#339’s corrected candidate is signed at `c0fa11aaec58facc541a4280fc9296324d5bffa1` (tree `ed403da6d5d2d68b54c79e7c9fadf60c04336299`); exact-head hosted CI 52101816849 passed. It remains a draft pending final scope review. #324 now has a synthetic DOCX counterexample and bounded fail-closed correction: mismatched named/direct style targets refuse; explicit OOXML off toggles become review-required. The six-file focused DOCX/Composer set passed 57/57; lint/build passed. Exact candidate is `3ac5f519f1b6e1e419c2dd6009b6258bb26aaccf` (tree `a639ee998ea705cb7caf9cff1e95abe6f6a450d9`); full-suite and independent final review remain pending. See R101 dated qualifications for the six-cycle evidence and limitations.

## FW-STITCH-R102 execution follow-up — 2026-12-27

R102 accepts #340's single-style-ID composite mapping boundary, subject to final admission checks. The UI presents independent direct-emphasis and named-style selectors with an explicit empty option; the test now confirms that both mappings resolve to the same operator-selected composite ID and that changing both or either side changes the confirmation key. The updated signed head is `a97a864f00669e1e70567a8e03c471fff6c32ff4`, tree `d7c9d868f3b4ef31dda00d40f00e7f1a0aec9e3a`; focused Composer test is 17/17 and related DOCX/composition tests are 43/43. The exact current-main comparison reproduces the unchanged R65 sandbox preflight failure on both main and candidate. Exact-head hosted CI passed; independent final review found no blocker. Keep the two operator-declared composite-style and unsupported explicit-off residuals; no native style definition or render is verified.

R102 confirms that #307's lazy root delays the skip-link shell and authorizes a narrow eager-shell successor. #303's current-target decomposition is now a signed, draft successor PR #341 at `b217fcd79ad61248cb3a1820189286533e0f607a`, expected tree `ff72259dcf09a52e4b8e5dc3e6337c8efbfd3699`. Its five large-module ceilings equal exact main line counts; the 1000-LOC ceiling for new modules remains. Local lint, hygiene 9/9, build and independent static authority review pass; the full-suite R65 baseline failure is reproduced on unchanged main. Exact-head hosted CI passed. No native execution occurred.

The all-state census observed after #339 merged is 340 PRs: 154 open, 160 merged, 26 closed-unmerged and 31 open drafts. Branch-name heuristic finds 117 open Stitch branches, including 84 newer than #178. Counts are observation-time data, not campaign completion measures.

#339 met its exact-head gates and merged as `62e2fa06a09991712c4429db5a67359066146d98`, with parents `[7f247958cf7be62c13d5d9c4a8a7badcc3c582df, c0fa11aaec58facc541a4280fc9296324d5bffa1]` and expected tree `ed403da6d5d2d68b54c79e7c9fadf60c04336299`. Post-merge CI run `52107349148` passed; disposition is `INTEGRATED_VERIFIED`.

The #307 eager-root defect is confirmed by a deterministic delayed child-chunk test. Its corrected staged successor preserves the lazy child/route splits but provides only a 2.9% cold JavaScript transfer decrease versus main (290,502 B vs 299,135 B) while increasing initial requests from one to four. Under R102, this is not a meaningful demonstrated gain; no successor PR will be published or integrated on performance grounds. Full E2E was 36/36; lint/build/chunk tests passed. A single local unit failure is reproduced on unchanged main. Exact measurements and disposition are in the portfolio and qualification register.

#281's journal-replay and sync barrier remains integrated at `f110da671574afebe95f0eea980e269b33e69f40`, CI `52074711280` passed, and current main contains it. It is distinct from the #249 app project-writer lease; the operator-invoked coordinated-recovery CLI uses signed recovery binding and local execution-authority validation, not that app token. This grants no new native execution authority. #282 and #283 are also merged and verified on current main (merge commits `007b6b1aedd44c66f80b3e97fc20b255c851a738` / CI `52064899259`, and `67766847ecb2ac7c38fce5ef5c0c6afd81334885` / CI `52066918259`); their qualification remains synthetic and does not establish malformed historical archive compatibility or native rendering.

### Current execution checkpoint — Exchange 0187

Canonical main is `397477fb45d19d9ba9e3ad31748bd007796e516e`. #339 and #340 are integrated and post-merge verified. #324's foundation is an ancestor of #340 and remains part of its Composer lineage. #341 and the #327/#320/#330 projection family remain in qualification; no native InDesign execution occurred. The current complete all-state census is 340 PRs (152 open, 162 merged, 26 closed-unmerged, 30 open drafts); see the portfolio ledger for the timestamp and discovery heuristics.

## FW-STITCH-R109 execution follow-up — 2026-12-27

#322 now includes signed plan-identity and keyed render-time isolation corrections and is back in draft at `bd43c1b85b303e12ca7ce16e43bb7f67ed71dcdb`; exact-head hosted CI is pending. The focused Composer suite is 21/21, lint/hygiene and client/server build pass, and full tests are 1654/1655 with the previously reproduced macOS canonical temp-root authority test failure. No independent component-render review was available; the key-output test limitation and controller assessment request are in the qualification register.

#147's v1 compatibility defect is confirmed from the exact head: it changes the disposition and payload-root contract while retaining application backup schema version 1. The selected exclusion/reprovision architecture remains design-only; no real restore or authority provisioning was run. #281's journal sync and separate coordinated-recovery authority domain were rechecked against current main; neither implies native InDesign or production recovery authority. #279/#280 are closed as superseded with their historical CI receipts preserved. Current all-state census: 343 total, 145 open, 169 merged, 29 closed-unmerged, 28 open drafts. Campaign remains active; `CAMPAIGN_COMPLETE=false`, `ENTER_AUTHORIZE=false`.
