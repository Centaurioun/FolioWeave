# H0 Checkpoint 0017 — FW-1.1.2 R3 Review and FW-1.3.1 Preflight

Run: `FW-H0-RUN-20261223-01`
Recorded: 2026-12-23 17:42 UTC
Authority: EXCHANGE-0030 / RUL-159–166
Product baseline: `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f` / tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`.

## FW-1.1.2 R3 correction, review and publication

- Exact test-source candidate: `b4f26ee3ce30c9686fdd0f29db0fb3ed9cbdf525`, tree `76e8b4ed56fb004c227fff5234152a0e94b9c5b4`.
- Candidate branch `fw/v2/FW-H0-RUN-20261223-01/FW-NATIVE-AUTHORITY-THREAT-QUALIFICATION-01-R2` contains the isolated changes; a pre-existing untracked `.trail/cache/` directory was preserved.
- The crosswalk now maps original TN01 (no configured secret) and TN02 (wrong configured secret) separately. Configured invalid-length secret is explicitly supplemental. The design-model test title now identifies in-memory state and does not claim a durable crash simulation.
- Builder ran `./node_modules/.bin/tsx --test tests/fw-native-authority-threat-qualification.test.ts` (**16/16**) and `./node_modules/.bin/tsx --test tests/fw-native-authority-design-model.test.ts` (**6/6**); `git diff --check` passed. An independent Critic verified exact test-source identity, independently reran both commands with the same results, and returned PASS.
- Execution receipt v2 is at `docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-1.1.2/EXECUTION-RECEIPT-v2.md`, source blob `4f0bc9dbdf9267151bbdfdf8935770a8b12d60c3` as committed in the publication candidate below. The receipt binds test-source commit `b4f26ee3...`, distinguishes Builder and Critic evidence, and preserves the limitation to component checks plus a synthetic model.
- Publication candidate commit: `b460a89d030603cd4be4d4ee1ec6c9439912e229`, tree `483d09378fde950d5731c40f94b199db0bac0bb4`, parent `b4f26ee3ce30c9686fdd0f29db0fb3ed9cbdf525`. It was pushed as a fast-forward to the existing PR #81 head branch. `git ls-remote` confirmed exact remote head `b460a89d030603cd4be4d4ee1ec6c9439912e229`; GitHub PR metadata confirms PR #81 remains open, Draft and unmerged.
- Independent Critic reviewed receipt v2 at its exact candidate and reran the referenced suites on exact source candidate `b4f26ee3...`; receipt review PASS. The Critic verified the crosswalk, evidence classes, publication caveat, and no-native/no-merge boundary.
- This is not full FW-1.1.2 acceptance. The integrated authenticated session → approval consumption → durable job → authenticated host flow, production atomicity, cross-process uniqueness, crash durability, restart recovery and native behavior remain unproven. `C:FW-0.4.2>FW-1.1.2` remains proposed/unaccepted.

## FW-1.3.1 read-only speculative preflight

Preflight evidence is in `FW-1.3.1-APPROVAL-CONSUMPTION-PREFLIGHT-01.md`. Its governance object is `TASK-CATALOG.json` at proposal commit `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f`, tree `e4646b76735e373e04616b8d93b577a0cd86c105`, blob `4b3198db82134bd52ecb6a82852c67a923fc024d`.

Static facts at product baseline `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f`:

- `LocalApprovalStore.consume()` checks actor, exact scope, expiry, revocation and prior consumption, writes a consumed snapshot before returning. The store documents serialization within one instance and unsupported multi-process access.
- `server.ts` creates/revokes approvals and `/api/operations/validate` calls `verify()`. No production `approvalStore.consume()` call was found in `server.ts`; read-only verification is not consumption or job admission.
- `NativeJobStore.create()` provides idempotency by request digest and durable append; recovery moves ambiguous active host/worker states to reconciliation. Consumed-approval lineage verification happens when attaching lineage to a succeeded job, not in one atomic consume-and-create operation.
- `local-inspector.ts` rejects unauthenticated claimed host-observed evidence.

The exact edge `C:FW-0.4.2>FW-1.3.1` exists in the proposed catalog. No matching producer/consumer contract receipt or fingerprints were found. A proposed `FW-0.4.2>FW-1.1.2` receipt is a different edge and cannot be substituted. The preflight proposes future receipt paths and negative scenarios; its stable `schemaFingerprint` and per-instance `bindingDigest` are explicitly undefined pending agreement and computation.

No product code, tests, dependencies, schemas, native apps or product branches were changed for FW-1.3.1. The evidence is static only. Any FW-1.3.2 implementation or native dispatch still requires separate authority.

## Next frontier

1. Obtain independent Critic review of the ledger successor and FW-1.3.1 preflight record.
2. Request Co-Owner disposition for the proposed FW-1.3.1 successor evidence/contract and, independently, the outstanding main-release decision once its stated prerequisites are ready. No main merge or native operation is authorized.
