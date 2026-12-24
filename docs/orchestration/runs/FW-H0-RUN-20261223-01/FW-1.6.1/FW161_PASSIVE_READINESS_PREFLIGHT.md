# FW-1.6.1 — Passive Readiness Preflight & Redacted Execution Manifest

- **Status:** `PASSIVE_PREFLIGHT_COMPLETE — AWAITING_FW161_OWNER_NATIVE_AUTHORIZATION`
- **`FW-1.6.1` Execution Status:** **`NOT_TESTED`** (no Adobe InDesign launch, no AppleEvents, no ExtendScript invoked, no live claim consumed, no `.indd`/`.pdf` created)
- **Verified `main` Baseline (PR #91 merged):** `a3a1bb3d75dbf32798e7550bc889944e0c1cec74` (tree `91a00866b74a8f0265732dade8bf1d7161bd2169`, post-merge CI `51467436021`: `895/895` + `24/24` E2E)
- **PR #92 Docs Release (merged):** `fb5149cc1fe3b722b941eccb4c1f4137932b2604` (ordered parents `a3a1bb3d75dbf32798e7550bc889944e0c1cec74` `a16b6fdf2fb23de5a5c218bf6e8ae18c9b51af2f`, tree `3e1ad2fd42c9badd1f9639a0ace90bb780199613`)

## 1. Passive Prerequisite Readiness Matrix

| # | Prerequisite | Result | Evidence (Redacted) |
| --- | --- | --- | --- |
| 1 | macOS Host & Architecture | `PASS` | `macOS 27.0.1` (`BuildVersion: 26A434`, `arm64`) |
| 2 | Adobe InDesign 2027 Bundle & Version | `PASS` | `/Applications/Adobe InDesign 2027/Adobe InDesign 2027.app` (`com.adobe.InDesign`, `22.0.0.104` / `22000`) |
| 3 | Code Signature & Notarization | `PASS` | `Developer ID Application: Adobe Inc. (JQ525L2MZD)`, `Notarization Ticket=stapled`, `codesign --verify --deep --strict` → `OK` |
| 4 | Required Executables & Scripts (existence only) | `PASS` | `/usr/bin/osascript` (`-rwxr-xr-x root:wheel`), `tools/native-inspector/run-native-publishing-engine.ts`, `packages/native-bridge/src/native-publishing-engine.ts`, `src/server/native-admission-verifier.ts`, `bun`, `node` present (not executed) |
| 5 | Disposable Synthetic Fixtures (SHA-256) | `PASS` | IDML `two-stories-with-orphan`: `10,008` B, SHA-256 `f666da1055730360fe9a884da55635f444fb557712ca72e6bf2ddc2cbc71a476`; DOCX default: `4,288` B, SHA-256 `b03702ce46bfb240c1745df1da356de54c8dc954b2164a7f1d61dd7297eab640` |
| 6 | Disk Space & Mount Boundary | `PASS` | `100Gi` available on `/System/Volumes/Data` (`/dev/disk3s5`, `89%` capacity) |
| 7 | Existing Host Locks / Output `.local` State | `PASS` | No pre-existing `.local` output directory in pilot worktree; no `/tmp/folioweave-host-lock` directory |
| 8 | Running Host Processes (passive `ps`) | **`BLOCKER / PRECONDITION`** | Existing user `Adobe InDesign 2027` process IS running (PID `22456`, started `12:35AM`, plus CEP/CrashProcessor helpers). Not touched or signaled. Owner must confirm zero open user documents and quiesce before any live pilot! |
| 9 | Configured Host Identity & PDF Preset | `PASS` | `PILOT_REQUIRED_INDESIGN_HOST_IDENTITY = 'Adobe InDesign 2027'`; approved preset `'[High Quality Print]'` |
| 10 | Private Corpus Isolation | `PASS` | Zero private magazine/academic corpora mounted, referenced, or accessed |

## 2. Redacted Execution Manifest (NOT Executed)

- **Planned `runId`:** `fw161-pilot-001` (strictly matches `/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/`)
- **Authorized Output Directory:** `<WORKSPACE_ROOT>/.local/artifacts/publishing/fw161-pilot-001/` (`0o700`, `lstat`/`realpath` confined, zero pre-auth filesystem side effects)
- **Durable Store Root:** `<DATA_ROOT>` (`0o700`, holding `ApprovalClaimJournal`, `LocalApprovalStore`, `NativeJobStore`, and host lock)
- **Host Identity & TCC Requirements:** `Adobe InDesign 2027` (`com.adobe.InDesign`), macOS Automation TCC permission for the invoking terminal/runner to target `Adobe InDesign 2027` via `osascript` (never pre-granted or tested here)
- **Expected Outputs (post-authorization only):**
  - Editable derivative `.indd` (labeled `native-produced-unreviewed`, `verifyReopen: true`)
  - Exported PDF using `[High Quality Print]` (labeled `native-produced-unreviewed`)
  - Durable `NativeJobDispatchTransitionReceipt` (`queued -> running`), terminal `succeeded` job record, `postCloseDocumentCount === 0`, unchanged source SHA-256 values
- **Stop Conditions & Unknown-Outcome Recovery:**
  - Any hash mismatch, host-identity mismatch, TCC denial, timeout, partial output, or `reopen-indd-derivative` failure halts immediately.
  - On any post-dispatch failure/ambiguity: `NativeJobStore` transitions to `unknown-outcome`; host lock enters `reconciliation-required` barrier. **NO auto-retry.** Explicit operator inspection + quiescence + `releaseReconciledHostLock` required before any subsequent run.

## 3. Unchanged Limitations

- `FW-1.6.1`: **`NOT_TESTED`**
- Representative publication corpora: **`NOT_AVAILABLE`**
- Human editorial quality/effort evaluation: **`NOT_MEASURED`**
- Production readiness: **`NOT_YET_QUALIFIED`**

---

## Independent Critic Review Receipt

- **Verdict:** **`PASS`** (passive readiness preflight — zero Adobe InDesign launch, zero AppleEvents sent, zero private corpora accessed)
- **Operational Recommendation:** Set `FOLIOWEAVE_HOST_LOCK_PATH` explicitly to a confined path under `<DATA_ROOT>` on macOS prior to any future authorized `FW-1.6.1` pilot run so the host lock path avoids system-symlink ambiguity.
- **Unchanged Status:** `FW-1.6.1` live native execution remains **`NOT_TESTED`** pending separate explicit Owner authorization.
