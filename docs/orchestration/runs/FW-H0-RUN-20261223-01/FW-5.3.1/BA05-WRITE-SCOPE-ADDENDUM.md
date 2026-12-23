# FW-5.3.1 BA05 write-scope addendum

Run: `FW-H0-RUN-20261223-01`
Task: `FW-5.3.1`
Authority: EXCHANGE-0026 / RUL-130–131
Product baseline: `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f`, tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`
Proposal: [REMEDIATION-PROPOSAL.md](REMEDIATION-PROPOSAL.md)

This addendum resolves BA05 file ownership and supersedes the conditional candidate-file language in the proposal for this bounded correction. It does not authorize product edits; it records the exact proposed write boundary for a later separately authorized implementation package.

## Exact product write set

| Path | Ownership | Bounded role |
|---|---|---|
| `src/server/artifact-store.ts` | Write | Extend the existing managed-object audit to enumerate report objects under the artifact store's owned report directory and existing artifact-shaped filename convention. Preserve the existing result arrays and deterministic, non-destructive behavior. |
| `tests/artifact-store.test.ts` | Write | Add focused store-level fixtures for valid report references, missing/corrupt report bytes, report orphan observation, deterministic enumeration and preservation of report/object/manifest bytes. |
| `tests/local-application-backup.test.ts` | Write | Add end-to-end application restore compatibility coverage for valid references and rejection of orphan, corrupt or missing artifact states, while asserting failed restore leaves the destination unpublished. |

`src/server/local-backup.ts` is a **read-only consumer** for this correction. Its existing restore validation calls the artifact audit and rejects the payload when `missingArtifactIds`, `corruptArtifactIds` or `orphanFileIds` is nonempty. The proposed fix should preserve that existing predicate and report report-orphan IDs through the current `orphanFileIds` array. No schema/API change, new severity enum, backup-source edit or additional product source path is proposed.

## Why the application-backup test is in scope

`tests/artifact-store.test.ts` can establish store-level classification, but it cannot prove that the application restore path consumes those classifications correctly. `tests/local-application-backup.test.ts` exercises `restoreApplicationBackup` end to end and owns the success/rejection boundary: the valid-reference case must still restore; orphan, corrupt and missing artifact cases must reject; and negative cases must leave the destination absent. The existing restore rejection test already demonstrates the destination-not-published assertion for invalid payloads. The bounded implementation should extend the relevant existing cases in this file for artifact audit findings rather than make `src/server/local-backup.ts` writable.

## Scope limits and acceptance boundary

- Keep `src/server/local-backup.ts` read-only and preserve its existing restore rejection condition.
- Enumerate only managed artifact directories and artifact-shaped object filenames under the configured store root; do not add arbitrary filesystem scans.
- Audit remains non-destructive: no object deletion, manifest rewrite, quarantine or automatic repair.
- Keep full backup/restore integration pending until both focused artifact-store cases and end-to-end application restore cases pass on the exact candidate, followed by independent Critic review.
- This file-list amendment does not claim implementation, test execution, integration, release or task acceptance.
