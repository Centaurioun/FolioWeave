# R61 frozen synthetic byte reconciliation

Status: read-only evidence proposal under R61. No frozen file, manifest, approval or historical record was changed. This is not authorization to resume qualification.

## Direct byte receipt

Receipt `R61-BYTES-01`, observed 2026-12-24 UTC by the lead and independently by the frozen-identity worker. Both read-only SHA-256 and byte-count observations of the four inputs in the preserved `fw-r13-multipage-002` synthetic qualification bundle agreed. The evidence root remains in the isolated local qualification worktree; the files were not copied or published. The lead ran the following commands from the bundle root; the redacted output is recorded in the table.

```sh
shasum -a 256 inputs/article.docx inputs/base.idml inputs/composed.idml inputs/overflow-layout.json
wc -c inputs/article.docx inputs/base.idml inputs/composed.idml inputs/overflow-layout.json
```

| Relative input | Bytes | SHA-256 |
| --- | ---: | --- |
| `inputs/article.docx` | 5434 | `0cc1355819a7a5dbe8ab78da7258bd67f5004f9d3e3b0ba928161ff98eab4bb7` |
| `inputs/base.idml` | 4167 | `23e11de1f2212a8ef3106e354b6508c710fd2197ad7b9200158bdc0826a01351` |
| `inputs/composed.idml` | 10220 | `27508870fa87ec552bbf13a518d087cf18a1500524285281a763467906312139` |
| `inputs/overflow-layout.json` | 28093 | `078891796ea0dadabb093735d0d493d4f4fe04bd5c5ce5e3d0d3e16e1e82193a` |

The actual [R35 reconciliation](../../reviews/2026-12-24-r33-production-composition-integration/R35-HISTORICAL-IDML-HASH-RECONCILIATION.md) and [R33 proposal](../../reviews/2026-12-24-r33-production-composition-integration/PROPOSAL.md) both record the valid composed digest above. The [R60 proposal](2026-12-24-r60-legacy-cutover-proposal.md) quotes a shortened value and attributes it to R35. That attribution is incorrect: the pinned R35 document contains the full value. The shortened R60 string is not a SHA-256 identity. The current preserved bytes establish the composed digest directly; no manifest correction or frozen-byte replacement is needed to establish this byte identity. Preserve the historical records and append this clarification.

The overflow digest is for the preserved revision-2 JSON bytes. The revision-1 value `857693b4d15b55ff9ec29d07e5dc4e817f8a6b2d37dd2ae2825e5c5eb2e412ae` is a distinct historical claim; the original revision-1 bytes and invocation remain unavailable. Do not substitute one for the other.

## Provenance and remaining limits

R33 §2.3–2.4 records the direct producer, source block and story-text digest domains, style and geometry differences, and the historical comparison. R35 records the preserved input hash check. The original R32 diagnostic manifest and standalone historical composition/QC receipts were not located in the scoped synthetic worktrees inspected. Their described contents are documentary evidence, not newly verified receipt bytes. The source-block digest, flattened story text digest and artifact-byte digest have different domains. No claim is made that the original consumed admission, production run identity, authorized output scope and current authority binding are equivalent.

The failed first qualification and reserved second attempt remain unchanged. See the [lineage proposal](2026-12-24-r61-historical-lineage-proposal.md) and [offline cutover plan](2026-12-24-r61-offline-cutover-plan.md) for the remaining authority gates.
