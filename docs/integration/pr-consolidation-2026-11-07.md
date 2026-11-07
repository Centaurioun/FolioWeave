# FolioWeave PR consolidation — 2026-11-07

**Status: CLEAN CHECKPOINT, mission partially complete.** Five narrow integration PRs are prepared/published (this report accompanies the policy/inventory PR). PR #49 remains its original focused security PR. PR #41 has internal correctness blockers and is deliberately withheld; its focused remediation is unfinished. No claim that every original PR is merge-ready or that the complete mission has finished.

## Authority and workspace protection

Remote main verified as `ab938f999c0799dce09c4cb075d7f835bc53569e`. Legacy main remained at `1af2d370c1a67e3c92b360988269557c480e2490` with historical tracked/untracked changes preserved. All new work used dedicated isolated topic/verification worktrees. Existing worktrees, Python environments and the already verified private backup were preserved; no duplicate backup or private corpus access/upload occurred. The first local worktree audit covered57 registered entries (including the new coordinator worktree), with6 dirty trees; no historical tree was removed, stashed, cleaned, reset or switched.

Source privacy: no unpublished manuscript, native publication, licensed font or credential was added. One private checkout path in an imported historical report was replaced with a generic description. `/.local/` remains ignored and untracked; staged/full changed-file lists were inspected. Trail generated untracked `graft/` caches in isolated checkouts; these were neither staged nor treated as source changes. The legacy checkout was not synchronized.

## Plan and ownership

The user's detailed mission is the design/scope authority and explicitly authorizes routine analysis, narrow corrections, commits, pushes and PR creation without intermediate approval. Superpowers using-superpowers, brainstorming (existing scope/reconciliation), writing-plans, using-git-worktrees, dispatching-parallel-agents, TDD, systematic-debugging, receiving/requesting-code-review, verification-before-completion and finishing-a-development-branch were applied. New source corrections followed reproduced failing regression → minimal fix → passing focused/full checks. No redesign, feature redevelopment or Package2/3 implementation.

Coordinator exclusively changed all integration branches/contracts and performed Git operations. Four GPT-6 Luna Medium agents performed read-only specialist investigations and were reused for independent final reviews; no agent implemented a patch. The independent planner reviewer additionally ran10 focused tests successfully. Other reviewer verdicts are source inspection, not independent test execution or formal GitHub approval.

- [x] Current main, remotes, all13 original open heads/base/draft/checks and existing worktree status inventoried.
- [x] Root AGENTS/README/DESIGN, canonical native design/plans, merged integration report and Issue46 reviewed.
- [x] Stack ancestry/shared-file/semantic dependencies reconciled before integration.
- [x] QC49 revalidated without recreating its patch; missing operation-scope guard from10 ported narrowly.
- [x] Atomic DOCX39→43→45 prepared in50.
- [x] Offline planning48 reconciled in52;34 replacement migration documented;41 withheld.
- [x] Backup/privacy35 + recoveryUX36 reconciled in53.
- [x] Read-only MCP37 prepared in51; draft33 and historical16 disposition recorded.
- [x] Per-wave full tests/lint/build/E2E, independent review and whitespace checks performed.
- [x] Combined source-result tested separately, without merging main.
- [ ] Complete focused Package5/PR41 corrections and re-review; real-corpus calibration remains separately blocked.
- [ ] Owner-controlled final merges and any native/production acceptance (outside mission authorization).

## All original open PR dispositions

The exact source heads below were re-fetched, not assumed from the mission snapshot. Every original had successful hosted unit/type/build checks and GitGuardian on its original head when inventoried; these statuses are historical branch evidence, not evidence of their combination. All originals remain open and retain their branches.

| PR/title | Exact original head | Classification | Destination | Evidence / reason |
|---|---|---|---|---|
| [#10 — fix(security): bind approvals to confirmed plan Story targets](https://github.com/Centaurioun/FolioWeave/pull/10) | `21c78913cca3f12286acdccbfc1d970a7645b6a6` | NEEDS_FOCUSED_FIX | 54 (partial transplant) | Persisted plan/article/file/Story scope check transplanted. Historical paired-session gate on every structural plan confirmation is incompatible with current Composer and is withheld. Do not merge original wholesale. |
| [#16 — docs(handoff): preserve FolioWeave ChatGPT context at PR #15](https://github.com/Centaurioun/FolioWeave/pull/16) | `9e5b1c2863a2086439ca7be9a882bbe8cb920579` | SUPERSEDED | none | Historical PR15-era ChatGPT handoff; stale current-work instructions superseded by current main specs, merged47 and this report. Retain as history; no automatic closure. |
| [#33 — WIP: Pin full Nutria MCP catalog behind a guarded FolioWeave gateway](https://github.com/Centaurioun/FolioWeave/pull/33) | `3f81de6b02b3385f372b70e9acb8ef9cd46b9360` | BLOCKED_EXTERNAL_DEPENDENCY | none | Still DRAFT. Authenticated upstream transport, exact target grants and actual host acceptance absent. Synthetic CI does not prove the inbound Nutria gateway. |
| [#34 — feat: evidence-backed article classification (Goal E #31)](https://github.com/Centaurioun/FolioWeave/pull/34) | `08c5b9c7c8b8c77d17ab66fcc417834bb1d05d5a` | SUPERSEDED | 52 | Replaced by expanded48 classifier retaining legacy report fields, source fingerprints and image ambiguity/refusal tests; Normal-body certainty intentionally differs. Not ancestry or identical semantics. |
| [#35 — feat: add local workspace backup and restore](https://github.com/Centaurioun/FolioWeave/pull/35) | `e6108c4e7ba8ea77dc9e9927e66c39ebbfb2d361` | READY_FOR_INTEGRATION | 53 | Backup/restore/consent reconciled with current authoritative stores; AI no-match and missing output lineage corrected with red/green tests. |
| [#36 — Goal G: expose job recovery status and cover editorial workflows](https://github.com/Centaurioun/FolioWeave/pull/36) | `316d681c5c7af9c9c91151504ca75426fbaa4c75` | READY_FOR_INTEGRATION | 53 | Project-scoped durable history and read-only recovery UX reconciled with35; no unsupported native retry/cancel. P2 duplicate structural resubmission remains bounded. |
| [#37 — feat: expose read-only FolioWeave services over MCP](https://github.com/Centaurioun/FolioWeave/pull/37) | `42e91a83cd9aa46a4630a55e9c92068d6c4210c5` | READY_FOR_INTEGRATION | 51 | Two bounded read-only STDIO tools, strict schemas/caps; launch env/data-root and identifying metadata disclosure documented. |
| [#39 — Goal D: DOCX and media fidelity preparation](https://github.com/Centaurioun/FolioWeave/pull/39) | `1dfc1c4e5f16df65ddc082d47542ecf56aae3b21` | SUPERSEDED | 50 (constituent history) | Retained as ancestor of complete45; unsafe to integrate alone without43/45 loss-accounting protections. |
| [#41 — feat(design-dna): integrated publication layout feature extraction, archetypes, eras, and retrieval (#15, #16, #17, #22)](https://github.com/Centaurioun/FolioWeave/pull/41) | `6b3d5a0fee3323a2eef61cb0fe9ecc3f8db3670c` | NEEDS_FOCUSED_FIX | none — withheld | Missing geometry becomes A4; empty typography becomes fabricated Minion metrics. Hardcoded relative slots/confidence/support, chronological assumptions, applied-style and page whitespace evidence need focused correction. Real calibration additionally BLOCKED-NOT-TESTED. |
| [#43 — feat(docx): production-oriented DOCX Fidelity Compiler (#23-#26, #28, #30)](https://github.com/Centaurioun/FolioWeave/pull/43) | `1c06f774cc12d0aa917bdafc8517f6d4a4dddf76` | SUPERSEDED | 50 (constituent history) | Retained in linear39→43→45 history; complete45 is atomic integration unit. |
| [#45 — fix(docx): account for omitted placement formatting](https://github.com/Centaurioun/FolioWeave/pull/45) | `5081a84c63649dca64069287fcd9f2086ea6533d` | READY_FOR_INTEGRATION | 50 | Complete stack integrated against current native contracts; Unicode/table refusal guard added. Standalone compiler/preparation only; no successful native formatting round-trip. |
| [#48 — feat(issue-planner): Package 6 Intelligent Issue Planning Engine — Offline Foundation (#31, #32, #33, #34)](https://github.com/Centaurioun/FolioWeave/pull/48) | `f35a2a8e779d45bf175d07cc67bb734f4719fc88` | READY_FOR_INTEGRATION | 52 | Offline foundation isolated from unsafe41; section budgets, locked positions and unverified provenance promotions corrected. |
| [#49 — fix(composition): harden target structure and XML QC validation](https://github.com/Centaurioun/FolioWeave/pull/49) | `40e5a7592f9bc755e3d006986d5f0f5b9e954fe9` | READY_FOR_INTEGRATION | existing49 | Exact head unchanged, existing hosted checks green; reproduced509 full tests,8QC tests,lint/build18E2E. No duplicate patch PR created. |

## Dependency and integration graph

```mermaid
flowchart TD
  M[main ab938f9: native publishing/recovery core] --> Q[49 QC security]
  M --> P[54 operation policy + inventory]
  M --> D[50: full39 →43 →45 DOCX]
  M --> E[52: offline48 planning +34 migration]
  M --> R[53:35 backup/privacy +36 historyUX]
  M --> H[51:37 read-only STDIO MCP]
  F[41 fabricated measurement blockers] -.withheld.-> E
  HOST[Explicit owner + authenticated actual host] --> N[33 inbound Nutria gateway]
  HOST --> I[46 / GoalI59 app-native acceptance: OPEN]
  Q --> V[verification-only combined branch]
  P --> V
  D --> V
  E --> V
  R --> V
  H --> V
```

- #39 is an ancestor of43, and43 of45. Merge base with main is `1ab5b96abd8ce565210e3386410977fe9badfeae`; main's newer native/recovery contracts are retained.
- #34 is not an ancestor of48.48 reworks classification with retained legacy projections and deliberate migration changes; it is not safe to merge both copies independently.
- #41/#48 overlap contracts.48's provider is optional/duck-typed and has no Package5 dependency; that evidence justifies separating the safe offline foundation from false source measurement. The coordinator alone owns contracts.
- #35/#36 overlap server.ts, App.tsx and api.ts. They were reconciled together, preserving the single authoritative job/approval stores.
- #37 is an outbound read-only STDIO facade;33 is a separate inbound upstream/native gateway. Their trust boundaries must not be conflated.

## New integration candidates

All bases are `main@ab938f999c0799dce09c4cb075d7f835bc53569e`. No main merge or original PR closure was performed.

| Candidate | Exact source head | Changed files | Local full tests | Browser | Lint/build | Review |
|---|---|---:|---:|---:|---|---|
| [50 DOCX](https://github.com/Centaurioun/FolioWeave/pull/50) | `1ba867e4baa60be487397c1f0be11338caf09cd1` |21|544 pass/0 fail/0 skip|18 pass|PASS|No P0/P1; refusal guard, not native execution |
| [51 MCP](https://github.com/Centaurioun/FolioWeave/pull/51) | `881e53a5c85b2bbbeb38b62c2238d3f918d295e0` |7|510 pass/0 fail/0 skip|18 pass|PASS|No P0/P1; explicit launcher env/metadata boundary |
| [52 planning](https://github.com/Centaurioun/FolioWeave/pull/52) | `17eb120471c292eabb7ae0b795e53c132bf49491` |16|561 pass/0 fail/0 skip|18 pass|PASS|No P0/P1 after fixes; independent10/10 focused tests |
| [53 reliability](https://github.com/Centaurioun/FolioWeave/pull/53) | `0ef4574b2ec8953903801c8d28fc08030c41f83f` |28|527 pass/0 fail/0 skip|22 pass|PASS|No P0/P1 after AI no-match and dangling output fixes |
| Policy/inventory (this PR) | code commit `3d7ac0c42d170c68a11ba9081cac9e0fd0c7a5e5`; final PR head authoritative | final diff list authoritative |505 pass/0 fail/0 skip|18 pass|PASS|No finding; partial10 transplant only |

Hosted CI/GitGuardian results must be read on each exact current PR head after publication. This checkpoint deliberately does not label pending checks as PASS; final live status is in the PR and mission completion report. Per-wave six-cycle detail: [DOCX](docx-fidelity-2026-11-07.md), [planning](issue-planning-2026-11-07.md), [reliability](reliability-ux-2026-11-07.md), [MCP](readonly-mcp-2026-11-07.md).

## Policy/QC six-cycle record

1. Requirements/main:49 unchanged at `40e5a7592f9bc755e3d006986d5f0f5b9e954fe9`; its merge base equals current main.10's historical check was absent from the current shared approval scope.
2. Architecture: shared buildApprovalScope covers approval creation and validation; resolve persisted article/file/Story at expectedVersion rather than trusting caller bindingState. Current Composer validates its own persisted structural bindings.
3. Security: paired identity, expiry/revocation/single-use operation scope and nativeMutationEnabled=false remain intact. No native executor path introduced.
4. Negative tests: inferred/unassigned/wrong Story/wrong file for both Story-changing operations against both approval endpoints. Current durable plan version increments respected. Missing guard reproduced as201 instead of422, then corrected;5 focused final tests passed.
5. Integrated verification: policy505 tests,lint/build18E2E; QC49 independently509 tests,8 focusedQC tests,lint/build18E2E. Earlier policy experiment gating every structural plan confirmation caused2 browser failures (Composer plus cascading state/a11y); that broader gate was removed, and final18 passed. This is explicitly a partial transplant, not all of historical10.
6. Independent review: nonimplementing Luna reviewer confirmed shared-scope binding checks and no new native write bypass; no issues found by source review. Existing49 hosted checks and GitGuardian remain green on unchanged head.

## Combined-result evidence

Verification-only branch `codex/verify-consolidation-20261107` combines49 + policy code commit3d7ac0c +50 +52 +53 +51 on the pinned main. No merge conflicts or manual conflict resolutions occurred.

- Combined commit: `019a76e4ac1141059e604aed68f499d56c300552`.
- Combined tree: `4ce212ba621add1a6b941f5331e7d7a58d26f14b`.
- Bun1.4.0 `install --frozen-lockfile --ignore-scripts`; Node22.23.3.
- Full unit/security/contract tests: **636 pass /0 fail /0 skip**.
- Typecheck and production build: **PASS**.
- Browser: **22 Chromium E2E pass**.
- Changed-file whitespace: **PASS** across full cumulative diff.
- Independent Luna static review of this exact combined commit found no new P0/P1 across approval/planner, DOCX ledger, backup/history or MCP boundaries; reviewer did not execute tests.
- Hosted combined branch verification was triggered separately; do not substitute local result for pending hosted status.
- Native host, real publication corpus, typography round-trip, native page fitting and designer time-savings: **BLOCKED-NOT-TESTED**.

The final policy PR's later report/roadmap changes are documentation only and do not alter this tested source result. This verification branch is not a giant integration PR and must not be merged as a shortcut around review boundaries.

## Roadmap A–J and package impact

The [2026-11-07 assessment](../roadmap/FolioWeave_Roadmap_2026-11-07.json) is the current evidence-based consolidation assessment. The imported October roadmap in53 is explicitly historical; unmerged candidates are not main functionality.

| Group | State | Actual outcome / remaining gate |
|---|---|---|
| A native / Package1 |PARTIAL|Core publishing/recovery already merged in47. App lifecycle integration and authorized real-host publishing remain blocked. |
| B geometry |PARTIAL|Existing math/structural work retained; no new real native goldens. |
| C DesignDNA / Package5 |NEEDS_FOCUSED_FIX|41 withheld for internal P1 measurement/evidence defects; actual calibration additionally blocked without approved corpus. |
| D DOCX / Package7 |PARTIAL|Complete fidelity stack candidate50 analysis/preparation tested; native style/table/note/media round-trip and production wiring remain unverified. |
| E planning / Package6 |PARTIAL|Offline deterministic planning candidate52 tested; actual native page fit remains unmeasured. |
| F preflight/proof |PARTIAL|Contracts remain; no native verified proof created. |
| G UX |PARTIAL|Recovery/history candidate53 plus22E2E; real native lifecycle not accepted. |
| H AI/MCP |PARTIAL|Read-only51 and explicit minimized consent53; authenticated inbound33 blocked. |
| I reliability / Package4 |PARTIAL|Core recovery already done; backup/restore53 tested synthetically. GoalI59 application/native acceptance stays OPEN/BLOCKED under46. |
| J measurement |BLOCKED-NOT-TESTED|No real designer correction-time or productivity evidence. |

Package2 StoryFlow and Package3 NativeMCP/Backend retain their existing foundations; no implementation began in this mission. Remaining app/native adapter must map to authoritative stores rather than redeveloping completed core recovery.

## Remaining major work, in priority order

1. **Owner review and controlled merges of safe candidates**, with exact-head CI/GitGuardian and cumulative checks after base advances. This unlocks already-developed functionality; it is not new development.
2. **Package5 focused correction**: represent unknown geometry/type metrics/confidence explicitly; source-coordinate slot extraction; evidence support counts; active applied styles; page-side/page-clipped occupancy and whitespace; chronological era ordering. Reproduce each issue before patching. Retain strict no-match. Current41 cannot be promoted merely by adding labels. Then obtain an authorized real corpus for calibration; never invent goldens.
3. **Issue46 / GoalI59 app/native acceptance**, dependent on an authorized actual host and a bounded adapter into existing stores: authenticated persistent approvals, exact identity, machine-wide reservation, restart idempotency/no replay, UI state and controlled derivative-only host exercise. No production writes without separate owner approval.
4. **Remaining Package2 StoryFlow and Package3 authenticated inbound gateway** as separately scoped work.33 needs actual trust-boundary/transport/host proof; do not enable197 tools or upstream scripts to fill an evidence gap.
5. **Package7 runtime integration and native fidelity acceptance**, consuming compiler eligibility without losing unsupported structures. Compiler analysis and native refusal are already implemented; do not rebuild them.
6. **Actual native-fit/designer benefit calibration** for Packages5/6/J after source/host prerequisites.

Bounded P2 backlog: structural request intent keys after ambiguous response; refresh history on failure; duplicate planner constraint records; explicit user-facing AI no-match messaging and revocation UX; MCP launcher config is documented, not auto-loaded. No P2 is recast as native acceptance.

## Safe final merge plan — owner action only

1. Reconfirm remote main and all exact heads. Review49's existing focused QC PR and this policy/inventory PR first; both are independent on the pinned base. Owner approves each merge.
2. Review/merge50 atomically, then52 (offline only), then53 (backup/privacy+recoveryUX), then51 (read-only STDIO). Owner may reorder independent50/51 if fresh combined evidence remains equivalent.
3. After each base movement, verify the actual merge result and rerun relevant/full required CI; a green old head is not proof on the new base. Preserve the recorded636/22 combined result as local evidence only for its exact tree.
4. Keep41,33 and historical10/16/34/39/43 open. Closing/rebasing original branches is not authorized; owner chooses disposition separately. Do not merge the duplicate/superseded originals after their atomic replacements.
5. Keep Issue46 OPEN. Any real-host action, enabling native write, running native:publish, private-corpus upload, or production acceptance requires a separately reviewed concrete owner authorization packet. None is authorized by these merges.

## Exact resume checkpoint

Five candidate PRs plus original49 have separate source heads above; no main merge was done. The unfinished internal wave is41. Start the next continuation from its current remote head and this reproduced failure evidence, in a new isolated worktree; do not redo the verified stacks or modify legacy work. Recheck whether owners have merged the safe candidates before choosing the new base. Essential external gates remain actual host/auth transport, approved corpus and human release acceptance.
