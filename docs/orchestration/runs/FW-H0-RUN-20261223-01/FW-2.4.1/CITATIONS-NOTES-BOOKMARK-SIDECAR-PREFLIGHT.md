# FW-2.4.1 & FW-2.4.2 — Citations, Notes & Bookmark-Map Sidecar Preflight (`FW-03-004`)

## Scope
This preflight documents the deterministic **`FW-03-004` bookmark-map sidecar** contract (`packages/docx-core/src/bookmark-sidecar.ts`) covering:
- DOCX bookmarks (`bookmarkId` -> `sourceBlockId`, `sourceOrder`, offsets)
- Citations (`citationId` -> `sourceBlockId`, optional `targetBookmarkId`)
- Field references (`REF` and `HYPERLINK \l` bookmark anchors via `reference-preparation.ts`)
- Footnotes & endnotes (via `note-preparation.ts`)

## Sidecar Contract (`folioweave-bookmark-map-sidecar` v1)
- Validated strictly with `BookmarkMapSidecarSchema` (Zod).
- Carries `contractId: 'FW-03-004'`, `sourceSha256`, `sourceBlockOrder`, `valid`, `entries[]`, `issues[]`, `summary`, and `integritySha256`.
- `verifyBookmarkMapSidecarIntegrity(sidecar)` recomputes the canonical SHA-256 hash over all fields except `integritySha256`.
- `assertBookmarkMapSidecarValid(sidecar)` fails closed if either the integrity hash is tampered or any error-severity issue exists.

## Fail-Closed Diagnostics
| Issue Code | Severity | Meaning |
| --- | --- | --- |
| `duplicate-bookmark-id` | error | Two or more bookmarks share the same ID |
| `duplicate-citation-id` | error | Two or more citations share the same ID |
| `dangling-bookmark-reference` | error | `REF` or `HYPERLINK \l` points to a missing bookmark |
| `dangling-citation-target` | error | Citation points to a missing bookmark |
| `missing-source-block` | error | Entry references a `sourceBlockId` not present in the ledger |
| `missing-note-definition` | error | Note reference has no matching footnote/endnote definition |
| `ambiguous-note-definition` | error | Duplicate footnote/endnote definitions for the same ID |
| `unlinked-note-definition` | warning | Note definition exists without a body reference |
| `ordering-violation` | error | Non-contiguous `sourceOrder` or round-trip block-order mismatch |
| `invalid-anchor-offset` | error | Note anchor offset is out of bounds or splits a UTF-16 surrogate pair |

Unreferenced bookmarks remain explicitly tracked with `linkageStatus: 'unreferenced'` (never silently dropped).

## Existing Modules Reused
- `packages/docx-core/src/note-preparation.ts` — `prepareDocxNotePlacement`
- `packages/docx-core/src/reference-preparation.ts` — `prepareDocxFieldReference`
- `packages/docx-core/src/content-ledger.ts` — `DocxContentLedger`

## Verification Status
- Bookmark-map sidecar schema, SHA-256 integrity, and fail-closed linkage/ordering checks: implemented & tested in `tests/fw-academic-rich-fidelity.test.ts`.
- Live InDesign cross-reference / footnote placement: **not performed**.
