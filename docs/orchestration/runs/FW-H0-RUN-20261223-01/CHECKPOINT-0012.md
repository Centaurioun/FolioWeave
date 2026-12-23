# Checkpoint 0012 — First Main Release Verified

Run: FW-H0-RUN-20261223-01
Release package: FW-MAIN-RELEASE-01
Authority: Co-Owner EXCHANGE-0020 / RUL-089–100, conditional release authorization RUL-091
Recorded: 2026-12-23 15:17 UTC

## Pre-release inputs and gate result

All gates MR01–MR10 were rechecked immediately before merge and passed:

- main was still baseline 843dcdb4798126bd9f04c006ac994943386138be;
- PR #77 head was the exact integration commit ec5c6adcbfc6d9bd2f024c503c303807fa0892a4;
- exact tree 22e5184b7b4050c44fa3399fd584ad46e877cb4e and ordered parents baseline then accepted candidate were verified;
- diff was only package.json, scripts/run-unit-tests.ts and tests/test-discovery-regression.test.ts;
- independent Critic PASS applied to the exact integration receipt;
- workflow 51363246313 / job 158688745036 completed successfully with install, pinned Chromium, typecheck, tests, build and browser regression steps;
- corrected ledger candidate baaff0a32ba2dae3ba35ec9906e9b2d126132f72 was independently reviewed and durably published;
- PR #77 description represented verification and release scope;
- no branch protection or repository ruleset applied, and no bypass was used;
- the dedicated integration checkout was clean and had one registered worktree.

PR #77 was changed from Draft to Ready for Review as part of the authorized release procedure and merged using GitHub's standard merge-commit method with expected head ec5c6adcbfc6d9bd2f024c503c303807fa0892a4.

## Immediate post-merge verification

- PR #77: merged.
- Main commit: ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f.
- Main tree: 22e5184b7b4050c44fa3399fd584ad46e877cb4e, exactly the authorized tree.
- Ordered parents: prior baseline 843dcdb4798126bd9f04c006ac994943386138be; integration candidate ec5c6adcbfc6d9bd2f024c503c303807fa0892a4.
- PR #75: GitHub automatically marked it merged after its accepted candidate became reachable from main; H0 did not merge PR #75 separately.
- PR #76: remains open, Draft and unmerged at its contract evidence candidate.
- Ledger PR #74: open, Draft and unmerged at its published orchestration ledger branch.
- New main workflow run 51366728977 / job 158700742879: completed SUCCESS. Completed steps include deterministic install, pinned Chromium, typecheck, unit/contract/security tests, production build and editorial browser regression suite.

## Baseline policy and remaining frontier

Historical evidence remains pinned to 843dcdb4798126bd9f04c006ac994943386138be. Current product baseline is ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f. No active branch is automatically rebased; affected qualification inputs receive targeted impact analysis.

Continue immediate FW-0.4.1 prerequisite closure and FW-5.1.1 taxonomy qualification. Prioritize FW-0.4.2 contract groups consumed by FW-5.3.1 and FW-1.1.2. Prepare the narrow FW-5.3.1 implementation-ready proposal while product implementation remains dependency-gated. Continue FW-1.1.1 preflight and FW-1.1.2 threat-negative design independently.

No additional main merge, unrestricted product implementation, native InDesign operation, destructive cleanup or branch/worktree deletion is authorized.

After post-merge review found stale status text, PR #75 and PR #77 descriptions were updated to state their actual merged status, the exact release commit/tree and successful main workflow. PR #74 body remains scheduled for reconciliation to the next ledger candidate.
