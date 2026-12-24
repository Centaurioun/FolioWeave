# R61 offline execution-authority cutover plan

Status: proposed, documentation only. Baseline `5c7edee2588dce884dee65603f98df8856f1245f`. This plan grants no operational authority. No live inventory, provisioning, credential access, migration, native operation or application launch is performed here. Each gate requires a separately recorded Owner/Co-Owner ruling and an operator receipt before the next gate.

## 1. Scope and authority

Name the deployment, machine, OS identities, operator, approver, maintenance window, exact release digest, protected data root and rollback owner in the ruling. Specify whether the destination is a dedicated OS identity or another independently enforced boundary. Record which clients may authenticate, which operations are allowed and the abort authority. Keep native dispatch disabled throughout preparation. Use redacted identifiers and digests in shared receipts; keep private inventories and secrets in the approved private location.

The coordinated host lease is `/tmp/folioweave-host-lock/native-indesign-host.lock` in `packages/native-bridge/src/durable-host-lock.ts`. It serializes cooperating writers using that domain. The legacy resolver honors `FOLIOWEAVE_HOST_LOCK_PATH` and otherwise uses the OS temporary directory; inspect effective configuration and reject deviations from the coordinated domain rather than assuming equality. Legacy lock paths, old binaries, arbitrary same-user processes and direct AppleEvents can bypass it. Permissions on a directory and SQLite identity checks alone do not exclude a process with the same OS authority. Establish and verify OS-enforced exclusion for unsupported writers or stop. Do not claim host-wide exclusion from a cooperative lock.

## 2. Inventory and quiescence

Under separate read-only authorization, inventory running processes and launchable writers. Include service managers, login items, scheduled jobs, shell wrappers, CLI binaries, old worktrees, desktop clients, direct native-inspector tools and AppleEvents-capable paths. Record executable identity, version, OS user, parent or launcher, configuration source, restart policy and owner. Enumerate data roots, SQLite databases and sidecars, legacy and coordinated lock paths and guards, run directories, credentials by reference, and backup destinations. Identify active, pending and uncertain native jobs and their exact generation, run, admission and lock IDs. Record unknowns explicitly.

Obtain approval to stop writers and inhibit automatic relaunch. Drain work only through the authorized procedure. Record process and launcher checks before and after, and independently verify no writer can relaunch in the protected domain. A dead PID or stale heartbeat alone cannot authorize lock removal. Do not stop an unrelated process or delete a guard. Any unknown writer, unresolved post-intent operation or conflicting lock blocks cutover and goes to manual review. Keep the native host idle.

## 3. Preservation and restore gate

Create a private manifest of immutable originals and historical evidence with file identity, size and SHA-256. Enumerate backup exclusions, including private documents, licensed fonts, credentials, ephemeral locks, SQLite WAL/SHM, private run outputs and external roots. Assign a retention and recovery owner to each exclusion. Never publish private material or copy credentials into a report.

Use an approved consistent SQLite backup procedure after quiescence and preserve the original store and its audit trail. Restore into an isolated, non-serving destination. Verify restored file hashes, database integrity and expected record counts and relationships, including consumed admissions and audit records. Record the actual restore result and exclusions. A backup that has not been restored and checked is unverified. Do not open an identity-bound restored database as an active authority or replace the original in place. Restore identity mismatch is expected to require a separately reviewed recovery procedure.

## 4. Protected destination and configuration

After the preservation gate and separate provisioning approval, create a private empty destination with the approved OS owner and restrictive permissions. Verify canonical paths, directory and database identity, mount and symlink boundaries, access controls and absence of alternate writable aliases. Provision a new empty authority using the explicit provisioning tool only under the approved identity. Record its generated identity and generation. Provisioning does not activate consumers. Reject foreign copies, old schemas and unexpected generations.

Pin service executable, release digest, canonical root, fixed host-lock domain and authenticated identity source in protected service configuration. Do not accept caller-supplied actor identity, data roots or lock overrides. Inventory and disable legacy native routes and standalone publishing entrypoints at the deployment boundary. Retain non-native workflows where authorized. Configure clients for the authenticated service endpoint and approved identity, and keep old clients unable to write. Verify exported app factories and startup do not implicitly initialize authority.

Record credential references and ownership without recording secret values. Issue or rotate credentials through the approved credential system, restrict access to the intended principal and revoke legacy write credentials after preservation and approval. Verify old credentials cannot authorize the new generation. Never copy old approvals into the new store. Record generation changes and credential revocation receipts separately.

## 5. Historical admission disposition

The first `fw-r13-multipage-001` qualification remains FAIL. Ruling 21 records job `f0aeb09d-545a-4801-820a-5349c0a0ab2c`, lock `76d72cbe-db79-4e21-aab3-7a5f6592a586`, RECONCILED / failure-cleaned, inactive barrier and released historical lock. Later conflicting active-barrier wording is not live evidence. Current state requires separately authorized observation.

The remaining attempt remains reserved and blocked. R61 read-only hashing of the preserved synthetic bundle confirms the 64-character composed-IDML digest recorded in the pinned R35 reconciliation. The malformed value quoted in the R60 proposal was a transcription error in that proposal. See the [R61 byte receipt](2026-12-24-r61-frozen-byte-reconciliation.md). The original R32 diagnostic manifest and standalone QC receipt were not located in the scoped search. Preserve the failed verdict, consumed grant, frozen manifest and original scope. The new authority has no supported import of the old grant. A future reviewed mapping must prove exact production identity and output-scope equivalence and authorize a causal successor. Otherwise retain the block. Do not create a substitute run or silently rewrite history.

## 6. Verification and activation

With dispatch disabled, run separately authorized synthetic checks against the new destination and service. Verify root and database identity, generation, authentication and actor binding, refusal of foreign paths and old grants, concurrency fencing, fixed host-lock contention between cooperating processes, and fail-closed recovery on uncertain outcomes. Check OS access from the legacy principal and verify launcher inhibition independently. Use synthetic resources only. No native host calls are implied by these checks.

Record exact release, configuration digest, generation, access-control results, test commands and results, exclusions, restore receipt, quiescence receipt and unresolved risks. Require independent review and an explicit activation ruling. Only then enable the approved service and clients in the defined window. Verify the running service identity and configuration, authenticated read-only status, refusal of legacy access and continued exclusion. Record activation time and operator. Native dispatch and historical qualification each require their own authorization and proof. Failed verification leaves dispatch disabled.

## 7. Failure containment and rollback

On any mismatch, uncertain commit, unknown writer, lock conflict or failed access check, disable entrypoints and prevent relaunch. Preserve both generations, SQLite sidecars, lock and guard identities, audit and run evidence. Do not steal locks, retry dispatch or restore an old store into an active domain. Escalate with exact observed identities and the last confirmed step.

Rollback first quiesces the new service and clients and preserves the new generation. Revert only the approved non-native service configuration if safe. Re-enabling legacy native writers requires a separate ruling and independently verified exclusion. A restored authority requires a new reviewed generation and disposition of outstanding grants and host slots. Post-intent uncertainty requires the documented proof-bound recovery procedure and separate lock release verification. Unknown identities require manual inspection. Record rollback or containment and the owner of the next decision.

## 8. Mandatory deployment checks

- Inspect the effective `options.executionAuthorityRoot` and `dataRoot` in the actual service and exported app factory configuration. Verify the canonical protected destination and fixed coordinated lock path, including environment and temporary-directory overrides. Reject any mismatch.
- Treat paired local sessions and the startup `FOLIOWEAVE_APPROVAL_HMAC_KEY` as distinct credentials. Revoke old sessions and verify their rejection. Plan key rotation and retention of authorized recovery-verification capability separately; never expose key values or import grants. Verify old and new credential behavior before activation.
- The execute route is registered and key availability is not a dispatch prohibition. Before synthetic verification, require an independently enforced denial of native launch and execute access, for example a protected isolated process and routing policy without native capability. Demonstrate refusal without dispatch. Pairing and loopback alone do not provide OS isolation. If the denial cannot be demonstrated, stop. Service activation still does not authorize native dispatch.
- A failed provisioning attempt can leave partial files or a lock. Stop, preserve and inspect identities under the operator procedure. Do not retry, remove or overwrite them automatically.
