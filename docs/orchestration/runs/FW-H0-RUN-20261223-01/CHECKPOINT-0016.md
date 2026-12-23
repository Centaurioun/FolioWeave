# H0 Checkpoint 0016 — Scoped Artifact Acceptance and Native Threat Closure

Run: `FW-H0-RUN-20261223-01`
Authority: EXCHANGE-0030 / RUL-153–166.
Product baseline: `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f` / tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`.
Governance: PR #73 proposal `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f` / tree `e4646b76735e373e04616b8d93b577a0cd86c105`.

## Co-Owner rulings

- RUL-153 recognizes PRs #86/#87 at their reported and remotely observed heads.
- RUL-154 conditionally accepts the narrow artifact implementation, subject to exact-object reconciliation.
- RUL-155 conditionally accepts the scoped artifact-contract and Alternative B policy compatibility semantics. The qualified subset does not close full `C:FW-0.4.2>FW-5.3.1`, complete FW-5.1.1 taxonomy, `C:FW-4.1.2>FW-5.1.1`, or FW-5.3.1 H3.
- RUL-156 accepts FW-INTEGRATION-02 evidence provisionally, pending exact identity reconciliation.
- RUL-157 requires reconciling connector retrieval errors against Git refs and immutable objects.
- RUL-158 withholds all full H3 and full contract-edge acceptance.
- RUL-159 recognizes FW-1.1.2 component execution at its actual scope; RUL-160 authorizes the TN01 correction; RUL-161 requires the original threat crosswalk; RUL-162 authorizes missing synthetic design fixtures; RUL-163 withholds complete FW-1.1.2 acceptance.
- RUL-164 authorizes read-only speculative FW-1.3.1 preflight. RUL-165 recognizes checkpoint 0015. RUL-166 prohibits main merge, production approval implementation and native dispatch.

## RR01–RR10 exact-object reconciliation

| Gate | Evidence | Result |
|---|---|---|
| RR01 remote main | `git ls-remote`: main `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f` | PASS |
| RR02 remote product/integration refs | Product `f495bfd9ac6d094f809021c4bc9d45c622361422`; integration `7fed8f013b3b92f4c73f01f2086d3766405e09be` | PASS |
| RR03 objects, trees, parents | Product tree `0f3e3c01ca41a998467c8d9aba058f918b30ad0d`, parent `d1d44a7d3b27c5752f147076bf5d9d07d583fa2a`; integration same tree, ordered parents baseline then product candidate | PASS |
| RR04 baseline diff | Exactly `src/server/artifact-store.ts`, `tests/artifact-store.test.ts`, `tests/local-application-backup.test.ts` for product and integration | PASS |
| RR05 hosted workflows | Product run `51388773702` completed success; integration `51391129957`, job `158785748767`, completed success across deterministic install, Chromium, typecheck, unit/security/contract tests, build and browser regression | PASS |
| RR06 committed artifacts | Contract path `docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-0.4.2-artifact-group/C-FW-0.4.2-FW-5.3.1-v1.0.0-draft.2.json`; policy path `.../ALTERNATIVE-B-ARTIFACT-INTEGRITY-POLICY-v1.0.0-draft.1.json` at PR #83 commit `815098b5acb6832c773215e5859b18d5bb858bc5` | PASS |
| RR07 raw-byte fingerprints | Contract blob `452c103c27979eb40d0fa3889a98fbbcc0313021`, SHA-256 `646d49943c18b1a2524ce167ce6caf335d87b94a2105496ab9cb3b3ed90e00ce`; policy blob `61a700decd1599dde554b501c028b104717cd1a4`, SHA-256 `8780d3648ba0fe9ef7bb50e6f85133f49e474b9cd6ffaf109459506920f7b576` | PASS |
| RR08 matching receipts | Draft.2 producer/consumer and Alternative B producer/consumer receipts at the same PR #83 commit; PR description confirms corresponding exact digests and separate scope | PASS |
| RR09 durable acceptance mapping | Independent Critic reviewed the exact ruling, gates, evidence classes and remaining full-edge conditions; PASS | PASS |
| RR10 protection/readiness | Repository ruleset endpoint returned `[]`; branch-protection endpoint returned 403 `Resource not accessible by integration` to independent Critic. Current PR metadata for #86/#87 reports open Draft/unmerged and `mergeable=true`. Branch protection itself remains unverified | PARTIAL — RELEASE READINESS PENDING |

The GitHub connector initially failed to retrieve the exact #86 commit and anticipated contract filename. Authoritative `git ls-remote`, local immutable objects and `git ls-tree` resolved both discrepancies. The correct product SHA is `f495bfd9ac6d094f809021c4bc9d45c622361422`; an earlier report had one extra `1`. No candidate was reconstructed or rewritten. Independent Critic could not verify branch protection because the endpoint returned 403; this limitation supersedes the earlier H0-only report of an unprotected branch.

## Scoped artifact disposition

RR01–RR09 pass following independent review. Under RUL-154–156, the narrow implementation, scoped compatibility semantics and integration evidence are accepted at the qualified scope. Product candidate and integration candidate remain open Draft/unmerged. Full edge and full task exits remain open as specified above. RR10 is partial, so main release readiness remains pending. No main merge is authorized.

## FW-1.1.2 R3 evidence

The predecessor PR #81 receipt remains an immutable 15/15 historical result at test-source commit `432162e5fd2639f21122febffe150b6e53199fcf`; it is not rewritten. Under RUL-160–162, successor fixtures now separately test: undefined pairing secret, configured invalid-length secret, actor/session/approval checks, exact document and Story binding in a synthetic design model, stale target version, duplicate claims, crash-after-claim reconciliation, unknown-outcome retry blocking and altered authority/source bindings. Original threat requirements retain their identities in `FW-1.1.2/THREAT-REQUIREMENT-CROSSWALK-v1.md`.

Current task-local runs after authorized frozen install: production-component fixture file **16/16 PASS**; separate design-model fixture file **6/6 PASS**. Bun 1.4.0; `bun.lock` SHA-256 remained `652c7df732a1ae9874eaaa39ddebbddff4ebca86744150f700b505a546b85dc0`. The design model proves internal consistency only. It does not demonstrate production atomicity, persistence, crash recovery, an integrated authenticated host chain or native behavior. Independent Critic verification and a complete corrected authority-contract receipt remain required; FW-1.1.2 remains unaccepted.

## Successor preflight and current frontier

FW-1.3.1 (`FW-APPROVAL-CONSUMPTION-PREFLIGHT-01`) is authorized only for read-only speculative preparation. Inspect exact current approval/job stores, persistence, locking, transaction and crash windows, existing implementation paths and dependencies; assess whether a minimal recovery journal is needed without selecting infrastructure prematurely. Do not implement product code or dispatch to InDesign. FW-1.2.1/.2 and FW-1.3.2 remain unreleased.

Next: complete independent ledger review; finish FW-1.1.2 contract and fixture acceptance evidence; complete read-only FW-1.3.1 preflight; then request the separately authorized main-release decision as soon as its prerequisites are met. No main merge, native operation, Antigravity access or cleanup occurred.
