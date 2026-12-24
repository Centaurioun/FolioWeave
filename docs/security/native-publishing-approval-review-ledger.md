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

Current candidate will be pinned after Cycle 3 remediation and native-scope concurrency/failure-recovery coverage. Review requested from a separate GPT-6 Luna Medium Critic for request-digest replay, concurrent admission, consumed-approval recovery, failure atomicity, journal identity and idempotent retry. No live credentials or native operation are in scope.

## Cycle 5 — end-to-end integration and security regressions

Pending.

## Cycle 6 — final independent release-readiness cycle

Pending.

## Separate final review

Pending after Cycle 6 and all required verification commands.
