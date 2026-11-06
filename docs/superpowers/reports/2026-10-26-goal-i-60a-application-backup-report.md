# Goal I-60A application backup evidence

## Scope and consistency boundary

This change extends the existing workspace backup code with a versioned application bundle. It coordinates a cold snapshot with an exclusive local lease held by the server for its process lifetime and also required by backup/restore. A live server and an active/stale lock cause fail-closed refusal. Stale lease reclamation is a documented operator action only. The guarantee does not extend to writers that ignore the lease or external stores.

Only synthetic files in temporary test directories were used. No private magazine archive, production data root, or production backup was opened, copied, changed, rotated, or deleted.

## Store audit and policy

| Durable/runtime boundary | Disposition | Evidence / rationale |
| --- | --- | --- |
| Project workspace and immutable source blobs (`projects-v1`) | Include | ProjectRepository validates persisted workspace and source hashes during staged restore. |
| Generated artifacts, provenance metadata and objects (`artifacts-v1`) | Include | Store integrity and project/job/source references are validated; copied derivative materialization references are normalized away because output copies are excluded. |
| Native job snapshot, journal and recovery-tail sidecars (`native-jobs-v1`) | Include, never replay | Staged NativeJobStore recovery runs. Queued work is failed as requiring a new operation; running/uncertain jobs are reconciliation-required. Writer lock refuses snapshot. |
| Approval records | Exclude and invalidate | Restore publishes a private persistent marker. On every startup, validated marker chooses a fresh empty approval file under restored data root and overrides an external approval path. No external file is examined or touched. |
| Native discovery/session journal | Exclude and recreate | One-use session/credential material must not become active on restore. |
| Native materialization copies | Exclude and regenerate | Derived from included source/artifact evidence; references are removed from included artifact metadata. |
| Native worker locks | Exclude | Ephemeral process coordination state. |
| External/custom configured stores | Exclude | No arbitrary paths followed; outside lease/snapshot guarantee. |
| Unknown data-root entries | Exclude | Explicit roots only; unclassified files are not copied. |

## Implemented controls

- Versioned application manifest enumerates exact relative payload paths, per-file SHA-256 and byte size, file count, total byte count and store dispositions.
- Default limits are 1 GiB and 20,000 files; manifest is bounded. Output is owner-only and created with exclusive destinations.
- Restore verifies exact payload tree, manifest/schema and digests before private staging, then atomically publishes a new root. Existing destinations are refused.
- Symlinks, hard links, traversal, unrecognized roots, missing/unmanifested files, malformed metadata and hash/size mismatches fail closed.
- Server startup holds the same exclusive data-root lease used by the backup/restore CLI. Clean shutdown releases it; uncertain/stale lock state is not reclaimed automatically.
- Approval reset marker is private and atomic with restore publication. Marker shape, permissions, ownership, link count and UUID are validated at startup; invalid marker is a hard error.
- Encryption at rest is **not implemented**. Operators must use a separately configured encrypted filesystem/device or protected destination. This code stores no encryption key.

## Six-cycle refinement record

1. **Boundary:** identified separate durable stores and found no shared quiescence mechanism; settled on offline-only, process-level lease and communicated before editing.
2. **Failure-first:** wrote app-backup tests before the app workflow export; confirmed the intended interface initially failed to import.
3. **Round-trip:** added manifest, allowlisted stores, hashes, restore staging/publication and synthetic reference/hash round-trip.
4. **Adversarial:** added corruption, incomplete manifest, traversal, symlink, hard-link, no-overwrite, bounds/permissions and stale/live lease checks.
5. **Restart safety:** added persistent approval invalidation including explicit external approval override and malformed-marker fail-closed behavior; tested process-level server lease through SIGTERM.
6. **Regression and evidence:** reran complete unit suite, build, Composer recovery fault injection, focused backup suite, reviewed diff and documented encryption/operational limitations.

## Verification

- `npm test`: 428 tests passed (full suite, before the final malformed-marker test was added; focused rerun after it passed).
- `npm run build`: passed.
- `npm run lint`: blocked by absent installed `@playwright/test` and `@axe-core/playwright` packages, causing additional implicit-any errors in existing Playwright config/spec files; no diagnostics pointed to the changed implementation files.
- Focused command `tsx --test tests/local-application-backup.test.ts tests/local-data-lease-server.test.ts tests/local-backup.test.ts tests/issue-composition-recovery.test.ts`: 24 passed, including Composer persistent recovery fault-injection cases.
- Final focused command `tsx --test tests/local-application-backup.test.ts tests/local-data-lease-server.test.ts`: 5 passed including malformed-marker fail-closed and server lease test.
- `git diff --check`: passed.

## Remaining risks

- No encryption is provided. Local mode bits do not protect against the same OS account, privileged users, device loss, malware, or filesystem snapshots.
- The lease is local filesystem coordination only; external/custom roots, network filesystem semantics, and non-cooperating writers are outside the guarantee.
- A crash can leave a stale lock or incomplete bundle; both intentionally require operator inspection and a fresh destination.
- No automatic backup rotation/deletion is implemented. Retention and off-device protection remain operator responsibilities.
- Application consistency is cold-snapshot consistency; there is no online snapshot or point-in-time recovery guarantee.
