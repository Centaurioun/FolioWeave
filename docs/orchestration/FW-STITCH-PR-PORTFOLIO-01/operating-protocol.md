# Adaptive Engineering Governance v2

Status date: 2026-12-26. This is a dated campaign protocol, not a rewrite of earlier project governance. Root and nested repository instructions remain binding; this campaign record cannot override them or any protected historical boundary.

Authority is Owner directive `FW-STITCH-R15` / exchange 0026, with the latest applicable restore and governance ruling `FW-STITCH-R18` / exchange 0032 in the authorized campaign conversation linked from the README. The historical product-delivery controller remains suspended. This campaign protocol does not resume it; any resumption requires a separate, explicit, recorded Owner ruling.

## Decision model

Manage PRs by problem, architectural contribution, dependency, and integration cost. Same-family candidates can be competing, complementary, or partially reusable. Record exact candidate head, target, changed-file scope, evidence, disposition, and residual limitations for each decision.

Use compact review for low-risk changes, Builder–Critic–Quality plus targeted regressions for medium-risk changes, and cumulative refinement with adversarial cases for high-risk security, persistence, concurrency, approval, and architecture changes. Do not describe a review as independent unless a separate reviewer actually performed it. Passing CI is necessary when required but does not establish architectural suitability or product acceptance.

## Candidate lifecycle

1. Discover with paginated or partitioned queries; reconcile exact counts and PR identities.
2. Map the problem family and inspect exact head, target, files, dependencies, baseline, tests, and relevant historical records.
3. Qualify with synthetic, non-destructive reproductions. Keep real user documents, production data, native execution, and real approval operations outside synthetic qualification.
4. Refine only with a concrete defect, bounded request, exact head, acceptance criteria, and hosted requalification requirement. Reassess architecture after repeated failed revisions instead of looping.
5. Record disposition. Acceptance means technically qualified for the stated scope; it does not mean integrated.
6. Integrate only through the canonical single lane after legitimate executor permissions are available and exact target requalification passes.

## Evidence reuse

Reuse a test result only when the exact source identity, dependency environment, and test scope match. A changed head invalidates candidate-specific checks. Preserve distinction among hosted CI, local tests, static source review, synthetic reproduction, and configuration-only reasoning. A cold cache pass does not demonstrate cache-hit performance. Configuration analysis does not demonstrate actual workflow cancellation behavior.

## Rolling frontier and communication

Keep independent work moving while asynchronous refinements are pending. Avoid concurrent writes to shared contracts or files. Communicate at completed family dispositions, material defects or disagreements, portfolio-state changes, boundary conflicts, and consolidated checkpoints. Do not wait for routine acknowledgements when standing authority and gates are sufficient.

## Safety and environment

Use isolated worktrees and dependency directories for qualification. Preserve the Owner's existing work and never install dependencies into an unintended checkout. Use only synthetic keys and fixtures for security tests. Do not perform native InDesign execution, production writes, real approval consumption/replay, or destructive restore against user data under this campaign.

## Integration executor and historical blocker

`FW-STITCH-BLOCKER-001` records the earlier GitHub connector merge HTTP 403. The R15-era pause was superseded by R19/R20 and reaffirmed by R32/R38: the authenticated GitHub CLI is the canonical, qualified integration executor. #146 was integrated through that lane at `62c131c738e5f9d39917b06ed365877385ff0659` and its post-merge CI passed. There is no current global integration hold. Preserve the connector error and temporary pause as dated historical evidence. For each integration, use exact-head guards, current-target and expected-tree checks, normal repository permissions, and post-merge verification. If the canonical CLI encounters a new permission failure, record it as a new operational blocker with exact evidence. Never use alternate accounts, unauthorized credentials, admin bypass, force-push, or weakened protections.

## Governance incident control

`FW-STITCH-INCIDENT-002`: a force-push updated the isolated governance branch despite the repository's explicit prohibition. At containment the branch was at `9ebdae11966fafb5d3e2aede076cbca3089dac85`; subsequent corrections have used forward commits. No second history rewrite will be used to reverse it. Before any history-altering Git command, reread the applicable repository instructions and verify that the operation is allowed.

## Trail advisory disposition

`trail check` reports no conflicts. Its latest run reports four non-blocking lexical matches: README.md:7, operating-protocol.md:3, and qualification-register.md:7 match a historical security branch learning, which the tool itself labels unrelated to these files; operating-protocol.md:11 matches a versioned-plan learning because it states that CI is necessary when required. These passages preserve campaign boundaries and evidence standards; none reintroduces the rejected paired-session gate or a product plan-validation rule.

## Dated amendment — FW-STITCH-R21 (2026-12-26T04:23Z)

### Reversible acceptance

Technical acceptance is an evidence-backed, scope-specific decision, not an irreversible designation. When material counterevidence appears, reopen the affected acceptance dimension, preserve the earlier evidence as historical, and add a dated disposition. Do not erase unrelated valid evidence or silently change an accepted candidate's identity.

### Project-owned snapshot invariant

Whenever project-scoped content is rendered, its owning `projectId` must match the active project identity. During a mismatch or pending initial load, show a loading, empty, or error state; never show another project's files, plans, Stories, or project-scoped actions. Prefer explicit data ownership plus a render guard. Preserve useful view preferences where a safe empty state can keep the view mounted. Deterministically test delayed success, failed initial load, and A→B→A stale responses.

### Adaptive integration frontier

The ordered integration queue is a working sequence, not a dependency graph. A blocker in one family does not hold unrelated candidates when changed-file and semantic dependency analysis show independence and each candidate passes current-target gates. As of this amendment, #163 and #152 are integrated and post-merge CI passed; #131 is on hold pending draft successor #186 exact-head hosted CI. Continue #180's publication-race qualification and the #129/#154 final gates independently. Preserve the #113 trigger outcome finding and #163 relationship-target caveat in the residual register.

### Governance persistence

Current `main` is `7aa5d5d46d8525bdb749afe759705e80d4e82d45`. This governance branch incorporated it with forward merge commit `35665f8f9701134c2563049f49abf3ab63c4ff19` before recording the #163/#152 receipts and #131 reopening. PR #185 remains draft; this amendment remains proposed until its new commit, remote head, and hosted CI are verified.

## Dated amendment — FW-STITCH-R22 (2026-12-26T04:37Z)

### Connected GitHub integration executor

The previous CLI merge attempt's HTTP 403 remains part of the audit history. A read-only identity and permission check established the connected GitHub account as `Centaurioun` with `admin` permission on `Centaurioun/FolioWeave`. Use the connected GitHub merge tool as the single lane executor when an exact expected head is supplied and all technical gates are current. #129 was merged through that tool with expected head `292ac7f021137a9720d6aa4e2ff85552d274ed00`; GitHub returned merge commit `c51e165405cb2365268735fbfb33af7da7b91b0c`. Its parents are exact current target `b913b8eaff60cc6b23dae4edc754e333d7c8ac42` and candidate, and its tree equals precomputed expected `e2a47b06acd4f35c69ebfa041f8ebc0449a01ac7`. This establishes a supported executor path for the campaign; it does not change protected native or production boundaries.

### Current qualification sequence

After #129 integration, #154 was requalified against the new target in a fresh isolated worktree. Its merge is conflict-free with expected tree `a372ff922b23f0e439f04eee0470690e80ffda46`; full tests passed 1,291/1,291, typecheck and build passed, and the exact candidate hosted checks plus independent review pass. Hold its integration until #129's post-merge CI 51897448747 passes, then re-fetch the exact target, confirm #154 head and checks have not changed, recompute expected tree, and perform a new final gate.

### Live PR state correction

The live PR API reports #131 MERGED at head `1765890d93b05331488494573baccdfbe1794a95` with merge commit `baec7087be329ea249c0de674813fa53e682477b`. That differs from R21's accepted candidate head `b56d8d0204963596b015c975a744dc52060ba28c`. Preserve both identities and the R21 counterexample. The verified successor #186 is merged as `b913b8eaff60cc6b23dae4edc754e333d7c8ac42`, with post-merge CI 51896644802 passing. This supersedes the previous local statement that #131 was still open and #186 was draft.

Current `main` at this checkpoint is `c51e165405cb2365268735fbfb33af7da7b91b0c`. The current complete inventory is 185 total, 99 open, 83 merged, 3 closed, 26 open drafts, 67 Stitch-authored open, and 32 other open. PR #185 remains draft and its governance text is still proposed until the forward commit, remote head, and hosted CI are verified.

## Dated amendment — FW-STITCH-R23 (2026-12-26T04:40Z)

PR #154 merged as `e1f25c40aac92c2b6e61c9899be9a8e0b02fe6bf`, with exact parents `c51e165405cb2365268735fbfb33af7da7b91b0c` and `7c667a17f92dda74128c18a0473903fb41f61d94`, and tree equal to expected `a372ff922b23f0e439f04eee0470690e80ffda46`. Post-merge run 51897915324 passed. Current `main` is `e1f25c40aac92c2b6e61c9899be9a8e0b02fe6bf`.

The R23 live portfolio observation was 189 PRs, including four newly discovered open Stitch PRs #187–#190. See R24 for the current 193-PR observation, post-#190 integration state, and new #191–#194 family grouping. No backup/restore candidate was merged or exercised against user data in that checkpoint.

## Dated operating amendment — FW-STITCH-R24 (2026-12-26T05:02Z)

The latest inventory expanded the portfolio to 193 PRs through #194. Continue adaptive family review: packaging candidates #187/#191/#193; toolchain candidates #188/#189/#192; snapshot candidates #190/#194. Family labels represent problem/contribution similarity only; compare changed scope and dependencies before treating candidates as alternatives. Reuse prior-target test evidence only as historical evidence and rerun qualification after target changes. #190's post-merge CI passed, but its synchronous compression and unbounded payload residual demonstrates why a measured latency improvement cannot close a payload/memory finding. Prioritize #194 contract and resource-bound review before any disposition; in parallel, current-target requalification of narrow #187/#188 can proceed without mixing shared changes. Do not run provisioning, recovery, restore, or native operations against user data.

## Dated operating amendment — FW-STITCH-R25 (2026-12-26T05:11Z)

The actual R25 response authorized direct #194 remediation and integration of #188 after its exact current-target gate. #188 merged with exact parent and expected-tree checks; post-merge CI 51901173861 passed. R25 #194 design gate comes before code: establish supported workspace contract and sizes, limits, and every UI consumer; compare active-project-only retention with bounded LRU; compare paginated or genuinely compact API shapes; ensure resource limits act before or during materialization; preserve complete editorial content. Validate cache identity/invalidation, wildcard and q negotiation, legitimate larger workspaces, peak memory and event-loop responsiveness, then obtain independent final review on the successor exact head. Keep #194 original history unchanged.

R25 also rules out maximizing execution concurrency blindly. The #187 full suite passed serially but one R66 probe test timed out under a two-suite concurrent run. Record the failure, verify the test's 800 ms per-stage mechanism and whether that concurrency is a supported execution condition, and compare baseline if needed. Do not raise timeout or weaken the assertion without root-cause evidence. Schedule heavy qualification according to resource capacity.

### R22–R24 continuity ledger

Before the next substantive exchange, report the repository-backed R22–R24 receipts and current dispositions without inferring absent authority. R22 records the #131/#186 state correction and #129 merge; R23 records #154 merge; R24 records #190 merge and new inventory. Existing dated qualification entries preserve exact heads, trees, post-merge checks and limitations. Carry forward #113's reopened duplicate-trigger objective, #163 relationship target caveat, #119 writer-authority hold, #180 publication-race residual, and backup-streaming memory limitation. A checkpoint's completion of this reconciliation is documentation continuity only; it does not change any of those technical dispositions.

## Dated operating amendment — FW-STITCH-R26 (2026-12-26T05:28Z)

Refresh the full paginated PR inventory on each portfolio checkpoint; number 195 is now present, so the original #112–#178 cohort is not the complete current Stitch portfolio. For #194, finish the contract/resource design before creating a successor. Assess #195 against the same response-size and materialization criteria; its default summary reduction is useful only if detail routes and aggregate collections are also bounded. Keep qualification work isolated from the root checkout and do not mix #194/#195 API alternatives until their contracts and consumers are compared.

#189's current-target qualification must resolve the textual `package.json` conflict and retain a guarded `authority:provision` invocation; independent review found the #189 `tsx` command does not weaken the CLI guard. Run qualification under pinned Node 22.23.3. Compare local host-specific failures to an exact-target baseline; do not treat an out-of-range Node run as acceptance evidence. A separate passing R66 file run cannot replace aggregate suite evidence. Do not widen the 800 ms timeout or alter assertions without evidence identifying the cause.

## Dated operating amendment — FW-STITCH-R27 (2026-12-26T05:58Z)

### Staged snapshot architecture

Treat `FW-SNAPSHOT-RESOURCE-ARCH-01` as a staged, dependency-aware program rather than a single cache/API/serialization/compression rewrite. Finish FW-SRA-01 consumer and resource discovery first. FW-SRA-02 client ownership can qualify independently if it preserves the existing full API. FW-SRA-03 bounded summary/detail contracts depend on SRA-01. FW-SRA-04 response execution controls may advance independently when interfaces allow. FW-SRA-05 is the independent integrated gate. The five work packages are not a PR quota.

Keep complete editorial content and metadata retrievable. Reject cursors bound to incompatible projects, revisions, resource types, or queries. Define stable ordering, prove traversal without missing or duplicate source blocks, and bound invalidation retries. Measure underlying repository access as well as response bytes. Measure aggregate in-flight buffers and compression work as well as per-request ceilings. Distinguish enforced limits from empirical workload measurements. Arbitrary manuscript caps and silent truncation are prohibited.

### R27 state and integration

PR #189 is `INTEGRATED_VERIFIED` at `50f7fa4be400bf1618113af244bd743f3e62651c` with exact parents and expected tree. Exact-head CI `51903632673` and post-merge CI `51905668802` passed. The Node 22.23.3 local suite retained one matched host sandbox-preflight failure and is not described as fully passing.

The complete inventory after merge is 194 total, 104 open, 87 merged, 3 closed, 26 drafts, 72 open Stitch-authored, and 32 other open through #195. Refresh counts and discover new candidates at future checkpoints.

### Controller continuity item

R27 states R22–R24 continuity reconciliation remains outstanding in the visible controller record. Keep that action open even though repository amendments contain summaries. Do not infer missing historical rulings or declare the controller record reconciled without actual controller-visible reconciliation.

### Measurement status

The FW-SRA-01 synthetic matrix records 5 warm-up runs and 15 measured runs per scenario, runtime/hardware, dataset shape, response bytes, snapshot/JSON/gzip latency, process max RSS, sampled heap/RSS watermarks, event-loop delay, and content counts. Stage-boundary samples are not continuous peak heap. Process max RSS includes fixture construction. The eight-request burst serializes synchronously on one Node event loop and retains returned buffers; it does not establish a process-wide concurrency bound or network behavior. Keep FW-SRA-01 open for the missing memory, global-scan, persistence, mutation, navigation, and backpressure evidence.

### PR identity reconciliation

Before assigning a portfolio workstream from a controller label, verify the live PR title, exact head, target, and changed-file scope. At this checkpoint R27 labels #187 as MCP/resource-aware work, while live #187 is a production-packaging/offline-loading proposal and changes no MCP files. Preserve both records and request clarification; do not silently relabel an unrelated PR or infer MCP acceptance. R22–R24 controller continuity reconciliation also remains open until the controller provides the missing visible record.

## Dated operating amendment — FW-STITCH-R28 (2026-12-26T06:28Z)

### Candidate identity safeguard

Before accepting a controller instruction, engineering task, or technical disposition, verify one structured identity tuple against live repository evidence: repository, PR number, exact candidate head, current title, changed-file domain, target, and qualification scope. Confirm that the requested work actually intersects that identity. Apply this check to controller and Codex-generated decisions alike. If the tuple disagrees, stop the dependent action, record both the instruction and observed candidate evidence, and request correction without inventing a replacement PR. Keep this as a ledger field plus a mandatory check; do not add automation absent repeated errors that justify it.

### R28 controller correction and continuity disposition

R28 withdrew the incorrect #187 MCP classification. Preserve R25–R27 as dated records, add the explicit correction, and treat #187 only as the production packaging/offline-loading candidate. The historical R22–R24 controller messages could not be recovered. Close the operational continuity dependency through `FW-STITCH-CONTINUITY-BASELINE-01`: verify main ancestry from the last repository-confirmed R21 commit, reconstruct each material integration and residual, then assess present state under current R15/R28 authority. Classify the original authority record as unavailable; never imply it was recovered.

### Exact #187 integration gate

For #187, test the clean production-only frozen Bun install and the actual `NODE_ENV=production` start path under supported Node 22. Use a fresh synthetic data root and HOME, loopback-only listener, ephemeral test port, and blocked external browser requests. Confirm UI and health response, static asset loading, absence of browser errors, and shutdown/lease release. The test process must not see real projects, native integrations, live MCP clients, provisioning, or approval execution. An independent exact-head source review remains required. Integration is conditional on that gate, exact live head/target, expected tree, hosted CI and post-merge verification.

## Forward operating amendment — FW-STITCH adaptive execution (2026-12-26)

Treat the former three-slot Stitch refinement limit as an adaptive starting point. Launch another refinement only when the problem, changed contracts, independent verification capacity, and returned-revision backlog show the work is independent and can be qualified safely. Reassess after two unsuccessful rounds; permit another bounded round only when a concrete expected benefit and acceptance criteria remain credible. Otherwise narrow, change approach, implement directly, consolidate, defer, or reject with evidence.

Before repository work, compare identity tuples for every candidate: repository, PR, exact head, title, target, changed files, and problem/contract domain. Group by architectural contribution and dependencies; candidates sharing a file are not necessarily equivalent, and candidates with similar titles are not necessarily compatible. Reuse evidence only after source identity and target-impact checks. Maintain one integration executor and record exact target, head, expected tree, CI, independent review where risk requires it, and post-merge verification.

For backup, recovery, persistence, and execution-authority work, prefer synthetic isolated fixtures and read-only source analysis. Never run restore against user data as a qualification shortcut. Keep archive rollback, corpus memory scaling, authority-state semantics, and artifact audit/remediation as separate but intersecting problem families. A passing workflow or Stitch self-report does not close a family-level finding.

Refresh full paginated all-state PR inventory at each consolidated checkpoint. Report snapshot counts and the query time; the original #112–#178 cohort is not a complete current portfolio. Carry high-risk unresolved findings forward while other independent work proceeds. Close a campaign blocker only after the exact supported executor path and its required evidence are observed.

### FW-STITCH-R32 integration authority and merge-method reconciliation

R32 resolves the R15/R19/R20/R27–R30 chronology: `FW-STITCH-BLOCKER-001` is resolved and the authenticated GitHub CLI is the canonical executor. Routine qualified integrations resume under standing authority; no further Owner action is required for the executor. Keep the historical #226 merge-method question separate from executor authority. Repository settings allow squash, branch protection was absent, no rulesets were returned, and no mandatory merge-method clause was found in the searched repository instructions or campaign records. Until the preferred method is clarified, use the previously qualified standard merge-commit command for future integrations. Do not revert, reset, rewrite history, or create a compensating merge for #226 based only on the method question.

For each checkpoint, maintain a compact effective-authority register with the current rule, governing ruling, superseded status, scope, restrictions, and escalation trigger. Historical rulings remain immutable evidence; a later explicit ruling may change their effective status. Do not create a competing authority hierarchy.

## Forward operating amendment — FW-STITCH-R41 (2026-12-26)

R41 explicitly authorizes bounded independent-agent delegation and supersedes the prior restriction on delegation absent later authorization. Codex remains accountable; give each agent a bounded role and exclusive file/worktree ownership. Independent critics must not modify the candidate. Agents cannot expand campaign authority, merge candidates, alter repository protections, access private user data, or perform protected native, production, provisioning, restore, or approval operations. Keep the canonical integration executor serialized.

For #236, distinguish same-origin request-context checks from authentication and project authorization. The current API is documented as a private local single-user development surface and has no caller principal or project ACL. Do not introduce an authentication system or claim tenant isolation in this download patch. Require route-level request-context precedence, rejected-file denial, constrained inline content, filename/header safety, conservative attachment MIME behavior, and supported-browser-path evidence. Record the missing principal/project authorization as a residual, and reopen the scope decision if supported deployment documentation no longer describes a single-user local trust domain.

After a second unsuccessful refinement, reassess whether to narrow, change architecture, implement directly, consolidate, defer, or reject. Further refinement needs a bounded expected benefit and acceptance criteria. For experiments, preserve initial checkpoints and advance by forward commits; label synthetic observations as such and do not infer product bounds or production architecture choices from them.


### FW-STITCH-R42 forward operating amendment — candidate branches and integration

Candidate branch updates and canonical integrations are distinct operations. For a candidate update, record the exact predecessor head and resulting remote head, use only a legitimately authorized existing mechanism, and disallow force updates. Do not claim atomic compare-and-swap unless the mechanism's contract proves it. For integration, use the serialized authenticated CLI lane, exact candidate and target pins, expected merge-tree scope checks, and post-merge parent/tree verification. A branch-update workaround does not authorize changing token scopes, branch protections, repository settings, or the integration executor.

At each consolidated checkpoint, refresh the all-state PR portfolio with a complete paginated or sufficiently high-limit query and record actor classification using the observed author identities. Candidate CI on an old base is historical evidence, not current-target qualification. Merge overlapping PRs by contribution and contract identity; retain unique value through a focused successor when broad changes are redundant or regress current behavior.

### FW-STITCH-R42 orchestration observation baseline (2026-12-26T11:28Z–12:04Z)

- Portfolio discovery: one new PR (#237) entered the observed inventory; all-state count increased from 235 to 236.
- Integration throughput: four standard merge commits (#236, #170, #121, #237) landed in 36 minutes. Exact-head candidate CI passed for each. Post-merge CI passed for #236, #170, and #121; #237 remained in progress at the observation boundary.
- Regression interception: #236 had two pre-merge CI failures (TypeScript callback annotations and Chromium setup order); both were corrected before integration. #171's current candidate failed one approval test and remains unaccepted.
- Refinement turnaround, avoided duplicate verification, and time-to-technical-acceptance have no comparable baseline in this interval. No Stitch refinement was submitted during this observation window.

These are observed counts for one short campaign window, not evidence of improvement. Continue recording the same measures at later checkpoints before making trend claims.


## FW-STITCH-R45 adaptive operating amendment (2026-12-26)

Allocate active verification capacity by risk and current evidence, not by candidate count. Current planning allocation: about 50% editorial integrity and composition, 25% writer/revision architecture, 15% security and recovery residuals, 10% governance and portfolio maintenance. Rebalance when returned revisions, shared-file intersections, risk or verification backlog change. Do not open parallel workstreams that contend on the same parser, authority contract, or durable-state boundary.

After two unsuccessful revisions, reassess scope and expected benefit. Further refinement needs a credible bounded path; otherwise narrow the request, consolidate, directly implement a successor, defer with prerequisites, or reject with evidence. No indefinite loop. Routine acceptance and integration remain separate. For high-risk changes, require exact head and target, changed-file/semantic scope, baseline and candidate behavior, adversarial and regression evidence, hosted CI as applicable, independent final review, expected-tree comparison, exact parents and post-merge verification.

For storage writer architecture, compare (1) enforced single writer with every writable entrypoint covered by the existing data lease, (2) generation-fenced filesystem publication, and (3) transactional metadata storage with coordinated blob migration. The existing runtime lease is real evidence, but `ProjectRepository` instances and exported `createAppServer()` can be constructed without acquiring it; inventory supported writable entrypoints, backup/recovery behavior, lock recovery, and independently constructed instances before scoring. Apply R45 rubric: correctness/recovery 30%, writer authority 20%, compatibility/migration 20%, resource/operations 15%, maintainability/evidence 15%. Record alternatives and evidence; do not select a production architecture from synthetic EXP-02 alone.

Never restore over user data during qualification. Use synthetic isolated roots and verify source identity and expected state. Native InDesign execution, real approval issuance/replay, production mutation, and protected recovery remain outside campaign authority.

## FW-STITCH-R76 rolling amendment — 2026-12-27

Keep the current campaign running under the Owner delegation and preserve the historical product-delivery controller suspension. Treat accepted candidate, current-target qualification, merge authorization, actual integration, and post-merge verification as separate states. Refresh the all-state PR inventory at consolidated checkpoints; exact-head CI from a stale base is historical evidence only. If a PR head moves, identify its new parent/tree/scope and re-evaluate before reusing any evidence.

For the composer family, reuse the current paginated source list and preserve source-block identities. A full-text detail surface must prove exact content, keyboard and pointer reachability, visible focus, filter/article/project isolation, and no reduction of existing tests. A broad candidate with potentially useful features remains separate from its implementation and contract risks; do not transplant by title or general product value alone.

For #222, missing layout measurements must remain explicitly unknown throughout drift scoring, warnings, and classification. Never convert absent margin evidence into a factual “unchanged” result. A candidate that widens a versioned contract requires explicit compatibility evidence and current-target tests before acceptance.

At a six-cycle refinement gate, each cycle must respond to evidence from the previous one by changing design, implementation, tests, or disposition. Repeated prose without a new counterexample or correction does not count. Record the exact candidate/target, changed files, tests, hosted evidence, residual limits, and whether an independent final review actually occurred. Do not claim a reviewer or skill that was not used.

## FW-STITCH-R97 operating amendment — residual disposition and independent frontier (2026-12-27)

R97 accepts the #280 instance-bound architecture and the four-store qualification matrix. Preserve the evidence distinction between exact local verification, independent source review, hosted checks, and integration. Publish signed forward-only candidate #335; exact-head hosted CI is required. The artifact residual is acceptable for final consideration only with its supported-path evidence and limitations recorded: orphan objects are not retrievable or adoptable through supported store/API paths; retries use fresh identities and no-replace publication; repeated post-publication failures can accumulate disk objects without quota or supported cleanup; this behavior already existed on main, and the candidate adds authority loss as another possible cause. Actual occurrence rate and capacity impact are unmeasured. No merge is authorized for #280 until an explicit final controller ruling.

R97 accepts #297's retrospective evidence and closes observation 012. Preserve the historical premature-integration sequence as finding 011's resolved-by-retrospective disposition; do not rewrite the timeline or overstate synthetic matcher results as publication performance.

R97 authorizes #332 publication and routine integration after immutable candidate publication, independent final review, exact-current-target hosted CI, target revalidation, expected-tree checks, and the canonical serialized integration lane. The accessibility evidence remains limited to source and automated checks; no screen-reader or rendered-wrap claim is made. Keep #315 open until successor integration and contribution reconciliation.

R97 holds #333's nullable-margin schema expansion under v1. No migration is authorized. The spread-total capacity predicate is separable, but no independent requirement or empirical threshold calibration was found; do not accept that predicate without a demonstrated need. Review any other claimed contribution separately before closing the PR.

Advance independent work on #303/#306, #307, #324/#317/#322, #327/#320/#330, #323/#325/#316, #299/#304/#305, and #302/#308. Reuse prior evidence only when exact candidate identity and dependency analysis justify it. No protected native, production, real-approval, or destructive restore work is authorized.

## FW-STITCH-R98 operating amendment — requalification and selective contribution

R98 requalified #280 against current main `ca474b7`. The orphan assessment found no supported retrieval, adoption or cleanup path; retries use new identifiers and no-replace publication. Repeated failures can accumulate physical blobs, but equivalent retention existed on main and no material new exhaustion behavior was demonstrated. Record the residual; do not add cleanup under invalid authority. #335 exact-head CI now passes, but integration remains blocked on an explicit final controller acceptance.

#336 is integrated and its exact post-merge main CI passed. Close #332 as superseded because its current rebased head had an empty diff. Do not close #315 merely because #336 integrated: review its exact current head and compare every remaining contribution. Reject duplicate recovery banners and repeated security notices; selectively retain evidence-backed UI improvements in a separate current-main successor. Keep #315 open until the selected replacement is integrated or the remaining delta is explicitly rejected.

For new backup/artifact candidates, compare by problem family and current exact head. Review #132/#147 and #124/#139 read-only first. Never run destructive restore against user data. Keep current-main requalification and independent review separate from historical CI. Routine publication of a draft does not authorize merge; use the canonical serialized lane only after applicable controller authority and every integration gate.

### R98 follow-up — post-merge verification and backup family disposition

#337 integrated at `d9f52cc382454f60f508c3de7d2cb39af0116aeb` after exact-head CI `52094981966`, clean target/expected-tree checks, and independent review. Do not mark it `INTEGRATED_VERIFIED` until post-merge main CI `52095511328` succeeds. #315 is closed as superseded after retaining only Settings text wrapping and rejecting duplicate warning/security UI.

Keep #335 unmerged until the Co-Owner supplies the final controller integration acceptance requested in Exchange 0179. Exact-current-target local and hosted qualification passes, and the orphan limitation was not materially worsened, but technical acceptance does not replace this explicit gate.

The #132/#147/#124/#139 review found no integration-ready candidate. #147 has a v1 manifest compatibility blocker; #132 publishes before authority rebinding; #139's orphan unlink lacks a source identity recheck and overlaps #336. #124 has the strongest narrow mechanics, but its 96-commit target gap requires fresh exact-main qualification. Any successor must use synthetic adversarial filesystem fixtures; no live-user restore or cleanup.

### FW-STITCH-R100 — read-only observation and current-target execution

Artifact observation and artifact remediation are separate authority layers. The observation path is lease-free and must have no application-initiated filesystem writes, including transient lock files. It must use only read-only filesystem operations and report missing, corrupt, orphaned, unsafe, unstable, and unestablished-consistency states without presenting incomplete results as complete. A stable result means only that the implemented checks found no change during that pass; it does not imply linearizability or authorize recovery. Do not use store-loading APIs that create directories, repair journals, write manifests, or change modes.

Offline backup and restore retain their existing exclusive-lease contract. Any future quarantine, replacement, repair, or deletion requires a separate remediation design, fresh exclusive authority and identity checks, explicit final controller acceptance, and truthful completed/refused/failed/uncertain outcome reporting. No automatic rollback is assumed safe.

Before publication, inspect the canonical backup and artifact callers. Qualify no-write behavior through the read-only filesystem port, source call-graph inspection, instrumentation, and before/after synthetic fixture checks. Exercise missing roots/manifests, invalid manifests, unterminated journals, symlinks, hard links, replacements, unexpected entries, concurrent changes, read failures, deterministic repeated observations, and inspection limits. Do not claim snapshot isolation where only identity rechecks are available.

#335 is now integrated and verified at `7f247958cf7be62c13d5d9c4a8a7badcc3c582df`. #324 is selected as the Composer foundation but still requires exact-current-main qualification after #335, unique contribution reconciliation against #317/#322, cumulative six-cycle refinement evidence, independent final review, and hosted gates before routine integration. The full live portfolio must be refreshed before reporting totals.


### R100 execution follow-up — Exchange 0183

The earlier instruction in this document to keep #335 unmerged is superseded by the R100 integration receipt: #335 is integrated and post-merge verified at `7f247958cf7be62c13d5d9c4a8a7badcc3c582df`. #339 is an open draft for a lease-free read-only artifact observer; do not infer that this observation authorizes recovery. #324 has passed exact-current-target local gates, but a combined named-character-style and direct-emphasis case remains unqualified. Do not publish or integrate #324 until this fidelity point is tested and dispositioned. Keep historical entries intact; this dated amendment is authoritative for current status.

### FW-STITCH-R101 — combined formatting and observer qualification

For DOCX runs carrying both a named character style and direct emphasis, a single placement style ID cannot silently represent two different target styles. Accept only an explicit shared composite target mapping; otherwise refuse composition. Explicit OOXML off toggles must retain override meaning or force review/refusal, since Boolean false cannot distinguish absent from explicitly disabled. Verify this with synthetic DOCX inputs, the mapping/confirmation path, and actual placement-command construction. Do not claim effective native rendering without InDesign evidence.

For #339, distinguish concurrent replacement detection from writer exclusion. Map each R100 matrix item to a test or source/instrumentation receipt. A simulated concurrent writer demonstrates unstable-state reporting only; it does not establish a consistent offline snapshot. Publish the exact signed SHA/tree and hosted check identity.

### FW-STITCH-R102 — composite mapping, eager shell, and final observer gate

For #340, the one-style-ID placement contract accepts a composite source only when the operator explicitly maps the direct-format requirement and named source style to the same target. The complete mapping is part of confirmation identity; changed or partial mappings invalidate it. Conflicts and unsupported explicit-off overrides fail closed before placement. Keep target-style semantics operator-declared and native rendering unverified.

Keep the root workbench App and its skip link plus meaningful focus target eager. Lazy-load independent child views and dedicated routes. Qualify with a deterministic delayed child chunk, failure recovery and keyboard navigation. Compare exact main, #307 and the corrected successor using production requests/bytes and repeated cold/warm observations; do not claim improvement from chunk movement alone.

For #339, the source and test port expose only `lstat`, streamed `openDirectory` and `openRead`. Instrumented calls contain only those operations; the test asserts no unsupported port keys and unchanged tree bytes. This establishes that the observed application path issued no write through its injected filesystem interface. The synthetic callback mutation is not a live writer or exclusion test.

Native decomposition candidates must preserve the direct-dispatch refusal, coordinator-bound route, durable host lock, post-dispatch barrier, safe close, source-integrity check and receipt finalization. New 1000-LOC module limits may be calibrated once against exact adoption target counts only when the checker is newly introduced; record those exact counts and keep the ceiling fixed thereafter. No native execution is implied.

### FW-STITCH-R102 — Exchange 0187 verified integration and portfolio continuation

Current canonical `origin/main` is `397477fb45d19d9ba9e3ad31748bd007796e516e`, tree `c249cc6396ffb545bb828f033beccf988cd6e04a`. #339 and #340 are integrated with successful post-merge CI. #324's merge is an ancestor of #340's candidate and is carried forward in that Composer lineage. #341's current-main merge preview is conflict-free and path-disjoint from changes since its prior base; this is not native qualification or a combined current-target test. The current full all-state census is 340 PRs: 152 open, 162 merged, 26 closed-unmerged, 30 drafts; classify branch-name heuristics as discovery indicators only. See the Exchange 0187 dated ledger and qualification receipts for exact identities. Continue #341 and projection-family review without repeating superseded qualification. No protected native, production, or destructive data action is authorized.

### FW-STITCH-R105 canonical integration repair amendment — 2026-12-27

The #341 merge exposed a combined-target qualification gap: candidate-head CI and path-disjointness did not exercise the interaction between #342's accepted source growth and #341's shrink-only LOC ceilings. Before any consequential publication, closure, acceptance, or integration, re-read the live candidate head and base immediately before acting and compare them with the reviewed identities. Use an expected-head guard where supported; if the head or base changed, stop the action and complete a bounded requalification first. For integration, freeze exact candidate and target identities, inspect direct and indirect interactions (including toolchain budgets, dependency constraints, schemas, resource limits, and test assumptions), and run the affected checks on the exact target-composed tree. Then use the guarded canonical merge and verify its exact parents, tree, ancestry, and post-merge CI. Preserve the original CI receipt when a combined-target failure occurs; do not rewrite history or describe the failure as successful.

For the one-time R105 repair, the four ceiling updates are limited to source growth from accepted #342/#327 between `397477fb45d19d9ba9e3ad31748bd007796e` and `0ebb21accafc8986b404a668af6c16b60a8b5ee2`: `server.ts` 3266→3270 (+4), `DesignDnaAndQualityViews.tsx` 1591→1865 (+274), `useFolioWeaveWorkbench.ts` 1224→1492 (+268), and `repository.ts` 1722→1787 (+65). The intervening #341 merge adds no source lines to these four modules. These exact maxima preserve the existing shrink-only check; they add no discretionary headroom or new allowlist entries. The frontend growth remains an open maintainability residual for a separate read-only assessment, not an immediate split campaign.

### FW-STITCH-R106 canonical restoration and selective family amendment — 2026-12-27

The R105 preventive pre-merge protocol is active. The #343 forward repair is integrated and its exact post-merge CI run `52118282523` succeeded on canonical `3047f02be5731db9ccfedf9bf43f783f4815e36c` (tree `a357dd366e95c7da049b08cabcd2ce273b68fa2b`). The ordinary guarded integration lane is restored. Classify #341 as `INTEGRATED — VERIFIED_AFTER_FORWARD_REPAIR` and retain its original failed post-merge CI receipt unchanged. Close `FW-STITCH-GOV-FINDING-015` only with the recorded R105 process amendment and exact attribution receipt; candidate-head CI and path-disjointness alone are insufficient where indirect shared constraints may be affected.

For frontend optimization candidates #306 and #307, perform one selective family assessment against exact current main. #306's native decomposition is superseded by integrated #303/#341; its combined PR is not a viable integration candidate. Preserve only its potentially distinct frontend contribution for comparison with the changed #307 head. The 1000-LOC cap for newly proposed modules is binding. Do not create multiple competing successors before comparing novelty, accessibility, route/loading behavior, maintainability, and claim-specific performance evidence. A performance claim requires measurements on the exact candidate tree; a maintainability claim requires evidence about responsibility separation, state ownership, dependencies, and tests. Permit at most one initial coherent successor unless independent contributions are demonstrated.
