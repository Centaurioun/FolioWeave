# FW-1.6.1 Controlled Host Execution Plan (Adobe InDesign 2027 Pilot)

> **Qualification Status:**
> - **FW-1.6.1 (Live Native Host Pilot):** **`NOT_TESTED`**
> - **Real-Corpus & Human Editorial Qualification:** **`NOT_AVAILABLE / NOT_MEASURED`**
> - **Document Scope:** Non-executed runbook for a *future*, Owner-authorized pilot on a dedicated, isolated macOS workstation. Do **not** execute without explicit written Owner authorization.

---

## 1. Preconditions (Must All Pass Before Launch)

1. **Written Owner Authorization:** Signed approval recorded for this exact pilot window, host machine, operator actor ID, and disposable fixture set.
2. **Code Baseline & Pre-Pilot Hardening Verified:**
   - Pre-pilot branch `fw/tw/pre-pilot-native-bridge` reviewed and approved.
   - `createDurableAdmissionClaimVerifier` wired to durable `ApprovalClaimJournal`, `LocalApprovalStore`, and `NativeJobStore`.
   - `APPROVED_PDF_EXPORT_PRESETS` allow-list enforced and bound into `NativePublishingApproval`.
   - CLI (`runNativePublishingCli`) creates zero directories or files prior to approval/claim/preset verification.
   - Unit/integration suites (`tests/fw-pre-pilot-admission-verifier.test.ts`, `tests/native-publishing-e2e.test.ts`, `tests/fw-approval-consumption-runtime.test.ts`), `bun run lint`, and `git diff --check` green.
3. **Host Environment Isolation:**
   - Dedicated macOS host with Adobe InDesign 2027 installed and exact version recorded (do not assume compatibility with older builds).
   - No real unpublished manuscripts, private magazine `.indd`/`.idml` archives, or licensed font binaries mounted or accessible.
   - `FOLIOWEAVE_APPROVAL_HMAC_KEY` injected via ephemeral runtime environment (never committed or logged).
   - `FOLIOWEAVE_HOST_LOCK_PATH` set to a private (`0o700`) non-symlink directory owned by the operator UID.
   - Adobe InDesign idle check: `modalState === false` and `app.documents.length === 0`.
4. **Exclusively Disposable Fixtures:**
   - Synthetic `.docx` and synthetic/disposable `.indd` template (if used) generated solely for this pilot.
   - Verify no active editorial files are open or located inside the authorized publishing root.

---

## 2. Pre-Run Hash & Identity Capture

Record before invoking the pipeline:

| Artifact / Field | Command / Source | Expected |
| --- | --- | --- |
| Source `.docx` SHA-256 & byte size | `shasum -a 256 <docx>` | Recorded in approval & claim |
| Disposable `.indd` template SHA-256 (if used) | `shasum -a 256 <template.indd>` | Recorded in approval; must stay identical post-run |
| Target `storyId` | Confirmed active visible `TextFrame` (`ParentStory`) | Not orphan / master-only / hidden |
| `pdfExportPreset` | Must be member of `APPROVED_PDF_EXPORT_PRESETS` | Default `[High Quality Print]`; bound in approval |
| `outputScope` | Strict child of `<workspaceRoot>/.local/artifacts/publishing` | Non-symlink, `0o700`, owned by operator UID |
| Durable Admission Claim | Issued via `admitApprovedNativeOperation(...)` | `state === 'job_admitted'`, job `state === 'queued'` |

---

## 3. Execution Sequence (`verifyReopen: true`)

1. **Preflight:** Assert host identity, `modalState === false`, `openDocCount === 0`. Abort immediately on any open document or modal dialog.
2. **Acquire Durable Host Lock:** Exclusive `O_CREAT | O_EXCL | O_NOFOLLOW` lock with heartbeat. Transition recovery store `PENDING -> ACQUIRED -> EXECUTING`.
3. **Working Copy Creation:** Copy disposable template (or create synthetic fixture) strictly inside `runDir`. Never open original source bytes for write.
4. **DOCX Placement:** Place source `.docx` into the authorized active `targetStoryId`; verify character/paragraph count and text match.
5. **Derivative `.indd` Save + `verifyReopen: true`:**
   - Save editable derivative to `derivative-<runId>.indd`.
   - Reopen saved derivative in Adobe InDesign and verify readable document handle, story presence, and expected SHA-256.
   - Close both working and reopened handles cleanly.
6. **PDF Proof Export:**
   - Export proof PDF using the approved `pdfExportPreset` to `proof-<runId>.pdf`.
   - Verify non-zero size, regular file, and compute SHA-256.
   - Retain honest classification: **`native-produced-unreviewed`** (never auto-promote to `native-app-verified` without human/qualified review).
7. **Post-Close Host Hygiene & Source Immutability:**
   - Confirm `postCloseDocumentCount === 0`.
   - Re-hash source `.docx` (and template `.indd` if used) and confirm byte-for-byte identity with pre-run hashes.
8. **Manifest & Terminal Transition:**
   - Write `manifest.json` with `provenanceDigest` before recording `COMPLETED` in `DurableRecoveryStore` and transitioning lock to `response-received`.

---

## 4. Rollback & Unknown-Outcome Barrier Handling

- **If any native dispatch fails, times out, or returns an ambiguous result:**
  1. `DurableRecoveryStore` records `UNKNOWN_RECOVERY_BARRIER`.
  2. The durable host lock is **preserved** (never force-deleted blindly).
  3. **NO automatic retry** is permitted. `createDurableAdmissionClaimVerifier` refuses replay once the durable job leaves `queued` state.
- **Manual Operator Reconciliation Procedure:**
  1. Inspect Adobe InDesign manually for open/unsaved documents and modal dialogs.
  2. Inspect `runDir` contents (`template-working-*.indd`, `derivative-*.indd`, `proof-*.pdf`, `manifest.json`) and verify SHA-256 hashes.
  3. Record factual findings and operator identity in the pilot log before explicitly resolving the barrier and releasing the reconciled host lock.

---

## 5. Mandatory Stop Conditions

Abort the pilot immediately and escalate to Co-Owners if any of the following occur:
- Source `.docx` or template `.indd` SHA-256 changes.
- Any file or directory is created before approval/claim/preset verification completes.
- `postCloseDocumentCount !== 0` or an unexpected document/dialog appears in InDesign.
- Output path resolves outside `authorizedOutputRoot` or through a symlink.
- `verifyReopen: true` fails or returns mismatched story/text content.
- Missing font or unexpected overset condition not accounted for in `preflightSummary`.
- Any attempt to replay a consumed approval or non-`queued` job succeeds.

---

## 6. Human Evidence Capture Checklist

Capture and store under `.local/artifacts/` (excluded from Git):
- Operator identity, timestamp (UTC), macOS version, exact Adobe InDesign 2027 build string.
- Pre-run and post-run SHA-256 hashes for source `.docx`, template `.indd` (if used), `derivative-*.indd`, and `proof-*.pdf`.
- Complete `manifest.json` and `provenanceDigest`.
- Manual visual inspection notes on `proof-*.pdf` (explicitly noting whether text, line breaks, and styles match expectations; keep classification `native-produced-unreviewed` until signed off).
- Confirmation of `postCloseDocumentCount === 0` and clean host lock release (or barrier record if stopped).
