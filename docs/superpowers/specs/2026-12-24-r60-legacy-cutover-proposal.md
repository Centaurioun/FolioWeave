# R60 legacy cutover and historical qualification disposition

Status: proposal only under FW-ORCH-EXCHANGE-0141 / R60. No provisioning, migration, retirement, lock operation or native dispatch is authorized.

## Historical record

The first qualification `fw-r13-multipage-001` remains FAIL. Its job is `f0aeb09d-545a-4801-820a-5349c0a0ab2c` and its historical lock is `76d72cbe-db79-4e21-aab3-7a5f6592a586`. Ruling 21's accepted disposition is `RECONCILED` / `failure-cleaned`, inactive barrier and released historical lock. The R34 and controlled-suspension wording about an active barrier conflicts with the accepted disposition; it is not fresh observation. Current live state has not been inspected. See the [R35 clarification](../../security/native-publishing-approval-review-ledger.md) and [suspension receipt](../../orchestration/runs/FW-H0-RUN-20261223-01/FW-CONTROLLED-SUSPENSION-RECEIPT.md). No record is changed by this proposal.

The one remaining attempt is reserved and blocked. The frozen second bundle is documented by [R35](../../reviews/2026-12-24-r33-production-composition-integration/R35-HISTORICAL-IDML-HASH-RECONCILIATION.md): DOCX `0cc1355819a7a5dbe8ab78da7258bd67f5004f9d3e3b0ba928161ff98eab4bb7`, base IDML `23e11de1f2212a8ef3106e354b6508c710fd2197ad7b9200158bdc0826a01351`, composed IDML `27508870fa87ec552bbf13a518d087cf18a1500524281a763467906312139`, overflow layout `078891796ea0dadabb093735d0d493d4f4fe04bd5c5ce5e3d0d3e16e1e82193a`. These are historical identities, not a new byte verification.

## Decision and limitations

R59 derives a future production identity from the composition, source article and story. Its new database cannot import or authorize the old consumed admission. The historical qualification run and its frozen output scope cannot presently be shown equivalent to that derived identity through a supported migration path. Creating a different composition or run to obtain a fresh approval would bypass the historical lineage. Therefore do not continue the historical qualification through the new API. A later bounded design must establish exact identity and output-scope equivalence, preserve the consumed admission and failed verdict, and establish an explicitly authorized causal successor. If that cannot be demonstrated, retain the blocked attempt and request a separate disposition; never substitute a new run or frozen manifest.

## Proposed cutover gates

1. Obtain a separate Owner/Co-Owner operational ruling defining the authority generation, protected root, operator, rollback plan and historical disposition. Inventory running and launchable legacy writers and all relevant stores, roots, keys and host locks. Establish actual quiescence before changing anything. Old binaries cannot be constrained by new code.
2. Preserve immutable originals and exact historical evidence. Inventory backup exclusions, obtain authorization for any private material, and verify an isolated restore and hashes. Record the live recovery disposition only from authorized read-only evidence; stop on mismatch with Ruling 21.
3. Establish a protected destination and block unsupported old writers operationally. Provision a new empty authority only after approval. Do not import legacy grants or silently rewrite historical records. Validate identity, access controls, generation and fixed host domain with synthetic checks before activation.
4. Reconcile historical admission and frozen bundle identity separately. Require a reviewed mapping to the exact historical production identity, consumed grant and output scope before any successor can be issued. If absent, leave it blocked. Obtain separate authorization for any live migration, credential work or native qualification; each remains outside R60.
5. Record an activation receipt and rollback evidence. On uncertainty, stop, preserve both generations and require manual review; do not restore an old authority into an active domain or automatically retry a native operation.
