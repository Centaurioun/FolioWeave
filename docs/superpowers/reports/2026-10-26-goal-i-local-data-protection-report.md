# Goal I — Local data protection and recovery

Date: 2026-10-26
Worktree: isolated Goal I development checkout (historical report)
Branch: `goal/i-local-data-protection-2026-10-26`
Base: `1ab5b96abd8ce565210e3386410977fe9badfeae`
Implementation commit: `1bbddec9cd8e431f6585c3fbe172ad9669ae77c9`

## Implemented controls

- Added a directory-based, versioned local workspace backup format through
  `src/server/local-backup.ts` and the explicit `tools/local-backup.ts` CLI.
- Backup payload is limited to `workspace-v1.json` and the source blobs
  referenced by that manifest. A strict backup manifest records schema/format
  version, backup UUID, timestamp, exact relative paths, per-file SHA-256 and
  byte length, total byte count, and file count. It is published last as the
  completion marker.
- Backup refuses an uninitialized workspace, invalid source integrity, loose
  permissions, symlink/hardlink payloads, unexpected source files, an existing
  destination, or destinations inside/above the source tree. Backup creation
  does not seed or otherwise modify an empty source workspace.
- Restore accepts only the exact supported manifest and payload path set,
  rejects traversal, extra files, symlinks, incomplete or corrupt payloads,
  and bounds manifest/file counts/total bytes. It restores to a private staging
  directory, validates the result through `ProjectRepository`, then publishes
  only to a previously absent destination. It never overwrites a restore target.
- Output directories are `0700`; manifests, workspace JSON, and source blobs
  are `0600`. Tests verify owner-only modes on backup and restored content.
- Source bytes are checked against both backup payload hashes and the source
  metadata hashes in the workspace. The regular project repository load also
  revalidates those hashes and record references after restore.
- Added operator documentation in `docs/security/local-data-protection.md`.

## Existing storage boundary audit

The project workspace defaults to `~/.local/share/folioweave/projects-v1` or
`$FOLIOWEAVE_DATA_DIR/projects-v1`. Project persistence already creates a
private root/source directory, writes the workspace manifest and source blobs
with owner-only modes, validates source hashes at initialization, and refuses
unsafe source identities. Artifact, approval, native job, and discovery stores
are separate durable stores and implement their own private-file, symlink and
recovery checks. Their state is not included in this new format. The approval
file may also use `FOLIOWEAVE_APPROVAL_STORE`.

Accordingly, this work delivers recovery for the project workspace only. It
does not claim to provide a whole-application backup or recovery for active
jobs, artifacts, approvals, or native discovery sessions.

## Six-cycle iterative refinement

1. Wrote a synthetic workspace round-trip test first and observed the expected
   missing-module failure before implementation. The first implementation run
   exposed macOS canonical `/var` path behavior; parent paths are now resolved
   before destination operations.
2. Added exclusive-create and no-overwrite checks for existing backup and
   restore destinations.
3. Added missing-source-blob and payload-corruption cases; both fail before a
   restore destination is published.
4. Added backup payload leaf and destination symlink refusal coverage.
5. Added total-byte bounds, source-root privacy checks, backup/restored mode
   assertions, and the guarantee that backing up an empty workspace does not
   seed demo data.
6. Added missing completion-marker and traversal-manifest checks, then reran
   focused persistence and Composer recovery suites.

## Verification evidence

- `./node_modules/.bin/tsx --test tests/local-backup.test.ts` — 6 passed.
- `./node_modules/.bin/tsx --test tests/local-backup.test.ts tests/project-persistence.test.ts tests/artifact-manifest-recovery.test.ts tests/issue-composition-recovery.test.ts` — 34 passed, including Composer fault-injection/recovery behavior.
- `npm test` — 424 passed, 0 failed.
- `npm run build` — passed.
- `git diff --check` — passed.
- `npm run lint` — blocked by absent `@playwright/test` and `@axe-core/playwright`
  packages in the worktree's shared `node_modules`; this caused TypeScript
  errors in existing Playwright config/E2E files. The command reported no
  diagnostics in the added backup module. Dependencies were not installed or
  changed for this task.
- Hosted CI — not run in the implementation worktree. It must be reported from
  the PR checks after the branch is pushed and the focused PR is opened.

## Encryption and key status

**Encryption at rest is not implemented.** Local workspace and backup payloads
are plaintext protected by filesystem ownership and modes. Documentation
recommends an OS-encrypted volume. No keys are generated, stored, or copied.
SHA-256 checks detect corruption relative to the workspace/backup manifests;
the manifest is not signed and does not authenticate provenance against an
attacker able to replace both metadata and payloads.

## Remaining environmental limits

- This backup format is project-workspace-only; the other local durable stores
  require a separately designed coordinated backup/recovery procedure.
- It is manual and requires a pre-existing destination parent and available
  filesystem capacity. Defaults cap the backup at 20,000 payload files and
  1 GiB; workspace manifests are capped at 64 MiB.
- Filesystem ACLs, network volumes, snapshots, OS volume encryption and external
  backup retention are outside this process's control.
- Portable Node filesystem calls reduce symlink and path races but cannot
  guarantee safety against a hostile process running as the same OS user.
- Backups are not encrypted, signed, automatically rotated, or uploaded.
