# Goal I — local data protection and recovery

Date: 2026-10-26
PR: https://github.com/Centaurioun/FolioWeave/pull/35
Branch: `goal/i-local-data-protection-2026-10-26`

## Roadmap disposition

| Task | Status | Evidence |
| --- | --- | --- |
| #58 — Composer cross-store recovery | **COMPLETED** (pre-existing) | PR #19 evidence retained; final `npm test` and focused recovery tests pass. |
| #59 — Native concurrency and unknown outcomes | **BLOCKED FOR NATIVE ACCEPTANCE** | Offline idempotency, stale-writer refusal, restart reconciliation, and no-retry behavior independently pass 45 focused tests. Goal A #06 host evidence is missing; the host channel remains read-only with no verified Adobe host identity or native write lifecycle. A fail-closed reservation/state-machine contract and future synthetic acceptance matrix were sent to Goal A for acknowledgement; they remain a proposal. Goal A PR #38 still reports #02 incomplete and #06 not dispatched. No host lock or same-host write exclusion is claimed. |
| #60 — Local backup, restore, access, encryption policy | **COMPLETED** | Application-wide backup/restore, adversarial tests, SHA-256, bounds, path/link protections and owner-only payload permissions are implemented and tested. Encryption status and limits are stated below. |
| #61 — External AI consent and privacy | **COMPLETED CONDITIONALLY** | Gemini use is default-deny until the user confirms purpose, provider, data scope, and tier-dependent retention. The grant is short-lived, one-use, revocable and source-digest-bound; outbound fields are minimized and tested. No provider call was made. |
| #62 — Vite and bundle improvements | **COMPLETED** (pre-existing) | PR #19/#24 evidence retained. |
| #63 — Documentation alignment | **COMPLETED** (pre-existing) | PR #19 evidence retained. |

The PR #33 roadmap was fetched from its current head without merging or editing PR #33. A copy preserving all task identities was added to this PR at `docs/roadmap/FolioWeave_Roadmap_2026-10-26.json`; #59 remains partial because its native acceptance is blocked.

## Implemented controls

- **Backup coverage:** workspace/project records and source blobs; generated artifact manifests and object blobs; native job records, journals, and recovery tails.
- **Explicit dispositions:** stale approval records are not restored as active authorization and a durable marker causes a fresh empty store; native discovery/session credentials are excluded; materialization copies/references are excluded and regenerated; worker locks are excluded; external/custom roots and unknown `dataRoot` entries are not silently copied.
- **Consistency and recovery:** backups require a coordinated cold snapshot lease; running/uncertain native work is restored only for reconciliation and never replayed. A stale/unapproved lease is not auto-reclaimed.
- **Integrity and safe restore:** versioned manifest with payload path, size and SHA-256 entries; bounded file/byte counts; complete-manifest and digest validation; traversal, symlink, hardlink and unexpected-root refusal; staging before publication; no overwrite of existing destinations; owner-only permissions on created backup/restore content.
- **AI privacy:** a same-origin server default-deny gate, explicit per-article disclosure, volatile two-minute single-use consent, digest binding and revocation. Gemini receives only disclosed structural counts, enumerated roles, structural archetype attributes and allowlisted slot tokens. Provider errors are not exposed. This is conditional external processing, not a local model.

## Restore and corruption evidence

Fresh focused command:

```text
./node_modules/.bin/tsx --test tests/ai-privacy.test.ts tests/local-backup.test.ts tests/local-application-backup.test.ts tests/local-data-lease-server.test.ts tests/issue-composition-recovery.test.ts tests/local-data-protection-policy.test.ts
```

Result: **35 passed, 0 failed**. Coverage includes restoring exact source bytes and workspace state, SHA-256 verification, private permissions, refusal to overwrite, corrupted and incomplete manifests, traversal, symlinked backup payload and destination, unexpected roots, empty mandatory stores, byte/file bounds, caller-owned parent permission preservation, lease conflicts, and existing Composer cross-store recovery.

The adversarial audit added regression cases for fresh nested roots, parent mode side effects, a symlinked payload root, and empty stores. See `docs/superpowers/reports/2026-10-26-goal-i-60c-adversarial-audit.md` and the application coverage report.

## Encryption status

**Application-level backup encryption is NOT IMPLEMENTED.** Backup payloads are plaintext unless the destination volume is encrypted. The selected current policy is FileVault/full-volume encryption on the primary device and separately encrypted portable backup media. FolioWeave does not inspect or enforce volume encryption, generate/manage keys, or claim ciphertext protection. Full-disk encryption does not protect data from processes running as the logged-in user after unlock. Application encryption and Keychain-backed key recovery were deferred because the current product has no supported cross-device key recovery lifecycle; revisit if plaintext portable backups or unlocked-account threats are in scope.

## Verification

On the final application code before the documentation-only final report commit:

- `npm test` — **439 passed, 0 failed**.
- `npm run lint` — passed (`tsc --noEmit`).
- `npm run build` — passed.
- `npm run e2e` — **18 passed**.
- Focused native concurrency/recovery suite — **45 passed, 0 failed**.
- Focused backup/privacy/Composer suite — **35 passed, 0 failed**.
- `git diff --check` — passed.
- Gitleaks over Goal I commits and the roadmap copy — no leaks found.
- PR #35 final-head CI — passed (TypeScript, unit/security/contract suite, production build, editorial browser regression suite).
- GitGuardian Security Checks — passed.

No private magazine archive, production store, secret, or real provider was accessed. Tests use synthetic temporary data. No production backup was created, deleted, or rotated.

## Remaining risks

- Goal #59 native acceptance requires Goal A #06 accepted host identity and authorized native-write contract, then a host-scoped lock held through response or manual reconciliation. The proposed reservation contract and synthetic acceptance matrix are in the I-59 disposition report, pending Goal A acknowledgement. No native operation was dispatched here.
- FolioWeave's application backup is not encrypted; destination-volume encryption is an operator responsibility and cannot be verified by the application.
- Consented Gemini requests leave the machine. Google retention depends on billing status, region, service terms, and project settings; FolioWeave cannot inspect those values. Structural metadata may still be identifying in small or distinctive corpora.
- The cold snapshot lease coordinates FolioWeave's configured `dataRoot` and cooperating entrypoints only; external/custom stores, network writers, and processes that ignore the lease remain outside its consistency guarantee.
- If a filesystem durability error occurs after atomic rename, the new target may already be visible; inspect before retrying.

## Final revision

Application and roadmap verification head: `dbbc92e0a7691f0f0bf3b446ceb23db711fd08ea`. This consolidated report is a documentation-only follow-up. PR #35 remains open and unmerged.
