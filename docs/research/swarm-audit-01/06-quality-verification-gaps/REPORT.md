# Domain 06 — Quality & Verification Gaps (SWARM-AUDIT-01, v7 — Final)

**Version:** `v7` (Cycle 6 applied following `w2-critic-6` review `#100` — all 6 cycles complete)  
**Campaign:** `SWARM-AUDIT-01`  
**Baseline:** `Centaurioun/FolioWeave` @ `843dcdb4798126bd9f04c006ac994943386138be`  
**Audit Date:** `2026-12-23`  
**Methodology:** Evidence-only static root-cause tracing (`systematic-debugging` Phase 1). No FolioWeave tests, builds, scripts, or InDesign executions were performed.  
**Skill Availability Disclosure:** `builder-critic-quality` is **NOT installed locally** in this environment; all critique and self-checking were performed manually against the pinned baseline.  
**Cross-Package Schema Status:** `FINDINGS.json` is now normalized to the exact canonical `REPORTING-STANDARD.md` schema (`schemaVersion`, `campaign`, `baseline`, `findings` only; 21 exact finding keys; embedded `sources[]` with globally unique `sourceId`s; `evidenceLinks[].sourceIds`; canonical uppercase enums).

---

## Executive Summary

Across Stage A (`source/AGENTS.md`, `source/README.md`, `source/src/server/approval-store.ts`, `local-pairing.ts`, `ai-consent.ts`, `request-origin.ts`, `artifact-store.ts`, `native-job-store.ts`) and Stage B/C (`source/docs/security/local-data-protection.md`, `source/docs/superpowers/reports/2026-10-26-goal-i-60c-adversarial-audit.md`, `source/docs/superpowers/reports/2026-10-26-goal-i-final-report.md`), FolioWeave demonstrates strong local fail-closed discipline (private `0600`/`0700` file permissions, `O_NOFOLLOW`, atomic rename-and-fsync, poisoned-writer guards, hash-chained job journal, and honest proof labelling).

Six concrete quality and verification gaps were identified:

| ID | Severity | Title | Verification Status |
| --- | --- | --- | --- |
| `FW-06-001` | Medium | `LocalArtifactStore.audit()` omits the `report` object directory | Confirmed in source |
| `FW-06-002` | Low | `LocalPairing.pair()` lacks per-client rate limiting, expired-session sweeping, and input type guard | Confirmed in source |
| `FW-06-003` | High | Application-layer backup encryption and manifest signing are not implemented | Confirmed in source & docs |
| `FW-06-004` | High | Native InDesign compatibility, host identity, and same-host write exclusion remain unverified (synthetic-only gap) | Confirmed in source & docs |
| `FW-06-005` | Medium | Single-process, cooperative local-filesystem locking excludes multi-process and network writers | Confirmed in source & docs |
| `FW-06-006` | Medium | Conditional Gemini AI consent relies on same-origin local HTTP assertion rather than strong user authentication | Confirmed in source & docs |

---

## Detailed Findings

### FW-06-001 — `LocalArtifactStore.audit()` omits the `report` object directory
- **Location:** `source/src/server/artifact-store.ts` (lines 134–149; specifically line 144)
- **Observation:** `load()` initializes `objects/source`, `objects/derivative`, and `objects/report`; `putReport()` writes blobs into `objects/report`; and `objectPath()` resolves `'report'`. However, `audit()` iterates only `for (const kind of ['source', 'derivative'] as const)`.
- **Impact:** Any published-but-unmanifested `report` blob created during a crash or fault between publication and manifest commit is silently invisible to orphan detection.

### FW-06-002 — `LocalPairing.pair()` lacks per-client rate limiting, expired-session sweeping, and input type guard
- **Location:** `source/src/server/local-pairing.ts` (lines 58–87)
- **Observation:** Rate limiting uses a single instance-wide `failedAttempts` / `attemptsStartedAt` counter (5 attempts / 60s). Expired entries in `this.sessions` are deleted only when presented to `authenticate()`. `candidateSecret` is passed directly to `createHash('sha256').update(candidateSecret)` without a `typeof === 'string'` check.
- **Impact:** Any local caller failing 5 attempts locks out the legitimate operator for up to 60 seconds (including any automated local health/CLI recovery workflow that depends on re-pairing); unreferenced expired sessions remain in memory until process restart; non-string input throws an unhandled exception instead of returning `null`.

### FW-06-003 — Application-layer backup encryption and manifest signing are not implemented
- **Location:** `source/docs/security/local-data-protection.md`, `source/docs/superpowers/reports/2026-10-26-goal-i-60c-adversarial-audit.md`
- **Observation:** The backup CLI explicitly reports `"applicationEncryptionAtRest":"not-implemented"`. Manifest SHA-256 digests are unsigned and unauthenticated.
- **Impact:** Backup payloads are plaintext unless the destination volume is encrypted; an attacker who can modify both manifest and payloads can produce a self-consistent bundle.

### FW-06-004 — Native InDesign compatibility, host identity, and same-host write exclusion remain unverified
- **Location:** `source/README.md`, `source/docs/superpowers/reports/2026-10-26-goal-i-final-report.md`
- **Observation:** The README states explicitly that Adobe InDesign compatibility is **not tested** (`TEST EDİLMEDİ`). Goal I final report marks `#59 — Native concurrency and unknown outcomes` as **BLOCKED FOR NATIVE ACCEPTANCE** because Goal A `#06` host evidence is missing and the host channel remains read-only.
- **Impact:** All passing unit/contract/recovery tests validate synthetic/offline semantics only; native `.indd` rendering, live overset measurement, and same-host Adobe InDesign write exclusion remain unproven. *(Schema note: mapped to canonical enum `type=RESEARCH_HYPOTHESIS`, `priority=P1` in `FINDINGS.json` as the closest canonical type for an unverified native host boundary.)*

### FW-06-005 — Single-process, cooperative local-filesystem locking boundary
- **Location:** `source/src/server/approval-store.ts` (lines 136–142), `source/src/server/native-job-store.ts` (lines 59–64), `source/docs/security/local-data-protection.md`
- **Observation:** `LocalApprovalStore` explicitly documents that writes are serialized within one instance and multi-process access is unsupported. `NativeJobStore` uses an exclusive local lock file (`jobs.writer-lock`) and states it is not a distributed lock or defense against hostile same-UID processes. The cold snapshot lease coordinates only cooperating entrypoints for `dataRoot`.
- **Impact:** External/custom stores, non-cooperating processes, or network filesystems are outside consistency guarantees.

### FW-06-006 — Conditional Gemini AI consent is a same-origin local HTTP assertion
- **Location:** `source/src/server/ai-consent.ts`, `source/src/server/request-origin.ts`, `source/docs/security/local-data-protection.md`
- **Observation:** `isSafeLocalMutationRequest` permits origin-less local CLI requests and checks loopback same-origin headers for browser mutations. `AIConsentGrants` binds a 2-minute, single-use, volatile token to `(projectId, articleId, sourceSha256)`.
- **Impact:** As documented in `local-data-protection.md`, consent is an ordinary same-origin local HTTP action rather than strong user authentication; local malware or a same-UID process controlling the browser/CLI can invoke it.

---

## Limitations

- Static inspection only: no runtime tests, fuzzing, or dynamic security probing were executed in this audit.
- `builder-critic-quality` is not installed locally.
