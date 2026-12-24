# `FW-1.6.1` — Live Pilot Run 1 Evidence Report

- **Status:** **`PARTIAL_LIVE_HOST_VERIFIED / DOCX_FAIL_CLOSED_STOP — NO_AUTO_RETRY`**
- **`FW-1.6.1` Overall Status:** **`PARTIALLY_EXECUTED`** — preflight, real Adobe InDesign `.indd` creation, fail-closed DOCX guard, clean close, and durable `unknown-outcome` / `reconciliation-required` barrier were ALL verified on live **Adobe InDesign 2027 `22.0.0.104`**. DOCX placement, derivative `.indd` reopen, and native PDF export were **NOT** yet completed and require a new single-run Owner authorization using `buildSyntheticDocxBuffer('simple-article')`.
- **Verified `main` Baseline:** [`c01aa6da346a99b3d8f75a02e7484b82c679a646`](https://github.com/Centaurioun/FolioWeave/commit/c01aa6da346a99b3d8f75a02e7484b82c679a646) (tree `57c275a7ec0b5e0acf4b224852bfefbfe7d1bb70`)

---

## 1. Native Host State

| Property | Verified Value |
| --- | --- |
| **OS** | `macOS 27.0.1` (`26A434`, `arm64`) |
| **Host Application** | `Adobe InDesign 2027` (`com.adobe.InDesign`, `22.0.0.104` / `22000`) |
| **Pre-Run State** | `docCount=0`, `modal=false` |
| **Post-Run State** | `docCount=0`, `modal=false` |

---

## 2. Frozen Disposable Fixtures (Immutable Before & After)

| Fixture | Path | Size | SHA-256 Digest | Post-Run Integrity |
| --- | --- | --- | --- | --- |
| **IDML (`two-stories-with-orphan`)** | `<WORKSPACE_ROOT>/.local/fw161-pilot-001/fixtures/synthetic-two-stories.idml` | `10,008` B | `72761ed85e90ac5e149774f3a00d6867d3079a1583905ed997dc2ca9573963bb` | **Unchanged** |
| **DOCX (default `buildSyntheticDocxBuffer()`)** | `<WORKSPACE_ROOT>/.local/fw161-pilot-001/fixtures/synthetic-manuscript.docx` | `4,288` B | `036c93b27cb74cff9ad9d1a7c9e990941cf758168710e4dc75214140007cf30a` | **Unchanged** |

No private publication corpora were accessed.

---

## 3. Structural Validation

| Story ID | Classification | Editability | Selected |
| --- | --- | --- | --- |
| `u310` | `document-active` | `safe-editable` | **Yes** |
| `u320` | `document-active` | `safe-editable` | No |
| `uc29` | `orphan` | `unsupported-read-only` | **No** (orphan guard enforced) |

---

## 4. Admission & Hash-Chained Job Lifecycle (`jobs.journal`)

- **`jobId`:** `efdc33b9-4faa-4746-98c6-6fd02c1b081b`
- **`claimId`:** `claim_cdd77b00-772f-4937-ab7b-e236be7e4400`
- **`approvalId`:** `bc2bdbf5-057d-4d21-a49c-5c7aa663ec16`
- **`actorId`:** `local-1c014629f89cd96879d355419ce6b53b`

| Seq | Event | Resulting State | `jobVersion` | Digest / Notes |
| --- | --- | --- | --- | --- |
| `1` | `job-created` | `queued` | `1` | `aae75a892d867599357e8de38d98a3527958c0eb46299d6524b9ba891106e950` |
| `2` | `job-transitioned` | `running` | `2` | `778d06cc6d4a79697e294e1acc11b21caa4cef14b761545efa47d469b888161b` — **committed BEFORE native dispatch** |
| `3` | `job-recovered` | `unknown-outcome` | `3` | `807477e4d0e79fa4d8db3cec0dfc52cd54e61aac4ce56f5a225728d2fbbfc1f6` (`failureCode: publishing-pipeline`) |

### Durable Host Lock State (Preserved On Disk)

- **`state`:** `"reconciliation-required"`
- **`lockId`:** `8fb1067b-c8cc-41c8-9e82-64996d2f1d28`
- **`hostIdentity`:** `"Adobe InDesign 2027"`
- **Recovery Discipline:** **NO auto-retry, NO reset.**

---

## 5. Live Native Steps Executed (`Adobe InDesign 2027` `22.0.0.104`)

| Step | Duration | Outcome | Exact Details |
| --- | --- | --- | --- |
| `1. preflight-idle-check` | `200ms` | **`ok: true`** | Host idle (`docCount=0`, `modal=false`) |
| `2. 02-create-fixture` | `1670ms` | **`ok: true`** | Created `<WORKSPACE_ROOT>/.local/artifacts/publishing/fw161-pilot-001/fixture-fw161-pilot-001.indd` (`901,120` B, SHA-256 `9bbc272fcfed26751753540c3f68c482d45037ed779b325b4a6255f4964535ab`, `documentId: "1"`, `spreadId: "211"`, `pageId: "216"`, `storyId: "230"`, `textFrameId: "248"`) |
| `3. placeDocxIntoNativeStory` | — | **FAIL-CLOSED** | `DocxPlacementError: DESTEKLENMEYEN_ICERIK: DOCX contains unsupported block(s) or constructs. Cannot place silently without content loss.` (default `buildSyntheticDocxBuffer()` contains unsupported constructs, unlike `'simple-article'`) |
| `4. safe-close-target-document` | `257ms` | **`ok: true`** | `closedDocumentId: "1"`, `remainingDocumentCount: 0` |

---

## 6. Outputs NOT Produced (Due to Fail-Closed Stop)

- Derivative reopened `.indd` (`verifyReopen: true`) — **NOT produced**
- Native `[High Quality Print]` PDF — **NOT produced**

---

## 7. Exact Next Step (Requires NEW Single-Run Owner Authorization)

1. Explicitly reconcile durable host lock `8fb1067b-c8cc-41c8-9e82-64996d2f1d28` (host is already confirmed at `docCount=0`, `modal=false`).
2. Freeze `buildSyntheticDocxBuffer('simple-article')` once under a new `runId` (`fw161-pilot-002`).
3. Execute **one** clean live `FW-1.6.1` pilot run end-to-end (DOCX placement, derivative `.indd` save/close/reopen verification, native `[High Quality Print]` PDF export, clean host close).
