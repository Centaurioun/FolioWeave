# Checkpoint 0011 — Conditional First Main Release

Run: FW-H0-RUN-20261223-01
Exchange: Co-Owner response FW-ORCH-EXCHANGE-0020 to H0 EXCHANGE-0019
Recorded: 2026-12-23 15:10 UTC
Product baseline before release: 843dcdb4798126bd9f04c006ac994943386138be / tree 7ed4b1e2d476e771062e96b17f4266901d6f7252
Governance pin: PR #73 commit ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f / tree e4646b76735e373e04616b8d93b577a0cd86c105

## Rulings and release authority

Co-Owner RUL-089–100 conditionally accepts integration candidate ec5c6adcbfc6d9bd2f024c503c303807fa0892a4 and authorizes a standard merge-commit release of PR #77 only after all ten gates MR01–MR10 pass. If a gate fails or cannot be verified, stop and report the exact blocker. No additional routine authorization exchange is required if every gate passes. No other main merge, unrestricted implementation, native mutation, destructive cleanup, force push, squash or rebase is authorized.

## Independently retrieved integration workflow

The Co-Owner retrieved PRs #74–77 and workflow run 51363246313. Job 158688745036, “Typecheck, Unit/Contract Tests & Production Build”, completed successfully. Its completed steps include deterministic dependency install, pinned Playwright Chromium install, TypeScript typecheck, unit/security/contract tests, production build and editorial browser regression suite.

The workflow is new evidence after EXCHANGE-0019. The Co-Owner did not rerun local tests or inspect every job step. H0's actual integration checkout previously passed 727/727 tests, and the independent Critic PASS is on the integration receipt, not a fresh test rerun.

## Immutable release inputs

- Pre-release main: 843dcdb4798126bd9f04c006ac994943386138be
- Accepted candidate: d21c5f9cd6a036a6f048659b80e2a928dd6b98ac
- Integration commit: ec5c6adcbfc6d9bd2f024c503c303807fa0892a4
- Integration tree: 22e5184b7b4050c44fa3399fd584ad46e877cb4e
- Ordered parents: baseline 843dcdb…, accepted candidate d21c5f9…
- Changed paths: package.json, scripts/run-unit-tests.ts, tests/test-discovery-regression.test.ts
- PR #77 was Draft/open/unmerged at the time of the Co-Owner read.

H0 rechecked the integration commit locally: exact SHA, tree, ordered parents and three changed paths match the authorized inputs. git ls-remote then reported main at the pre-release baseline, integration branch at the candidate, and ledger branch at f9fb611e4b50f36bf5b851e3198c64e062cf9e16. PR #74's body was updated to reference the published corrected ledger candidate.

## Mandatory release gates

Before the merge call, re-fetch and verify:

1. MR01: remote main still equals the authorized baseline.
2. MR02: PR #77 head equals the exact integration commit.
3. MR03: integration commit has exact ordered parents and tree.
4. MR04: only the three authorized product paths differ from main.
5. MR05: independent Critic PASS applies to the exact candidate.
6. MR06: integration-specific hosted workflow succeeded and required checks are satisfied.
7. MR07: corrected ledger evidence is committed, independently reviewed and durably published.
8. MR08: PR #77 description accurately states verification and conditional release scope.
9. MR09: repository protections and required approvals are satisfied; no bypass.
10. MR10: no source modification, unresolved conflict or competing integration writer intervened.

Merge with GitHub's standard merge-commit method. Do not squash, rebase, force-push, bypass branch protection or delete branches/worktrees. If all gates pass, immediately verify new main commit/tree/parents, PR #77 merged status, PR #75 status, hosted main workflow and publish an independent release receipt. Stop further integration on an unexpected tree; do not auto-revert or reset.

## Remaining rolling frontier

- FW-0.4.1: produce and independently review the exact prerequisite closure receipt immediately; do not wait for all FW-0.4.2 fixtures.
- FW-5.1.1: produce the versioned taxonomy and severity-policy mapping; no product schema change.
- FW-0.4.2: prioritize artifact/audit and approval/job/target groups consumed by FW-5.3.1 and FW-1.1.2; full task acceptance remains withheld.
- FW-5.3.1: make the narrow report-object enumeration proposal implementation-ready; implementation remains gated.
- FW-1.1.1/.2: continue read-only preflight and threat-negative design independently.
- After main advances, reconcile source baselines and run targeted deltas; do not automatically rebase.

See EVENT-LEDGER.jsonl for the append-only exchange/ruling event and DECISION-REGISTER.md for the full ruling disposition. This checkpoint is not itself a claim that any merge occurred.
