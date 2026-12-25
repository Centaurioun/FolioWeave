# Offline Proof Bundle Verifier — Temporary Risk-Acceptance Waiver

## 1. Status and Scope

- **Decision:** Keep `packages/renderer-contracts/src/offline-proof-bundle.ts` and `tests/fw-qc-offline-bundle.test.ts` unchanged (**no code changes**).
- **Baseline HEAD:** `c6e644f7d07546173fe8bef410967950529b704a` (`Centaurioun/FolioWeave`, `main`).
- **Baseline CI Reference:** GitHub Actions run `51702023617` passed `4/4` steps (`lint`, `test`, `build`, `e2e`) in synthetic/offline contract scope only. No live Adobe InDesign host execution occurred, and local `bun` tests were not run during the static audit.
- **Remediation Count:** `0` of `4` active trust-boundary bypasses mitigated under this waiver.
- **Waiver Status:** **Pending explicit stakeholder sign-off — temporary, non-gating scope only.**

> **Mandatory Prohibition:** `verifyOfflineProofBundle` — and specifically `verifyOfflineProofBundle(...).nativeLayoutVerified` — **must not** be used to enforce [AGENTS.md](../../AGENTS.md) Invariant 4 (Honest Proof & Renderer Labelling) or to gate print release / handoff until Option 1 or Option 2 is implemented and verified.

---

## 2. Active Trust-Boundary Bypasses (Status Quo)

Leaving `packages/renderer-contracts/src/offline-proof-bundle.ts` unchanged preserves four unmitigated trust-boundary gaps that allow a crafted offline proof bundle to return `{ valid: true, nativeLayoutVerified: true }`:

| # | Location | Bypass Description |
|---|---|---|
| 1 | `packages/renderer-contracts/src/offline-proof-bundle.ts:L638-L718` | **No external host or cryptographic trust callback:** `verifyOfflineProofBundle` accepts no external trust verifier and returns `nativeLayoutVerified: blockers.length === 0 && bundle.nativeLayoutVerified` (`L712`) from self-asserted JSON fields and an unkeyed, self-recomputable SHA-256 `bundleDigestSha256`. |
| 2 | `packages/renderer-contracts/src/offline-proof-bundle.ts:L206-L218` | **Missing cross-field preflight invariants:** `PrintVisualPreflightReportSchema` is a plain `.strict()` object without `.superRefine()` validation, so `overallStatus: 'PASS'` passes schema validation even when `nativePdfBinaryAvailable: false`, `blockingFailures` is non-empty, or individual checks have status `FAIL`. |
| 3 | `packages/renderer-contracts/src/offline-proof-bundle.ts:L226-L248`, `L403-L428` | **Unguarded preflight `PASS` without native PDF binary:** In `evaluatePrintVisualPreflight`, `bleed` (`L226-L248`) and `effective-image-resolution` (`L403-L428`) emit `PASS` even when `nativePdfBinaryAvailable: false`, unlike `color-cmyk-icc`, `pdf-ua-tags`, and `pdf-ua-alt-text` (`L251-L352`). |
| 4 | `packages/renderer-contracts/src/offline-proof-bundle.ts:L524-L565`, `L698-L701` | **Unbound `humanReview.proofKind` and artifact role:** `refineOfflineProofBundle` (`L547-L565`) does not require `bundle.humanReview.proofKind === bundle.proofKind` or `artifact.role === 'derivative'` when matching `humanReview.artifactSha256`. At `L698-L701`, `verifyOfflineProofBundle` passes `bundle.humanReview.artifactSha256` to `verifyHumanEditorialReviewRecord` with no `proofKind` check. |

### Trust Asymmetry Across `packages/renderer-contracts`

- **Fail-closed verifiers:** `evaluateProofAttestation` (`packages/renderer-contracts/src/proof-attestation.ts:L124-L182`) and `evaluateNativeAuditReport` (`packages/renderer-contracts/src/native-audit.ts:L240-L268`) require external trust callbacks (`ProofTrustContext`, `NativeAuditTrustContext`) and fail closed when absent.
- **Fail-open verifier (waived here):** `verifyOfflineProofBundle` fails open on self-asserted JSON and an unkeyed SHA-256 digest.

---

## 3. Documented Failure and Abuse Scenarios

1. **Crafted forged offline bundle:** An adversary or faulty producer sets `proofKind: 'native-app-verified'`, `rendererKind: 'native-indesign'`, and `nativeLayoutVerified: true`; injects a contradictory `preflight` object with `overallStatus: 'PASS'` and `nativePdfBinaryAvailable: false`; attaches an approved `humanReview` bound to a `source` artifact; recomputes the unkeyed SHA-256 `bundleDigestSha256`; and receives `{ valid: true, nativeLayoutVerified: true }`.
2. **Downstream print operator false-green signal:** Any operator or automated gate relying on `verifyOfflineProofBundle(...).nativeLayoutVerified` would receive a false green signal with no warning that native binaries were absent or that host evidence was never authenticated.

---

## 4. Invariant Violation, Caller Audit, and Test Blind Spot

- **Invariant 4 violation:** Retaining the current verifier leaves an active breach of [AGENTS.md](../../AGENTS.md) (`L14-L17`, Invariant 4: Honest Proof & Renderer Labelling) for offline proof bundle verification.
- **Current-HEAD caller audit (`c6e644f7d07546173fe8bef410967950529b704a`):**
  - `verifyOfflineProofBundle` is defined in `packages/renderer-contracts/src/offline-proof-bundle.ts:L638`, re-exported from `packages/renderer-contracts/src/index.ts:L11`, and invoked **only** in `tests/fw-qc-offline-bundle.test.ts` (`L251`, `L278`, `L286`, `L295`, `L306`, `L390`).
  - No production server route, CLI, or downstream print release gate currently calls `verifyOfflineProofBundle` or consumes `verifyOfflineProofBundle(...).nativeLayoutVerified`.
  - `buildProductionOfflineProofBundle` in `src/server/production-output.ts:L251-L324` is likewise only called in `tests/fw-qc-offline-bundle.test.ts:L384` and constructs structural bundles with `proofKind: 'approximate-structural-idml'`, `rendererKind: 'structural'`, and `nativeLayoutVerified: false`.
- **CI / unit test blind spot:** `tests/fw-qc-offline-bundle.test.ts:L209-L395` only exercises `approximate-structural-idml` bundles with `nativeLayoutVerified: false`. No negative tests verify forged `nativeLayoutVerified: true` claims, contradictory preflight internals, mismatched `humanReview.proofKind`, or non-derivative review bindings. Green CI runs therefore **do not** certify offline bundle trust-boundary enforcement.

---

## 5. Temporary Acceptance Criteria, Sunset, and Rollback

### Conditions Required to Hold This Waiver

1. Stakeholders explicitly record why the trust-boundary bypass is accepted temporarily (zero immediate engineering cost while offline bundles remain non-gating).
2. Stakeholders confirm that **no downstream release gate or print handoff workflow** trusts `verifyOfflineProofBundle(...).nativeLayoutVerified`.
3. Any new caller attempting to wire `verifyOfflineProofBundle` into a release gate, UI verification badge, or native proof workflow is **blocked** until Option 1 or Option 2 is implemented.

### Rejection / Exit Criteria

- **Immediate rejection:** If stakeholders require [AGENTS.md](../../AGENTS.md) Invariant 4 enforcement on offline proof bundles — or before any native proof workflow launches — this waiver is **rejected** in favor of Option 1 or Option 2.
- **Retirement alternative:** The waiver may only remain permanent if offline proof bundles are retired before any native proof workflow launches.

### Rollback

- No code rollback is needed because no code changes are made to `packages/renderer-contracts/src/offline-proof-bundle.ts` or `tests/fw-qc-offline-bundle.test.ts`.
- Reversing this decision requires scheduling Option 1 or Option 2 in a follow-up implementation task.

---

## 6. Evidence Sources

- `packages/renderer-contracts/src/offline-proof-bundle.ts:L206-L248`, `L403-L428`, `L524-L565`, `L638-L718`
- `packages/renderer-contracts/src/proof-attestation.ts:L124-L182`
- `packages/renderer-contracts/src/native-audit.ts:L240-L268`
- `AGENTS.md:L14-L17`
- `tests/fw-qc-offline-bundle.test.ts:L209-L395`
- `src/server/production-output.ts:L251-L324`
- GitHub Actions CI run `51702023617` at HEAD `c6e644f7d07546173fe8bef410967950529b704a` (`4/4` synthetic/offline steps)
