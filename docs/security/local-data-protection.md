# Local data backup and recovery

FolioWeave stores durable project state locally. The application backup command creates a cold, versioned snapshot of the supported authoritative stores and restore verifies the complete manifest before publishing a new data root.

## Commands

Use a new destination path for each backup and restore. Existing destinations are refused and are never overwritten.

```sh
./node_modules/.bin/tsx tools/local-backup.ts create-application "$FOLIOWEAVE_DATA_DIR" "/secure/location/folio-backup-20261026"
./node_modules/.bin/tsx tools/local-backup.ts restore-application "/secure/location/folio-backup-20261026" "/new/private/folio-data"
```

The legacy `create` and `restore` operations continue to handle one `ProjectRepository` workspace. The application operations are bounded to 1 GiB and 20,000 files by default. Payload and manifest files are SHA-256 checked; files and directories are created with owner-only permissions. Symlinks, hard links, traversal paths, unmanifested content, incomplete backups, corrupt hashes and existing destinations are refused. Restore builds a private staging tree and publishes it atomically.

## Consistency boundary

The running server holds an exclusive process-level lease for its configured data root. Backup and restore acquire that same lease and fail while the server is active. An existing lease is never reclaimed automatically after a crash; an operator must inspect the process and lock before removing a stale lock. This makes the supported workflow intentionally offline-only. The lease is local-filesystem coordination, not a distributed lock for network filesystems or external writers.

## Durable-store policy

Application backups use manifest `schemaVersion: 2`. Legacy `schemaVersion: 1` bundles omit `execution-authority-v1` and `approval-claims-v1` and are rejected fail-closed on restore until migrated or recreated with a `schemaVersion: 2` backup.

| Store | Backup behavior | Reason / restore handling |
| --- | --- | --- |
| `projects-v1` | Included and validated | Workspace metadata and immutable source blobs; project references and source hashes are checked. |
| `artifacts-v1` | Included and validated | Artifact manifest and source, derivative and report objects; content hashes and job/project references are checked. Materialization inode/path references are removed because the copies are excluded and can be regenerated. |
| `native-jobs-v1` | Included and recovered without replay | Snapshot, hash-chained journal and recovery-tail sidecars preserve audit/reconciliation evidence. No native operation is replayed. Queued work becomes failed with a restore-required reason; running/unknown outcomes require reconciliation. A writer lock makes backup refuse. |
| `execution-authority-v1` | Included as clean SQLite snapshot; re-bound without replay | Backed up via `VACUUM INTO` so committed WAL state is captured in a single verified SQLite file without WAL/SHM sidecars. Backup refuses if any run is in a non-terminal active state (`reserved`, `retiring`, `dispatching`, `unknown`), if any host reservation or `recovery_receipts` row is incomplete, if `recovery-receipts/` contains `.in-progress` or unmatched `.prepared` receipts, or if a `DurableRecoveryStore` barrier is active. On restore, `PRAGMA integrity_check` is verified before publish; after atomic publish under the exclusive data lease, the restore-only helper re-binds the singleton `identity` row (`root`, `root_dev`, `root_ino`, `db_dev`, `db_ino`) with a fresh `generation`, retires any remaining `approved`/`queued` authorizations, and preserves immutable `audit` and `retirements` rows. |
| `approval-claims-v1` | Included as verified audit history | Hash-chained `approval-claims.journal` and recovery tails preserve admission/reconciliation audit history. Backup refuses if `claims.writer-lock` exists, if the journal has an uncommitted torn tail, or if any claim is in an active non-terminal state (`claim_pending`, `approval_consumed`, `job_admitted`, `dispatched`, `unknown_outcome`, `reconciliation_required`). |
| `native-approval-hmac.key` | Excluded; rotate and reauthorize (`excluded-rotate-and-reauthorize`) | Signing key material is never copied into backups. A non-reversible SHA-256 fingerprint is recorded in the manifest and copied to `application-restore-state-v1.json` so startup fencing blocks accidental reuse of the pre-restore key. |
| Approval records | Excluded; reauthorization required | Persisted grants must not reactivate after restore. While `application-restore-state-v1.json` remains present, the server overrides `FOLIOWEAVE_APPROVAL_STORE_PATH` and uses a single isolated `approval-records-restored-<approvalStoreId>.json` file inside the restored `dataRoot`, reusing that same isolated file across restarts until an operator clears the marker. The external file is not read, copied, or modified. |
| Native discovery/session journal | Excluded; recreate empty | Credentials and one-use session state are not portable recovery state. |
| `native-materializations` | Excluded; regenerate | Derived copies are rebuildable from included source/artifact evidence. |
| `native-worker` locks | Excluded as ephemeral | Runtime locks must not be carried into a new process. |
| Configured stores outside `dataRoot` | Excluded | The bundle does not follow arbitrary path configuration or copy external files. |
| Unclassified data-root entries | Excluded | Only the explicit authoritative stores above are copied. Existing application data remains untouched. |

### Post-restore fencing and key rotation

After `restore-application` publishes a new `dataRoot`, it writes a private `0600` marker at `<dataRoot>/application-restore-state-v1.json` (`schemaVersion: 2`). While this marker is active:

1. **Approval store isolation**: `resolveApprovalStorePath` ignores `FOLIOWEAVE_APPROVAL_STORE_PATH` and consistently resolves to `<dataRoot>/approval-records-restored-<approvalStoreId>.json` across restarts.
2. **External authority and key fencing**: Server startup refuses external `executionAuthorityRoot` paths outside `<dataRoot>/execution-authority-v1`, refuses external `FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE` paths outside `<dataRoot>/native-approval-hmac.key`, refuses ambient `FOLIOWEAVE_APPROVAL_HMAC_KEY` environment overrides, and refuses any key whose fingerprint matches the pre-restore `native-approval-hmac.key`.
3. **Fail-closed marker validation**: Malformed, tampered, symlinked, or non-`0600` markers fail closed rather than falling back to external paths.

To resume normal operation after restore:
1. Unset any inherited `FOLIOWEAVE_APPROVAL_HMAC_KEY` and `FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE` environment variables pointing to pre-restore keys.
2. Provision a fresh signing key inside the restored `dataRoot` with `FOLIOWEAVE_DATA_DIR="/new/private/folio-data" npm run native:approval-key:init` (or `tsx tools/native-inspector/init-native-approval-key.ts`).
3. Start the server against the restored `dataRoot`, review interrupted jobs and execution-authority audit history, and reauthorize any needed actions through the normal approval flow.
4. Only after verifying key rotation and the authorization boundary, remove `<dataRoot>/application-restore-state-v1.json` if you intend to return to custom external store configuration.

## Encryption decision and operational limits

**FolioWeave does not encrypt workspace or backup payloads at the application layer.** The CLI reports `"applicationEncryptionAtRest":"not-implemented"`. The backup manifest and SHA-256 digests provide integrity checks against accidental corruption; they do not provide confidentiality, authenticity, or protection against an attacker who can replace both the manifest and payloads.

The current deployment is a loopback, single-user workstation application. The selected at-rest policy is operating-system volume encryption for the primary data volume and an encrypted destination volume for every portable/off-device backup. On a Mac, verify FileVault in System Settings → Privacy & Security before relying on the startup disk for offline protection. Apple says Apple silicon and T2 Macs encrypt data automatically, while FileVault adds the requirement to authenticate before access to the startup disk; FileVault status still needs to be checked on the actual machine. See [Apple's FileVault guide](https://support.apple.com/en-gb/guide/mac-help/mh11785/27/mac/27). A backup copied to removable or network storage must be encrypted at that destination too. Apple warns that an unencrypted external backup disk can be read by anyone who obtains it and documents how to encrypt a backup disk in [Keep your Time Machine backup disk secure](https://support.apple.com/guide/mac-help/keep-your-time-machine-backup-disk-secure-mh21241/mac). FolioWeave cannot inspect or enforce the encryption state of the destination volume. Verify it before running the command; do not treat a same-device copy as protection from device loss.

| Approach | Fit for this deployment | Decision |
| --- | --- | --- |
| FileVault plus encrypted backup volumes | Covers all supported stores and backup bytes without application format/key changes; protects powered-off or physically lost media when configured. It does not protect data from the logged-in account, malware running as that account, or an unlocked system. | **Selected operational policy.** The operator must verify encryption separately on both the primary and backup volumes. |
| Application-managed encryption | Could make a copied backup opaque on an unencrypted volume, but the current backup tool has no encryption format, migration, passphrase UX, or supported key service. Adding it safely also requires authenticated decryption, recovery and rotation workflows. | Not implemented; revisit if backups must be safely portable onto unencrypted storage or if the threat model includes access to mounted data by the local account. |
| OS Keychain-backed application keys | Apple provides encrypted Keychain storage for small secrets and cryptographic keys through [Keychain Services](https://developer.apple.com/documentation/security/keychain-services). FolioWeave currently has no Keychain integration. A Mac-local key would also require a deliberate transfer/recovery design before another machine could restore application-encrypted backups. | Not implemented; no key is generated, stored, exported, or logged. |

The selected approach is proportionate to the current offline, single-user workstation threat model, while remaining an operator-enforced requirement rather than an application guarantee. Files remain plaintext to processes running as the user after the encrypted volume is unlocked. Owner-only mode bits do not protect against the same OS account, privileged users, malware, filesystem snapshots, or hardware failure. On non-Mac systems, use the operating system's equivalent full-volume encryption and verify that portable backup media is encrypted.

Only the application's configured `dataRoot` is coordinated by the lease. External/custom project repositories, approval stores, network filesystem writers, and other processes that ignore the lease are outside the consistency guarantee. Back up while the server is stopped and ensure no external writer is mutating these stores. Owner-only mode bits do not protect against the same OS account, privileged users, filesystem snapshots, malware, or hardware failure.

## Conditional Gemini privacy (#61)

Gemini suggestions are disabled by default at the API boundary. A user must first confirm a disclosure describing the purpose, provider, exact minimized fields, and Google’s conditional data-use/retention terms. The server issues a two-minute, single-use, in-memory grant bound to the project, article, and current source SHA-256. The grant can be revoked before use, disappears on restart, and is consumed even when its scope does not match. The browser opens this disclosure before requesting a grant; cancelling sends no article content and creates no grant.

The current `generateContent` request sends only editorial role, word/segment/table/footnote/image counts, the set of segment roles, archetype content roles, and expected slot labels filtered through a fixed allowlist (`headline`, `subtitle`, `byline`, `heroImage`, `lead`, `heading`, `body`, `pullQuote`, `table`, `footnote`, `caption`). User-defined or unknown slot strings are omitted. It excludes manuscript prose, title, byline, subtitle, filenames, article/source IDs, source hash, and media. Archetypes are represented by ordinal positions; returned ordinals are mapped back locally. Requests are made only when configured and after per-article user confirmation. Provider exceptions are replaced with a generic error; server responses do not expose provider error strings or log payloads.

**External processing is real when consent is granted.** This is not a local model. Google’s [Gemini API Additional Terms](https://ai.google.dev/gemini-api/terms) state that unpaid service content can be used to provide, improve, and develop Google products and ML technologies and may be reviewed by humans. For paid service, Google says prompts/responses are not used to improve products, but may be logged for a limited period for abuse monitoring and legal requirements. The [Zero Data Retention guide](https://ai.google.dev/gemini-api/docs/zdr) describes feature-specific retention; for example, Files API content persists until deleted or expired and must not be used for this implementation. The [logging guide](https://ai.google.dev/gemini-api/docs/logs-policy) describes a default maximum 55-day log retention, with project settings and datasets affecting actual retention. FolioWeave cannot determine the user's billing status, region, project logging settings, or applicable Google account terms. The prompt does not use Files API, Interactions state, explicit context caching, or grounding. The disclosure therefore states the tier-dependent outcomes and does not promise zero retention.

This is a **conditional #61 implementation**, not universal privacy or zero-retention protection. The consent assertion is an ordinary same-origin local HTTP action, not strong user authentication; local malware or another process able to control the browser can act as the user. Grants are volatile and lost on restart. Structural counts and role combinations can still be identifying in unusual small corpora. Users must not consent to sending confidential content if their Google service terms do not permit it. Official terms checked 2026-10-26; provider terms and settings can change, so re-check before use.
