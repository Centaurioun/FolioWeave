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

Pending.

## Cycle 4 — replay, concurrency and failure atomicity

Pending.

## Cycle 5 — end-to-end integration and security regressions

Pending.

## Cycle 6 — final independent release-readiness cycle

Pending.

## Separate final review

Pending after Cycle 6 and all required verification commands.
