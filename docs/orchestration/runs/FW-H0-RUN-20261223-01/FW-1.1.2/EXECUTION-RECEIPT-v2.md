# FW-1.1.2 R3 Execution Receipt v2

## Candidate identity

- Source baseline: `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f`.
- Exact test-source candidate: `b4f26ee3ce30c9686fdd0f29db0fb3ed9cbdf525`.
- Candidate tree: `76e8b4ed56fb004c227fff5234152a0e94b9c5b4`.
- Candidate branch: `fw/v2/FW-H0-RUN-20261223-01/FW-NATIVE-AUTHORITY-THREAT-QUALIFICATION-01-R2`.
- Worktree: `fw-native-authority-threat-qualification-r2`; shared Git common directory is the H0 run's `repo/.git`.
- The R3 test-source changes are in commits `f201bd313b03e5d6671bddd464371b93511d16df` and `b4f26ee3ce30c9686fdd0f29db0fb3ed9cbdf525`. The crosswalk and design-model title correction is in the latter commit.

## Commands and results

Environment: macOS host, Bun 1.4.0, Node v26.12.1, TypeScript runner from the worktree's installed dependencies. No lockfile change was made. Before execution, dependencies had been installed in this isolated worktree with the authorized frozen-lockfile, scripts-disabled procedure; the lockfile SHA-256 was `652c7df732a1ae9874eaaa39ddebbddff4ebca86744150f700b505a546b85dc0`.

- `./node_modules/.bin/tsx --test tests/fw-native-authority-threat-qualification.test.ts` — 16 passed, 0 failed, 0 cancelled, 0 skipped.
- `./node_modules/.bin/tsx --test tests/fw-native-authority-design-model.test.ts` — 6 passed, 0 failed, 0 cancelled, 0 skipped.
- `git diff --check` — passed for the candidate changes.

The Builder executed both focused suites against file contents that were committed unchanged as candidate `b4f26ee3ce30c9686fdd0f29db0fb3ed9cbdf525`. An independent Critic then verified that exact commit/tree and independently reran both commands with the same results. The Critic reviewed the TN01/TN02 crosswalk correction, supplemental configured-invalid-length case, and synthetic test title; no finding remained in that scoped review. Builder and Critic are separate review roles.

## Evidence boundary and remaining work

The 16 tests exercise existing production components for the cases named in the suite. The six design-model tests exercise standalone in-memory helpers and synthetic state; they do not test production persistence, inter-process atomicity, crash durability, restart recovery, native dispatch, or host outcome verification. Passing these focused suites does not establish full FW-1.1.2 acceptance. Historical receipt v1 remains unchanged and is not replaced by this receipt.

This is a local candidate receipt. It becomes remotely inspectable only after publication is separately completed and exact remote identity is verified. No merge or native operation is authorized by this receipt.
