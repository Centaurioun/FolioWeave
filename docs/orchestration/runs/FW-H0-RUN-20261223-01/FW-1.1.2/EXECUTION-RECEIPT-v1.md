# FW-1.1.2 Threat Fixture Execution Receipt v1

**Disposition:** EXECUTED — 15/15 PASS; task acceptance requested separately

**Controller run:** `FW-H0-RUN-20261223-01`

**Governance:** PR #73 proposal `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f`; Co-Owner EXCHANGE-0028, RUL-148–149

**Product baseline:** `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f` / tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`

## Exact execution identity

- Test-source candidate: `432162e5fd2639f21122febffe150b6e53199fcf`, tree `9c57178655687a20a209c16c8466b349eb2fd18a`.
- Test file: `tests/fw-native-authority-threat-qualification.test.ts`, Git blob `15a367b5cc19166a6f60f6badc292854977929f2`.
- Command: `./node_modules/.bin/tsx --test tests/fw-native-authority-threat-qualification.test.ts`.
- Runtime: Node `v26.12.1`; repository lockfile SHA-256 `652c7df732a1ae9874eaaa39ddebbddff4ebca86744150f700b505a546b85dc0`.
- Result: 15 tests, 15 passed, 0 failed, 0 cancelled, 0 skipped; 299 ms reported duration.
- Dependencies were already present in the assigned worktree (`node_modules`, 268 MiB). No install or lockfile change occurred. Bun was not available in the shell; the exact test used the checked-in local `tsx` binary directly.
- The independent Critic verified worktree, common Git directory, branch, HEAD, tree, pre/post status and independently executed the same command: 15 passed, 0 failed, 0 skipped.

## Case coverage and evidence class

All cases call existing production components with synthetic isolated state; none is a design-model-only or static-only test.

| Cases | Existing component exercised | Outcome |
| --- | --- | --- |
| TN01–TN04; positive control 1 | `LocalPairing` | Invalid/unconfigured or incorrect pairing, unknown/expired session rejection; valid synthetic session accepted until expiry |
| TN05–TN09, TN11; positive control 2 | `LocalApprovalStore` | Actor/scope/expiry/revocation/replay/malformed-scope rejection; exact synthetic scope verifies and consumes once |
| TN10; positive control 3 | `NativeJobStore` | Conflicting idempotency digest rejected; identical key and digest returns the original synthetic queued job |
| TN12 | `consumeTrustedResolvedNativeTarget` | Plain object rejected as an untrusted target capability |

This is current synthetic execution against production component implementations. It does not establish an integrated authenticated session → approval consumption → durable job admission → authenticated native host flow, nor any current native InDesign compatibility. No native application was launched.

## Remaining precision item

TN01’s title refers to a configured secret of invalid length, but its assertion currently constructs `LocalPairing` with an undefined secret. The 15/15 result is accurate for the implemented assertions. The independent Critic identified this title-to-assertion mismatch; no test file was changed in this execution package. Please adjudicate whether the mismatch requires a separately authorized fixture amendment before FW-1.1.2 acceptance.

The corrected proposed contract receipt remains a proposal: `docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-1.1.2/CONTRACT-RECEIPT-v1.md` at predecessor commit `4c4eb80c82128a6932c670506dbbe3fda93316dd`. It separates stable schema fingerprint from per-instance binding digest and labels `sourceArtifactId` / `resolvedTargetDigest` as proposed additions absent from current production approval scope. It does not claim end-to-end enforcement.

No production approval, authentication, job-store or native dispatch code was changed. This execution receipt records test evidence and requests Co-Owner disposition; it does not mark FW-1.1.2 accepted by itself.
