# Independent Co-Owner Review — Ruling 01 Disposition & Remediation Specification

**Target candidate:** `76ed8aa5dd1556d0f75b4d718b04256ab266532f` (tree `81ec1701c9a4dd7f350ff569006f2caeff7edf4f`)
**Worktree:** `<LAB_WORKTREES>/integration-wave3`
**Verification mode:** Strictly read-only static inspection of source, CLI entrypoints, and existing tests. No Adobe InDesign execution, no private corpora accessed, no repository files modified.

---

## Executive Summary

| ID | Area | Severity | Disposition | Core Evidence |
|---|---|---|---|---|
| **R01** | Native authorization boundary | P1 | **CONFIRMED** | `executeNativePublishingPipeline` & `runNativePublishingCli` bypass `ApprovalClaimJournal` / `admitApprovedNativeOperation` and rely on env-var HMAC (`FOLIOWEAVE_APPROVAL_HMAC_KEY`) + CLI `--approval` JSON + hardcoded `semanticContext`. |
| **R02** | Signed approval source binding | P1 | **CONFIRMED** | `NativePublishingApproval` signs only 6 fields (`operationId`, `documentFingerprint`, `targetStoryId`, `expectedVersion`, `planVersion`, `approvedAt`). `sourceDocxSha256`, `jobId`, `actorId`, `outputDir`/`runDir`, `templateInddPath`, `pdfExportPreset`, `expiresAt` are all unsigned. |
| **R03** | Publishing directory confinement | P1 | **CONFIRMED** | `ensureSafePublishingDirectory()` does not confine caller-supplied `outputDir` to `publishingRoot`, does not validate `runId` against traversal/separators, and runs `mkdir` without `lstat` symlink/ownership/mode checks on ancestors or target. |
| **R04** | Durable invocation claim consistency | P2 | **CONFIRMED** | `claimDurableNativeInvocation()` creates two separate `O_EXCL` files (`job-*.json`, `approval-*.json`) with no atomic commit, no rollback/reconcile state, and crash windows before claim 2 and before `DurableRecoveryStore.recordTransition(..., 'PENDING')`. |
| **R05** | Durable host lock hardening | P2 | **CONFIRMED** | `acquireDurableHostLock()` omits `lockDir` `uid`/mode/ancestor-symlink checks; `release()` and `reconcileStaleLock` unlink without `(dev, ino, lockId)` verification; `withDurableHostLock()` can mask the original error if `unknown-outcome` transition fails. |
| **R06** | Native reopen verification | P2 / pilot | **CONFIRMED** | `native-publishing-engine.ts:438` hardcodes `verifyReopen: false` despite `indd-derivative-service.ts` already supporting `verifyReopen?: boolean` and `reopenVerified: boolean`. Receipt does not expose `reopenVerified`. |

---

## Detailed Findings & Remediation Specifications

### R01 — Native Authorization Boundary (P1) — **CONFIRMED**

#### Evidence
- **Server-owned admission path (already implemented, fails closed):**
  - `server.ts:1471–1530`: `POST /api/operations/admit` enforces `hasSameOriginLoopbackRequest`, rejects caller-supplied `actorId`, authenticates via `localPairing`, rejects unrecognized body keys, and calls `admitApprovedNativeOperation()`.
  - `src/server/approval-claim-journal.ts:1416`: `admitApprovedNativeOperation()` enforces lock order `claims.writer-lock -> approval.writer-lock -> jobs.writer-lock`, binds `sessionIdentity.actorId`, checks `requestDigest` / `bindingDigest` / `operationDigest` / `resolvedTargetDigest`, consumes approval single-use, and creates a durable `NativeJobRecord`.
- **Bypass in live publishing engine & CLI:**
  - `packages/native-bridge/src/native-publishing-engine.ts:87–97, 213–218`: `executeNativePublishingPipeline()` does not accept or verify an `ApprovalClaimRecord`, `claimId`, or `NativeJobRecord`. Instead, it checks `process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY` via `verifyNativePublishingApproval()`.
  - `packages/native-bridge/src/native-publishing-engine.ts:361`: `approvedSet.add(request.approval!.operationId)` promotes the HMAC-verified `operationId` into `effectiveContext.approvedOperationIds` without any link to `ApprovalClaimJournal`.
  - `tools/native-inspector/run-native-publishing-engine.ts:116–142`: `runNativePublishingCli()` loads a raw JSON file from `--approval <path>`, hardcodes `semanticContext` (`fingerprint: 'fp-target-doc-live'`, `activeStoryIds: new Set([targetStoryId])`, `expectedVersion: 1`, `currentPlanVersion: 1`), and fabricates `jobId: \`job-${runId}\``.

#### Affected Contracts & Existing Tests
- Contracts: `FW-0.4.2`, `FW-1.1.2` (`C:FW-0.4.2>FW-1.1.2`, `NC01–NC10`), `FW-1.3.1` (`C:FW-0.4.2>FW-1.3.1`).
- Existing tests:
  - `tests/fw-approval-consumption-runtime.test.ts` (covers `admitApprovedNativeOperation` and HTTP `/api/operations/admit`).
  - `tests/native-publishing-e2e.test.ts` (uses `FOLIOWEAVE_APPROVAL_HMAC_KEY` + synthetic `approval(...)` helper).
  - `tests/fw-native-publishing-e2e.test.ts` (covers `runSyntheticNativePublishingPilot`, not `executeNativePublishingPipeline`).

#### Minimal Remediation Design
- **`packages/native-bridge/src/native-publishing-engine.ts`:**
  - Introduce an admission binding interface `AdmissionClaimBinding` (carrying `claimId`, `jobId`, `approvalId`, `actorId`, `requestDigest`, `bindingDigest`, `operationDigest`, `resolvedTargetDigest`, `sourceArtifactId`, `sourceSha256`) and a verifier callback/port (avoiding a hard import cycle into `src/server/`).
  - Require a verified server-issued `AdmissionClaimBinding` in `job_admitted` state for live native execution; update `tests/native-publishing-e2e.test.ts` to supply the binding verifier cleanly.
  - Never promote `approvedSet.add(...)` unless the exact scope + `jobId` + `sourceDocxSha256` match the verified claim/approval.
- **`tools/native-inspector/run-native-publishing-engine.ts`:**
  - Remove hardcoded `fingerprint: 'fp-target-doc-live'`, `activeStoryIds: new Set([targetStoryId])`, and `jobId: \`job-${runId}\`` fallback defaults for live execution.
  - Refuse live dispatch when no server-admitted claim/approval store reference is supplied (fail closed with `ONAY_GEREKLI` / `ERR_ADMISSION_CLAIM_REQUIRED`).
- **Tests:** Add negative tests proving `executeNativePublishingPipeline` and `runNativePublishingCli` refuse un-admitted HMAC-only approvals and mismatched `jobId`/story/version/fingerprint claims, while keeping `/api/operations/admit` `nativeMutationEnabled: false` invariant untouched.

---

### R02 — Signed Approval Source Binding (P1) — **CONFIRMED**

#### Evidence
- `packages/native-bridge/src/native-publishing-engine.ts:71–79`:
  ```ts
  export interface NativePublishingApproval {
    readonly operationId: string;
    readonly documentFingerprint: string;
    readonly targetStoryId: string;
    readonly expectedVersion: number;
    readonly planVersion: number;
    readonly approvedAt: string;
    readonly signature: string;
  }
  ```
- `packages/native-bridge/src/native-publishing-engine.ts:81–85`: `approvalScope()` signs only those 6 fields via raw `JSON.stringify({...})` (not canonical UTF-8 NFC JSON).
- `packages/native-bridge/src/native-publishing-engine.ts:216, 231`: `verifyNativePublishingApproval()` runs **before** `verifyAndHashRegularFile(request.docxPath)`. Therefore `sourceDocxSha256` is not even computed when verifying the approval.
- Unsigned / unbound fields:
  - `jobId`
  - `actorId`
  - `sourceDocxSha256`
  - `templateInddPath` / `templateInddSha256` (when provided)
  - `outputScope` (`outputDir` / `allowedFolder` / `runDir`)
  - `operation` & `pdfExportPreset`
  - `expiresAt` (hardcoded 15-minute window from `approvedAt` at line 93)
- Note: `invocationDigest` (`native-publishing-engine.ts:238–248`) already hashes `jobId`, `sourceDocxSha256`, `templateInddPath`, etc., confirming these fields are available at invocation time.

#### Affected Contracts & Existing Tests
- Contracts: `FW-1.1.2` (`CANONICALIZATION-SPEC-v1.md`, `NC01–NC10`), `FW-1.3.1`.
- Existing tests: `tests/native-publishing-e2e.test.ts:16–36, 51–80` (signed approval helper creates only the 6 fields).

#### Minimal Remediation Design
- **`packages/native-bridge/src/native-publishing-engine.ts`:**
  - Move `verifyAndHashRegularFile(request.docxPath)` (and `verifyAndHashRegularFile(request.templateInddPath)` when present) **before** `verifyNativePublishingApproval()`.
  - Extend `NativePublishingApproval` and `approvalScope()` to include and bind:
    - `jobId`, `actorId`, `operationId`, `operation` (e.g. `'native-publish'`),
    - `sourceDocxSha256`, `templateInddSha256` (`null` when omitted),
    - `documentFingerprint`, `targetStoryId`, `expectedVersion`, `planVersion`,
    - `outputScope` (canonical publishing root / authorized output directory),
    - `approvedAt`, `expiresAt`.
  - Canonicalize the signed payload deterministically with sorted keys (reusing `canonicalizeUtf8NfcJson` from `packages/contracts/src/index.ts`).
  - Verify `nowMs >= Date.parse(approvedAt)` and `nowMs < Date.parse(expiresAt)` with finite timestamps and a bounded max lifetime (fail closed on missing/invalid/expired/future timestamps).
  - Bind `invocationDigest` to the exact signed `expiresAt` and `outputScope`.
- **`tools/native-inspector/run-native-publishing-engine.ts`:**
  - Ensure CLI never silently substitutes a generated synthetic DOCX when an approval binds a specific `sourceDocxSha256`.
- **Tests:** Update `approval()` helper in `tests/native-publishing-e2e.test.ts` and add focused negative tests for each tampered field: `sourceDocxSha256`, `jobId`, `actorId`, `outputScope`, `templateInddSha256`, `targetStoryId`, `expectedVersion`, `planVersion`, `expiresAt`, and signature byte mutation.

---

### R03 — Publishing Directory Confinement (P1) — **CONFIRMED**

#### Evidence
- `packages/native-bridge/src/native-publishing-engine.ts:190–208`:
  ```ts
  const effectiveRunId = runId ?? `publish-${Date.now().toString(16)}-${randomUUID().slice(0, 8)}`;
  const targetDir = outputDir ? path.resolve(outputDir) : path.join(publishingRoot, effectiveRunId);
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  return await realpath(targetDir);
  ```
- Defects:
  1. **Unconfined `outputDir`:** Caller-supplied `outputDir` bypasses `publishingRoot` (`<workspaceRoot>/.local/artifacts/publishing`) completely. Any writable absolute path is created and returned.
  2. **Unvalidated `runId`:** `runId` is passed directly into `path.join(publishingRoot, effectiveRunId)` with no check against `..`, `/`, `\`, control/NUL characters, or empty strings.
  3. **Symlink / ownership / permission gaps:** `mkdir(..., { recursive: true, mode: 0o700 })` follows existing symlinks and does not verify `lstat()` on ancestor directories or `targetDir` for `!isSymbolicLink()`, `isDirectory()`, `uid === process.getuid?.()`, and `(mode & 0o077) === 0`. (Contrast with `verifySafeRunDirectory` / `assertNoSymlinkAncestors` already present in `packages/native-bridge/src/appleevent-runner.ts:227–288`.)
  4. **CLI calls before validation:** `tools/native-inspector/run-native-publishing-engine.ts:106` calls `ensureSafePublishingDirectory(workspaceRoot, args.outputDir, runId)` directly with unsanitized CLI arguments before verifying approval.

#### Affected Contracts & Existing Tests
- Contracts: Repository `AGENTS.md` §1.2 (immutable sources & new artifact filenames), §1.6 (path traversal checks), `FW-1.4.1` runner sandbox directory invariants.
- Existing tests: `tests/native-publishing-e2e.test.ts` (line 76 passes `outputDir: path.join(tempDir, 'output-artifacts')`, which is inside `workspaceRoot: tempDir` **but outside** `.local/artifacts/publishing`).

#### Minimal Remediation Design
- **`packages/native-bridge/src/native-publishing-engine.ts`:**
  - Validate `runId` against a strict safe identifier regex (`/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/`, rejecting `..`, `/`, `\`, NUL/control chars).
  - Verify `publishingRoot` and created ancestors (`.local`, `.local/artifacts`, `.local/artifacts/publishing`) with `lstat` (no symlinks, directory, `uid === currentUid`, `(mode & 0o077) === 0`).
  - Confine `outputDir` inside the canonical `publishingRoot` (or an explicitly configured `authorizedOutputRoot` option; never allow escaping via `..` or symlinks). Verify `path.relative(authorizedRoot, canonicalTarget)` does not start with `..`, equal `''`, or be absolute.
  - Check pre-existing `targetDir` with `lstat` + `realpath` equality, `!isSymbolicLink()`, `isDirectory()`, `uid === currentUid`, and `(mode & 0o077) === 0`.
- **`tools/native-inspector/run-native-publishing-engine.ts`:**
  - Validate `--approval` and authorization **before** calling `ensureSafePublishingDirectory` or writing a synthetic DOCX.
  - Do not pass any `authorizedOutputRoot` override from CLI so CLI `--output-dir` is always strictly confined to `<workspaceRoot>/.local/artifacts/publishing`.
- **Tests:** Update `tests/native-publishing-e2e.test.ts:76` to use `path.join(tempDir, '.local', 'artifacts', 'publishing', 'output-artifacts')` and add negative tests for `runId` traversal (`../escape`, `a/b`, `a\\b`, NUL), `outputDir` outside `publishingRoot`, symlinked ancestor/target, and group/world-writable pre-existing directory (`0o755`/`0o777`).

---

### R04 — Durable Invocation Claim Consistency (P2) — **CONFIRMED**

#### Evidence
- `packages/native-bridge/src/native-publishing-engine.ts:157–188` (`claimDurableNativeInvocation`):
  - Writes `job-<sha256(jobId)>.json` with `O_CREAT | O_EXCL` (lines 167–186).
  - Then in a second loop iteration writes `approval-<sha256(operationId)>.json` with `O_CREAT | O_EXCL`.
- `packages/native-bridge/src/native-publishing-engine.ts:249–259`:
  - `await claimDurableNativeInvocation(...)` runs **before** `await recoveryStore.recordTransition(request.jobId, 'PENDING', ...)`.
- Crash / failure windows:
  1. **Claim 1 succeeded, Claim 2 failed (`EEXIST` or crash):** `job-*.json` is left permanently on disk as an orphan with no `approval-*.json` and no `DurableRecoveryStore` record.
  2. **Both claims succeeded, crash before `PENDING` record:** Both claim files permanently block replay, while `recoveryStore.getJobRecord(jobId)` is `null` — `reconcileJob()` cannot inspect or clear the job.
  3. **Directory hygiene gap:** `claimDurableNativeInvocation` checks `claimsDirectory` mode/symlink (line 162) but omits `uid === process.getuid?.()` and ancestor symlink checks on `lockDirectoryPath`.

#### Affected Contracts & Existing Tests
- Contracts: `FW-1.3.1` (`CRASH-WINDOW-RECOVERY-TABLE.md`, `INV-R1..INV-R7`).
- Existing tests: `tests/native-publishing-e2e.test.ts:219–238` (cross-worktree shared job ID test).

#### Minimal Remediation Design
- **`packages/native-bridge/src/native-publishing-engine.ts`:**
  - Verify `lockDirectoryPath` and `claimsDirectoryPath` have no symlink ancestors, are owned by `process.getuid?.()`, and have `(mode & 0o077) === 0`.
  - Wrap the two-key claim (`job`, `approval`) with rollback on **pre-dispatch** `claim 2` failure: if creating `approval-*.json` throws `EEXIST` (or any error), unlink the just-created `job-*.json` only after verifying its `(dev, ino)` and `requestDigest` match the current attempt.
  - Persist the `PENDING` durable record with matching `requestDigest` so crash window #2 is observable and distinguishable from an active/dispatched job.
  - Once **R01** routes live execution through `ApprovalClaimJournal` (`claims.writer-lock`), the server-owned hash-chained claim journal is the authoritative atomic single-use store; the file-based claim store acts only as a local defense-in-depth fence.
- **Tests:** Add fault-injection tests for reused `operationId` with fresh `jobId` (no orphan `job-*.json`), throw between claim 1 and claim 2, and throw after claims before `PENDING`.

---

### R05 — Durable Host Lock Hardening (P2) — **CONFIRMED**

#### Evidence
- **`packages/native-bridge/src/durable-host-lock.ts`:**
  1. **Lock directory checks incomplete (`acquireDurableHostLock`, lines 309–315):** Only checks `dirStat.isDirectory() && !dirStat.isSymbolicLink()`. Omits `dirStat.uid === process.getuid?.()`, `(dirStat.mode & 0o077) === 0`, and ancestor symlink checks. Default path `path.join(tmpdir(), 'folioweave-host-lock', ...)` (line 284) lives under shared `/tmp`.
  2. **Unconditional `unlink` in `release()` (`durable-host-lock.ts:175`):** `await unlink(this._lockFilePath).catch(() => undefined)` does **not** verify `(dev, ino, nlink, lockId)` before unlinking (unlike `_writeLockFile()` at lines 181–204 and `releaseReconciledHostLock()` at `recovery-engine.ts:710–734`). Handle does not capture initial `(dev, ino)` when created.
  3. **Stale-lock reclamation race (`acquireDurableHostLock`, lines 409–419):** When `options?.reconcileStaleLock` returns `true`, line 412 performs `await unlink(lockFilePath).catch(() => undefined)` without verifying the file still matches `(dev, ino, lockId)`. Two concurrent callers can both observe the same stale lock; caller B can unlink caller A's newly acquired live lock.
  4. **Error masking in `withDurableHostLock()` (`durable-host-lock.ts:475–492`):** If `lock.state === 'dispatched'` and `lock.transitionState('unknown-outcome')` throws inside `catch`, `finally` calls `lock.release()`, which throws `HostLockStateError` and masks the original error.
  5. **Positive finding (already fail-closed):** `release()` refuses `dispatched` / `unknown-outcome` / `reconciliation-required` (lines 149–154); `acquireDurableHostLock()` refuses `reconcileStaleLock` on those states (lines 393–400); `recovery-engine.ts:110–143, 697–744` properly verify `lstat`, `O_NOFOLLOW`, `dev`/`ino`, `nlink === 1`, `jobId`, `lockId`, and `probeProcessState`.

#### Affected Contracts & Existing Tests
- Contracts: `FW-1.3.1`, `FW-1.4.1`, `FW-1.5.1`.
- Existing tests: `tests/native-durable-host-lock.test.ts`, `tests/native-recovery-engine.test.ts`, `tests/fw-native-publishing-e2e.test.ts`.

#### Minimal Remediation Design
- **`packages/native-bridge/src/durable-host-lock.ts`:**
  - Verify `lockDir` via `lstat`: `isDirectory()`, `!isSymbolicLink()`, `uid === process.getuid?.()`, `(mode & 0o077) === 0`, and no symlink component in `lockDir`'s path (without rejecting OS-owned sticky `/tmp`).
  - Record `(dev, ino)` in `DurableHostLockHandle` on creation (from `handle.stat()`).
  - In `DurableHostLockHandle.release()`, before `unlink()`, verify via `lstat` + `O_NOFOLLOW` + read that `(dev, ino, nlink === 1)` and `payload.lockId === this._payload.lockId` still match; otherwise throw `HostLockStateError` and do **not** unlink.
  - In `acquireDurableHostLock()`'s `reconcileStaleLock` branch, before `unlink()`, re-verify via `lstat` + `O_NOFOLLOW` + read that `(dev, ino, nlink === 1)` and `lockId` still match `existingPayload`; otherwise retry/throw `HostLockConflictError` instead of unlinking.
  - In `withDurableHostLock()`, avoid letting `release()` overwrite the primary error when `lock.state` is still `'dispatched'` / `'unknown-outcome'` / `'reconciliation-required'`.
- **Tests:** Add negative/race tests in `tests/native-durable-host-lock.test.ts` for permissive/symlink `lockDir`, swapped inode/`lockId` on `release()`, concurrent `reconcileStaleLock`, and error preservation in `withDurableHostLock()`.

---

### R06 — Native Reopen Verification (P2 / Pilot Qualification) — **CONFIRMED**

#### Evidence
- `packages/native-bridge/src/native-publishing-engine.ts:438`: hardcodes `verifyReopen: false`.
- `packages/native-bridge/src/indd-derivative-service.ts:19, 120–139`: already supports `verifyReopen?: boolean`, dispatches `open-target-document` with `stepName: 'reopen-indd-derivative'`, and returns `reopenVerified: boolean`.
- `tests/native-indd-derivative-save.test.ts:40`: already verifies `verifyReopen: true`.
- **Hidden hazard when enabling `verifyReopen: true`:** At `native-publishing-engine.ts:424–440`, `nativeDocId` is still open during `produceEditableInddDerivative()`. Calling `open-target-document` inside `indd-derivative-service.ts` may open a second document handle (leaving `postCloseCount !== 0` at Step F) unless tracked and closed cleanly. `NativePublishingEngineReceipt.derivativeIndd` (`native-publishing-engine.ts:122–127`) also omits `reopenVerified: boolean`.

#### Affected Contracts & Existing Tests
- Contracts: Pilot qualification / native-produced derivative verification (`FW-1.5.1`).
- Existing tests: `tests/native-indd-derivative-save.test.ts`, `tests/native-publishing-e2e.test.ts`.

#### Minimal Remediation Design
- **`packages/native-bridge/src/native-publishing-engine.ts`:**
  - Add `readonly verifyReopen?: boolean` to `NativePublishingEngineOptions` (defaulting to `true` for live native qualification).
  - Add `readonly reopenVerified: boolean` to `NativePublishingEngineReceipt.derivativeIndd`.
  - Pass `verifyReopen` through to `produceEditableInddDerivative()` and ensure any reopened handle is tracked and closed cleanly so `postCloseDocumentCount === 0` holds.
- **Tests:** Extend `tests/native-publishing-e2e.test.ts` to verify `receipt.derivativeIndd.reopenVerified === true` with `postCloseDocumentCount === 0`, plus a negative test where `reopen-indd-derivative` fails and records `UNKNOWN_RECOVERY_BARRIER`.

---

## Disjoint File Ownership Map (for parallel `teamwork_implementer` milestones)

| Milestone | Findings | Owned Files (disjoint) |
|---|---|---|
| **M1 — Publishing Engine & CLI Authorization/Binding/Confinement/Claims/Reopen** | R01, R02, R03, R04, R06 | `packages/native-bridge/src/native-publishing-engine.ts`, `tools/native-inspector/run-native-publishing-engine.ts`, `tests/native-publishing-e2e.test.ts` |
| **M2 — Durable Host Lock Hardening** | R05 | `packages/native-bridge/src/durable-host-lock.ts`, `tests/native-durable-host-lock.test.ts` |
| **Optional M3 — Reopen Handle Cleanup (only if host opens a 2nd handle)** | R06 follow-up | `packages/native-bridge/src/indd-derivative-service.ts`, `tests/native-indd-derivative-save.test.ts` |

*No overlap between M1 and M2; they can run in parallel. `src/server/approval-claim-journal.ts`, `server.ts`, and `packages/native-bridge/src/recovery-engine.ts` require no changes for this wave.*
