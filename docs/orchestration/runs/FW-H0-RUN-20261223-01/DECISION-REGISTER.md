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
