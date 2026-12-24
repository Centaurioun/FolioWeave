# R51 modal observation consumer closure

Controller FW-H0-RUN-20261223-01. Rulings 50–51, Exchanges 0120 and 0122.

## Scope and evidence

Baseline `56b8083e4abf9a993464f2eb51c542702ac6adf1`, tree `c25ca34736602d1154c9c6a2b207519e644fc0aa`. Code candidate `6f365ef001a6b0dfe985d6a1672da9accb0d62cd`, tree `d5579383a9586c78db6b452df0d1e104b34a0c8e`. The following documentation commit records this receipt. No qualification manifest or historical recovery record was changed.

Adobe documents the read-only Boolean [Application.modalState](https://developer.adobe.com/indesign/uxp/dom/api/a/application/). The installed 2027 scripting dictionary also declares the read-only Boolean `modal state`. A bounded ExtendScript read returned `boolean:false`. An observed ExtendScript nested conditional produced an incorrect state label despite a false Boolean, so the runtime uses explicit conditional statements. This observation covers the documented InDesign application state. It does not establish absence of every OS-owned dialog.

A fresh read-only host preflight at 2026-12-24T19:11:46.699Z reported Adobe InDesign 22.0.1.10, zero documents, modalState false and explicit clear from indesign-dom-modal-state. No qualification document was opened. Modal-present, missing, exception, timeout and conflicting cases are synthetic regressions, with no live modal-present claim.

## Consumer and compatibility changes

- The runtime preserves unknown observations and rejects non-Boolean values. Missing or invalid document counts cannot establish an idle host. Mutation routes recheck the Boolean.
- The bridge validates the observation source, consistency, host identity, count and a 10-second freshness window. Legacy ambiguous responses cannot clear a live gate.
- Publishing rechecks after acquiring the host lease and again after the durable hook. Each IPC result is exclusively reserved before dispatch; existing or empty results and runtime errors cannot establish success.
- A preflight with an uncertain result retains the lease and recovery barrier. The narrowly identified preflight-only case requires a stopped owner, matching explicit operator quiescence proof including the lock's host identity, and a fresh clean host observation. Release independently checks the host and lock. This does not bypass the separate EXECUTING path for document operations.
- New recovery receipts retain observation provenance and time. Historical receipts remain unchanged. A historical sealed proof is never sufficient for post-dispatch release without the existing fresh live check. No new native helper or accessibility permission is required.

## Builder–Critic ledger

All six critics used isolated GPT-6 Luna Medium contexts, read-only. Scores reflect their actual reports. The final verification is a distinct read-only review.

| Cycle | Candidate | Critic | Finding and response |
|---|---|---|---|
| 1 | 0327154 | Mendel, 6/10 | Invalid document count and mutation routes could appear clear. Guarded runtime routes and collection, added VM tests. |
| 2 | 123165e | Fermat, 8/10 | Sealed recovery evidence lacked provenance. Added source/time, lifecycle and consumer regressions. |
| 3 | 1f0256a | Gauss, 6/10 | Repeated preflight collided with exclusive IPC files. Added separate dispatch step and real runner boundary test with fake spawn. |
| 4 | 5af1025 | Huygens, 7/10 | Recovery retries reused IPC paths. Added unique probe names and retry regression. |
| 5 | 73e0339 | Bohr, 9/10 | No high finding in inspected paths. Preserved code for the next review. |
| 6 | 73e0339 | Dalton, 6/10 | Unknown preflight lease and stale result risks. Reserved result paths, tracked uncertainty and retained the barrier. |

The separate final verifier found a recovery dead end at 6156634. The subsequent correction at 6f365ef adds a narrowly bound preflight-only recovery path. A fresh final recheck by Harvey passed the inspected static paths at 6f365ef. Both timeout gates have synthetic reconciliation and release regressions with explicit operator proof. No live recovery or document dispatch was performed.

## Verification

At code candidate 6f365ef, `npm test` passed 973/973, `npm run lint` passed, `npm run build` passed, and `npm run e2e` passed 24/24. `trail check` reported no conflicts and three items worth a look. The live host check was read-only. Native qualification remains suspended and one attempt remains reserved. These results do not establish document rendering or PDF fidelity.

Local log SHA-256 values for the final code candidate

- Tests `3bb2a6f21d99ee7465bcee463b2af87314a6ce5f0334fdede4d57ba8c16d90d9`
- Typecheck `e935c3fe7f82f07e65c4a236fa40847582eb06f29fc2ca9459685d8c64dc18c9`
- Build `dfdca8278a91423c8a06d2b5d78b0862452b5af06c34030c2998c86a55ef535e`
- Chromium `80dfdd54dd619e48f33bf2e239efbedc1da7a8110230bc2b073fcb95b3f62d0b`
- Read-only host `79333d4078cc2b1d9f78050a7e929aacc7fb366d27e0291dc9d17cd881823ec8`

Co-Owner acceptance, integration, and qualification-baseline rebinding remain required. Preserve the accepted R42 composition, frozen artifacts, authority configuration, stores and historical recovery evidence.
