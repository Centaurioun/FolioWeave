# Consolidated Native Integration Milestone — Implementation Plan

**Status:** Offline implementation and independent review complete; latest hosted checks are tracked against the current PR head.
**Baseline:** `cccdfe5a0a33abebcc3d82f0aaf78021f21bccd4`.
**Scope authority:** `/goal` objective supplied for this milestone and repository `AGENTS.md`.

## Intent and boundaries

Complete the offline-testable remainder of Stage 0 transport readiness, Stage 1 identity compatibility, and the A4 read-only metadata-oracle contract foundation. Keep all Adobe/UXP behavior unmeasured until a separate owner-approved live session. Do not start InDesign or UXP, activate a live ticket, access private editorial files, import or save documents, export proofs, mutate native documents, or promote native proof.

Success means fail-closed offline behavior with strict bounded contracts, synthetic evidence only, full reproducible operator materials, passing deterministic tests/typecheck/build/E2E, clean privacy checks, and at most one focused unmerged PR. A live Adobe result is not an acceptance criterion for this offline milestone.

## Approaches considered

1. **Patch each track on its prior branch and merge them:** rejected because these are separate historical baselines and shared contract/server edits could reintroduce stale behavior.
2. **One isolated integration worktree with exclusive per-file ownership:** selected because `origin/main` was fetched to the exact requested baseline; a single owner can serialize the shared routes and integration while independent workers implement disjoint modules.
3. **Keep the whole milestone documentation-only:** rejected because synthetic offline gaps are testable and the objective explicitly requests deterministic implementation and contract tests.

## File ownership and work sequence

| Work | Owner | Files |
|---|---|---|
| Stage 0 session state and tests | Stage 0 worker | `src/server/native-discovery-session.ts`, `tests/native-discovery-session.test.ts` |
| Stage 1 host candidate guard regressions | Stage 1 worker | `tests/native-channel-candidate-static.test.ts`; candidate source only if a reproduced offline defect requires it |
| A4 shared bounds and metadata contracts | A4 worker | `packages/contracts/src/index.ts`, `packages/renderer-contracts/src/native-inspection.ts`, `tests/a4-native-oracle-foundation.test.ts` |
| HTTP integration, operator packet, integration report | Lead integration owner | `server.ts`, `tests/native-discovery-server.test.ts`, milestone docs |
| Independent review | Read-only reviewer | No implementation file writes |

Work order: reconcile the merged A3/A3.4/A3.5 evidence and specs; implement each owner-scoped slice with synthetic tests; integrate shared HTTP edges; review the complete diff; run the full local verification and privacy checks; create one unmerged PR and wait for final-head hosted checks.

## Six milestone-wide refinement cycles

1. **Authority and boundaries:** compare the requested scope with root AGENTS, the three merged reports, Native Ground Truth design, A4 extension and parallel-worker protocol. Keep live host facts unmeasured and retain the existing NO-GO.
2. **Stage 0 lifecycle:** check activation, expiry, revocation, restart, queue serialization, durable outcomes and privacy. Add a regression for status reads leaving expired sessions active; serialize and persist the terminal expiry.
3. **Stage 1 identity:** compare the UXP candidate with the server's exact path/state checks. Add negative tests for IDML-shaped unsaved/Untitled states, path aliases, getter errors and multiple documents; preserve no-coercion, no-retry, untrusted reporting.
4. **A4 contract foundation:** audit existing page/spread/geometry/story/frame/thread/overset contracts, then add bounded requests and synthetic-only font/link/master-override coverage with explicit capability availability.
5. **Integrated HTTP and operator recovery:** align status authorization with exact Host/Origin/Fetch Metadata; validate activation version formats; return bounded refusal classes; ensure malformed, timeout, restart and persistence uncertainty never become success or authorize retry.
6. **Independent adversarial review and release verification:** challenge shared boundaries, fix actionable findings, rerun focused and full checks, inspect privacy/diff state, recompute source hashes and wait for checks on the exact pushed head.

## Acceptance commands

```sh
npm test
npm run e2e
npm run lint
npm run build
git diff --check
```

Security and privacy acceptance additionally requires exact-path and malformed-input tests, no wildcard CORS, bearer absence from persistent state/logs, `git check-ignore -v .local`, empty `git ls-files .local`, no private assets in the diff, and independent security review. Hosted checks and GitGuardian are reported only from their final-head status.

## Stop conditions

Any ambiguity in source/derivative identity, a private asset staged or exposed, native mutation or proof promotion, a required weakening of global security/CORS, or inability to distinguish an uncertain outcome stops the relevant work. Exact UXP `Origin`, `Sec-Fetch-Site`, CORS/preflight, host/runtime versions, loaded plugin identity and native measurements remain **NOT MEASURED**. The live operator session requires separate owner authorization and is outside this implementation.
