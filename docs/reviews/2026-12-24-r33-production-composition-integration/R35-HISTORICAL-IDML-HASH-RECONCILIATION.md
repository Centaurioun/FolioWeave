# R35 Historical IDML Hash Reconciliation

Task: `FW-R35-NATIVE-TRUST-ROOT-FINAL-CLOSURE-01` — Workstream B

Authority: FW-ORCH-EXCHANGE-0089, Co-Owner Ruling 35

Method: read-only artifact hashing and source-history inspection; no manifest edits, fixture-file writes, native operations, or qualification dispatch.

## Findings

| Claim or artifact | Evidence | Disposition |
| --- | --- | --- |
| Ruling 24 controlling base IDML: `23e11de1f2212a8ef3106e354b6508c710fd2197ad7b9200158bdc0826a01351` | SHA-256 of the preserved `fw-r13-multipage-002` input `base.idml`; also output from current `buildTurkishMultiPageSyntheticPair` at plan revisions 1 and 2. | Independently reproduced from actual preserved bytes and current generator. |
| Ruling 34 reported fixture base IDML: `23e11de1f2212a8ef3106e354e6508c710fd2197ad7b9200158bdc0826a01351` | The value appears in R34's proposal amendment and was repeated in the R34 receipt. No matching IDML bytes were found in the inspected R13-002, R16, R13 preflight, or current R32 diagnostic artifacts. | Likely transcription error. Preserve the historical claim; no source bytes support it. |
| Earlier R16/preflight base IDML | Preserved R16 and R13 preflight `turkish-multipage-base.idml` files both hash to `a808eba9e78732fbff3d96084a1dd36a687fca2787a4b7e9dcbe84b1e9483c7d`. | These are different historical source bytes from the later Ruling 24 / R13-002 base. They do not contradict the Ruling 24 bundle. |
| Ruling 24 bundle | Preserved `fw-r13-multipage-002` input hashes: DOCX `0cc1355819a7a5dbe8ab78da7258bd67f5004f9d3e3b0ba928161ff98eab4bb7`; base IDML `23e11de1f2212a8ef3106e354b6508c710fd2197ad7b9200158bdc0826a01351`; composed IDML `27508870fa87ec552bbf13a518d087cf18a1500524285281a763467906312139`; overflow layout `078891796ea0dadabb093735d0d493d4f4fe04bd5c5ce5e3d0d3e16e1e82193a`. | All four actual input files match their recorded Ruling 24 identities. Files remain local and were not copied into this repository. |
| Revision-specific overflow layout | Current fixture helper produces `857693b4d15b55ff9ec29d07e5dc4e817f8a6b2d37dd2ae2825e5c5eb2e412ae` for revision 1 and `078891796ea0dadabb093735d0d493d4f4fe04bd5c5ce5e3d0d3e16e1e82193a` for revision 2. | Ruling 19's revision-1 and Ruling 24's revision-2 identities remain distinct. The original Ruling 19 bytes and invocation were not recovered. |

## Provenance and limits

The preserved R13-002 `inputs/base.idml` is an actual synthetic qualification input, not a hash copied from prose. The R16 and R13 preflight directories contain earlier base IDML bytes with a different digest. Current source history records the Ruling 24 `b` value and the R34 `e` report in the same R34 candidate documentation; Git history alone does not establish where the `e` value originated. No bytes with that digest were present in the inspected artifacts. The current helper invocation and the preserved R13-002 base independently agree on `b`, so the best-supported classification for `e` is a transcription error. The original R34 evidence source is unavailable, so that origin cannot be proven.

The four R13-002 bundle inputs were hashed in place. They were not opened in InDesign, copied, modified, or republished. The ignored R32 manifest was read as documentation only; no expected hash or frozen artifact was altered. The exact-bundle source-hash discrepancy is resolved against the preserved Ruling 24 base artifact, while the original revision-1 overflow-layout bytes remain unavailable.
