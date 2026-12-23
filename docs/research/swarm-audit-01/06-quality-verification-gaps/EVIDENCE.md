# Evidence Log — Domain 06 (SWARM-AUDIT-01)
> **Publication-candidate locator note:** This package contains documentation only; it does not include the pinned FolioWeave source tree or Audit Lab evidence files. Every `source/...` locator below is relative to the root of `Centaurioun/FolioWeave` at commit `843dcdb4798126bd9f04c006ac994943386138be`. That repository is private, so corresponding GitHub links require authenticated access and are not public citations. `evidence/...` and `<AUDIT_LAB>/...` locators refer to local-only campaign evidence that is not packaged here; evidence behind those locators cannot be independently reproduced from this Draft PR alone.


**Baseline:** `Centaurioun/FolioWeave` @ `843dcdb4798126bd9f04c006ac994943386138be`  
**Accessed Date:** `2026-12-23`  
**Alignment Note:** Source IDs `SRC-06-001`..`SRC-06-010` match `FINDINGS.json` 1:1.

| Source ID | Kind | Path | Key Lines / Evidence |
| --- | --- | --- | --- |
| `SRC-06-001` | `repository` | `source/src/server/artifact-store.ts` | Lines 134–149 (line 144): `audit()` iterates `['source', 'derivative']`, omitting `'report'`. |
| `SRC-06-002` | `repository` | `source/src/server/local-pairing.ts` | Lines 58–87: global `failedAttempts`, no `sessions` sweep in `pair()`, no `typeof candidateSecret === 'string'` check. |
| `SRC-06-003` | `primary-document` | `source/docs/security/local-data-protection.md` | Explicitly reports `applicationEncryptionAtRest: not-implemented` and operator responsibility for volume encryption. |
| `SRC-06-004` | `primary-document` | `source/docs/superpowers/reports/2026-10-26-goal-i-60c-adversarial-audit.md` | Confirms backup manifest is unsigned SHA-256 and provides integrity against accidental corruption, not authenticity. |
| `SRC-06-005` | `primary-document` | `source/README.md` | States Adobe InDesign compatibility is untested (`TEST EDİLMEDİ`). |
| `SRC-06-006` | `primary-document` | `source/docs/superpowers/reports/2026-10-26-goal-i-final-report.md` | Marks `#59` as `BLOCKED FOR NATIVE ACCEPTANCE` pending Goal A `#06` host evidence. |
| `SRC-06-007` | `repository` | `source/src/server/approval-store.ts` | Lines 136–142: single-instance serialization; multi-process access unsupported. |
| `SRC-06-008` | `repository` | `source/src/server/native-job-store.ts` | Lines 59–64: local single-host writer lock, not a distributed lock or same-UID defense. |
| `SRC-06-009` | `repository` | `source/src/server/ai-consent.ts` | Lines 1–31: volatile 2-minute single-use in-memory grant bound to `(projectId, articleId, sourceSha256)`. |
| `SRC-06-010` | `repository` | `source/src/server/request-origin.ts` | Lines 1–17: loopback same-origin check for browser mutations; origin-less local CLI requests allowed. |
