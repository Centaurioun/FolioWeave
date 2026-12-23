# Host Compatibility and Recovery Preflight — `FW-1.4.1`, `FW-1.4.2`, & `FW-1.5.1`

- **Workstream:** `FW-H0-RUN-20261223-01`
- **Preflight Task:** `FW-1.4.1` (*Preflight: Host compatibility, same-host exclusion, and recovery semantics*)
- **Hardening & Pilot Successors:**
  - `FW-1.4.2` (`packages/native-bridge/src/durable-host-lock.ts`, `packages/native-bridge/src/recovery-engine.ts`)
  - `FW-1.5.1` (`packages/native-bridge/src/native-publishing-engine.ts`, `tests/fw-native-publishing-e2e.test.ts`)
- **Execution Mode:** Static preflight audit + synthetic isolated worker tests only (**ZERO LIVE INDESIGN EXECUTION** — `nativeMutationEnabled: false`, `nativeCommandDispatches: 0`, `hostContacted: false`).

---

## 1. Host Identity & Approved Version Allowlist Policy

Adobe InDesign is a machine-wide singleton desktop host. Every lock acquisition and synthetic pilot run validates `hostIdentity` before touching disk or dispatching work:

1. **Identity Hygiene (`validateHostIdentity`):** Must be a non-empty, printable string (`<= 256` chars) with no control characters (`\u0000-\u001f`, `\u007f`) or NUL bytes.
2. **Allowlist Enforcement:** When `allowedHostIdentities` is supplied (default target in runner contracts: `Adobe InDesign 2026`), any unallowlisted host identity fails closed (`HOST_IDENTITY_NOT_ALLOWLISTED` / `ERR_HOST_IDENTITY_NOT_ALLOWLISTED`) with zero command dispatches.
3. **Cross-Host Mismatch Defense:** Stale locks whose `hostIdentity` does not match the caller's validated `hostIdentity` are refused (`reason: 'host-identity-mismatch'`) and require explicit reconciliation.
4. **Live Host Gate:** Unverified or unapproved live hosts remain disabled (`nativeMutationEnabled: false`, `nativeCommandDispatches: 0`) until `FW-1.6.1` Owner-gated live validation.

---

## 2. Same-Host Write Exclusion (`FW-06-004`)

`packages/native-bridge/src/durable-host-lock.ts` enforces strict cross-process, same-host write exclusion:

| Control | Implementation | Failure Mode |
|---|---|---|
| Machine-wide singleton path | `resolveMachineWideLockFilePath()` (`FOLIOWEAVE_HOST_LOCK_PATH` override or `<tmpdir>/folioweave-host-lock/native-indesign-host.lock`) | Prevents two worktrees from writing concurrently to the same host |
| Private non-symlink directory | `mkdir(..., { mode: 0o700 })` + `lstat` verifying `isDirectory() && !isSymbolicLink()` | `UNSAFE_HOST_LOCK_DIRECTORY` |
| Atomic exclusive creation | `open(..., O_CREAT \| O_EXCL \| O_WRONLY \| O_NOFOLLOW, 0o600)` + `fstat` (`isFile && nlink === 1`) + `fsync` (file + dir) | Rejects symlink races and hardlink aliasing |
| Existing-lock TOCTOU guard | `lstat` + `open(O_RDONLY \| O_NOFOLLOW)` + `fstat` (`dev`, `ino`, `nlink === 1`) before parsing JSON | `UNSAFE_HOST_LOCK_FILE` |
| Lock update guard (`_writeLockFile`) | `lstat` + `open(O_WRONLY \| O_TRUNC \| O_NOFOLLOW)` + `dev`/`ino`/`nlink === 1` match | `HostLockStateError` |
| Double-run / live PID collision | `probeProcessState(pid)` distinguishing `'alive'` (including `EPERM`), `'dead'` (`ESRCH`), and `'unknown'` | `HostLockConflictError` (`reason: 'active-owner'`); `'unknown'` fails closed as alive |

---

## 3. Stale-Lock, Crash & Unknown-Outcome Quarantine Semantics

1. **Dead-PID (`ESRCH`) Distinction:** Dead PIDs are distinguished explicitly from active (`alive`/`EPERM`) and unreadable (`unknown`) processes via `probeProcessState`. A dead PID or expired heartbeat **never** authorizes automatic lock theft or command replay (`reason: 'stale-dead-pid-barrier'` / `'stale-heartbeat-barrier'`).
2. **Corrupt / Unreadable Lock Files:** Invalid JSON, schema-invalid payloads, or unreadable lock files throw `CORRUPT_HOST_LOCK_FILE` (`HostLockStateError`) and are **never** overwritten or auto-deleted.
3. **Dispatched & Ambiguous Outcomes:** Locks in `dispatched`, `unknown-outcome`, or `reconciliation-required` cannot be cleared by caller `reconcileStaleLock` callbacks (`reason: 'dispatched-recovery-barrier'`). `withDurableHostLock` preserves the lock on disk when an error occurs in `dispatched` state.
4. **No Blind Retry (`recovery-engine.ts`):**
   - `assertNoAutoRetryAllowed(record)` blocks any retry when `barrierActive === true` or `state === 'UNKNOWN_RECOVERY_BARRIER'`.
   - `DurableRecoveryStore.recordTransition` forbids transitioning out of `UNKNOWN_RECOVERY_BARRIER` back to `PENDING`, `ACQUIRED`, or `EXECUTING`.
   - `DurableRecoveryStore.getJobRecord` and `getActiveBarrier` return `null` only on `ENOENT`; corrupt/unreadable JSON throws `CORRUPT_RECOVERY_RECORD` so active barriers are never silently forgotten.
   - `readMatchingStoppedLock` verifies `hostIdentity` validity and requires `probeProcessState(pid) === 'dead'`.
5. **Hash Preservation:** Source DOCX (`docxSha256`), derivative INDD (`expectedInddSha256`), and PDF proof (`expectedPdfSha256`) SHA-256 digests are persisted and re-verified on reconciliation and operator release.

---

## 4. `FW-1.5.1` Synthetic End-to-End Pilot Boundaries

`runSyntheticNativePublishingPilot` exercises the full fail-closed pipeline without contacting Adobe InDesign:

```text
approval check (active, unexpired, actor match, scope match)
  -> host-claim promotion guard (refuse unauthenticated host-observed -> native-app-verified)
  -> host allowlist check
  -> recovery barrier check (assertNoAutoRetryAllowed)
  -> source/materialization SHA-256 snapshot (before)
  -> durable host lock acquisition (FW-06-004)
  -> admission / dispatch hooks (ApprovalClaimJournal compatible)
  -> isolated synthetic readiness worker (O_NOFOLLOW, env: {}, hostContacted: false)
  -> source/materialization SHA-256 verification (after === before)
  -> deterministic SHA-256-digested evidence
```

### Mandatory Honest Evidence Fields
- `evidenceMode: 'synthetic-pilot-only'`
- `proofClassification: 'synthetic-mock-receipt'` (never `'native-app-verified'`)
- `nativeMutationEnabled: false`
- `nativeCommandDispatches: 0`
- `nativeLayoutVerified: false`
- `hostContacted: false`

### Owner-Gated Boundary (`FW-1.6.1`)
Passing `FW-1.4.1` / `FW-1.4.2` / `FW-1.5.1` proves host-lock exclusion, crash/timeout recovery barriers, approval/actor/scope gating, byte immutability, and honest synthetic evidence labeling. It does **not** authorize live Adobe InDesign mutation, AppleEvent dispatch, or native layout verification. Live execution remains strictly gated on **`FW-1.6.1` Owner approval**.
