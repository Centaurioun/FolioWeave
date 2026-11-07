# Goal I-60C adversarial backup audit

Date: 2026-10-26
Audit base: `85999da12d6ea29329d889f3fcbf3e6d5958924c`
Scope: local workspace and application backup/restore, data-root lease and approval reset boundary. All tests used synthetic data in temporary directories. No private archive or external data store was opened.

## Findings and corrections

1. **Fresh nested data roots could not initialize.** The lease tried to resolve the immediate parent before creating it, so a new install with multiple missing parent levels failed with `ENOENT`. Added a regression that first failed, then changed lease initialization to create missing ancestors privately. It verifies the data root and new parents are mode `0700`, while an existing `0755` parent remains unchanged. The real server-entrypoint lease test now starts with a nested, absent data path.
2. **Backup changed permissions on a caller-owned parent.** The legacy workspace backup acquired a lease with default permission tightening on `dirname(sourceRoot)`, changing a synthetic `0755` parent to `0700`. Added a failing regression, then disabled that permission adjustment for this lease. The actual source workspace remains independently required to be private.

The independent tests also found two application restore defects in the inherited implementation:

3. **Payload-root symlink escape.** A symlink replacing the backup's `payload` directory was followed, and restore succeeded by reading an outside directory. Restore now checks the payload and each expected store root with `lstat`-based private-directory validation before traversal. The synthetic exploit regression failed before the fix and now rejects the bundle without publishing a target.
4. **Empty mandatory store omitted on restore.** The manifest lists files, not empty directories. A valid backup with an empty `native-jobs-v1` store therefore failed validation after restore staging. Restore now creates all three fixed store roots before populating manifested files. Regression confirms the restored empty job store loads successfully.

## Boundary audit

- The application format explicitly allows only `projects-v1`, `artifacts-v1`, and `native-jobs-v1` in its payload. The manifest records dispositions for approvals, discovery/session data, materializations, worker locks, external configured stores, unknown entries and the job writer lock.
- Project workspace validation checks its source identities and recorded SHA-256 values. Artifact validation checks manifest/object hashes and references. Native job snapshot, journal and recovery-tail data are included and validated; normalization marks interrupted work for recovery and no code path dispatches/replays a native operation during backup or restore.
- Approval data is excluded. Restored state writes a fresh marker/approval identity; server startup resolves the marker before configured external approval paths and uses a fresh empty store. The external approval file is not read, copied or modified. Malformed marker handling is fail-closed. Existing regression covers marker parsing and external path behavior.
- Discovery credentials/session state is absent from payload files (asserted by scanning each file for the synthetic ticket credential), and materialization/worker-lock paths are not copied.
- Backup and restore reject existing destinations; backup publishes its manifest last. Restore validates the full manifest and every payload hash before staging and atomically publishes a new root. A missing completion manifest, missing payload, tampered hash, traversal path, symlinked payload, extra/unmanifested entry, duplicate path, byte/file bound violation, and nonempty destination are covered by tests.
- Payload file readers and traversal use no-follow/lstat checks, and existing artifact-store tests cover symlinks and unrelated hard links. Restored files/directories, backup files/directories, manifests and lease files are created with owner-only modes. Workspace restore additionally verifies the original source bytes and SHA-256.
- The server's production `startServer()` entrypoint holds the same exclusive offline lease used by application backup. Active/stale lock behavior is tested. Lease scope is local coordination for this configured data root; it does not control external writers or network filesystems.
- Encryption is **NOT IMPLEMENTED**. The application manifest hashes provide integrity against accidental corruption, not confidentiality or authenticity. The documented policy requires operator verification of FileVault/full-volume encryption and encrypted portable backup media; no key is generated or stored.

## Verification

- TDD evidence: the three added defect reproductions (permissions, payload-root symlink, empty store) were run red before their corresponding fixes, then green.
- Focused recovery/backup suite: `tsx --test tests/local-backup.test.ts tests/local-application-backup.test.ts tests/local-data-lease-server.test.ts tests/issue-composition-recovery.test.ts` — **31 passed, 0 failed**. This includes Composer fault-injection recovery cases.
- Full unit suite: `npm test` — **436 passed, 0 failed**.
- Production frontend build: `npm run build` — passed.
- `npm run lint` did not pass because the checkout lacks `@playwright/test` and `@axe-core/playwright`; resulting E2E implicit-any diagnostics follow from those missing type packages. No dependency installation was performed.

## Remaining limits and risks

- The backup manifest is not signed or authenticated. An attacker able to replace both manifest and payload can produce a self-consistent bundle; SHA-256 alone is not authenticity.
- The implementation cannot verify volume encryption, protect plaintext from processes running as the logged-in user after unlock, or provide protection from privileged users, malware, filesystem snapshots, or hardware failure.
- The lease is cooperative local-filesystem coordination. External/custom stores, other processes that ignore the lease, and network filesystem semantics are outside its consistency guarantee. Stale leases require operator inspection and removal.
- If a filesystem error occurs after the final restore rename, the target may already be published even if a later durability operation reports failure; operators should inspect the target before retrying. No automatic deletion is appropriate because the rename may have committed.
- CI/hosted checks were not run during this bounded audit.
