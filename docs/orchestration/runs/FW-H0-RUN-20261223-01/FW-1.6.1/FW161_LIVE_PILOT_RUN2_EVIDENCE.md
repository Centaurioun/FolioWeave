# `FW-1.6.1` — Live Pilot Run 2 Evidence Report (Run 1 Reconciliation + End-to-End Success)

- **Status:** **`FW-1.6.1 COMPLETE (SINGLE-RUN SYNTHETIC NATIVE PILOT SUCCEEDED — native-produced-unreviewed)`**
- **Baseline `main`:** [`c01aa6da346a99b3d8f75a02e7484b82c679a646`](https://github.com/Centaurioun/FolioWeave/commit/c01aa6da346a99b3d8f75a02e7484b82c679a646) (tree `57c275a7ec0b5e0acf4b224852bfefbfe7d1bb70`)
- **Immutability Note:** [`FW161_LIVE_PILOT_RUN1_EVIDENCE.md`](FW161_LIVE_PILOT_RUN1_EVIDENCE.md) is preserved **100% unchanged** as Run 1's original fail-closed failure record.
- **Explicit Unchanged Limitations:**
  - **Representative publication corpora:** **`NOT_AVAILABLE`**
  - **Human editorial quality / effort evaluation:** **`NOT_MEASURED`**
  - **Production readiness:** **`NOT_YET_QUALIFIED`**

---

## Phase 1 — Run 1 Reconciliation & Host Lock Release

1. Gracefully quit and relaunched idle **`Adobe InDesign 2027`** (`docCount=0|modal=false|ver=22.0.0.104`).
2. `reconcileJob('efdc33b9-4faa-4746-98c6-6fd02c1b081b')`:
   - `status`: `"reconciled-failure-cleaned"`
   - `canReclaimLock`: `true`
   - `evidenceDigest`: `"1fbb62189875d2fedbc7ff686ba2e19269cc2e21100228f87e1a8d1885544b20"`
   - Run 1 `fixture-fw161-pilot-001.indd` preserved **unchanged** (`901,120` B, SHA-256 `9bbc272fcfed26751753540c3f68c482d45037ed779b325b4a6255f4964535ab`).
3. `releaseReconciledHostLock('efdc33b9-4faa-4746-98c6-6fd02c1b081b', '8fb1067b-c8cc-41c8-9e82-64996d2f1d28')`:
   - `released`: `true` (fresh live InDesign preflight verified).

---

## Phase 2 — Run 2 Frozen Fixtures & Pre-Dispatch Content-Ledger Validation

| Fixture | Path | Size | SHA-256 Digest | Post-Run Integrity |
| --- | --- | --- | --- | --- |
| **IDML (`two-stories-with-orphan`)** | `<WORKSPACE_ROOT>/.local/fw161-pilot-002/fixtures/synthetic-two-stories.idml` | `10,008` B | `196878ef66f9b0ea47e1333084ceea14cc74721eaac4750b7904a677513de880` | **Unchanged** |
| **DOCX (`simple-article`)** | `<WORKSPACE_ROOT>/.local/fw161-pilot-002/fixtures/synthetic-simple-article.docx` | `2,933` B | `cf3da22fa09907adc76d76a985a15af828b1feb0d91f26d5f9023e57babe4441` | **Unchanged** |

- **Selected Story:** **`u310`** (active, safe-editable; orphan `uc29` never selected).
- **`parseDocxBuffer()` `lossAccounting`:**
  - `totalSourceBlocks`: `8`
  - `preservedBlocks`: `8`
  - `reviewRequiredBlocks`: `0`
  - `unsupportedBlocks`: `0`
  - `totalCharactersExtracted`: `1018`
  - `totalWordsExtracted`: `128`
  - `footnotesDetected`: `0`
  - `tablesDetected`: `0`
  - `embeddedMediaCount`: `0`
  - `warnings`: `[]`

---

## Phase 3 — Live Native Run (`fw161-pilot-002`, `Adobe InDesign 2027` `22.0.0.104`, `totalMs: 2949.87`)

### Admission & Dispatch Receipt
- **`jobId`:** `860b4916-b3e3-4282-a06f-7a486ed10178`
- **`claimId`:** `claim_58150127-2f5a-44c9-83ba-71e0b87ad67e`
- **`approvalId`:** `63074d6c-d95d-49d0-bb41-1cf0074c4093`
- **`actorId`:** `local-615b9d6ba9b7ba9429bc7a89fd80ae3b`
- **`jobDispatchReceipt`:** `queued -> running`, `jobVersion: 2`, `transitionDigest: ad21021473cfa91fae0850995a632a717d63cd6c40640798dba5153e2b11173e`, `hostLockId: d19dc7bb-1380-40cc-a287-ec3c21a8c84d`
- **`provenanceDigest`:** `2bc3f723c7a5b20e4f40266018f4cbc7295d2137c94a2e1936df050e64e24978`

### Step-by-Step Execution Results

| # | Step | Duration | Outcome | Exact Details |
| --- | --- | --- | --- | --- |
| 1 | `preflight-idle-check` | `179ms` | **`ok: true`** | `preflightDocumentCount: 0` |
| 2 | `02-create-fixture` | `525ms` | **`ok: true`** | `runtimeFixtureStoryId: 230`, working `.indd` SHA-256 `3d10d1540478955665c2f660bad491977bbfa9a4bf7bfb21c71b50a95e05bf72` |
| 3 | `place-docx-target-story` | `205ms` | **`ok: true`** | `placedBlockCount: 8`, `placedParagraphCount: 8`, `placedCharacterCount: 1025`, `textMatchVerified: true`, `overflows: true` |
| 4 | `save-indd-derivative` | `181ms` | **`ok: true`** | `derivative-fw161-pilot-002.indd` (`921,600` B, SHA-256 `fbd24f404a7c6e371cec37033ce24fb0c4338c742c3a3f5a150d07bb32ef9b3d`, `saved: true`) |
| 5 | `reopen-indd-derivative` | `160ms` | **`ok: true`** | `reopenVerified: true` |
| 6 | `export-pdf-proof` | `1365ms` | **`ok: true`** | `proof-fw161-pilot-002.pdf` (`56,377` B, SHA-256 `9d92a8b96a72122ce90e9a49ccbf87b5ce4ce7355d91cc6119bdb92c41e12740`, `classification: "native-produced-unreviewed"`, `exportPreset: "[High Quality Print]"`, `hasMissingFonts: false`, `hasOverset: true`, `oversetStoryIds: ["230"]`) |
| 7 | `safe-close-target-document` | `252ms` | **`ok: true`** | `postCloseDocumentCount: 0` |

---

## Visual PDF Inspection (`page_count: 1`)

Turkish headline, subtitle, byline, body, and subhead (`Anadolu Modernizminde Brütalist Cepheler ve Işık Kırıcılar` ... `1. Derin Denizlikler ve Gölgeli Koridorlar`) rendered cleanly with exact Turkish diacritics (`ğ`, `ş`, `İ`, `ı`, `ç`, `ö`, `ü`, `–`), hyphenation (`yüzey-ler`), and zero missing fonts. Overset accurately reflects the compact single-frame synthetic fixture (`hasOverset: true`).

---

## Terminal Durable States

- **`jobs.journal`:** `seq 1 queued (v1)` → `seq 2 running (v2)` → **`seq 3 succeeded (v3)`** (`digest: cbaba96ae7fdb142a536557d91b24af1f725cda4b68a88aee85fb7a80b98e103`).
- **`host.lock`:** **cleanly released** (absent from disk).
- **Live `Adobe InDesign 2027` post-run check:** `docCount=0|modal=false|ver=22.0.0.104`.
