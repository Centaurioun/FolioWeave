# Ruling 29 Builder–Critic review ledger

Baseline: `0c5624b855f2c866f77471b10d7b5906c4a083d7` (`42715f2e7d9f39ece913d51f24e276947a61f290` tree). Task: `FW-R29-NATIVE-AUTHORITY-CLOSURE-01`. Reviews are independent read-only Critic passes; the Builder records and addresses findings before the next cycle. Final release-readiness review is recorded separately after Cycle 6.

## Cycle 1 — authority architecture and threat model

- Critic: `/root/r29_critic_01` (GPT-6 Luna Medium), independent of Builder.
- Candidate: initial `docs/security/native-publishing-approval-issuance.md` design draft; no implementation code reviewed.
- Disposition: **needs revision before implementation**.
- Findings:
  1. Existing edit approval does not explicitly authorize native publishing. Require a `native-publish` scope tied to the admitted edit operation.
  2. The base source IDML hash needs a distinct signed field; current verifier conflates source and composed IDML hashes.
  3. Output root/run ID and retry timestamps need a precise deterministic rule.
  4. Local pairing proves possession of a configured secret, not OS identity; use accurate operator-authentication wording.
- Builder changes: require explicit native-publish approval, bind the fixed output root to a single-use run/idempotency key and allowlisted preset, derive source DOCX/source IDML/composed IDML hashes from trusted state, use persisted approval timestamps for idempotent retry, and describe pairing as a paired local operator session.
- Review boundary: design-only. No source edits or tests were reviewed or run in this cycle.

## Cycle 2 — key provisioning and trust boundaries

- Critic: `/root/r29_cycle2_critic` (GPT-6 Luna Medium), independent of Builder.
- Candidate under review: Ruling 29/30 security design and current implementation diff; exact worktree baseline remains `0c5624b855f2c866f77471b10d7b5906c4a083d7`.
- Review focus: private non-overwriting HMAC key provisioning, key loading/conflict behavior, secret isolation, and exact loopback listener evidence.
- Initial disposition: **needs revision**.
- Findings: the loader had an `lstat`/path-read race and no size bound; the initializer's file was not the server/CLI default; byte-length mismatch could throw from `timingSafeEqual`. Critic confirmed the pinned source already binds `127.0.0.1`.
- Builder remediation: key reads now use an `O_NOFOLLOW` descriptor and compare `fstat` identity/mode/size; files over 1 KiB reject; environment/file conflicts fail closed; server and CLI resolve the initializer's deterministic file under the configured data root; a real socket test verifies the production listener helper.
- Verification: `bun test tests/native-approval-key.test.ts` — 4 passed; `bun run lint` — passed; `git diff --check` — passed.
- Disposition after remediation: **addressed pending next independent cycle**. Critic identity: `/root/r29_cycle2_critic` (GPT-6 Luna Medium). Candidate before remediation was commit `7773beb`; remediation is in the current working diff.

## Cycle 3 — authenticated issuance and exact binding

Critic: `/root/r29_cycle3_critic` (GPT-6 Luna Medium), independent of Builder. The initial candidate was commit `1c59679882822a55c20e1e8466ddbf7887c52e0c` (tree `f874526075581a25c4a9137b228d558e11fca8a4`).

- Initial disposition: **needs revision**.
- Findings: the local approval did not bind composition/DOCX/composed-IDML before consume; `sourceIdmlSha256` was optional; no production authenticated issuance/admission integration test existed; operation and source scope needed explicit checks; run/preset needed to be scoped.
- Builder remediation in current worktree: added native scope fields to persisted approval and strict validation; verifies selected complete composition, article, source IDML and derivative bytes; binds native scope into the admission request digest and checks it before approval consumption; requires and signs base source IDML SHA-256; validates returned consumed approval and claim against operation, project, document, plan, composition, source hashes, run ID and preset; adds authenticated production-route synthetic integration coverage for issuance, signature, replay, changed-composition conflict and secret non-disclosure; updates synthetic admission fixtures for the required source/composed identities.
- Focused verification after remediation: `bun test tests/issue-composition-server.test.ts tests/native-approval-key.test.ts tests/r13-native-multipage-qualification.test.ts` — 27 passed; `bun run lint` — passed; `git diff --check` — passed. An earlier replay assertion mismatch was corrected. The initial full canonical run then exposed an assertion-order regression for an un-admitted HMAC-only approval; signature validation now conditionally compares the base IDML hash when a claim exists, while the later mandatory claim gate remains in force. The native publishing E2E file then passed 15/15.
- Independent re-review: `/root/r29_cycle3_remediation_critic` (GPT-6 Luna Medium) reviewed commit `1c59679882822a55c20e1e8466ddbf7887c52e0c` plus its nine-file tracked diff. Disposition: **no blocking code defect found**. The reviewer confirmed exact composition and source binding before consume, mandatory base IDML hash, replay digest binding and production-path issuance coverage. It identified native-scope concurrency and fault-injection as remaining coverage for Cycle 4. The Builder added real-store concurrent admission and interrupted-consumption/reconciliation coverage in `tests/fw-approval-consumption-runtime.test.ts`.
- Verification after the test and assertion-order fixes: `bun run test` — 950 passed / 0 failed; focused runtime/issuance tests — 8 passed; `bun run lint` — passed; `git diff --check` — passed. No native operations were performed.

## Cycle 4 — replay, concurrency and failure atomicity

Critic: `/root/r29_cycle4_critic` (GPT-6 Luna Medium). Candidate `6637a13debfdd1d42e87398fc0dc4f2afa9de416`, tree `d865aeda7c4dc8c97fdc42640e2b0402aac6461d`.

- Disposition: **accepted; no blocking defect found** in replay prevention, request/binding digest, consumption, concurrent admission or interrupted-consumption recovery.
- Evidence reviewed: `nativePublishScope` participates in request and binding digests, is checked against the stored approval before consume and is carried into the durable claim. The native-scope runtime test races two admissions and verifies one durable job; fault injection after approval consumption followed by restart reconciliation yields `reconciled_aborted`, keeps the approval consumed, and creates no second job.
- Verification on the exact candidate: `bun run test` — 951 passed / 0 failed; `bun run lint` — passed; `bun run build` — passed; `bun run e2e` — 24 passed; `git diff --check` — passed.
- Residual coverage: native-scope race test uses one journal instance. Cross-instance locking and recovery are covered by generic runtime tests, but not repeated specifically with `nativePublishScope`. No native operation or live credential use.

## Cycle 5 — end-to-end integration and security regressions

Critic: `/root/r29_cycle5_critic` (GPT-6 Luna Medium). Candidate `831bcb37acef599c3a471b11950d866e3d802402`, tree `d4a01c2118c8bbf543db91c003c637ef60673a03`.

- Disposition: **accepted; no blocking defect found**.
- Review confirmed the production route derives scope from trusted completed composition/repository state, verifies operation/composition/document/plan/story/source hashes, rejects invalid key configuration, signs after durable admission and validates native scope against the stored approval before consume. New regression cases reject issuance without pairing authentication (401) and changed operation identity before admission (422); actual loopback binding remains tested through a real socket.
- Residuals: no wrong-Origin case in this commit (existing suite contains origin-focused tests); native-scope cross-instance concurrency was not yet covered in this review candidate.
- Builder follow-up: updated the native-scope race test to use two independent store/journal instances sharing the same durable paths. Focused runtime/issuance tests — 8 passed; `bun run lint` — passed; `git diff --check` — passed. This follow-up is part of the next exact candidate for final review. No native or live operation.

## Cycle 6 — final independent release-readiness cycle

Critic: `/root/r29_cycle6_critic` (GPT-6 Luna Medium). Candidate `ed8eb1e53757b60248b7c13353841a9d1a9e2e40`, tree `5124558aaee5036ad400b8edb460dbb6b8abb74b`.

- Disposition: **accepted; no blocking defect found**.
- Reviewer confirmed that the paired-session route derives signed scope from repository-owned composition, operation, document, plan, source and derivative records; admission binds this to the durable request/claim and checks stored approval before consumption; approval reconstruction uses consumed approval and admitted job. Key loader/initializer fail closed on unsafe/conflicting files; listener binds IPv4 loopback.
- Residual: automated evidence uses synthetic stores and mock native dispatch. It does not establish live credential setup or Adobe InDesign behavior. No tests or native operations were performed during review.
- Exact-candidate verification: `bun run test` — 951 passed / 0 failed; `bun run lint` — passed; `bun run build` — passed; `bun run e2e` — 24 passed; `git show --check` — clean.

## Separate final review

The first post-cycle review of `a0ab86091b6f59a52922bcb97b8ab77de6f5da45` / tree `3a4d02ffe0b9384c83b8645ff930f339c84afb33` was **accepted** with no blocking finding. It confirmed the complete binding and key/listener controls and identified one remaining test-coverage gap: no production-route test for missing key configuration.

Builder follow-up adds an isolated production-route regression: with no signing key, authenticated native admission fails before consuming the stored local approval; the same approval can be admitted through a separate server once a synthetic test key is configured. No real key is initialized or exposed. The new exact candidate requires a repeat of this separate final review; merge, live credential startup, live admission and native dispatch remain unauthorized.

Repeat review by `/root/r29_separate_final_critic` (GPT-6 Luna Medium) accepted exact candidate `e92bfbe13aba12f6c0176d3a748bddff755da2ff` / tree `603f6671dcaf799caf8b788f3fb0fb2ed1ed9e6e`, with no blocking issue. It verified baseline ancestry and the missing-key regression, and did not rerun tests.

Post-follow-up verification: `bun run test` — 951 passed / 0 failed; `bun run lint` — passed; `bun run build` — passed; `bun run e2e` — 24 passed. These are current synthetic/local checks only. Hosted CI, live key/server/pairing, recovery release, Owner operation and native InDesign qualification remain outstanding and unauthorized in this task.

## Ruling 31 Cycle 2 follow-up — Ruling 33 required attacks

- Governance: Co-Owner Rulings 31 and 33. Work remains in the existing PR #98 amendment; no native operation was authorized or performed.
- Candidate test file blob: `b3e1119959a9228f9eb6b91ca6a1f57e1c9a0a18`; no commit or publication yet.
- Independent Critic: `/root/r33_cycle2_critic` (GPT-6 Luna Medium), read-only.
- Disposition: **accepted**. The reviewer confirmed all four required cases reach the intended boundary and fail closed:
  1. Persisted request digest changed and the full journal history rehashed; the corresponding returned binding is changed so the verifier reaches independent recomputation from the consumed approval.
  2. Persisted binding digest changed and the full journal history rehashed; the returned binding is changed correspondingly and the verifier rejects the approval-derived value.
  3. Persisted native `mode` and `nativeAuthorityVersion` removed from all events for a native claim; the current native dispatch verifier rejects the legacy-shaped record.
  4. A later event changes `mode` or omits `nativeAuthorityVersion` with the journal rehashed; replay rejects the immutable identity change. A native version omission remains schema-valid and reaches the replay invariant.
- Non-native marker regression: a claim carrying `nativeAuthorityVersion` while the consumed approval says `nativePublish=false` rejects at the verifier's non-native branch.
- Journal fixtures are copies in private temporary directories. Rehashing the unkeyed chain exercises consistency checks; it does not authenticate against an attacker able to rewrite every trusted local record. Ruling 33 explicitly retains that threat-model limit.
- Verification: `/Users/yusuf/.bun/bin/bun test tests/issue-composition-server.test.ts` — 1 passed / 0 failed; `/Users/yusuf/.bun/bin/bun run lint` — passed.
- Historical Cycle 2 `NEEDS_REMEDIATION` disposition is retained. This is the accepted corrective follow-up, not a rewrite of the earlier review.

## Ruling 34 — final bounded security and documentary candidate

- Governance: FW-ORCH-EXCHANGE-0087, Co-Owner Ruling 34. Task: `FW-R34-NATIVE-AUTHORITY-CLOSURE-FINALIZATION-01`. Existing PR #98 is the publication target; no merge, native dispatch, recovery-lock release, InDesign operation or credential initialization is authorized here.
- R33 V01/V02 documentary amendment: the proposal now records Ruling 24's controlling base-IDML digest `23e11de1f2212a8ef3106e354b6508c710fd2197ad7b9200158bdc0826a01351`; it explicitly records that local fixture bytes hash to the distinct `...e6508...` digest and that no authoritative source bytes were found to resolve the mismatch. The revision-1 layout digest `857693...` is preserved as historical; revision 2 `078891...` remains controlling. Exact-bundle qualification remains blocked. The original accepted proposal blob `cefb0bba7211fc0d4f4337b802e4bd18d699b84b` remains unchanged in the ledger; the bounded correction has a new blob identity.
- R33 V04 closure: the accepted proposal retains the exact refusal-recovery association tuple, compare-and-transition requirement, idempotent exact-match no-op and fail-closed treatment for every mismatched or contradictory terminal state. The R33 Critic and separate final architectural reviewer accepted those criteria. No implementation is included here.
- Synthetic harness correction: stale tests had constructed native-publish approvals separately from ordinary persisted approvals. The engine's new exact native-scope checks correctly rejected those fixtures. The mock CLI/R13 and isolated native-engine tests now label their synthetic boundary and inject test-local scope verifiers; production wiring is unchanged and remains on the durable verifier. Durable native issuance, approval-derived claim comparison, replay and journal attacks remain covered by server/security tests. No claim of durable native authorization is made for these synthetic pipeline tests.
- Focused verification after the fixture updates: `bun test tests/fw-cli-integrated-qualification.test.ts tests/r13-native-multipage-qualification.test.ts` — 25 passed / 0 failed; `bun test tests/native-publishing-e2e.test.ts` — 15 passed / 0 failed; `bun test tests/fw-pre-pilot-admission-verifier.test.ts` — 4 passed / 0 failed. `bun run lint` passed.
- Full local verification on the current candidate worktree: `bun run test` — 957 passed / 0 failed; `bun run lint` — passed; `bun run build` — passed; `bun run e2e` — 24 passed. These are local synthetic/browser checks, not native InDesign evidence. Exact hosted CI is still pending publication.
- Separate final Critic: `/root/r29_separate_final_critic` (GPT-6 Luna Medium), read-only; **ACCEPT, no actionable finding**. Reviewed the full dirty R31/R34 worktree, including the synthetic test boundary and R33 documentary amendments. Exact checked-out HEAD/tree were `7d05f24657f4932e1646230b6a79316a70f6e1fa` / `1d44352e5145f189b128aad094de76fb6bafe6d0`; all review changes were uncommitted at review time. Review was static only; the reviewer ran no tests, hosted CI, live server/key operation or native application. Local verification above is separate evidence.
- PR #98 was read through the authorized GitHub connection: open Draft, unmerged, branch `fw/r29-native-authority-closure-01`, current remote head `7d05f24657f4932e1646230b6a79316a70f6e1fa`, base `main` at `0c5624b855f2c866f77471b10d7b5906c4a083d7`. Publication of this amended candidate and terminal hosted CI remain pending; the existing remote branch has not been rewritten or merged.
- Native/recovery state: `fw-r13-multipage-001` remains historical FAIL; the durable recovery barrier and host lock were not inspected or changed in this finalization. The one remaining native attempt remains unconsumed. Exact application-derived R33 bundle qualification remains open and is not waived by PR #98 acceptance.

## Ruling 35 — trust-root closure and historical hash reconciliation

- Governance: FW-ORCH-EXCHANGE-0089, Co-Owner Ruling 35. Task: `FW-R35-NATIVE-TRUST-ROOT-FINAL-CLOSURE-01`, baseline `be9b21b96b2516a96a733b3a0c9802784a5c5651`. PR #98 amendment is authorized; merge remains on hold. No key initialization, recovery-lock operation, native dispatch, InDesign, or Antigravity operation was performed.
- Trust-root correction: directory ancestry now permits only process-user-owned or root-owned ancestors, with root-owned sticky-directory handling for locations such as system temp directories. The private data-root and key file must belong to the process UID. Initialization validates the nearest existing ancestor before directory creation, then validates the canonical resulting chain before exclusive key creation. Key loading checks ownership before and after opening, retaining regular-file, permission, link-count, no-follow, and inode-identity checks. Environment/file consistency behavior is unchanged.
- Focused ownership tests use a pure synthetic UID-policy seam; they do not claim OS ownership enforcement. The filesystem test confirms an unsafe writable ancestor is rejected before creating a missing child path. Actual local execution on this host exercised the current process's filesystem ownership only.
- Historical hash reconciliation: see `docs/reviews/2026-12-24-r33-production-composition-integration/R35-HISTORICAL-IDML-HASH-RECONCILIATION.md`. The preserved R13-002 base IDML and current fixture generator both hash to the Ruling 24 value `23e11de1f2212a8ef3106e354b6508c710fd2197ad7b9200158bdc0826a01351`. Preserved R16/preflight base files hash to a distinct earlier artifact `a808eba9e78732fbff3d96084a1dd36a687fca2787a4b7e9dcbe84b1e9483c7d`. No bytes matching R34's reported `...e6508...` value were found. The evidence supports a likely transcription error; the R34 claim remains preserved. No manifest was changed.
- Recovered R13-002 input bundle hashes were independently checked in place: DOCX `0cc1355819a7a5dbe8ab78da7258bd67f5004f9d3e3b0ba928161ff98eab4bb7`, base IDML as above, composed IDML `27508870fa87ec552bbf13a518d087cf18a1500524285281a763467906312139`, overflow layout `078891796ea0dadabb093735d0d493d4f4fe04bd5c5ce5e3d0d3e16e1e82193a`. Revision-1 overflow hash `857693...` was reproduced from the current helper; its original bytes remain unavailable.
- Historical recovery-state clarification: the controlling previously accepted disposition is Ruling 21's `RECONCILED` / `failure-cleaned` result, inactive barrier, and host lock released. Ruling 35 states this work did not independently re-inspect that local state; the R34 wording is not evidence that an active barrier or lock remains. The historical first qualification remains FAIL and the second attempt remains undispatched.
- Verification on the candidate content: `bun test tests/native-approval-key.test.ts` — 7 passed; `bun run test` — 958 passed; `bun run lint` — passed; `bun run build` — passed; `bun run e2e` — 24 passed. These are local synthetic/browser results, not native InDesign evidence.
- Focused independent Critic: `/root/r29_separate_final_critic`, read-only, **ACCEPT — no actionable findings** on the R35 working-tree change. The Critic reviewed code, tests, documentation, identity and status; did not run tests or inspect the separate R13-002 artifact bytes. Its synthetic-UID and filesystem coverage limits are recorded above. A separate exact-commit regression review remains required after publication.
