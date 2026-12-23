# Decision Register

Run: `FW-H0-RUN-20261223-01`

## Co-Owner rulings

- **RUL-001:** H0 appointment active.
- **RUL-002:** Preserve the canonical checkout and all unpublished work.
- **RUL-003:** Native thread qualification authorized.
- **RUL-004:** Mode B is acceptable; Mode A is not a prerequisite.
- **RUL-005:** Independent qualification activities may proceed concurrently.
- **RUL-006:** Intermediate qualification milestones do not require routine reapproval.
- **RUL-007:** Product implementation, InDesign operation, and changes to `main` are prohibited in this run.

## H0 decisions

- **D-001 — Source baseline:** use remote main `843dcdb4798126bd9f04c006ac994943386138be` (tree `7ed4b1e2d476e771062e96b17f4266901d6f7252`) separately from proposal pin `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f` (tree `e4646b76735e373e04616b8d93b577a0cd86c105`).
- **D-002 — Isolation:** create a separate clone and linked worktrees for both Builders, verifier, nested child candidate, and ledger. Do not write to the canonical checkout.
- **D-003 — Initial cwd failure:** two projectless threads started in generated output folders. Both stopped without writes; H0 sent direct recovery messages. Each subsequent turn explicitly entered its assigned worktree and verified identity before work.
- **D-004 — First canary intervals:** Builder B ran 11:40:02.570–11:40:14.575 UTC; Builder A ran 11:40:23.108–11:40:35.114 UTC. These did not overlap and were not counted toward Q05.
- **D-005 — Concurrency evidence:** dispatch a synchronized second bounded interval; receipt timestamps show 29.241 seconds of overlap. Do not infer overlap from thread existence.
- **D-006 — Interruption recovery:** no native stop/cancel-thread method was present in the discovered app tool inventory. Do not simulate cancellation using unrelated thread handoff. Mark Q09 unqualified unless a supported safe mechanism is independently discovered.
- **D-007 — Quality review:** use proportionate independent review for this bounded synthetic qualification; six-cycle refinement is not required absent a material architectural defect.
- **D-008 — Publication:** publish sanitized ledger documents only on the authorized ledger branch and create one Draft PR after the final independent disposition. No auto-merge.

## Pending

- **D-009 — Nested delegation:** Builder A created one genuine native child using `codex_app.create_thread` with Luna Medium; child ID `01a2a2b6-aaec-7811-a338-83864cd56045`. Builder A retrieved its result using `wait_threads` and `read_thread`; child receipt and parent association verified. Mode A qualified for this narrow local canary.
- **D-010 — Independent disposition:** the verifier completed an exact evidence review with overall PARTIAL; Q01–Q07, Q10, Q11 passed, Q08 partial, Q09 unqualified, and Q12 was not qualified at that review time. It corrected its own initial Q05 arithmetic to 29.241533 seconds.
- **D-011 — Remote branch:** GitHub branch `fw/v2/orchestration-ledger/FW-H0-RUN-20261223-01` now resolves to candidate `a67541d4d5188b8de8c7c866210f7adc816cbea4`, tree `e8d8a2703c75d8cff8e7d1fc3d1d4add14c9fc80`, parent `843dcdb4798126bd9f04c006994943386138be`. Q12 remains partial pending Draft PR verification.
- **D-012 — Draft PR verification:** PR #74 is open and draft, unmerged, based on the pinned `main`, head `69dc2762bebc2ade9f81e2045e4d86519f092d0b`, auto-merge unset; the verifier independently confirmed the branch/head/tree/parent and exact 12-file scope. Q12 passes.
- **D-013 — Qualification disposition:** publish the qualification as PARTIAL overall. Q01–Q07 and Q10–Q12 pass; Q08 remains partial while H0 is active; Q09 is not qualified. The Co-Owner directs the next bounded package.

## Subsequent Co-Owner rulings (EXCHANGE-0004)

- **RUL-008:** PR #74 publication at exact head `4d4ac9a0aa2eda1f1e3d8f3fbc700f2ce6814fdb` accepted.
- **RUL-009:** Mode A accepted within the demonstrated synthetic scope.
- **RUL-010:** Mode B remains authorized fallback.
- **RUL-011:** Preserve historical Q08 PARTIAL and decompose subsequent lifecycle evidence as Q08-A worker completion/quiescence, Q08-B safe release, Q08-C cooperative stopping/dispatch suspension, and Q08-D controller shutdown/succession. H0 remaining active is not by itself a development-admission defect.
- **RUL-012:** Do not simulate or fabricate unsupported forced cancellation; document limitation and compensating controls.
- **RUL-013:** Lifecycle follow-up and read-only baseline/task adjudication may advance concurrently.
- **RUL-014:** Initial capacity is two lightweight Builders plus one independent verifier.
- **RUL-015:** Reassess disk availability before each expensive operation; no destructive cache/worktree cleanup.
- **RUL-016:** PR #73's exact pinned proposal is provisional operational governance reference, subject to evidence-based amendment; it is not implementation authorization.
- **RUL-017:** Product implementation and native InDesign remain unreleased.

## H0 decisions after EXCHANGE-0004

- **D-014 — Active frontier:** run `FW-0.5.3`, `FW-BASELINE-QUAL-01`, and `FW-TASK-ADJUDICATION-01` as independently progressing lanes; do not impose a three-lane completion barrier.
- **D-015 — Test discovery:** record the root-only glob exclusion as statically reproduced; no source fix or dependency installation in this phase.
- **D-016 — Resource admission:** do not install dependencies or run resource-heavy baseline commands until an operation-specific footprint and current disk headroom are established.
- **D-017 — Lab root discrepancy:** preserve the shared clone root's observed staged deletions and investigate provenance without reset, restore, or cleanup. Task-specific worktree state remains independently checked.
- **D-018 — H3 classification:** no individual H3 is accepted until the exact proposal catalog/traceability pin and source evidence are reconciled; prior Swarm dispositions remain recommendations.

## Co-Owner rulings and H0 decisions after EXCHANGE-0006

- **RUL-018:** Checkpoint at `b515719023d73cf1141c9555c5b41dad6b0f9da5` accepted; preserve it in branch history.
- **RUL-019:** FW-0.5.3 closes as a bounded capability investigation with its limitations.
- **RUL-020:** Forced cancellation remains unqualified; retain cooperative lifecycle compensating controls.
- **RUL-021:** Investigate and contain the shared lab-root staged deletions without destructive recovery or causal assumptions.
- **RUL-022:** Establish operation-specific resource bounds; keep the provisional 20 GiB post-peak free-space reserve for this qualification.
- **RUL-023:** FW-0.3.2 has conditional narrow implementation authorization, gated on its pinned prerequisites and task leases.
- **RUL-024:** Continue remaining H3 adjudication concurrently.
- **RUL-025:** No general product implementation release or merge authority.
- **RUL-026:** Reuse existing technical adjudication where provenance is established; do not start a new broad research campaign.
- **D-019 — H1.0 naming:** classify the 13 previously mapped items as H1.0 Reliable Foundation; H0 remains the controller role.
- **D-020 — FW-0.3.2 gate:** independent Critic found hard/acceptance prerequisites unmet and lineage unresolved. Keep product implementation plan-only; do not dispatch a Builder until the predicates and path/resource leases are satisfied and independently reviewed.
- **D-021 — Workspace containment:** quarantine the shared clone root from writes and Git ref/worktree administration while its 385 physically absent staged-deletion paths remain unexplained. Do not reset, restore, clean, checkout, commit or remove registration.
- **D-022 — Resource admission:** aggregate Bun cache is not an install peak estimate; do not invoke install/dry-run or product tests until operation footprint is conservatively bounded against the 20 GiB reserve.
- **D-023 — H3 continuation:** dispatch the two disjoint H1.1–H1.3 and H1.4–H1.7 read-only adjudication lanes; each must return implementation and acceptance recommendations separately.

## Co-Owner rulings and H0 decisions after EXCHANGE-0008

- **RUL-027:** FW-0.3.2 remains plan-only until its mandatory predecessor receipts are accepted.
- **RUL-028:** distinguish bounded operational write admission from full lifecycle qualification. A bounded FW-0.5.2 recommendation is a separate dimension and requires Co-Owner acceptance.
- **RUL-029:** examples in the architecture do not automatically create additional hard dependency edges.
- **RUL-030:** FW-0.6.1 requires targeted lineage clearance for the test-discovery change, not exhaustive PR reconciliation.
- **RUL-031:** quarantine the shared affected repository from writes and Git administration; record root cause unknown and recovery deferred.
- **RUL-032:** a separate clean execution repository is authorized after verifying independent Git common dir/index, exact baseline/tree, clean state, origin, and explicit branch/worktree ownership. Shallow clone is acceptable; no cleanup for disk space.
- **RUL-033:** a conservative resource envelope is acceptable; exact footprint prediction is unnecessary if the bound preserves the reserve.
- **RUL-034:** H3 adjudication continues independently of foundation remediation.
- **RUL-035:** no general product implementation or merge authority is granted.
- **D-024 — Clean execution repo:** use the separately rooted clean clone and dedicated branch for admitted tests and the bounded canary. Keep it separate from the quarantined shared clone root.
- **D-025 — Resource envelope:** authorize frozen install with scripts disabled and the two bounded test commands under a conservative 4 GiB install envelope, 1 GiB test scratch, and 20 GiB free-space reserve. The observed installed tree was 274,496 KiB; post-test free space remained about 39.2 GiB. Do not generalize this to browser/E2E or builds.
- **D-026 — Operational canary:** recommend `ACCEPTED_FOR_BOUNDED_LOCAL_PRODUCT_WRITES` for the exact synthetic canary only; worker's outstanding external process status is unknown, so preserve quarantine and do not claim safe release.
- **D-027 — H3 scope:** D1 returned 26 and D2 returned 28 proposed H3 recommendations; no H3 is accepted. D2's initial 27 count was corrected to 28 and its table contains all IDs.
- **D-028 — FW-0.6.1 scope:** target only relevant test-discovery lineage; unrelated search hits do not block this bounded change.
- **D-029 — FW-0.3.2:** despite assembled prerequisite evidence, no Builder dispatch occurs until independent Critic and Co-Owner dispositions plus task-specific writer/resource leases.

## Co-Owner rulings and H0 decisions after EXCHANGE-0018

- **RUL-089:** Integration candidate ec5c6adcbfc6d9bd2f024c503c303807fa0892a4 receives conditional integration acceptance.
- **RUL-090:** Integration-specific hosted workflow run 51363246313 is independently recognized as SUCCESS.
- **RUL-091:** Conditional main-release authorization is granted exclusively for PR #77, subject to MR01–MR10; no extra routine authorization exchange is required if every gate passes.
- **RUL-092:** Preserve the accepted product history and exact candidate tree through a standard merge commit; do not squash, rebase, force-push or bypass protection.
- **RUL-093:** The corrected ledger delta may be published after verifying exact reviewed content matches the proposed commit.
- **RUL-094:** Prioritize the exact FW-0.4.1 prerequisite-closure receipt and independent review.
- **RUL-095:** Prioritize bounded FW-5.1.1 QC taxonomy and severity-policy qualification.
- **RUL-096:** Prioritize FW-0.4.2 contract groups consumed by FW-5.3.1 and FW-1.1.2; maintain contract definition and implementation evidence separately.
- **RUL-097:** Advance FW-5.3.1 artifact audit correction to an implementation-ready proposal; product implementation remains gated by accepted dependencies.
- **RUL-098:** Continue FW-1.1.1 preflight and FW-1.1.2 identity/approval/job/target threat design in existing scopes.
- **RUL-099:** After main advances, reconcile historical evidence baseline and current product baseline explicitly; do not automatically rebase active branches.
- **RUL-100:** No other main merge, unrestricted product implementation, native mutation or destructive cleanup is authorized.
- **D-030 — Conditional release:** execute MR01–MR10 immediately before standard merge of PR #77; stop on any failed or unverified gate. Verify resulting commit/tree/parents, PR statuses and hosted checks afterward.
- **D-031 — Rolling frontier:** prioritize closure receipts for FW-0.4.1 and FW-5.1.1, then consumer-driven contract evidence; continue FW-5.3.1 proposal and FW-1.1.1/.2 independently.

## H0 disposition after FW-MAIN-RELEASE-01

- **D-032 — Release executed:** MR01–MR10 were rechecked immediately before the GitHub merge operation; all passed. PR #77 was merged with the standard merge-commit method under RUL-091. No protection bypass was used.
- **D-033 — Baseline advancement:** the historical evidence baseline remains 843dcdb4798126bd9f04c006ac994943386138be. The current product baseline is now ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f, whose tree exactly equals the authorized tree 22e5184b7b4050c44fa3399fd584ad46e877cb4e. Its ordered parents are the previous baseline and integration commit ec5c6adcbfc6d9bd2f024c503c303807fa0892a4.
- **D-034 — PR #75 status:** GitHub automatically marked PR #75 merged because accepted candidate d21c5f9cd6a036a6f048659b80e2a928dd6b98ac became reachable from main through PR #77. No separate merge operation was performed on PR #75.
- **D-035 — Post-merge workflow:** the first post-merge retrieval observed main workflow run 51366728977 in progress. Later verification recorded the run and job 158700742879 completed successfully; D-036 carries the terminal disposition.
- **D-036 — Hosted release verification:** main workflow run 51366728977 / job 158700742879 completed successfully after the merge; all listed typecheck, test, build and editorial browser regression steps concluded success.
- **D-037 — Publication reconciliation:** after post-merge review, PR #75 and PR #77 bodies were corrected to match their merged statuses and the verified release; PR #74 body will be updated after the next independently reviewed ledger commit is published.

## Co-Owner rulings and H0 decisions after EXCHANGE-0022

- **RUL-101:** FW-0.3.2 is accepted, integrated and released.
- **RUL-102:** New product baseline is `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f`, tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`.
- **RUL-103:** FW-0.4.1 read-only preflight accepted at `36c3e2b04d9f65f6da5f1dc6a9cc1fdc5cb158bf`; its HARD predecessor for FW-0.4.2 is discharged. PR #79 is not to be merged.
- **RUL-104:** FW-5.1.1 static taxonomy/severity design deliverable accepted at original candidate `06828f3cdbef32b210d4a8a8e83569f624640b3a`.
- **RUL-105:** Full dependency-qualified FW-5.1.1 H3 acceptance remains pending FW-0.4.2 and FW-4.1.2 consumed-contract reconciliation. No broad taxonomy redo.
- **RUL-106–108:** Prioritize FW-0.4.2 as consumed by FW-5.3.1; assess FW-4.1.2 consumed contract read-only; prepare an implementation-ready FW-5.3.1 proposal with source/test scope and negative criteria. No product writes until dependency receipts and Critic PASS.
- **RUL-109–110:** Prioritize FW-1.1.1 preflight and continue FW-1.1.2 authority design/threat-negative fixture work separately; no product implementation or native dispatch.
- **RUL-111:** Maintain a rolling dependency-qualified frontier; do not waive unresolved dependencies.
- **RUL-112:** Reconcile PR publication metadata through description updates or successor commits; do not amend/force-push reviewed commits.
- **RUL-113:** No extra main merge, unrestricted product implementation, native InDesign, deletion, or Antigravity access.
- **D-038 — Receipt disposition:** FW-0.4.2 and FW-1.1.1 receipts are accepted for evidence sufficiency as read-only preflight artifacts after independent Critic PASS; this does not accept their H3 exits. FW-4.1.2 is accepted as a bounded read-only assessment only. Both relevant CONTRACT gates remain open until exact paired receipts/fingerprints or Co-Owner catalog ruling.
- **D-039 — FW-5.3.1:** Corrected proposal received independent Critic PASS; that review predicate is satisfied. Product implementation remains blocked on exact FW-0.4.2 and FW-5.1.1 contract fingerprints, paired consumer receipts, and an implementation-specific bounded authorization.


## Co-Owner rulings and H0 decisions after EXCHANGE-0024

- **RUL-114:** FW-0.4.2 preliminary artifact contract evidence is recognized; its edge remains open.
- **RUL-115:** Individual contract-edge qualification is permitted under the pinned architecture.
- **RUL-116:** Executable FW-0.4.2 artifact contract qualification receives immediate priority.
- **RUL-117:** FW-4.1.2 → FW-5.1.1 remains open for complete FW-5.1.1 acceptance.
- **RUL-118:** A narrow FW-5.1.1 dependency refinement proposal is authorized for offline artifact integrity.
- **RUL-119:** FW-5.3.1 proposal is preliminary design evidence; implementation remains unreleased.
- **RUL-120:** FW-1.1.1 exact preflight receipt is released for publication and direct Co-Owner review.
- **RUL-121:** An isolated FW-1.1.2 authority design and executable threat-negative fixture package is authorized.
- **RUL-122:** Fixture success must not be represented as production enforcement.
- **RUL-123:** Durable publication of independently reviewed evidence is authorized.
- **RUL-124:** Prioritize closure-producing work over repeated static assessment.
- **RUL-125:** No additional main merge, native dispatch, unrestricted product implementation or destructive cleanup is authorized.
- **D-040 — Artifact edge:** Execute one acceptance-ready FW-0.4.2→FW-5.3.1 contract edge package with exact immutable version/digest, paired consumer receipt, named executable compatibility cases and independent executable Critic. Do not restart source inventory or alter product code to make fixtures pass.
- **D-041 — Dependency refinement:** Prepare a separate three-alternative proposal for FW-4.1.2→FW-5.1.1 (A qualify current layout contract subset; B qualify a narrower artifact-integrity policy interface; C revise graph). Assess actual source imports/semantic use, effects and graph implications. Preferred starting point B; no catalog edit or edge removal authorized.
- **D-042 — FW-5.3.1:** Keep narrow remediation distinct from full H3 acceptance. Report-object coverage can be implemented independently only after applicable predicates and its exact package are accepted; full H3 still requires hash/provenance/reviewer records and tamper-negative tests.
- **D-043 — FW-1.1.2:** Produce lifecycle design plus TN01–TN12 and positive controls, identifying production-component, proposed-design, integration and missing-enforcement classes. Isolated docs/fixtures only; no production approval/API/native writes or InDesign.
- **D-044 — Publication:** Publish exact Critic-reviewed FW-0.4.2, FW-4.1.2, FW-5.3.1 and FW-1.1.1 evidence via dedicated branches/Draft PRs or an appropriate existing branch after exact identity verification; publication is not acceptance.

## H0 execution dispositions after EXCHANGE-0024

- **D-045 — FW-0.4.2 edge:** R1 was independently reviewed PASS as bounded executable qualification and published at PR #83, but `C:FW-0.4.2>FW-5.3.1` is `BLOCKED_WITH_EXACT_FAILED_PREDICATE`, not released. The exact unresolved predicate is unreferenced report object omission from `audit().orphanFileIds`; full restore consumer behavior also remains unexecuted. Ask the Co-Owner to decide report audit ownership before any product write.
- **D-046 — FW-1.1.2:** design/fixture package PASS at PR #81; executable test attempt failed before test cases due missing `zod`/`node_modules`. Record as zero executed tests; do not treat as production enforcement.
- **D-047 — Publication:** FW-1.1.1, FW-1.1.2, FW-0.4.2 R1, FW-4.1.2 assessment, QC dependency proposal and FW-5.3.1 proposal are published as Draft PRs #80–85 respectively; each remains open/unmerged. This preserves reviewability without implying task acceptance.

- **D-048 — RUL-127–130 artifact scope and implementation:** Managed reports in the artifact store ownership/filename boundary are in orphan enumeration. The report-orphan correction is conditionally authorized against successor contract draft.2 after BA01–BA06; draft.1 remains historical preliminary evidence.
- **D-049 — RUL-131 restore gate:** Execute the actual restore path with isolated synthetic payloads. Restore compatibility is required before integration acceptance, not before bounded implementation. Rejected restores must preserve destination state.
- **D-050 — RUL-132–133 QC dependency:** Select Alternative B and freeze an artifact-integrity policy subset; retain the full FW-4.1.2 → FW-5.1.1 edge for complete taxonomy. No catalog edit or edge waiver.
- **D-051 — RUL-134–136 native authority:** Accept FW-1.1.1 read-only preflight. FW-1.1.2 task-local dependency installation and isolated threat fixture execution are authorized under stated resource/security admission conditions; independent executable review and acceptance-case reconciliation are required.
- **D-052 — RUL-137 publication hygiene:** Correct future artifacts to use portable repo-relative paths; assess existing published path disclosures for credentials/secrets or more sensitive data. Do not rewrite history or infer a sensitive incident without evidence.
- **D-053 — RUL-138–139 scope:** Narrow FW-5.3.1 correction remains separate from complete H3 acceptance. No further main merge, native dispatch, or destructive artifact cleanup.
- **D-054 — RUL-126 publication recognition:** PRs #80–85 are recognized at exact verified heads as published open Draft evidence; publication recognition does not imply merge, acceptance, or release.

- **D-055 — FW-ARTIFACT-AUDIT-REMEDIATION-01 admission:** H0 verified BA01–BA06 for the exact product baseline, reviewed proposal, frozen R2 contract, Alternative B policy, three-path write set, and exclusive writer/resource lease. The narrow product correction is released in its fresh isolated task worktree. Restore tests and independent Critic remain required before integration acceptance; no merge/native/cleanup authority is granted.

- **RUL-140–152 / EXCHANGE-0028:** PR #86 one-line source correction receives functional source approval; narrow acceptance awaits RC01–RC08. Test-only amendments allowed in the two existing test paths; preserve original commit, no amend/rebase/force. Keep restore no-overwrite semantics. Independent Critic must execute material tests; reconcile exact contract/policy receipts and required existing cases; verify terminal hosted CI. Conditional FW-INTEGRATION-02 is authorized once IG01–IG08 pass, with no PR #86/main merge. FW-1.1.2 corrected receipt requires independent review/publication. Read-only native successor preflight authorized.


## H0 execution dispositions after EXCHANGE-0028

- **D-056 — FW-5.3.1 acceptance closure:** RC01–RC08 evidence is recorded in checkpoint 0014; the exact f495 tree has independent focused 26/26, Builder default 736/736, typecheck PASS, and hosted run 51388773702 success. Contract/policy mappings and paired receipts received independent ledger review PASS. Full H3 and full FW-0.4.2 edge acceptance remain open pending Co-Owner disposition.
- **D-057 — FW-INTEGRATION-02:** all recorded integration gates were satisfied for isolated preparation. Commit `7fed8f013b3b92f4c73f01f2086d3766405e09be` has ordered parents baseline `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f` then candidate `f495bfd9ac6d094f809021c4bc9d45c622361422`, and exact tree `0f3e3c01ca41a998467c8d9aba058f918b30ad0d`. Independent Critic PASS; PR #87 open Draft/unmerged; hosted run 51391129957/job 158785748767 success. No main merge.
- **D-058 — FW-1.1.2 execution:** TN01–TN12 plus three positive controls executed on exact test source commit `432162e5fd2639f21122febffe150b6e53199fcf` / tree `9c57178655687a20a209c16c8466b349eb2fd18a`: Builder and independent Critic each 15/15. Execution receipt published at PR #81 head `702f9b308bd204abca9dbfb36cab8c0c4df5434d`; publication is not acceptance. TN01 title says invalid-length secret while its assertion covers undefined secret; request Co-Owner disposition before claiming FW-1.1.2 acceptance. Tests exercise production components with synthetic isolated state, not an integrated authenticated native-host flow.
- **RUL-153–166 / D-059 — EXCHANGE-0030:** PR #86 narrow artifact implementation and PR #87 integration evidence are accepted within the Co-Owner's scoped rulings after RR01–RR09 passed independent review. RR10 is partial because the branch-protection endpoint returned 403 to the Critic; repository rulesets query was empty and branch-protection state remains unverified. Product and integration PRs remain Draft/unmerged; main-release readiness is pending. Full FW-5.3.1 H3, full FW-0.4.2 edge, complete FW-5.1.1 taxonomy and native dispatch remain outside acceptance.
- **D-060 — FW-1.1.2 R3:** Preserve predecessor 15/15 evidence unchanged. Successor test source `b4f26ee3ce30c9686fdd0f29db0fb3ed9cbdf525` is independently reviewed PASS with 16/16 production-component and 6/6 synthetic design-model results. TN01 and TN02 remain separately mapped; configured invalid-length coverage is supplemental. Receipt v2 is independently reviewed PASS and published at PR #81 head `b460a89d030603cd4be4d4ee1ec6c9439912e229`. Full FW-1.1.2 acceptance and the `C:FW-0.4.2>FW-1.1.2` edge remain open; no production native guarantee is claimed.
- **D-061 — FW-1.3.1:** Co-Owner authorizes read-only speculative `FW-APPROVAL-CONSUMPTION-PREFLIGHT-01`; no product implementation or native operation is authorized.
- **D-062 — FW-1.3.1 preflight:** Pinned static source evidence and exact missing-edge disposition are recorded in `FW-1.3.1-APPROVAL-CONSUMPTION-PREFLIGHT-01.md`. The `C:FW-0.4.2>FW-1.3.1` stable schema fingerprint and per-instance binding digest remain undefined; the preflight proposes paths and negative cases but does not freeze a contract or authorize FW-1.3.2 implementation.

## Owner handoff dispositions

- **D-063 — FW-HANDOFF-ANTIGRAVITY-01:** Owner directed temporary execution transfer to Antigravity `/teamwork`, with bounded administrative closure only. Product work and the prior Codex execution loop are paused for transfer. No main merge or additional development is authorized by this directive.
- **D-064 — RR10 handoff snapshot:** current main, PR #87, branch flag, effective rules/rulesets, merge methods, CI rollup, review metadata, and the protection-detail endpoint 403 are recorded in `CHECKPOINT-0018.md`. Second release remains awaiting explicit Owner/Co-Owner release authorization.
- **D-065 — H3/Swarm transfer snapshot:** new handoff JSON preserves 67 pinned H3 IDs and typed edges plus 52 Swarm finding IDs and the existing recommendations. Conservative uncertainty labels are used; no incomplete work is marked accepted.
- **D-066 — workspace preservation:** dirty/staged worktree contents listed in `CHECKPOINT-0018.md` were left untouched. No worker was terminated and no uncertain lease was released.
