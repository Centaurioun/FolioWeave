# Remaining Qualification Requirements — `FW-TEAMWORK-MASTER-01`

This document concisely summarizes the remaining open qualification requirements derived strictly from [`FINAL_SUCCESS_AUDIT.md`](FINAL_SUCCESS_AUDIT.md) and [`DELTA_REVIEW_1301374_380404b8.md`](DELTA_REVIEW_1301374_380404b8.md). All synthetic/local-first engineering gates pass on `fw/tw/integration-wave3` (`380404b8c1fba36e65ee890216dbe8538456df1d`), while production readiness remains honestly classified as **`SYNTHETIC COMPLETE / PRODUCTION OPEN`**.

## 1. Native Adobe InDesign Qualification (`NOT_TESTED`)

Adobe InDesign 2027 was **never** launched, mutated, or acquired during Wave 1–3 execution.

| Task ID | Current Status | Requirement to Close |
| --- | --- | --- |
| **`FW-1.6.1`** | `EXTERNALLY_BLOCKED_OWNER_RESOURCE` | Explicit written Owner grant naming a **disposable copy** of an InDesign document, target Adobe InDesign version/host, allowed mutations, and rollback expectations before acquiring `exclusive-native-host`. |
| **`FW-6.4.2`** | `EXTERNALLY_BLOCKED_OWNER_RESOURCE` | Controlled live native journal pilot under `exclusive-native-host` lock to measure real native execution time, `.indd` save/reopen/editability, native PDF export, `FW-03-001` page-fit feedback tuple, and print preflight. |
| Related partial legs | `PARTIALLY_QUALIFIED` | `FW-0.5.2` (machine-wide live host recovery), `FW-4.4.2` (durable idempotent composition on live host), `FW-4.6.1` (native-calibrated `FW-03-001` tuple), `FW-5.4.2` (native PDF export vs. static preflight), `FW-6.5.1` (native InDesign/PDF export timing; synthetic 48p/96p P95 already measured). |

## 2. Representative Corpus Qualification (`NOT_AVAILABLE`)

Only redistributable/synthetic fixtures were used; no private publication corpora were accessed or committed.

| Task ID | Current Status | Requirement to Close |
| --- | --- | --- |
| **`FW-6.1.1`** | `PARTIALLY_QUALIFIED` | Owner-supplied authorized historical magazine issues (`.indd`/`.idml`/`.pdf`), representative academic `.docx` manuscripts (tables, footnotes, citations, Turkish diacritics, BiDi/RTL where applicable), and publication rights/era metadata stored only in ignored local paths. |
| **`FW-2.6.1`** | `PARTIALLY_QUALIFIED` | Single-pass round-trip qualification on a sanctioned real academic `.docx` corpus. |
| **`FW-3.4.2`** | `PARTIALLY_QUALIFIED` | Real-magazine calibration of Design DNA drift sensitivity bands and structural-vs-native tolerance manifests (`FW-03-002`, `FW-03-003`). |
| Related partial legs | `PARTIALLY_QUALIFIED` | `FW-3.6.1` (real Design DNA calibration), `FW-4.5.1` (ranking pending calibrated join). |

## 3. Human Professional Designer & Editorial Acceptance (`NOT_MEASURED`)

| Task ID | Current Status | Requirement to Close |
| --- | --- | --- |
| **`FW-6.4.1`** | `EXTERNALLY_BLOCKED_OWNER_RESOURCE` | Real controlled journal pilot preflight requiring representative corpus plus `H1.1–H1.5` prerequisites. |
| **`FW-6.6.1`** | `EXTERNALLY_BLOCKED_OWNER_RESOURCE` | Final release and human acceptance requiring explicit Owner merge decision on PR `#89`, live native pilot receipts, real corpus results, and professional human designer timing/quality evaluation against the approved `>= 30%` effort-reduction target. |
| Related partial legs | `PARTIALLY_QUALIFIED` | `FW-5.3.1` (signed live proof bundle beyond PR `#87` `'report'` fix and offline proof bundle), `FW-5.5.1` (human editorial review acceptance), `FW-5.6.1` (real proof QC review). |

## 4. Quarantined Optional Scope (`H1.7` — Excluded)

The following **6** optional H3 tasks remain **`OPTIONAL / QUARANTINED`** with **`0`** outgoing dependency edges into core tasks. No action is required unless the Owner explicitly activates them:

- `FW-7.1.1` (UXP-first / alternate typesetting / JATS-first research: `FW-04-003`, `FW-04-004`, `FW-04-005`, `FW-08-002`, `FW-08-004`, `FW-08-005`)
- `FW-7.2.1`, `FW-7.3.1`, `FW-7.4.1`
- `FW-7.5.1` (multi-format export `EPUB/HTML5/JATS/LaTeX`: `FW-05-007`)
- `FW-7.6.1`

## 5. Release Authority Boundary

- Draft PR `#89` (`fw/tw/integration-wave3` @ `380404b8c1fba36e65ee890216dbe8538456df1d` against `main` @ `9888ea27c6b87924d98a30f2cc9e477c3ed92a1d`) remains **UNMERGED** pending independent Co-Owner review and explicit Owner release authorization.
