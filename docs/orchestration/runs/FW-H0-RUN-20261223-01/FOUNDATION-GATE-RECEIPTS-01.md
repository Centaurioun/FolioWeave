# Foundation Gate Receipts — FW-FOUNDATION-GATE-CLOSURE-01

Run: `FW-H0-RUN-20261223-01`
Co-Owner authority: `EXCHANGE-0008`, rulings RUL-027–RUL-035
Governance reference: proposal commit `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f`, tree `e4646b76735e373e04616b8d93b577a0cd86c105`
Product source baseline: `843dcdb4798126bd9f04c006ac994943386138be`, tree `7ed4b1e2d476e771062e96b17f4266901d6f7252`

This document records evidence and recommendations only. It does not release the proposed catalog, accept product tasks, or grant implementation authority.

## FW-0.1.2 — Preservation inventory and reproducible test discovery

**Evidence.** The canonical checkout was preserved at its previously recorded commit/tree with the recorded dirty inventory. The separate clean execution clone was verified to have an independent Git common directory, `origin` set to the FolioWeave repository, exact product baseline/tree, and a clean tracked/source state before admission. No manifest or lockfile changed during install.

The pinned root command `bun run test` ran on 2026-12-23 and returned exit 0: **704 passed, 0 failed, 0 cancelled, 0 skipped**. Because the root script is `tsx --test tests/*.test.ts`, this invocation covers 99 root test files. A separate command, `./node_modules/.bin/tsx --test packages/design-dna/src/correctness-regression.test.ts`, returned exit 0: **15 passed, 0 failed, 0 cancelled, 0 skipped**. This package test is outside the root glob. Four Playwright E2E specs were inventoried and not run. Six additional matching paths were support or fixture files, not test cases.

**Acceptance recommendation: READY FOR INDEPENDENT REVIEW.** The baseline and test-discovery evidence is reproducible for the two recorded commands. The E2E suite remains a separate unqualified scope; no claim is made for it.

## FW-0.3.1 — Pinned baseline preflight

**Evidence.** The preflight source pin, repository identity, test command, excluded nested package test, test inventory, actual root and package test results, and local preservation boundaries are linked in this run’s `TASK-ADJUDICATION-H0.md`. Static source ownership and proposed negative discovery cases remain documented in the pinned proposal’s `BASELINE.md` and `TASK-CATALOG.json`.

**Gap.** No negative discovery regression has been implemented, and no successor package is authorized by this receipt. The explicit task acceptance and authorization remain with the Co-Owner.

**Acceptance recommendation: READY FOR INDEPENDENT REVIEW AS A READ-ONLY PREFLIGHT.** FW-0.3.2 remains plan-only under RUL-027.

## FW-0.2.1 — 52 findings and 68 roadmap rows

**Evidence.** Read-only SHA-256 and structural checks confirmed the existing Audit Lab finding register has 52 unique records and the roadmap reconciliation has 68 unique rows (#01–#68). The finding-register digest is `fa15c320de4840946399783639c27f60fa68afc912d6198471dab3527b4d03a0`; its state is `WORKING_NOT_COOWNER_ACCEPTED`. Existing distribution: ACCEPT 4, ACCEPT_WITH_MODIFICATIONS 23, INVESTIGATE_FURTHER 10, DEFER 8, CONSOLIDATE 5, SUPERSEDED 2. The roadmap reconciliation digest is `961983cadf9a7582e1ef688ae21c89c457b33a8cf97a8eb6040f55bffaee1fc1` and explicitly withholds per-task acceptance.

**Limits.** These are existing technical recommendations and a roadmap reconciliation, not 52 Co-Owner-approved truth findings or 68 accepted product tasks. Twenty findings lack a direct roadmap criterion; 13 roadmap tasks lack candidate finding links; candidate-link applicability and complete historical PR reconstruction have documented gaps.

**Acceptance recommendation: EVIDENCE INVENTORY VERIFIED WITH MAPPING GAPS; H3 ACCEPTANCE WITHHELD.** The source records contain 52 unique findings and 68 unique roadmap rows. Twenty findings lack a direct roadmap criterion and 13 roadmap tasks lack candidate finding links. Submit the register, reconciliation, and limitations for Co-Owner disposition. Do not open a new research campaign.

## FW-0.5.2 — Bounded operational-write admission canary

**Evidence.** The operational canary worker verified an independent clean execution clone, distinct Git common directory from the quarantined shared lab clone, exact baseline, exact branch, and clean pre-write state. It created and staged exactly `.fw-qualification/fw-0.5.2-operational-canary.json`; the 17-line staged diff contains no product source. The interval was `2026-12-23T12:47:57.344171+00:00` through `2026-12-23T12:47:57.344434+00:00`. No commit or push occurred. The worker reports it launched no child, detached, or background process. It did not inventory all external processes; outstanding-operation status remains unknown, so the worktree stays quarantined.

**Recommendation: ACCEPTED_FOR_BOUNDED_LOCAL_PRODUCT_WRITES.** This is a separate operational dimension, not completion of the catalog’s full FW-0.5.2 exit. Co-Owner acceptance is requested. Q08 remains PARTIAL and Q09 remains NOT QUALIFIED. No safe cancellation, native host lock, interruption, recovery, or ownership release is claimed. No native InDesign write is authorized.

## FW-0.6.1 — Targeted lineage clearance for test-discovery work

**Evidence.** Current PR metadata was read for PRs #64–#73. PRs #64–#72 were documentation-only Drafts at the last live metadata read; their findings are explicitly not technical acceptance. Targeted GitHub searches for `correctness-regression.test.ts` and `test-discovery` did not identify a relevant implementation candidate. The matching `test-discovery` results (#26, #29, #31, #33, #37) concern unrelated changes. The test-discovery fix has no candidate source branch or relevant open PR identified in that scoped search.

**Limit.** This is a targeted clearance for the proposed root test-glob change, not exhaustive reconciliation of all historical PRs and branches.

**Recommendation: TARGETED CLEARANCE FOR FW-0.3.2 TEST-DISCOVERY SCOPE.** Submit for independent review; do not infer authority to modify main or an existing PR.

## Resource admission observations

`bun install --dry-run --frozen-lockfile --no-cache` completed successfully in 15 ms without creating `node_modules` or changing package/lock files. Static lock/cache comparison found 268 macOS ARM64 package-version resolutions, 263 exact cached versions, and five missing package versions; their registry-reported unpacked sizes total about 4.47 MB. This does not measure downloads, archive expansion, temporary peak, or concurrent process use.

The clean execution clone then installed 263 packages with `bun install --frozen-lockfile --ignore-scripts`. `node_modules` measured 274,496 KiB. Both admitted test commands completed; the post-test `df` snapshot reported 41,063,264 KiB free (~39.2 GiB), with 96% volume utilization. No build, browser installation, or E2E command ran. The 20 GiB free-space reserve was still observed after the admitted commands. Peak disk and memory were not continuously measured; this is observed bounded execution evidence, not a general resource guarantee.

## H1.1–H1.7 H3 adjudication frontier

The native Builder A reviewed 26 proposed H3s in H1.1–H1.3; Builder B reviewed 28 proposed H3s in H1.4–H1.7. Catalog recount confirms 26 + 28 = 54; all 54 remain `PROPOSED`, with **zero accepted**. Their per-H3 implementation/acceptance recommendations, evidence, gaps, next smallest verification, and catalog dependency authority are recorded in [H3-ADJUDICATION-RECEIPTS-01.md](H3-ADJUDICATION-RECEIPTS-01.md). H1.1 reports existing approval/job/runner/lock/recovery components whose composition and negative behavior still need verification; FW-1.6.1 remains owner-authorized native pilot scope. H1.2 reports existing DOCX ledger and preparation/compiler code with unsupported rich-content and round-trip acceptance gaps; FW-2.6.1 is blocked on an authorized representative corpus. H1.3 reports an existing offline Design DNA extractor and synthetic regression, while rights, representative corpus, holdout calibration, and native measurement remain absent. H1.4–H1.6 reports describe existing partial layout, composition, lint, artifact, proof, and production components; they preserve open fixture, recovery, native proof, human review, corpus, production, and measurement gates. H1.7’s six items remain optional research proposals with no implementation recommendation.

All H3 reports are static/read-only adjudication recommendations. No H3 acceptance, source change, test/build result from those workers, native proof, or Owner business release is implied. The D1 and D2 native-thread responses are the source of the per-H3 tables; the summary above records their limits and must not be treated as a separate implementation approval.

## Recommendation to Co-Owner

1. Accept or reject the read-only FW-0.1.2, FW-0.3.1, and FW-0.2.1 evidence receipts independently.
2. Accept or reject the separate FW-0.5.2 `ACCEPTED_FOR_BOUNDED_LOCAL_PRODUCT_WRITES` operational dimension.
3. Confirm targeted FW-0.6.1 clearance for this specific test-discovery scope.
4. Decide whether FW-0.3.2 may be dispatched after those prerequisite dispositions and task-specific writer/resource leases are explicit. No Builder dispatch or product edit has occurred.
