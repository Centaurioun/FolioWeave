# Co-Owner Ruling 02 Record — `FW-TEAMWORK-MASTER-01`

- **Decision:** **`CONDITIONAL INTEGRATION APPROVAL — OWNER MERGE AUTHORIZATION STILL REQUIRED`**
- **Scope of Approval:** Synthetic engineering integration scope only (`fw/tw/integration-wave3` @ `f90253ffc26bf670edab30a0d8b662c7b9f79f9e`).
- **Explicit Exclusions:**
  - This ruling is **NOT** Owner merge authorization for PR `#89` or PR `#90`.
  - This ruling is **NOT** authorization for live native Adobe InDesign execution (`FW-1.6.1` / `FW-6.4.2`).
  - This ruling does **NOT** authorize access to private representative publication corpora.

---

## 1. Exact `887` vs `888` Test Count Reconciliation

| Verification Source | Evaluated Snapshot | Unit/Contract/Security Tests | Browser E2E (`Playwright`) | Explanation |
| --- | --- | --- | --- | --- |
| **Local Gate 1** ([`GATE_RESULT_RULING_01_LOCAL.md`](GATE_RESULT_RULING_01_LOCAL.md)) | Pre-R04-test working tree (`14` tests in `tests/native-publishing-e2e.test.ts`) | **`887/887` pass**, `0` fail | *(reused `GATE_RESULT_E2E.md`: `24/24` on `380404b8`)* | Executed immediately **prior** to adding the R04 macOS system-symlink regression test (`+1` test). |
| **Hosted CI (`push`)** ([`runs/51440191489/job/158955219978`](https://github.com/Centaurioun/FolioWeave/actions/runs/51440191489/job/158955219978)) | **`f90253ffc26bf670edab30a0d8b662c7b9f79f9e`** | **`888/888` pass**, `0` fail, `0` cancelled, `0` skipped | **`24 passed (42.9s)`** | Includes the `+1` R04 macOS system-symlink regression test on final committed head `f90253f`. |
| **Hosted CI (`pull_request`)** ([`runs/51440201144/job/158955254857`](https://github.com/Centaurioun/FolioWeave/actions/runs/51440201144/job/158955254857)) | **`f90253ffc26bf670edab30a0d8b662c7b9f79f9e`** | **`888/888` pass**, `0` fail, `0` cancelled, `0` skipped | **`24 passed (42.4s)`** | Matches `push` run identically on final committed head `f90253f`. |

---

## 2. Refreshed GitHub Release-Readiness Snapshot (`RR10`)

| Resource | Exact Verified State |
| --- | --- |
| **`origin/main`** | `9888ea27c6b87924d98a30f2cc9e477c3ed92a1d` (tree `0f3e3c01ca41a998467c8d9aba058f918b30ad0d`) |
| **PR `#89` (`fw/tw/integration-wave3`)** | `OPEN`, `isDraft: true`, head **`f90253ffc26bf670edab30a0d8b662c7b9f79f9e`** (tree `f04d7f92e90317a6953ed320241616ff26715feb`), `MERGEABLE` / `CLEAN` |
| **PR `#90` (`fw/tw/co-owner-evidence-bundle`)** | `OPEN`, `isDraft: true`, `MERGEABLE` / `CLEAN` — separate docs-only merge candidate requiring its **own** Owner merge authorization |
| **Branch Rulesets (`rules/branches/main`)** | `[]` (none configured) |
| **Classic Branch Protection (`main`)** | `404 Branch not protected` |

---

## 3. Required Release Procedure

1. **Standard history-preserving merge commit only** — never squash, never rebase.
2. **Exact expected head SHA for PR `#89`:** `f90253ffc26bf670edab30a0d8b662c7b9f79f9e` (tree `f04d7f92e90317a6953ed320241616ff26715feb`). PR `#89` remains untouched until explicit Owner merge authorization is granted.
3. **Separate Owner authorizations** are required for PR `#89` (integration code + contracts) and PR `#90` (docs-only evidence bundle).
4. Post-merge: verify resulting `main` commit/tree SHA, ordered ancestry, and post-merge hosted CI.

---

## 4. Production Qualification Restrictions (Unchanged)

- **Native Adobe InDesign (`FW-1.6.1`, `FW-6.4.2`):** **`NOT_TESTED`** — requires a separate explicit Owner native-operation grant naming a disposable test document.
- **Representative Publication Corpora (`FW-6.1.1`, `FW-2.6.1`, `FW-3.4.2`, `FW-3.6.1`, `FW-6.4.1`):** **`NOT_AVAILABLE`**.
- **Human Professional Designer Evaluation (`FW-5.5.1`, `FW-5.6.1`, `FW-6.6.1`):** **`NOT_MEASURED`**.
- **Optional `H1.7` (`FW-7.1.1`..`FW-7.6.1`):** **`OPTIONAL / QUARANTINED`**.
