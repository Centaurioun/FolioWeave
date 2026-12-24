# R33 Architectural Builder–Critic Refinement Ledger

- Task: `FW-R33-PRODUCTION-COMPOSITION-INTEGRATION-DESIGN-01`
- Governance: Co-Owner Ruling 33.
- Six focused cycles are required; a separate final review follows Cycle 6.
- Builder is the H0 executor. Critic is `/root/r33_arch_critic` (GPT-6 Luna Medium), independent, read-only.
- No production integration implementation or native operation is within this task.
- Numeric scores were not supplied by the critic; none are inferred.

## Cycle 1 — first architecture draft

- Candidate: `PROPOSAL.md` blob `28e14b2445dee7e12a0406583baa08f221b71c1e`.
- Disposition: **NEEDS_REFINEMENT**.
- Findings:
  1. The draft called derivative, QC and completed-record persistence atomic. The actual service has separate durable publication phases and recovery handling.
  2. A known deterministic refusal was not distinguished from uncertain persistence.
  3. Producer selection authority was ambiguous between plan-owned and request-bound choice.
  4. The first supported boundary did not strictly limit overflow-safe composition to one article and one active story in `single` mode.
  5. The profile catalog and production typography/geometry policy do not exist as verified capabilities; the draft needed to identify them as prerequisites.
  6. Contract, record compatibility and legacy-record behavior needed explicit treatment.
- Builder response: corrected persistence to a durable multi-step lifecycle; separated pre-publication refusal from reconciliation-required uncertain writes; made a plan-owned validated profile authoritative with request echo equality; limited initial overflow use to one article/one active story in `single` mode; identified the profile catalog and metrics as missing prerequisites; named contract/service/profile/producer/QC/repository/issuer/test surfaces and preserved legacy records without automatic overflow/native authority.
- Revised candidate: `PROPOSAL.md` blob `c9438b80dc4c7fc7075635dd8032799b06fd4316`.

## Cycle 2 — refusal replay and digest binding

- Candidate reviewed: `PROPOSAL.md` blob `c9438b80dc4c7fc7075635dd8032799b06fd4316`.
- Critic: `/root/r33_arch_critic` (GPT-6 Luna Medium), independent read-only review.
- Disposition: **NEEDS_REFINEMENT**.
- Findings:
  1. The deterministic refusal outcome lacked persistence and idempotent replay semantics. Current service returns only completed records and throws when the job is failed (`src/server/issue-composition-service.ts:162-169`), so a persisted refusal could otherwise replay as a generic failure.
  2. The profile could be omitted from the request although the digest was said to include it; current request digest is computed before resolving the plan (`src/server/issue-composition-service.ts:112-135`).
- Builder response: specified a durable failed composition record (`classification='composition-refused'`, stable refusal code, no derivative/QC IDs) paired with the existing failed job state; same-key/same-digest retries replay that refusal without rerunning, changed digests conflict, and ambiguous record/job persistence requires reconciliation. Overflow requests now require exact profile ID/version echo, included in the canonical request digest; plan revisions/profile references are immutable and a profile change requires a new revision and idempotency key. The current API gap is recorded explicitly as a proposed discriminated-result contract change.
- Revised candidate: `PROPOSAL.md` blob `24157d68e1261a4875f1f26a61a4025265945be2`.

## Cycle 3 — durable refusal code location

- Candidate reviewed: `PROPOSAL.md` blob `24157d68e1261a4875f1f26a61a4025265945be2`.
- Critic: `/root/r33_arch_critic` (GPT-6 Luna Medium), independent read-only review.
- Disposition: **NEEDS_REFINEMENT**.
- Finding: the refused record and job both needed a stable code, but the strict `IssueCompositionRecordV2Schema` has no explicit refusal-code field. Same-key replay therefore lacked a clear authoritative code store and equality rule; relying on warnings was not acceptable.
- Builder response: proposal now adds explicit `refusalCode` to refused composition records; the existing job `failureCode` must match exactly. Missing/mismatched values fail closed and require reconciliation. Refusal remains distinct from completion for legacy consumers and issuer checks. Added profile content digest and immutability details and explicit refusal-isolation acceptance tests per Co-Owner Ruling 33.
- Revised candidate: `PROPOSAL.md` blob `1df79cb5409fe89abdc41230a481307065ce923e`.

## Cycle 4 — digest and operational lifecycle precision

- Candidate reviewed: `PROPOSAL.md` blob `e9523b56eb9b9751b69129b8af633fbb729d9217`.
- Critic: `/root/r33_arch_critic` (GPT-6 Luna Medium), independent read-only review.
- Disposition: **NEEDS_REFINEMENT**.
- Findings:
  1. Profile digest canonicalization/UTF-8 encoding and exact output-affecting field coverage were underspecified; solver/composer implementation identity also needed provenance binding.
  2. Transient operational failure retry policy was left open; distinguish safe pre-job retry from failure after durable job start and from uncertain persistence.
  3. Co-Owner EXCHANGE-0079 added the two-record refusal lifecycle requirement: explain authoritative source, record/job write interruption, same-key concurrency, terminal mutation, one-sided persistence and recovery without manufacturing refusal.
- Builder response: defined the request digest as SHA-256 over UTF-8 bytes from `canonicalizeIssueCompositionProposal`, with strict profile content coverage for all output-affecting settings and solver/composer identity provenance. Defined record-first refusal persistence, composition record as authority and job failure code as mirror; exact same-key verification; record-only recovery may derive the bound job transition; job-only cannot manufacture refusal; mismatches/uncertainty reconcile; terminal code is immutable; same-key concurrent creates require conditional uniqueness. Safe retry before any durable job/state/output; once a job has durably started, known operational failure requires a new key; ambiguous state requires reconciliation. Repository refusal results are distinguished from completion and excluded from approval/admission.
- Revised candidate: `PROPOSAL.md` blob `3da57a9bd78c1cb3fa52124fd33d6f1ad90f0896`.

## Cycle 5 — profile hash canonicalization and recovery authority

- Candidate reviewed: `PROPOSAL.md` blob `3da57a9bd78c1cb3fa52124fd33d6f1ad90f0896`.
- Critic: `/root/r33_arch_critic` (GPT-6 Luna Medium), independent read-only review.
- Disposition: **NEEDS_REFINEMENT**.
- Finding: the request digest had exact canonicalization, but the `profileContentSha256` byte representation still said only “profile's canonical representation.” It needed to name the canonicalization function/UTF-8 encoding and complete profile-field coverage.
- Builder response: both request and profile-content digests now use SHA-256 over UTF-8 bytes from `canonicalizeIssueCompositionProposal` on strict schema objects. Profile schema covers every output-affecting setting; provenance separates input, implementation, execution and artifact identities. Added exact V04 refusal-recovery tuple, compare-and-transition, no contradictory-terminal overwrite, idempotent repeated recovery, and V06 digest-source/input/recomputation limits plus semantic-vs-serialization distinction.
- Co-Owner EXCHANGE-0083 requirements addressed in the same candidate: record-only recovery authority, producer reproducibility provenance, and unresolved overflow-layout digest details. Ruling 19 value lacks a stated serialization/input domain; R32 value is `JSON.stringify(overflowLayout)` UTF-8 and was previously independently recomputed. The two domains cannot yet be compared.
- Revised candidate: `PROPOSAL.md` blob `b2b18237e05dc66b0306b822af5cea08fd589336`.

## Cycle 6 — integrated architecture review

- Initial integrated candidate reviewed: `PROPOSAL.md` blob `4386838ae3cdd46d7cef6f4082da750731215f1b`; subsequent exact recovery-state clarification superseded it.
- Critic: `/root/r33_arch_critic` (GPT-6 Luna), independent read-only review.
- Disposition: **ACCEPT**.
- Scope inspected: canonicalization/digest edge rules, immutable output-affecting profile and producer identity, refusal/operational/reconciliation lifecycle, cross-record recovery and concurrency, native authority isolation, provenance, historical hash evidence, compatibility and exact qualification boundary.
- Finding: no material Cycle 6 defect. The earlier Cycle 5 finding is resolved by defining both profile and request digest bytes exactly. Architectural acceptance is explicitly separate from exact-bundle qualification acceptance; the unresolved overflow-layout hash discrepancy remains a qualification blocker and was not replaced or collapsed into the text-hash domains.
- Limitation: independent architectural review does not establish implementation, runtime behavior, hosted CI, exact production bundle reproduction or native InDesign compatibility.
- Final audit identified that the prose did not spell out exact durable association/recovery preconditions required by Co-Owner EXCHANGE-0081; bounded remediation was independently re-reviewed below.
- Clarified candidate: `PROPOSAL.md` blob `7e41d1c3762b65dd9f2b2fce09540b4d8b0712d9`. Cycle Critic accepted it, but separate final review required exact recovery-state enum values.
- Final clarification candidate: `PROPOSAL.md` blob `cefb0bba7211fc0d4f4337b802e4bd18d699b84b`. §4.7/§8 now allow only `running → failed` after tuple/code/artifact checks; matching `failed` is an idempotent no-op; `queued`, `reconciliation-required`, `unknown-outcome`, `succeeded`, mismatched `failed`, and every other state block for reconciliation. Cycle Critic re-review and separate final re-review requested.
- Cycle Critic re-review: `/root/r33_arch_critic` (GPT-6 Luna), **ACCEPT**, exact blob `cefb0bba7211fc0d4f4337b802e4bd18d699b84b`. Confirmed the state allowlist matches the current job state machine and all integrated criteria remain intact.

## Separate final review — ACCEPTED

- Reviewer: `/root/r33_final_arch_review` (different GPT-6 Luna Medium instance), independent of the Builder and Cycle Critic.
- Initial exact proposal blob `4386838ae3cdd46d7cef6f4082da750731215f1b` received ACCEPT, then was superseded by the recovery-state clarification.
- Intermediate proposal blob `7e41d1c3762b65dd9f2b2fce09540b4d8b0712d9` received NEEDS_REFINEMENT because it did not enumerate exact recovery state values.
- Final proposal blob: `cefb0bba7211fc0d4f4337b802e4bd18d699b84b`.
- Final disposition: **ACCEPT**. Review confirmed that refusal recovery permits only `running → failed` for the exact association tuple; an exact matching failed state is a no-op; queued, reconciliation-required, unknown-outcome, succeeded, mismatched failed, and every other state block for reconciliation. The integrated lifecycle, compatibility, digest/profile authority, provenance, publishing isolation, qualification boundary and PR sequence have no material defect.
- Limitations: design review only; no implementation, runtime, hosted CI, exact-bundle reproduction or native InDesign result. Exact-bundle qualification remains blocked by the unresolved overflow hash and later application-derived artifact check. Production implementation and PR #98 merge remain on hold.

## Co-Owner Ruling 34 — bounded documentary amendment

- The Co-Owner accepted the R33 production composition architecture and accepted the R31 Cycle 2 corrective review as a completed checkpoint. The accepted architectural candidate remains `cefb0bba7211fc0d4f4337b802e4bd18d699b84b`; that historical blob is preserved unchanged in the ledger.
- Required documentation correction V01: Ruling 24's controlling base source IDML hash is `23e11de1f2212a8ef3106e354b6508c710fd2197ad7b9200158bdc0826a01351` (`b` at the differing character), not the earlier proposal's `...e6508...` value.
- Required documentation correction V02: the Ruling 19 `857693...` layout hash is historical plan revision 1; Ruling 24's `078891...` hash is the controlling revision 2 identity. The revision 2 binding changes `planRevision`; the values are not competing current predicates. The accepted R23–R24 record reportedly reproduced revision 1 using compact JSON UTF-8 without a trailing newline, but the original invocation and bytes were not recovered.
- Current local fixture reproduction: `buildTurkishMultiPageSyntheticPair({planRevision: 1})` returns `857693...`; `planRevision: 2` returns `078891...`. Both local fixture runs return base IDML hash `...e6508...` and composed IDML hash `275088...`. The R32 diagnostic `hash-manifest.json` records base hash `...b6508...`. No separate authoritative source IDML file is present in this checkout; exact source-artifact equality against Ruling 24 therefore remains **unverified**. Do not infer the base hash from the composed output or alter the controlling manifest.
- The bounded amendment updates `PROPOSAL.md` to state the controlling base hash, explain plan-revision-specific layout identities, and preserve the observed fixture/source-hash mismatch as an exact-bundle blocker. This is documentation only; the qualification manifest is unchanged. The corrected proposal receives a new Git blob identity. No architecture implementation or native operation is authorized by this amendment.
- Co-Owner limits: production architecture accepted; exact application-derived revision-2 reproduction remains open. Synthetic profile infrastructure and a controlled synthetic qualification profile are authorized only under the later R33 implementation task after PR #98 is independently accepted and merged by the Co-Owner. Synthetic metrics are not generally qualified production typography. No InDesign dispatch is authorized.
- R31 finalization remains task `FW-R34-NATIVE-AUTHORITY-CLOSURE-FINALIZATION-01`: complete V01/V02/V04, remaining security refinement cycles and separate final independent review; run canonical deterministic tests, lint/typecheck, build, Chromium E2E and focused authority-security tests on the exact candidate; publish the amended security candidate to the existing PR #98 branch without rewriting history; obtain terminal hosted CI; return exact commit/tree, changed files, review ledger and workflow/job identities. R31-V03 exact application-derived integration is explicitly sequenced into R33 implementation and is not waived. PR #98 is eligible only as a standalone security infrastructure change and must not be described as qualifying the frozen publishing workflow. Merge remains a Co-Owner action after exact-head review.

## Co-Owner Ruling 35 — trust-root correction and evidence reconciliation

- Governance: FW-ORCH-EXCHANGE-0089, task `FW-R35-NATIVE-TRUST-ROOT-FINAL-CLOSURE-01`, baseline `be9b21b96b2516a96a733b3a0c9802784a5c5651`. This is a bounded correction, not a reopened architecture cycle. PR #98 amendment is authorized; merge and all native operations remain unauthorized.
- Trust-root remediation: ancestor ownership accepts only root or the current process UID; the private data-root and key file require the current process UID. Existing mode restrictions and root-owned sticky-directory exception remain. Initializer checks the nearest existing ancestor before `mkdir`, checks the resulting canonical chain before exclusive key creation, and refuses unsafe/mismatched trust roots without writing a key. Loader checks key ownership both at `lstat` and opened-handle verification while retaining prior no-follow, regular-file, link-count, mode, inode and environment/file checks.
- Focused regression: `tests/native-approval-key.test.ts` now contains pure synthetic UID-policy checks and an unsafe missing-child initialization check. The synthetic policy seam does not claim OS-level foreign-owner enforcement; actual host filesystem checks in this run exercised only the current process identity.
- Historical hash result: Ruling 24's base digest `23e11de1f2212a8ef3106e354b6508c710fd2197ad7b9200158bdc0826a01351` matches the preserved R13-002 input bytes and current fixture helper output for plan revisions 1 and 2. The R34-reported `...e6508...` value has no matching bytes in the inspected artifacts and is likely a transcription error; that historical report is preserved. Earlier R16/preflight base artifacts are a distinct older file set with digest `a808eba9e78732fbff3d96084a1dd36a687fca2787a4b7e9dcbe84b1e9483c7d`. Ruling 24's four bundle input hashes were independently confirmed; no manifest was modified. Full details: `R35-HISTORICAL-IDML-HASH-RECONCILIATION.md`.
- Historical recovery correction: the latest previously accepted state is Ruling 21's `RECONCILED` / `failure-cleaned`, inactive barrier and released historical host lock. This task did not re-inspect the local recovery store. The historical first native qualification remains FAIL; the second attempt was not dispatched. R34 wording is not evidence of a still-active barrier or lock.
- Verification on candidate content: focused `bun test tests/native-approval-key.test.ts` — 7 passed; canonical `bun run test` — 958 passed; lint/typecheck — passed; build — passed; Chromium E2E — 24 passed. No native or real InDesign evidence is claimed.
- Focused Critic `/root/r29_separate_final_critic`: **ACCEPT, no actionable findings**. Static review included source, tests and R35 docs. It did not run tests or hash the separate R13-002 artifact. A follow-up exact-candidate review was requested and is recorded below.
- Exact-candidate regression review: `/root/r29_separate_final_critic`, **ACCEPT, no actionable findings**, on commit `5dccc46ffcc8796a47657491a889292c6316dc2b` / tree `13ca038a5d756bebdac1ba580e67c1eb6e19a93f`, parent `be9b21b96b2516a96a733b3a0c9802784a5c5651`. The Critic independently ran `/Users/yusuf/.bun/bin/bun test tests/native-approval-key.test.ts`: 7 passed, 0 failed. It confirmed this test includes a synthetic UID policy case, not OS ownership impersonation. No native operations were performed. Full independent review limits are in its exchange receipt.

## R36 implementation Cycle 6 — native producer-binding contract closure

- Governance: Co-Owner Ruling 37 / FW-ORCH-EXCHANGE-0095; task `FW-R37-NATIVE-PRODUCER-BINDING-CONTRACT-CLOSURE-01`; source baseline `208110872362717a8fbacc1e56050397e497f5d8` / tree `28a9b84a3778d18f83ad7f38e80734a55871b06f`.
- Builder change: versioned `C:FW-0.4.2>FW-1.1.2` from v1 to v2, preserving v1 descriptor and design-only receipts unchanged. New descriptor fingerprint: `bdffed307226c328e8e0a30c4f1b63fea51336eba1739233c43a80b499115810`.
- Field mapping: completed composition `producerBinding` → persisted `ApprovalScope.nativeProducerBindingSha256` → HMAC-covered `NativePublishingApproval` → `AdmissionClaimBinding.nativePublishScope` → durable verification against consumed approval scope and request digest. Overflow-safe producer requires explicit v2 producer and lowercase 64-hex digest; existing-story producer forbids the digest. Legacy v1 is accepted only with both references absent and no producer or digest.
- Initial independent Critic finding: a fieldless v1 approval could pair with a v2 existing-story claim. Builder added paired reference-presence/equality validation and a mixed-version rejection regression. Critic recheck: **finding closed**; focused contract tests 3/3 and typecheck passed. Overall focused suite: 5/5; full deterministic suite: 962/962; lint, build, and Chromium E2E 24/24 passed.
- Separate final verifier finding: complete legacy composition records may omit `producer`. Builder now defaults only a record with no producer binding to `existing-story-v1`, requires the binding for `overflow-safe-v1`, and rejects a binding on an existing-story record. A route regression removes the producer field from a completed record and verifies v2 approval/admission. Final verifier recheck: **ACCEPT, no unresolved findings**; independently observed exact local candidate with `npm test` 962/962, lint, build, focused tests 5/5, Chromium E2E 24/24, matching descriptor receipts, and clean diff check. Hosted CI/publication were outside the review.
- R37 terminal sub-receipt: `R37_NATIVE_PRODUCER_BINDING_CONTRACT_CLOSURE_REVIEWED`. All evidence is synthetic/local contract verification; no native operational qualification or InDesign action occurred.

## Co-Owner Ruling 38 — controlled suspension checkpoint

- Governance: `FW-ORCH-EXCHANGE-0097`. No new task, refinement cycle, merge, main change, live authority provisioning, native operation, qualification-manifest replacement, or recovery-lock modification is authorized.
- Candidate remains PR #99 Draft, head `430fcbb7aadf1e0db13a223b628fd9768e40c1a9` / tree `c4cf9854529a9354bc0ac06c660b27ccad05357b`, based on `208110872362717a8fbacc1e56050397e497f5d8`. Merge authorization is withheld; final acceptance is deferred until Owner resumption.
- Hosted exact-head CI run `51600949993` (#508) reached terminal **success** for typecheck, deterministic unit/security/contract tests, production build and editorial Chromium regressions: [run](https://github.com/Centaurioun/FolioWeave/actions/runs/51600949993).
- The final continuation receipt is [FW-CONTROLLED-SUSPENSION-RECEIPT.md](../../orchestration/runs/FW-H0-RUN-20261223-01/FW-CONTROLLED-SUSPENSION-RECEIPT.md). It records exact identities, evidence, worker status, the active recovery barrier, and successor entry point.
- Historical `fw-r13-multipage-001` remains FAIL; its recovery state remains unknown-outcome v3 / reconciliation-required and the barrier remains active. No reconciliation or lock action occurred. One native attempt remains reserved and no native dispatch is authorized.
- All workers in the current orchestration tree are complete. This record is the terminal bounded publication checkpoint; execution stops here pending explicit Owner resumption.
