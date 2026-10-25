# Local data protection and recovery

## Storage boundaries

FolioWeave is a local application. The project workspace defaults to
`~/.local/share/folioweave/projects-v1` (or `$FOLIOWEAVE_DATA_DIR/projects-v1`).
The server also keeps native job state, artifacts, and discovery state under
`$FOLIOWEAVE_DATA_DIR` (default `~/.local/share/folioweave`); approval records
default to `~/.local/share/folioweave/approval-records-v1.json` and can be
redirected with `FOLIOWEAVE_APPROVAL_STORE`. These stores are separate durable
stores with their own validation and recovery behavior. The new backup format
covers the project workspace store only; it does not claim a whole-application
backup or capture active jobs, approvals, native discovery records, or artifacts.

Project workspace roots and source-byte directories are owner-only (`0700`),
and workspace manifests and immutable source blobs are owner-only (`0600`).
Project startup checks source size and SHA-256 against the workspace metadata.
The backup and restore operations enforce the same modes, owner identity,
single-link regular files, non-symlink roots and leaves, bounded sizes and
generated source IDs. Backup paths are constrained to the workspace manifest
and `source-bytes/file-XXXXXXXX.blob`; restore paths never come from arbitrary
manifest strings. Restore writes a private staging directory, validates it
through the normal repository loader, and publishes only to a destination that
does not already exist.

## Create and restore

Use an existing initialized workspace and a new destination on a filesystem
with enough free space. The parent directory of each destination must already
exist. These commands do not overwrite existing backups or restore targets:

```sh
./node_modules/.bin/tsx tools/local-backup.ts create \
  "$HOME/.local/share/folioweave/projects-v1" \
  "/path/to/new-backup"

./node_modules/.bin/tsx tools/local-backup.ts restore \
  "/path/to/backup" \
  "/path/to/new-projects-v1"
```

The format is directory-based and versioned. `backup-manifest-v1.json` records
the backup ID, creation time, payload paths, byte lengths and SHA-256 digest for
each payload. It is written last as the completion marker. An interrupted
backup without that manifest is incomplete and restore rejects it. A failed
restore leaves no published destination. The utility never rotates or removes
existing backups. Default bounds are 20,000 payload files and 1 GiB total;
workspace manifests are limited to 64 MiB.

Source originals are copied byte-for-byte. Creation validates each source
against its workspace SHA-256 metadata. Restore validates backup payload
digests and then reopens the staged workspace, which checks source hashes and
all supported manifest references again. These hashes detect accidental or
partial corruption; they do not authenticate a backup against an attacker who
can modify both the manifest and every payload.

## Encryption and key handling

**Encryption at rest is not implemented by FolioWeave.** Workspace and backup
files are plaintext protected by local filesystem ownership and permissions.
Users should store both workspace and backup on an encrypted volume protected
by their operating system. This code does not create, store, rotate or escrow
encryption keys. If application-level encryption is added later, keys must be
obtained from an OS credential store or an explicitly managed external key
service; they must not be placed in the repository, workspace, or backup.

## Remaining limits

- The backup API is scoped to `projects-v1`, not the other independent durable
  stores. A full recovery plan must separately preserve/reconcile those stores.
- Owner-only modes and UID checks depend on filesystem and operating-system
  semantics. ACLs, network mounts, snapshots, backups outside the process, and
  same-user hostile processes can change the effective boundary.
- Portable Node file APIs narrow symlink and race risks but cannot guarantee
  safety against another process running as the same UID changing paths between
  checks and operations.
- The backup manifest is not signed or encrypted. SHA-256 protects consistency
  relative to the manifest, not provenance or confidentiality.
- Backup storage availability, offline copies, retention, and recovery-key
  custody are operator responsibilities. No backup is made automatically.
