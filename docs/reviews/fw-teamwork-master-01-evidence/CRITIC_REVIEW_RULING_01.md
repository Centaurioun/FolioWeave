# Independent Security Critic Review — Co-Owner Ruling 01 Remediations (R01–R06)

**Reviewer role:** Independent read-only security Critic
**Worktree:** `<LAB_WORKTREES>/integration-wave3` (`fw/tw/integration-wave3`)
**Base commit:** `76ed8aa5dd1556d0f75b4d718b04256ab266532f`
**Reference spec:** `<USER_HOME>/.gemini/antigravity/brain/cd9a5395-933e-4cee-b0c8-05b07e4def97/RULING_01_DISPOSITION_AND_SPEC.md`
**Mode:** Strictly read-only static audit. No files modified, no commits made, no Adobe InDesign execution, no private corpora accessed.

---

## Executive Verdict Summary

| Finding | Scope | Verdict | Notes |
|---|---|---|---|
| **R01** | Native authorization boundary | **PASS** | `AdmissionClaimBinding` + `admissionClaimVerifier` required before `approvedSet.add()`; CLI removes hardcoded `semanticContext` / `jobId` defaults and fails closed without `--claim`, verifier, `--context`, `--job-id`, `--docx`. Minor defense-in-depth note below. |
| **R02** | Signed approval source binding | **PASS** | Source DOCX & optional template INDD hashed **before** approval verification; all 13 required fields canonically signed via `canonicalizeUtf8NfcJson` with `timingSafeEqual` and bounded expiry (`MAX_APPROVAL_LIFETIME_MS = 15m`). Minor note on `pdfExportPreset`. |
| **R03** | Publishing directory confinement | **PASS** | Strict `SAFE_RUN_ID_REGEX` + `..` check; `outputDir` confined inside `<workspaceRoot>/.local/artifacts/publishing`; `lstat`, `uid`, `(mode & 0o077) === 0`, and `realpath` equality enforced. Minor ordering note in CLI. |
| **R04** | Durable invocation claim consistency | **CONCERN** | Rollback verifies `(dev, ino, nlink === 1, requestDigest)` via `O_NOFOLLOW`, `PENDING` records `requestDigest`, and dir ownership/mode checks are strict. **However**, `assertNoSymlinkAncestors()` in `native-publishing-engine.ts:336-354` does **not** allow macOS root-owned `/var -> /private/var` or `/tmp -> /private/tmp` symlinks, so default `resolveMachineWideLockFilePath()` will fail on macOS when `FOLIOWEAVE_HOST_LOCK_PATH` is unset or un-realpathed. |
| **R05** | Durable host lock hardening | **PASS** | Cross-platform safe on Linux (`ubuntu-latest` `/tmp`) and macOS (`/var` -> `/private/var`, `/tmp` -> `/private/tmp`, root-owned only). `release()` and `reconcileStaleLock` verify `(dev, ino, nlink === 1, lockId)` via `O_NOFOLLOW` before unlinking. `withDurableHostLock()` preserves primary errors. |
| **R06** | Native reopen verification | **PASS** | `verifyReopen` defaults to `true`, surfaced as `receipt.derivativeIndd.reopenVerified`. Step F closes any second reopened handle so `postCloseDocumentCount === 0`. No false native-qualification claim. |
| **Tests** | Test integrity | **PASS** | Existing assertions preserved; new tests genuinely exercise real negative paths, race conditions, and rollback guarantees without stubbing/skipping. |

**Overall Verdict:** **PASS WITH 1 ACTIONABLE CONCERN (R04 macOS system symlink handling)**
No P1 blockers remain. One narrow, concrete macOS compatibility defect exists in R04 (`native-publishing-engine.ts:336-354`), plus three minor non-blocking hardening/ordering notes listed below.

---

## Per-Finding Audit Details

### R01 — Native Authorization Boundary (`PASS`)
- **`packages/native-bridge/src/native-publishing-engine.ts:204-243` (`verifyAdmissionClaimBinding`):** Fails closed with `ERR_ADMISSION_CLAIM_REQUIRED` when either `binding` or `verifier` is missing. Requires `binding.state === 'job_admitted'`, non-empty `claimId`, `approvalId`, `requestDigest`, `bindingDigest`, `operationDigest`, `resolvedTargetDigest`, and `sourceArtifactId`, and checks exact equality of `jobId`, `actorId`, `operationId`, `sourceSha256`, `documentFingerprint`, `targetStoryId`, `expectedVersion`, `planVersion`, and `outputScope` before invoking `await verifier(binding, context)`.
- **`packages/native-bridge/src/native-publishing-engine.ts:545-561, 728`:** `approvedSet.add(request.approval!.operationId)` executes only after both `verifyNativePublishingApproval(...)` and `verifyAdmissionClaimBinding(...)` succeed.
- **`tools/native-inspector/run-native-publishing-engine.ts:163-204`:** Hardcoded `fingerprint: 'fp-target-doc-live'`, `activeStoryIds`, synthetic DOCX substitution, and `job-${runId}` fallback are all removed. Direct CLI invocation without `options.admissionClaimVerifier` fails closed with `ERR_ADMISSION_CLAIM_REQUIRED`.
- **Minor non-blocking note:** `AdmissionClaimBinding` does not carry `templateInddSha256` for local cross-checking prior to calling `verifier` (though `context.templateInddSha256` is passed to `verifier`).

### R02 — Signed Approval Source Binding (`PASS`)
- **`packages/native-bridge/src/native-publishing-engine.ts:538-545`:** `verifyAndHashRegularFile(request.docxPath)` and (when present) `verifyAndHashRegularFile(request.templateInddPath)` execute **before** `verifyNativePublishingApproval(...)`.
- **`packages/native-bridge/src/native-publishing-engine.ts:134-150` (`approvalScope`):** Uses `canonicalizeUtf8NfcJson` and canonically signs all 13 required fields: `jobId`, `actorId`, `operationId`, `operation`, `sourceDocxSha256`, `templateInddSha256`, `documentFingerprint`, `targetStoryId`, `expectedVersion`, `planVersion`, `outputScope`, `approvedAt`, `expiresAt`.
- **`packages/native-bridge/src/native-publishing-engine.ts:152-202` (`verifyNativePublishingApproval`):** Verifies exact field matches, `operation === 'native-publish'`, non-empty `actorId`, finite timestamps, `expiresAtMs > approvedAtMs`, `expiresAtMs - approvedAtMs <= MAX_APPROVAL_LIFETIME_MS` (15 minutes), `nowMs >= approvedAtMs`, `nowMs < expiresAtMs`, 64-char hex signature, and constant-time comparison (`timingSafeEqual`).
- **`packages/native-bridge/src/native-publishing-engine.ts:582-598` (`invocationDigest`):** Binds `outputScope`, `expiresAt`, `templateInddSha256`, `actorId`, `operation`, `approvalSignature`, and `claimId`.
- **Minor non-blocking note:** `pdfExportPreset` is not included in `approvalScope` or `invocationDigest` (all 13 fields specified for R02 are bound).

### R03 — Publishing Directory Confinement (`PASS`)
- **`packages/native-bridge/src/native-publishing-engine.ts:116, 310-320` (`assertValidRunId`):** Validates against `/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/` and explicitly rejects `..`.
- **`packages/native-bridge/src/native-publishing-engine.ts:356-389` (`resolveConfinedOutputPath`):** Resolves `workspaceRoot` via `realpath`, defaults `canonicalAuthorizedRoot` to `<workspaceRoot>/.local/artifacts/publishing`, and rejects any `targetDir` whose relative path is empty, starts with `..`, or is absolute.
- **`packages/native-bridge/src/native-publishing-engine.ts:466-520` (`ensureSafePublishingDirectory`):** Walks and creates `.local`, `.local/artifacts`, `.local/artifacts/publishing`, and each relative segment with `mode: 0o700`, calling `assertPrivateNonSymlinkDirectory()` (`lstat`, `!isSymbolicLink()`, `isDirectory()`, `uid === currentUid`, `(mode & 0o077) === 0`) at each step, then verifies `realpath(targetDir) === targetDir` and re-checks containment.
- **`tools/native-inspector/run-native-publishing-engine.ts:208`:** Does not pass any `authorizedOutputRoot` override, so CLI `--output-dir` is strictly confined to `<workspaceRoot>/.local/artifacts/publishing`.
- **Minor non-blocking note:** `runNativePublishingCli` creates `runDir` via `ensureSafePublishingDirectory` at line 208 after verifying *presence* of `--approval`, `--claim`, verifier, `--docx`, `--context`, and `--job-id`, but before `executeNativePublishingPipeline` validates the approval HMAC signature and runs `admissionClaimVerifier`. Moving `ensureSafePublishingDirectory` inside `executeNativePublishingPipeline` (or validating before creating `runDir`) would avoid leaving an empty confined directory on rejected signatures/claims.

### R04 — Durable Invocation Claim Consistency (`CONCERN`)
- **Actionable defect (`packages/native-bridge/src/native-publishing-engine.ts:336-354, 423`):**
  `assertNoSymlinkAncestors()` rejects **every** symlink component along `lockDirectoryPath`. On macOS, `tmpdir()` returns `/var/folders/...`, where `/var` is a root-owned symlink to `/private/var` (and `/tmp` is a root-owned symlink to `/private/tmp`). Consequently, when `FOLIOWEAVE_HOST_LOCK_PATH` is unset (defaulting to `path.join(tmpdir(), 'folioweave-host-lock', 'native-indesign-host.lock')`) or points to an un-realpathed `/var/...` or `/tmp/...` path, `claimDurableNativeInvocation()` will throw `NATIVE_JOB_CLAIM_STORE_UNSAFE: symlink ancestor is forbidden (/var)`.
  Tests did not catch this because every test in `tests/native-publishing-e2e.test.ts` called `await realpath(await mkdtemp(...))`.
  **Fix:** Mirror R05's root-owned macOS system symlink helper (`isAllowedSystemDirSymlink` from `durable-host-lock.ts:94-103`) inside `assertNoSymlinkAncestors()` (or share it).
- **Verified positive controls:**
  - `claimDurableNativeInvocation()` (`lines 421-464`) validates both `lockDirectoryPath` and `claimsDirectoryPath` with `assertPrivateNonSymlinkDirectory()` (`uid === currentUid`, `(mode & 0o077) === 0`, `!isSymbolicLink()`, `isDirectory()`).
  - `rollbackCreatedClaims()` (`lines 391-419`) walks created claims in reverse, verifies `lstat` + `open(..., O_RDONLY | O_NOFOLLOW)` + `(dev, ino, nlink === 1)` + `requestDigest === entry.requestDigest` before `unlink()`, and never masks the primary error.
  - `recoveryStore.recordTransition(request.jobId, 'PENDING', ...)` (`lines 601-614`) persists `details.requestDigest = invocationDigest` alongside `operationId` and `claimId`.

### R05 — Durable Host Lock Hardening (`PASS`)
- **`packages/native-bridge/src/durable-host-lock.ts:94-173`:** `isAllowedSystemDirSymlink()` allows only `darwin` root-owned `/tmp -> /private/tmp` and `/var -> /private/var`, keeping Linux (`ubuntu-latest` `/tmp`) and all user/attacker symlinks strictly rejected. `verifySafeLockDirectory()` enforces `assertNoUnsafeSymlinkPrefix`, `lstat`, `isDirectory()`, `!isSymbolicLink()`, `uid === process.getuid()`, `(mode & 0o077) === 0`, and normalized `realpath` equality.
- **`packages/native-bridge/src/durable-host-lock.ts:175-225, 296-336, 525`:** Handle records `_fileIdentity = { dev, ino }` on creation. `release()` calls `verifyLockFileIdentityAndLockId()` (`lstat` + `O_NOFOLLOW` + `fstat` + `nlink === 1` + `lockId` match) before unlinking and throws `HostLockStateError` without unlinking on `'mismatch'` or `'unsafe'`.
- **`packages/native-bridge/src/durable-host-lock.ts:620-644`:** `reconcileStaleLock` re-verifies `(dev, ino, nlink === 1, lockId)` against `observedIdentity` and `existingPayload.lockId` before unlinking; throws `HostLockConflictError` on any change.
- **`packages/native-bridge/src/durable-host-lock.ts:663-695`:** `withDurableHostLock()` preserves the primary error even if `transitionState('unknown-outcome')` throws, and skips `release()` while in `dispatched` / `unknown-outcome` / `reconciliation-required`.

### R06 — Native Reopen Verification (`PASS`)
- **`packages/native-bridge/src/native-publishing-engine.ts:97, 272, 746, 813, 939`:** `verifyReopen` option defaults to `true`, is passed to `produceEditableInddDerivative()`, and is surfaced as `receipt.derivativeIndd.reopenVerified`.
- **`packages/native-bridge/src/native-publishing-engine.ts:747-758, 850-873`:** `derivativeRunner` captures the reopened handle ID/path from `reopen-indd-derivative`; Step F closes the primary handle and, if `reopenedHandleRef.current && postCloseCount > 0`, safely closes the reopened handle so `postCloseDocumentCount === 0` holds.
- Tests use `createMockExtendScriptHost()` honestly with no claim that mock reopen equals live native InDesign qualification.

---

## Test Integrity Summary
- `tests/native-publishing-e2e.test.ts` (1116 lines): Existing security and lifecycle assertions are preserved intact. Added tests genuinely exercise R01 (missing binding, missing verifier, 4 field mismatches), R02 (11 tampered fields/timestamps/signature mutation), R03 (5 `runId` traversal patterns, outside `outputDir`, symlinked target, `0o755` dir, symlinked ancestor), R04 (reused `operationId` rolls back orphan `job-*.json`), R06 (`reopenVerified === true` + `postCloseDocumentCount === 0`, and failed `reopen-indd-derivative` recording `UNKNOWN_RECOVERY_BARRIER`), and CLI fail-closed behavior.
- `tests/native-durable-host-lock.test.ts` (553 lines): Existing tests preserved intact. Added 6 R05 tests covering `0o755`/`0o777` `lockDir`, symlinked `lockDir`/ancestor, inode swap on `release()`, in-place `lockId` swap on `release()`, concurrent `reconcileStaleLock` race, and primary error preservation in `withDurableHostLock()`.

---

## Addendum — Follow-Up Independent Critic Re-Verifications (Final Ruling 01 Verdict: `PASS`)

Following the initial Ruling 01 remediation review above, three targeted follow-up fixes were independently re-verified read-only:

| Follow-Up Item | Commit | Scope | Independent Critic Verdict |
| --- | --- | --- | --- |
| **R04 macOS system-symlink fix (`isAllowedSystemDirSymlink`)** | `5766002` | `native-publishing-engine.ts` | **`PASS`** |
| **R05 `ENOENT` TOCTOU retry (lock file unlinked between `lstat` and `open`)** | `6298476` | `durable-host-lock.ts` | **`PASS`** |
| **Atomic temp + `fsync` + `rename` in `releaseReconciledHostLock` & bounded lock race retries** | `f90253f` | `recovery-engine.ts`, `durable-host-lock.ts` | **`PASS`** |

### Final Consolidated Ruling 01 Critic Verdict (`f90253ffc26bf670edab30a0d8b662c7b9f79f9e`)

- **R01:** `PASS`
- **R02:** `PASS`
- **R03:** `PASS`
- **R04:** `PASS` (after macOS `isAllowedSystemDirSymlink` fix)
- **R05:** `PASS` (including `db3ecf4`, `6298476` `ENOENT` TOCTOU, and `f90253f` atomic rename + bounded retries)
- **R06:** `PASS`
- **Test Integrity:** `PASS`
- **Overall Ruling 01 Verdict:** **`PASS` across R01–R06** (hosted CI green on `f90253f`: `push` [`51440191489`](https://github.com/Centaurioun/FolioWeave/actions/runs/51440191489/job/158955219978), `pull_request` [`51440201144`](https://github.com/Centaurioun/FolioWeave/actions/runs/51440201144/job/158955254857)).
