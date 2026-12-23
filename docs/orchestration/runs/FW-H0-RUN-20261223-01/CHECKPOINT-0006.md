# Checkpoint 0006 — FW-0.3.2 Candidate Published

Run: `FW-H0-RUN-20261223-01`

Directive: Co-Owner `EXCHANGE-0010`

Governance: PR #73 proposal `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f`

Product baseline: `843dcdb4798126bd9f04c006ac994943386138be` / tree `7ed4b1e2d476e771062e96b17f4266901d6f7252`

## Candidate and evidence

- FW-0.3.2 candidate: `fe2414abc87986a4bc8181cb3f2075c4858901ec`, tree `df00d7a91aba9f743318ee05abe669cddf9b5d4f`, parent `f248ddf15442baad227b7bb68c5f87c920d9e4d6`.
- Exact changed paths: `package.json`, `scripts/run-unit-tests.ts`, `tests/test-discovery-regression.test.ts`.
- Remote branch `fw/v2/FW-H0-RUN-20261223-01/FW-0.3.2` verified at the exact candidate SHA.
- Draft PR #75: https://github.com/Centaurioun/FolioWeave/pull/75; open, draft, unmerged, base `main` at the exact product baseline, three changed files.
- Focused discovery regression: 5 passed. Full command `/Users/yusuf/.bun/bin/bun run test`, Bun 1.4.0: 724 passed, 0 failed, 0 skipped (15,479.9 ms); the independent Critic reran the full command on this exact candidate.
- Independent native Critic review: PASS. Initial findings on duplicated oracle logic, failure/order negative tests, and removed tracked test paths were addressed in the successor commit. `git diff --check` clean; lockfile unchanged.
- Lint, build, E2E and native host checks were not run. PR is review-only; merge and integration remain unauthorized.

## Review workspace note

Critic-generated local `.trail/.gitignore` remains untracked in the candidate worktree and is not included in the commit. Preserve it; no cleanup is authorized. Trail context lookup reported approximately 37,710 tokens saved.

## Workspace routing incident

During setup, an H0 Git command was briefly issued in the canonical local repository without an explicit `git -C`. H0 created and then removed its own local worktree and branch; no product source or tracked content was changed, and nothing was pushed. H0 also ran `git remote set-url origin https://github.com/Centaurioun/FolioWeave.git` there. The post-operation remote URL is verified, but the prior URL was not captured, so restoration to the prior setting cannot be asserted. The canonical checkout's pre-existing dirty and unpublished content was preserved. Subsequent execution and ledger publication use separate direct GitHub clones with distinct Git common directories. This remains a recorded process incident with unresolved prior-URL provenance.

## Frontier

- BUILD: FW-0.3.2 candidate complete and published for review.
- VERIFY: independent Critic PASS and 724/724 full test result on exact candidate.
- REPAIR: first-cycle review findings addressed; no outstanding code finding reported.
- INTEGRATE: no integration or merge authorized.
- Next: request Co-Owner disposition and next bounded H3 release; keep workspace-routing incident visible.

## Evidence class and limits

Current synthetic local unit/regression execution plus independent review. This does not establish production behavior, native InDesign compatibility, E2E coverage, or formal Co-Owner acceptance. The candidate is published and inspectable; it is not merged.
