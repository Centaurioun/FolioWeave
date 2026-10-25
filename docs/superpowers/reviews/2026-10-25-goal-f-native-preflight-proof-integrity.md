# Goal F — Native Preflight & Proof Integrity Review

**Scope:** Synthetic-only audit contract and proof-attestation foundation.

**Base:** `3aba9c8879aad912f2b52ed92e3cf72fe3dd6d15`.

## Delivered contract boundary

- `native-audit.ts` defines six exact check states, ten required check categories, strict per-check source/derivative evidence identity, profile/inspection versions, measurements and category-specific units, capability availability, occurrence counts, coverage, severity/blocking, and explicit unavailable reasons.
- The audit evaluator returns `preflight-clear` only when all category checks pass, native evidence is authenticated by an injected verifier, and identity, coverage, capability, and value constraints hold. It deliberately has no `press-ready` result.
- `proof-attestation.ts` distinguishes source proof, structural approximation, native-produced-unreviewed, and native-app-verified. The native promotion path requires job success, matching native document/profile, exact audit/source/derivative identity, independently verified host/audit/artifact evidence, complete preflight, export preset metadata, and approval bound to output SHA.
- Trust callbacks default to absent/false and exceptions fail closed. This branch provides callback contracts and synthetic wiring tests only; it supplies no authenticating implementation.

## Verification boundary

All tests use synthetic IDs and SHA-shaped strings. No Adobe InDesign session, UXP/JSX, private IDML/INDD/DOCX/PDF, licensed fonts, or real export was opened or used. The positive promotion test uses callbacks that always return true solely to exercise the interface wiring; it does not establish authentic host evidence, verifier security, or native proof validity.

## Refinement history

See the eight evidence-driven cycles in `docs/superpowers/plans/2026-10-25-goal-f-native-preflight-proof-integrity.md`. The independent initial review identified and prompted correction of schema-only native readiness, weak measurement typing, standalone `press-ready` wording, and review authentication. The read-only follow-up reported no remaining blocker or important issue. It did not run tests or validate actual trust providers.

## Final verification

- `./node_modules/.bin/tsx --test tests/native-audit-contract.test.ts tests/native-proof-attestation.test.ts` — PASS, 18 tests, 0 failures.
- `npm test` — PASS, 333 tests, 0 failures.
- `npm run lint` — PASS (`tsc --noEmit`).
- `npm run build` — PASS. Vite reports the built JavaScript chunk is above 500 kB; no bundle-size configuration was changed.
- `git diff --check` — PASS.
- GitHub CI for implementation commit `3d12b4249a84aec8deff5b3d2f5afeb73ba41b9f`: two `Typecheck, Unit/Contract Tests & Production Build` runs passed (55s and 1m5s); `GitGuardian Security Checks` passed. Both action runs reported on PR #21.
- Scope review confirmed no edits to shared contracts, UI, server/repository, CI, IDML or DOCX modules. The original dirty checkout remains separate from this branch/worktree.

## Independent work and review

- Two read-only explorers worked concurrently; one independent code reviewer completed an initial review plus two scoped follow-ups. All delegated agents used GPT-6 Luna Medium. No implementation edits were delegated.
- Initial review findings (audit authenticity, measurement semantics, output-bound review labeling and authenticated review identity) were corrected. The final reviewer reported no remaining blocker or important finding.
- Reviewer did not run tests or native tools. The tests and final verification above were run by the lead in the isolated worktree.

## Current limits and dependencies

- No live InDesign host, private document, licensed font, native export, UXP, JSX, or ExtendScript was used.
- Real overset, font substitution, link freshness, effective DPI, profile/print compatibility, unsupported native constructs, native Story ledger comparison, export preset correctness, host identity, and complete native coverage still require authenticated live-host observations.
- The host, audit, artifact-provenance, and human-review callbacks are trust seams only; no production verifier implementation or authorization policy exists in this slice. Promotion tests use synthetic callbacks that return `true` to exercise gate wiring only and provide no authenticity evidence.
- No user-facing route, persistence model, UI, or artifact-store wiring was added.
- Next hard dependencies: trusted verifier implementations for the four callback domains, separately authorized live-host validation on derivatives, and follow-on integration work after the native authorization gate.

## Delivery

- Branch: `goal/f-native-preflight-2026-10-25`.
- Base: `3aba9c8879aad912f2b52ed92e3cf72fe3dd6d15`.
- Implementation commit: `3d12b4249a84aec8deff5b3d2f5afeb73ba41b9f`.
- Pull request: [#21](https://github.com/Centaurioun/FolioWeave/pull/21), open against `main`; no merge is authorized.
- A documentation-only follow-up commit records final delivery and CI evidence.
