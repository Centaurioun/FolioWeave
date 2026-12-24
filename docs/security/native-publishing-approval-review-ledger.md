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
