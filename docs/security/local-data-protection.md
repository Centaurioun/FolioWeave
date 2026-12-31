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

## Read-only artifact observation

`tsx tools/local-artifact-observation.ts <absolute-artifacts-v1-root>` performs a strictly read-only observation of the artifact manifest and its source, derivative, and report object directories. It does not acquire the application-data lease, initialize or repair a store, create a manifest, quarantine files, delete objects, or change permissions. Its read-only filesystem port contains only `lstat`, streaming directory enumeration, and read-only `open` operations. The command prints deterministic finding arrays to stdout and exits with status 2 when it cannot establish a stable observation.

The observation compares root, manifest, managed-directory and object identities while it reads. `stable` means the supported checks detected no change during that pass; it does not provide linearizable snapshot isolation. Concurrent writes may still evade detection on portable filesystems. Unstable or incomplete observations must not be used as reliable recovery plans. Any future remediation must independently acquire the applicable authority and repeat manifest-membership and device/inode checks against current state.

This observation command does not change the existing lease requirements for backup, restore, or other write-capable recovery operations. It is not an executable cleanup plan and does not authorize quarantine, replacement, or deletion. OS-managed access-time updates are outside the application's no-write guarantee.

## Durable-store policy

| Store | Backup behavior | Reason / restore handling |
| --- | --- | --- |
| `projects-v1` | Included and validated (`included-and-validated`) | Workspace metadata and immutable source blobs; project references and source hashes are checked. |
| `artifacts-v1` | Included and validated (`included-and-validated`) | Artifact manifest and source, derivative and report objects; content hashes and job/project references are checked. Materialization inode/path references are removed because the copies are excluded and can be regenerated. |
| `native-jobs-v1` | Included and recovered without replay (`included-recovered-no-replay`) | Snapshot, hash-chained journal and recovery-tail sidecars preserve audit/reconciliation evidence. No native operation is replayed. Queued work becomes failed with a restore-required reason; running/unknown outcomes require reconciliation. A writer lock (`native-job-writer-lock`, `refuse-if-present`) makes backup refuse. |
| `execution-authority-v1` | Excluded from live restore (`excluded-reprovision-required`); quiescence-checked | Live `execution-authority-v1.sqlite` is bound to exact `(root, root_dev, root_ino, db_dev, db_ino)` inodes and is never copied or modified during backup. Pre-backup quiescence refuses backup if any non-terminal run, active reservation/host slot, provisioning lock, or `DurableRecoveryStore` barrier exists. On restore, external `executionAuthorityRoot` overrides are fenced while `application-restore-state-v1.json` remains and `/api/operations/execution-authority/*` returns `503 execution_authority_restore_reprovision_required`. |
| `approval-claims-v1` | Excluded from live restore (`excluded-reauthorize`); quiescence-checked | Claim journal history is exported into the read-only audit archive. Pre-backup quiescence refuses backup if `claims.writer-lock`, a torn journal tail, or any non-terminal approval claim exists. |
| `native-approval-hmac.key` | Excluded (`excluded-rotate-key`) | Signing key material is never copied into backup bundles. On restore, external `FOLIOWEAVE_APPROVAL_HMAC_KEY` and `FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE` overrides are fenced while `application-restore-state-v1.json` remains until a fresh key is initialized. |
| `audit-archive-v1/audit-archive-v1.json` | Included read-only audit archive (`included-readonly-audit-archive`) | Read-only (`0400`), manifest-tracked, SHA-256 verified JSON archive containing completed `execution-authority-v1` `runs`, `retirements`, and `audit` rows plus `approval-claims.journal` events. Verified on restore for compliance inspection without restoring live SQLite idempotency keys. |
| Approval records (`approval-records-v1.json`) | Excluded; reauthorization required (`excluded-reauthorize`) | Persisted grants must not reactivate after restore. A private restore marker (`application-restore-state-v1.json`) isolates approvals to a single restore-scoped file (`approval-records-restored-<approvalStoreId>.json`) reused across restarts and overrides `FOLIOWEAVE_APPROVAL_STORE_PATH` while the marker remains. The external file is not read, copied, or modified. |
| Native discovery/session journal | Excluded; recreate empty (`excluded-recreate-empty`) | Credentials and one-use session state are not portable recovery state. |
| `native-materializations` | Excluded; regenerate (`excluded-regenerable-copies`) | Derived copies are rebuildable from included source/artifact evidence. |
| `native-worker` locks | Excluded as ephemeral (`excluded-ephemeral`) | Runtime locks must not be carried into a new process. |
| Configured stores outside `dataRoot` | Excluded (`excluded-not-under-data-root`) | The bundle does not follow arbitrary path configuration or copy external files. |
| Unclassified data-root entries | Excluded (`excluded-unclassified`) | Only the supported store roots and the read-only audit archive are included. Existing application data remains untouched. |

After restore, review interrupted jobs, the read-only offline audit archive (`audit-archive-v1/audit-archive-v1.json`), and reauthorize any action through the normal approval flow. The restore marker (`application-restore-state-v1.json`) intentionally remains until an operator has reviewed the authorization boundary; while it exists, external `FOLIOWEAVE_APPROVAL_STORE_PATH`, `executionAuthorityRoot`, `FOLIOWEAVE_APPROVAL_HMAC_KEY`, and `FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE` overrides are fenced. The marker is schema-validated; malformed or unsafe markers fail closed rather than falling back to an old configured store or key.

### Post-restore re-provisioning runbook

Before coordinated publishing (`/api/operations/execution-authority/*`) can resume against a restored `dataRoot`:

1. Stop the FolioWeave server if running.
2. Inspect restored projects, artifacts, native job history, and the read-only audit archive at `<restored-data-root>/audit-archive-v1/audit-archive-v1.json`.
3. Remove the restore marker after review:
   ```sh
   rm "<restored-data-root>/application-restore-state-v1.json"
   ```
4. Create a fresh private empty directory and provision a new execution-authority store:
   ```sh
   mkdir -m 0700 "<restored-data-root>/execution-authority-v1"
   node --import tsx tools/native-inspector/provision-execution-authority.ts \
     --data-root "<restored-data-root>/execution-authority-v1" \
     --confirm-initialize-execution-authority
   ```
5. Unset any stale `FOLIOWEAVE_APPROVAL_HMAC_KEY` or `FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE` environment variables and generate a fresh approval HMAC key:
   ```sh
   unset FOLIOWEAVE_APPROVAL_HMAC_KEY FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE
   bun run native:approval-key:init -- "<restored-data-root>"
   ```
6. Start FolioWeave pointing `FOLIOWEAVE_DATA_DIR` at `<restored-data-root>`.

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

## Loopback API host guard and per-boot capability token

The local HTTP server binds exclusively to `127.0.0.1` on the configured `PORT` (default `3000`) and propagates that exact port into host validation and `nativeDiscoveryEndpointOrigin`.

- **All-method loopback host & origin guard**: Every `/api/*` request—including `GET`, `HEAD`, and `OPTIONS` as well as state-changing methods—must present the canonical `Host: 127.0.0.1:<port>` header without duplicate `Host`, `Origin`, `Referer`, or `Sec-Fetch-Site` headers. Any cross-origin `Origin`, `Referer`, or non-`same-origin`/`none` `Sec-Fetch-Site` header is rejected with `403`.
- **Per-boot API capability token**: On each startup, `createAppServer` generates a 256-bit cryptographically random capability token and validates `X-FolioWeave-Local-Token` in constant time inside the global `/api/*` middleware (exempting only the dedicated bearer-authenticated native discovery/channel report callbacks).
- **SPA injection and inline download sandboxing**: In both Vite dev middleware mode and production static mode, the server validates the loopback `Host` on HTML navigation responses, sends `Cache-Control: no-store`, and injects `<meta name="folioweave-local-token" content="...">` into the served HTML. The frontend client automatically forwards `X-FolioWeave-Local-Token` on all `/api/*` calls. For browser-initiated file/artifact downloads and `<object>` PDF previews that cannot attach custom headers, the HTML route also sets a `SameSite=Strict; HttpOnly` cookie (`folio_local_api_token`) scoped to `/api` that is accepted only on `GET /api/files/:fileId/download`, `GET /api/artifacts/:artifactId/download`, and `GET /api/issue-plans/:planId/export`. Inline file downloads (`?inline=1`) always return `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; sandbox`.
- **Local CLI usage**: When `startServer()` runs, it writes the active per-boot token to `$FOLIOWEAVE_DATA_DIR/local-api-token` with `0600` permissions and removes the file on clean shutdown. Local scripts should read that file and send `X-FolioWeave-Local-Token: <token>` against `http://127.0.0.1:<PORT>/api/...` (never `localhost`, which is rejected by the canonical `127.0.0.1` host check).
- **Trust boundary**: These controls defend against cross-origin browser reads/mutations and DNS rebinding from untrusted websites. They do **not** establish multi-user authentication or protect against local malware or other processes running under the same OS user account that can read `$FOLIOWEAVE_DATA_DIR/local-api-token`.

## Conditional Gemini privacy (#61)

Gemini suggestions are disabled by default at the API boundary. A user must first confirm a disclosure describing the purpose, provider, exact minimized fields, and Google’s conditional data-use/retention terms. The server issues a two-minute, single-use, in-memory grant bound to the project, article, and current source SHA-256. The grant can be revoked before use, disappears on restart, and is consumed even when its scope does not match. The browser opens this disclosure before requesting a grant; cancelling sends no article content and creates no grant.

The current `generateContent` request sends only editorial role, word/segment/table/footnote/image counts, the set of segment roles, archetype content roles, and expected slot labels filtered through a fixed allowlist (`headline`, `subtitle`, `byline`, `heroImage`, `lead`, `heading`, `body`, `pullQuote`, `table`, `footnote`, `caption`). User-defined or unknown slot strings are omitted. It excludes manuscript prose, title, byline, subtitle, filenames, article/source IDs, source hash, and media. Archetypes are represented by ordinal positions; returned ordinals are mapped back locally. Requests are made only when configured and after per-article user confirmation. Provider exceptions are replaced with a generic error; server responses do not expose provider error strings or log payloads.

**External processing is real when consent is granted.** This is not a local model. Google’s [Gemini API Additional Terms](https://ai.google.dev/gemini-api/terms) state that unpaid service content can be used to provide, improve, and develop Google products and ML technologies and may be reviewed by humans. For paid service, Google says prompts/responses are not used to improve products, but may be logged for a limited period for abuse monitoring and legal requirements. The [Zero Data Retention guide](https://ai.google.dev/gemini-api/docs/zdr) describes feature-specific retention; for example, Files API content persists until deleted or expired and must not be used for this implementation. The [logging guide](https://ai.google.dev/gemini-api/docs/logs-policy) describes a default maximum 55-day log retention, with project settings and datasets affecting actual retention. FolioWeave cannot determine the user's billing status, region, project logging settings, or applicable Google account terms. The prompt does not use Files API, Interactions state, explicit context caching, or grounding. The disclosure therefore states the tier-dependent outcomes and does not promise zero retention.

This is a **conditional #61 implementation**, not universal privacy or zero-retention protection. The consent assertion is an ordinary same-origin local HTTP action, not strong user authentication. All `/api/*` routes (including `GET`, `HEAD`, `OPTIONS`, and mutations such as `POST /api/ai/consent` and `POST /api/ai/suggest-article`) are served on the canonical loopback URL `http://127.0.0.1:<port>` (matching the active `PORT`, default `3000`) and enforce a unified header policy: single-valued canonical `Host: 127.0.0.1:<port>` (rejecting `localhost`, non-loopback hosts, and duplicate `Host`/`Origin`/`Referer`/`Sec-Fetch-Site` headers), `Sec-Fetch-Site` restricted to `same-origin` or `none` when present, and same-origin `Origin` and `Referer` matching the active `127.0.0.1:<port>` host when present. Pairing, approval, readiness, and execution-authority routes additionally require an explicit matching `Origin`, while `/api/local-identity/status` and `/api/native-discovery/*` routes additionally require `Sec-Fetch-Site: same-origin` bound to the active `http://127.0.0.1:<port>` origin. This protects against untrusted browser tabs and DNS rebinding, but local malware or another process running under the same OS user account (or able to control the browser) can still act as the user. Grants are volatile and lost on restart. Structural counts and role combinations can still be identifying in unusual small corpora. Users must not consent to sending confidential content if their Google service terms do not permit it. Official terms checked 2026-10-26; provider terms and settings can change, so re-check before use.
