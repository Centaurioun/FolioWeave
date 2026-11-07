# Offline issue-planning integration and Design DNA disposition

Base: `ab938f999c0799dce09c4cb075d7f835bc53569e`. Integrated source: #48 `f35a2a8e779d45bf175d07cc67bb734f4719fc88`.

## Reconciled boundary

PR #48 is independently usable offline and deliberately duck-types its optional Design DNA provider; it does not import Package 5. Main's existing native contracts plus the additive planner contracts are retained by one coordinator. PR #41 is **NEEDS_FOCUSED_FIX**, withheld from this integration: executable source inspection reproduced missing page bounds becoming A4 (595.28 × 841.89 pt) and empty typography becoming Minion Pro 10/14 pt plus 22 pt headline. Review also found fabricated relative slots/constant confidence, unsupported support counts, input-order era assumptions, unused style definitions and page-boundary whitespace concerns. These are internal correctness blockers, not merely missing native evidence. No real Design DNA calibration corpus was accessed or invented; calibration is **BLOCKED-NOT-TESTED**.

PR #34 is replaced by #48's classification implementation, not an ancestor merge or identical behavior: legacy source/traceability/fields/coverage/uncertainty shapes remain, image ambiguity and mismatched-ledger refusal remain tested; the expanded classifier adds section roles, byline, tables/references, Unicode guards and explicit refusals. Generic Normal body classification changed deliberately; migration is not a claim of bit-for-bit legacy equivalence. Retain #34 open for owner disposition; do not stack its duplicate module onto #48.

## Six bounded review cycles

1. Requirements/main: preserved deterministic ~20-article planning and existing native/recovery baseline. No Package 2/3 development.
2. Architecture/contracts: reconciled optional provider boundary against #41; withheld fabricated extraction rather than accepting false provenance. Maintained no-match and proposed-plan lifecycle.
3. Security/editorial integrity: independent review found metadata-shaped hashes could claim verified provenance. Offline providers have no authenticated artifact receipt or source-byte verification authority, so all recommendations remain inferred/unassigned and require review; approved library metadata cannot confirm an article-to-Story binding. No native measurement claims.
4. Negative tests: reproduced three failing cases, then fixed section min/max budgets against actual scheduled heuristic ranges, out-of-range locked positions with explicit invalid diagnostics, and SHA-shaped declarations pretending to verify sources. Updated inherited expectations that previously promoted fabricated approved metadata. Focused planner suite: **60 passed**.
5. Integrated verification: Bun 1.4.0 frozen unchanged lock, Node 22.23.3; full suite **561 passed / 0 failed / 0 skipped**; lint, build and **18 Chromium E2E passed**. Estimates remain `heuristic-unmeasured`; no native page fit/real corpus/performance benchmark was run. Deterministic 20-article cases provide only a small synthetic performance sanity check.
6. Independent review: nonimplementing GPT-6 Luna Medium reviewer reviewed combined source, found the issues above and was asked to re-review the minimal remediations. Exact-head hosted CI/GitGuardian and final reviewer result must be checked before owner merge review.

## Remaining scope

Package 5 requires a focused availability/provenance model and actual coordinate-backed slot extraction before its PR can be accepted. Package 6 offline proposal foundation is implemented here; real native fit and authenticated source receipts remain unavailable. This PR does not certify or approve layouts or modify publications. Human owner controls merge and any separately scoped native acceptance.
