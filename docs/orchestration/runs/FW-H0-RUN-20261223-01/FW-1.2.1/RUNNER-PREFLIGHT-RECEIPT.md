# Runner Preflight Receipt — `FW-1.2.1` & `FW-1.2.2` Boundary

- **Workstream:** `FW-H0-RUN-20261223-01`
- **Preflight Task:** `FW-1.2.1` (*Preflight: Bounded runner adapter*)
- **Hardening Successor:** `FW-1.2.2` (*Synthetic runner sandbox hardening*)
- **Contract Edges Checked:**
  - `C:FW-0.4.2>FW-1.2.1` (`schemaFingerprint`: `0e63eb8a35300b84181c81fd932bf30c87ea45c643ed2bd3d66e04bd055abe48`)
  - `C:FW-0.4.2>FW-1.2.2` (`schemaFingerprint`: `00abcca3a705b1660e2bd2f53641c07d40876b9059bb846218430d77f076ab15`)
  - `C:FW-0.4.2>FW-1.1.2` / `C:FW-1.1.2>FW-1.2.1` gate (`schemaFingerprint`: `86a1c8372beee339ff99e92e84245b12f0d9ccc1949ae2e1342078ceb85811bf`)
- **Execution Mode:** Static preflight audit + synthetic child-process stubs only (**ZERO LIVE INDESIGN EXECUTION** — no Adobe InDesign process was launched, probed, or contacted, and no live `osascript` was invoked against a real InDesign instance).

---

## 1. Module Surface Map (`appleevent-runner.ts` & `synthetic-readiness-worker.ts`)

### 1.1 `packages/native-bridge/src/appleevent-runner.ts`
| Symbol | Role | Sandbox / Trust Boundary |
|---|---|---|
| `DEFAULT_WORKSPACE_ROOT` | Repository root resolved from `import.meta.url` | Anchors `DEFAULT_HOST_RUNTIME_JSX_PATH` |
| `DEFAULT_HOST_RUNTIME_JSX_PATH` | `<root>/tools/native-inspector/extendscript/folioweave-host-runtime.jsx` | Must pass regular single-link non-symlink verification (`verifyAndHashRegularFile`) and `.jsx` extension check |
| `DEFAULT_INDESIGN_APP_NAME` | `'Adobe InDesign 2026'` | Default macOS AppleEvent target application name; shared with `durable-host-lock.ts` (`hostIdentity` default) |
| `DEFAULT_OSASCRIPT_PATH` / `DEFAULT_ALLOWED_RUNNER_BINARIES` | `'/usr/bin/osascript'` | Fixed default executable allowlist (`shell: false`, sanitized `env: { PATH: '/usr/bin:/bin' }`) |
| `MAX_APPLEEVENT_TIMEOUT_MS` | `60_000` | Upper bound on dispatch `timeoutMs` (`1..60_000` safe integer) |
| `RunnerSandboxError` | Structured fail-closed error with `RunnerSandboxErrorCode` | Classifies invalid input, path, binary, timeout, pre-dispatch abort, post-dispatch timeout/cancel (`unknown-outcome`), output limit, and process failure |
| `createSingleFlightQueue` | FIFO async serialization queue | Prevents concurrent AppleEvent dispatches from interleaving on the host |
| `verifyAndHashRegularFile` | Component-wise `lstat` + `realpath` + `O_NOFOLLOW` + `nlink === 1` + dev/ino/size stability + SHA-256 | Rejects symlinks, hardlinks, control/NUL chars, and TOCTOU file swaps |
| `writePrivateFileExclusive` | `O_CREAT \| O_EXCL \| O_WRONLY \| O_NOFOLLOW` at `0o600` + `fsync` | Writes per-step `params.json` and `bootstrap.jsx` privately without symlink following |
| `createOsascriptAppleEventRunner` | Bounded AppleEvent runner factory (`AppleEventScriptRunner`) | Enforces binary allowlist/executability, script path containment, `runDir` ownership/mode/non-symlink checks, bounded stdout/stderr, `AbortSignal`, and `DurableHostLockHandle` `unknown-outcome` preservation |
| `executeGoalATask02NativeExperiment` | Bounded Goal A synthetic fixture experiment orchestrator | Accepts injected `runner` for VM/stub tests; enforces `.local/artifacts/goal-a/task-02/` containment and zero-open-doc preflight |

### 1.2 `packages/native-bridge/src/synthetic-readiness-worker.ts`
| Symbol | Role | Sandbox / Trust Boundary |
|---|---|---|
| `MAX_REQUEST_BYTES` / `MAX_RESPONSE_BYTES` / `MAX_DEADLINE_MS` | `16384` / `4096` / `30_000` | Strict IPC frame & deadline bounds |
| `CAPABILITY` | `'inspect-idml-bytes'` | Fixed single-purpose read-only IDML byte hashing capability |
| `consumedNonces` | Process-local single-use nonce registry | Consumed before lock acquisition/spawn; failed or dispatched nonces cannot be replayed |
| `runSyntheticReadinessWorker` | Isolated `node -e` child-process runner (`shell: false`, `env: {}`, `stdio: ['pipe', 'pipe', 'ignore']`) | Validates scope/materialization/lockPath/timeoutMs, acquires `O_CREAT \| O_EXCL \| O_NOFOLLOW` lock (`0o600`), verifies non-symlink `workspaceRoot` containment, enforces child `O_NOFOLLOW` + `dev/ino/nlink===1` + SHA-256, and preserves lock on post-dispatch failure/timeout/abort (`cancellation-requested` -> `termination-acknowledged` -> `unknown-outcome`) |
| `SyntheticLifecycleEvent` | Lifecycle journal event (`hostContacted: false`) | `terminationAcknowledged` confirms only local child process exit, never Adobe InDesign state |
| `SyntheticReadinessReceipt` | `{ kind: 'mock', hostContacted: false, ... }` | Non-native synthetic readiness evidence only; never promoted to `native-app-verified` |

---

## 2. `InDesign 2026` Default vs. Host-Version Config (`FW-1.4` Boundary)

1. **Current Baseline Default:**
   - `appleevent-runner.ts` exports `DEFAULT_INDESIGN_APP_NAME = 'Adobe InDesign 2026'`.
   - `durable-host-lock.ts` imports `DEFAULT_INDESIGN_APP_NAME` as the default `hostIdentity` in `acquireDurableHostLock`.
   - `createOsascriptAppleEventRunner(options)` accepts an optional `appName?: string` override (hardened in `FW-1.2.2` to reject empty strings, >128 chars, NUL bytes, and ASCII control characters).
   - `pilot-preflight.ts` (`inspectLocalInDesignHost`) inspects local macOS bundle metadata (`Contents/Info.plist` `CFBundleShortVersionString >= 18.5.0`) read-only without launching InDesign, returning `runningHost: 'unknown'` and `hostCompatibility: 'unknown'`.
   - `HostChannelTicketSchema` and `HostDiscoveryTicketSchema` pin `expectedHostVersion` and `expectedUxpVersion` explicitly per session ticket.

2. **Explicit `FW-1.4` (`FW-1.4.2`) Boundary:**
   - Dynamic host-version configuration (e.g., environment/config-driven selection across installed InDesign major releases, bundle-to-AppleScript `appName` mapping, and runtime UXP/host version compatibility qualification) belongs to **`FW-1.4` / `FW-1.4.2`** (and host-leased execution `FW-1.6.1`), **not** `FW-1.2.1` or `FW-1.2.2`.
   - `FW-1.2.1` and `FW-1.2.2` intentionally keep `DEFAULT_INDESIGN_APP_NAME = 'Adobe InDesign 2026'` as a static, deterministic default with explicit `options.appName` injection and zero automatic host probing or version auto-selection.

---

## 3. Path, Symlink, Timeout, Executable, and Lock Boundaries

| Boundary | `appleevent-runner.ts` (`FW-1.2.2`) | `synthetic-readiness-worker.ts` (`FW-1.2.2`) |
|---|---|---|
| **Relative & Traversal Paths** | Rejects non-absolute paths (`!path.isAbsolute`) and raw `..` traversal segments on `hostRuntimeJsxPath`, `executablePath`, `allowedBinaries`, `allowedScriptRoot`, and `runDir` (`RUNNER_INVALID_PATH` / `RUNNER_INVALID_BINARY`) instead of silently resolving them. | Rejects relative paths and `..` segments on `lockPath`, `workspaceRoot`, `absolutePath`, and non-basename / `sep` / `\\` in `fileName`. |
| **Symlink & Alias Checks** | Walks every path component via `lstat` rejecting symlinks and non-directory ancestors; verifies `realpath(p) === p`; `verifyAndHashRegularFile` opens with `O_RDONLY \| O_NOFOLLOW`, enforces `nlink === 1`, and checks `dev/ino/size` stability before and after read. Optional `allowedScriptRoot` enforces strict containment. | Checks `lstat(workspaceRoot)` (`isDirectory && !isSymbolicLink`), `lstat(absolutePath)` (`isFile && !isSymbolicLink`), and `realpath(dirname(absolutePath)) === realpath(workspaceRoot)` + `realpath(absolutePath) === join(realpath(workspaceRoot), fileName)` (compatible with macOS `/var -> /private/var` `tmpdir()` while blocking any symlink escape); child opens with `O_RDONLY \| O_NOFOLLOW` and checks `nlink === 1`, `dev`, `ino`, `sizeBytes`. |
| **Control Characters & NUL Bytes** | Rejects `[\u0000-\u001f\u007f]` in `appName`, `stepName`, `runDir`, `hostRuntimeJsxPath`, `executablePath`, `allowedBinaries`, `allowedScriptRoot`; rejects `\u0000`, prototype keys (`__proto__`, `constructor`, `prototype`), non-finite numbers, Proxies, and circular structures in `params`. | Rejects `[\u0000-\u001f\u007f]` in `lockPath`, `fileName`, `workspaceRoot`, `absolutePath`, `sessionId`, `nonce`, and enforces strict `[A-Za-z0-9._:-]` IDs / hex digests. |
| **Timeouts & `AbortSignal`** | Rejects non-integer, `<= 0`, `NaN`, `Infinity`, or `> 60_000` ms `timeoutMs` (`RUNNER_INVALID_TIMEOUT`); enforces actual wall-clock process deadline in Node (fixing prior `Math.max(5, ...)` + 5s padding inflation) and `AbortSignal` both pre-dispatch (`RUNNER_ABORTED_PRE_DISPATCH`) and post-dispatch (`RUNNER_CANCELLED_UNKNOWN_OUTCOME`). | Enforces safe integer `[1, 30_000]` ms on both `input.deadlineMs` and `options.timeoutMs`; handles pre-dispatch and post-dispatch `AbortSignal`. |
| **Executable & Output Bounds** | Default binary pinned to `DEFAULT_OSASCRIPT_PATH` (`/usr/bin/osascript`); rejects disallowed binaries (`allowedBinaries` check), missing/non-regular/symlinked binaries, and non-executable files (`access(..., X_OK)` -> `RUNNER_INVALID_BINARY`); bounds `stdout` (`DEFAULT_MAX_STDOUT_BYTES = 256 KiB`), `stderr` (`DEFAULT_MAX_STDERR_BYTES = 64 KiB`), `params` (`512 KiB`), and IPC result (`512 KiB`) with `shell: false` and sanitized `env: { PATH: '/usr/bin:/bin' }`. | Spawns fixed `process.execPath` (`['-e', CHILD]`, `shell: false`, `env: {}`, `stdio: ['pipe', 'pipe', 'ignore']`); verifies `access(process.execPath, X_OK)` before spawn; bounds request to `16 KiB` and response to `4 KiB`. |
| **Durable Lock Preservation** | When `durableLock` (`DurableHostLockHandle`) is attached: transitions `reserved \| response-received -> dispatched` before spawn; on post-dispatch timeout, `AbortSignal`, output-limit kill, or abnormal exit, emits `cancellation-requested` -> `termination-acknowledged` (if exit observed) -> `unknown-outcome`, transitions `durableLock` to `'unknown-outcome'`, and **never** calls `durableLock.release()`. | Acquires `O_CREAT \| O_EXCL \| O_NOFOLLOW` lock (`0o600`), sets `preserveLock = true` on any post-dispatch failure/timeout/abort, emits `cancellation-requested` -> `termination-acknowledged` (if closed) -> `unknown-outcome`, and leaves `lockPath` on disk until explicit reconciliation. |

---

## 4. Contract Conformance Disposition

### 4.1 `C:FW-0.4.2>FW-1.2.1` (`QUALIFIED_CONTRACT_FROZEN`)
- **Producer Surfaces Consumed:** `NativeInspectionLimitsSchema` (`maxRecords` [1..1000], `maxPayloadBytes` [1024..1048576], `deadlineMs` [100..30000]), `HostChannelTicketSchema` / `HostChannelTransportReportSchema` / `validateHostChannelReport` (<= 60s TTL, canonical `targetScopeDigest` & `activationScopeDigest`, untrusted transport report classification), and `HostDiscoveryTicketSchema` / `HostDiscoveryReportSchema` / `validateHostDiscoveryReport` (<= 60s TTL, `openDocumentCount === 0`, explicit evidence limits).
- **Consumer Surfaces Verified:** `synthetic-readiness-worker.ts` (`SyntheticWorkerInput`, `SyntheticLifecycleEvent`, `SyntheticReadinessReceipt`) and `preflight.ts` (`assertHostIdleAndClean`, `validateTargetDocument`, `HostPreflightError`).
- **Conformance Status:** **CONFORMANT.** All bounds, TTLs, canonical digest invariants, and fail-closed negative predicates match `C-FW-0.4.2-FW-1.2.1.json`.

### 4.2 `C:FW-0.4.2>FW-1.1.2` / `C:FW-1.1.2>FW-1.2.1` Gate
- Per `FW-1.1.2/CONTRACT-GROUP-01-DISPOSITION.md` §4, `FW-1.2.1` requires alignment with `C:FW-0.4.2>FW-1.2.1` and the native approval/authority boundary (`C:FW-0.4.2>FW-1.1.2` -> `C:FW-1.1.2>FW-1.2.1`):
  - **`AC-NATIVE-01` / `NC03` / `NC04`:** Runner rejects NUL/control characters, unknown/forbidden prototype keys (`__proto__`, `constructor`, `prototype`), Proxies, circular objects, and non-canonical/tampered IPC envelopes fail-closed.
  - **`AC-NATIVE-04` / `NC07`:** Runner enforces explicit path/target resolution (`verifyAndHashRegularFile`, `validateTargetDocument`, `resolveNativeTarget`) and never accepts relative, traversal, or symlink-escaped targets/scripts.
  - **`AC-NATIVE-05` / `NC10`:** Runner never promotes synthetic or untrusted host claims (`SyntheticReadinessReceipt.hostContacted === false`, `HostChannelTransportReport` untrusted) to verified host proof, and preserves durable locks in `unknown-outcome` without blind retry whenever post-dispatch execution times out, aborts, or disconnects.
- **Open Downstream Gate:** Live Adobe InDesign host-leased qualification (`FW-1.6.1`) and server-side atomic `LocalApprovalStore.consume()` + `NativeJobStore.create()` (`FW-1.3.1` / `FW-1.3.2`) remain strictly separated and unpromoted here.

### 4.3 `C:FW-0.4.2>FW-1.2.2` (`QUALIFIED_CONTRACT_FROZEN`)
- **Producer & Consumer Surfaces:** `NativeJobRecordSchema` / `isAllowedNativeJobTransition`, `runSyntheticReadinessWorker`, `verifyAndHashRegularFile`, `writePrivateFileExclusive`, `createSingleFlightQueue`, `createOsascriptAppleEventRunner`, `DurableHostLockHandle`, `ReconciliationOptions` / `ReconciliationOutcome`.
- **Conformance Status:** **CONFORMANT & HARDENED.** Verified by `tests/fw-runner-sandbox.test.ts`, `tests/native-appleevent-runner.test.ts`, `tests/synthetic-readiness-worker.test.ts`, and `tests/fw-shared-contracts-compat.test.ts` with zero live InDesign execution.
