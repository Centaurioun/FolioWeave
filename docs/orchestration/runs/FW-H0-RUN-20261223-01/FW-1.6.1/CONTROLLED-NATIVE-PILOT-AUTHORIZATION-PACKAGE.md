# `FW-1.6.1` — Controlled Native Pilot Authorization Package

- **Status:** **`PENDING_SEPARATE_OWNER_AUTHORIZATION — NOT YET EXECUTED`**
- **Baseline `main` Commit:** [`a3a1bb3d75dbf32798e7550bc889944e0c1cec74`](https://github.com/Centaurioun/FolioWeave/commit/a3a1bb3d75dbf32798e7550bc889944e0c1cec74) (tree `91a00866b74a8f0265732dade8bf1d7161bd2169`, post-merge CI [`runs/51467436021`](https://github.com/Centaurioun/FolioWeave/actions/runs/51467436021) **`SUCCESS`**)
- **Prior Execution Activity:** **Zero** AppleEvents sent; **zero** Adobe InDesign launches or mutations; **zero** private publication corpora accessed.

---

## 1. Passive Read-Only Host Metadata

Collected passively without sending AppleEvents or launching Adobe InDesign:

| Property | Observed Value |
| --- | --- |
| **Operating System** | `macOS 27.0.1` (`BuildVersion: 26A434`, `arm64`) |
| **Application Bundle** | `/Applications/Adobe InDesign 2027/Adobe InDesign 2027.app` |
| **`CFBundleIdentifier`** | `com.adobe.InDesign` |
| **`CFBundleShortVersionString`** | `22.0.0.104` |
| **`CFBundleVersion`** | `22000` |
| **Expected Host Identity Policy** | `Adobe InDesign 2027` (`PILOT_REQUIRED_INDESIGN_HOST_IDENTITY`) |

---

## 2. Exclusively Disposable Synthetic Fixtures (Zero Private Corpora)

| Fixture | Generator / Source | Size | SHA-256 Digest |
| --- | --- | --- | --- |
| **Disposable IDML** | `packages/fixtures` — `buildSyntheticIdmlBuffer('two-stories-with-orphan')` | `10,008 bytes` | `f666da1055730360fe9a884da55635f444fb557712ca72e6bf2ddc2cbc71a476` |
| **Disposable DOCX** | `packages/fixtures` — `buildSyntheticDocxBuffer()` | `4,288 bytes` | `b03702ce46bfb240c1745df1da356de54c8dc954b2164a7f1d61dd7297eab640` |

No private magazine `.indd`/`.idml`/`.pdf` archives, unpublished manuscripts, or licensed font binaries are permitted in this pilot.

---

## 3. Intended Pilot Operations

1. **Single-use HTTP admission** against the disposable IDML copy:
   - `POST /api/local-identity/pair`
   - `POST /api/operations/approvals`
   - `POST /api/operations/admit`
2. **Single-story content replacement** with the disposable DOCX via:
   ```text
   tools/native-inspector/run-native-publishing-engine.ts --data-root <DATA_ROOT> --host-identity "Adobe InDesign 2027"
   ```
3. **Mandatory reopen verification (`verifyReopen: true`):**
   - Save derivative native document → close → reopen derivative → verify document identity and editability → close safely → confirm `postCloseDocumentCount === 0` and source immutability (unchanged source SHA-256 digests).
4. **PDF export** using the approved preset `[High Quality Print]`.
5. **Artifact classification:** **`native-produced-unreviewed`** (never promoted to final editorial approval without human review).

---

## 4. Approval Scope & Security Invariants

- **Exact `AdmissionClaimBinding`** linking the admitted job to the approved source/target SHA-256 digests and actor identity.
- **Mandatory `NativeJobDispatchTransitionReceipt`** (`queued -> running`, R07) persisted prior to dispatching native execution.
- **13+1 field canonical HMAC approval** binding `sourceDocxSha256`, `pdfExportPreset`, `outputScope`, and a **bounded 15-minute TTL**.
- **Single-use durable claim consumption** preventing replay or duplicate dispatch.
- **Host identity enforcement** matching `Adobe InDesign 2027` (`PILOT_REQUIRED_INDESIGN_HOST_IDENTITY`) before any mutation.

---

## 5. Output Isolation & Confinement

- All pilot artifacts must be written strictly under:
  ```text
  <WORKSPACE_ROOT>/.local/artifacts/publishing/<runId>/
  ```
- Directory mode `0o700`, verified via `lstat` and `realpath` confinement checks.
- **Zero pre-authorization filesystem side effects** outside the isolated run directory.
- Original synthetic fixture bytes remain immutable and never overwritten in place.

---

## 6. Stop Conditions & Recovery Procedures

### Immediate Stop Conditions
- Host identity mismatch (not `Adobe InDesign 2027`).
- Non-zero open document count prior to launch or `postCloseDocumentCount !== 0` after safe close.
- Unexpected modal dialog, licensing prompt, or font/link error inside InDesign.
- Source SHA-256 mismatch, approval TTL expiry, claim conflict, or output path escaping `<WORKSPACE_ROOT>/.local/artifacts/publishing/<runId>/`.
- Any timeout or IPC failure leaving the native mutation state uncertain.

### Recovery Procedure (No Auto-Retry)
1. **NO automatic retry** of any unresolved native mutation.
2. On `unknown-outcome` / `reconciliation-required` host-lock barrier, leave the durable host lock intact.
3. Operator performs explicit quiescence verification (confirm no active/stale InDesign script mutation and document state is inspected).
4. Only after quiescence is confirmed may the operator release the barrier via `releaseReconciledHostLock` (atomic temp + `fsync` + `rename` with inode verification).

---

## 7. Human Evidence Capture Checklist

- [ ] Confirm Adobe InDesign 2027 (`22.0.0.104` / `22000`) launched cleanly with no pre-existing open documents.
- [ ] Record exact `<runId>`, admission claim ID, and `NativeJobDispatchTransitionReceipt` (`queued -> running`).
- [ ] Record source IDML/DOCX SHA-256 before and after execution (confirm immutability).
- [ ] Confirm saved derivative `.indd` reopened cleanly and remains editable (`verifyReopen: true`).
- [ ] Confirm `postCloseDocumentCount === 0`.
- [ ] Record exported PDF SHA-256, preset (`[High Quality Print]`), and classification (`native-produced-unreviewed`).
- [ ] Visually inspect exported PDF pages and note any typography, overset, or font anomalies.
- [ ] Confirm host lock released cleanly (or document reconciliation steps if interrupted).

---

## 8. Owner Authorization Sign-Off Block

- **Authorization Status:** **`[PENDING]`**
- **Owner Name / Identifier:** `[PENDING]`
- **Date / Time (UTC):** `[PENDING]`
- **Authorized Host Identity:** `Adobe InDesign 2027` (`22.0.0.104` / `22000`, `com.adobe.InDesign`)
- **Authorized Fixtures:** Disposable synthetic IDML (`f666da10...`) + DOCX (`b03702ce...`) only
- **Authorized Scope:** Single controlled `FW-1.6.1` pilot run with `verifyReopen: true` and `[High Quality Print]` PDF export under `<WORKSPACE_ROOT>/.local/artifacts/publishing/<runId>/`
- **Owner Signature / Explicit Approval Note:** `[PENDING]`
