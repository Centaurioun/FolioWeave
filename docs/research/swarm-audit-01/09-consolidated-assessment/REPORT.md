# SWARM-AUDIT-01 — Domain 09: Consolidated Assessment (v7)

- **Campaign:** `SWARM-AUDIT-01`
- **Domain:** `09` (`09-consolidated-assessment`)
- **Baseline:** `Centaurioun/FolioWeave` @ `843dcdb4798126bd9f04c006ac994943386138be`
- **Date:** `2026-12-23`
- **Author:** `pkg09-builder` (v7 post-Cycle-6 final pre-verification draft)
- **Status:** Draft v7 — Cycles 1–6 complete (`w3-critic-1`: `8.300/10`; `w3-critic-2`: `8.455/10`; `w3-critic-3`: `8.520/10`; `w3-critic-4`: `8.625/10`; `w3-critic-5`: `8.640/10`; `w3-critic-6`: `8.790/10`); awaiting independent post-Cycle-6 Final Verification (`PENDING`).
- **Execution Mode:** Read-only audit synthesis. No FolioWeave tests, builds, scripts, or Adobe InDesign instances were executed.

> **Disclosures**
> - **Runtime Isolation:** `UNVERIFIED — OWNER_CONTROLLED` (no sandbox attestation is claimed; workspace write-scope enforcement is owner-controlled).
> - **Staged Disclosure:** Procedural staged disclosure was used across Waves 1 and 2; Domain 09 synthesizes all 8 verified packages (`01`–`08`).
> - **Skill Availability:** `builder-critic-quality` is **NOT installed locally**; the 6-cycle Builder-Critic rubric and Final Verification gates were applied procedurally per campaign instructions.
> - **No Implementation Authorization:** This report is a research recommendation only. It does **not** authorize code modifications, PR merges, refactoring, or external deployments.

---

## 1. Executive Summary

Across Domains `01` through `08`, `SWARM-AUDIT-01` produced **47 verified findings** (`FW-01-001` through `FW-08-005`), each passing 6 distinct Critic cycles (`>= 8.0/10`) and an independent post-Cycle-6 Final Verification (`PASS`).

Three cross-cutting conclusions dominate the consolidated evidence:

1. **Test-Gate Integrity Must Precede Refactoring:** `FW-01-002` documents that `tests/*.test.ts` silently excludes in-package regression tests. Any decomposition of monolithic `server.ts` (1,626 LOC, 48 routes) or `src/App.tsx` (1,035 LOC) (`FW-01-004`, `FW-02-001`, `FW-07-001`, `FW-07-003`) **must** follow fixing the test-glob exclusion so refactoring proceeds under full regression coverage.
2. **Native Adobe InDesign Compatibility Remains Unverified:** Multiple domains converge on the same hard empirical ceiling (`FW-01-003`, `FW-04-002`, `FW-06-004`, `FW-08-001`). IDML is a proprietary Adobe open XML package specification rather than an ISO standard, and Adobe InDesign compatibility, host identity, live transport, and same-host write exclusion are **NOT TESTED** in the baseline.
3. **Production Publishing & Security Readiness Have Clear, Bounded Gaps:** Offline Story Composer rejects rich editorial markup (`FW-01-001`, `FW-05-006`); localization (RTL/BiDi `FW-05-001`, Turkish hyphenation/diacritics `FW-05-002`), print/accessibility preflight (PDF/X-6, PDF/UA-2, CMYK/ICC, WCAG `FW-05-003`, `FW-05-004`, `FW-08-003`), font licensing (`FW-05-005`), and local security hardening (`FW-06-001`, `FW-06-002`, `FW-06-003`, `FW-06-005`, `FW-06-006`) remain unaddressed or single-user cooperative only.

---

## 2. Mandatory Domain 01–09 Acceptance Matrix

| Domain | Package Directory | Findings | 6-Cycle Score Range (min–max) | Final Verification Verdict | Key Evidence Limits |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **01** Problem Discovery | `01-problem-discovery/` | 6 | `8.25–9.40 / 10` | **PASS** (`w1-final-verifier`) | No live InDesign test; no authorized golden magazine corpus. |
| **02** Improvement Discovery | `02-improvement-discovery/` | 5 | `8.25–9.375 / 10` | **PASS** (`w1-final-verifier`) | Read-only inspection; PR/branch drift measured at pinned baseline only. |
| **03** Innovation Discovery | `03-innovation-discovery/` | 6 | `8.00–9.25 / 10` | **PASS** (`w1-final-verifier`) | Concepts unbenchmarked on native InDesign; `FW-03-003` confidence `LOW`. |
| **04** Alternative Solutions | `04-alternative-solutions/` | 6 | `8.175–9.275 / 10` | **PASS** (`w1-final-verifier`) | Comparative tradeoffs unmeasured in production; `FW-04-004` confidence `LOW`. |
| **05** Blind Spot Discovery | `05-blind-spot-discovery/` | 8 | `8.535–9.05 / 10` | **PASS** (`w2-final-verifier`) | Standards/script gaps verified statically; no live font/ICC/RTL render tests. |
| **06** Quality & Verification Gaps | `06-quality-verification-gaps/` | 6 | `8.825–9.15 / 10` | **PASS** (`w2-final-verifier`) | Static security/locking review; no dynamic penetration or multi-process fuzzing. |
| **07** Simplification & Tech Debt | `07-simplification-tech-debt/` | 5 | `8.315–9.175 / 10` | **PASS** (`w2-final-verifier`) | Structural LOC/package inspection; no runtime profiling or bundle timing. |
| **08** Scientific & Industry Research | `08-scientific-industry-research/` | 5 | `8.200–8.825 / 10` | **PASS** (`w2-final-verifier`) | Literature/standards synthesis; Adobe IDML/UXP runtime behavior untested. |
| **09** Consolidated Assessment | `09-consolidated-assessment/` | 5 (`FW-09-001`..`005`) | `8.300–8.790 / 10` *(Cycles 1–6 complete)* | **PENDING** | Cross-domain synthesis only; inherits all upstream empirical limits. |
| **Total (01–08)** | — | **47** | `8.00–9.40 / 10` | **8/8 PASS** (09 PENDING) | Runtime isolation `UNVERIFIED — OWNER_CONTROLLED`. |

*Note:* Upstream Wave 1 (`01`–`04`) and Wave 2 (`05`–`08`) `FINAL-VERIFICATION.md` verdicts operated under the same procedural (`builder-critic-quality` absent) and `UNVERIFIED — OWNER_CONTROLLED` isolation boundary as Domain 09.

---

## 3. Deduplicated Cross-Domain Finding Registry (All 47 Original IDs Preserved)

No original finding ID is dropped. Overlapping findings are explicitly linked while preserving distinct scopes, severities, and counterarguments.

### Cluster A — Test-Gate Integrity & Monolith Decomposition
- **Sequencing Rule:** Fix `FW-01-002` **before** attempting `FW-02-001` / `FW-07-001` / `FW-07-003` refactors.
- `FW-01-002` *(HIGH)*: Package test glob (`tests/*.test.ts`) silently excludes in-package regression tests. **[Prerequisite for Cluster A refactors]**
- `FW-01-004` *(HIGH)*: Monolithic `server.ts` (1,626 LOC) and `src/App.tsx` (1,035 LOC) increase change risk.
- `FW-02-001` *(HIGH)*: Decompose monolithic `server.ts` (1,626 lines, 48 routes) and `App.tsx` (1,035 lines) into domain-scoped modules.
- `FW-07-001` *(HIGH)*: Monolithic `server.ts` composition root mixes routing, uploads, dev hosting, and domain orchestration.
- `FW-07-003` *(HIGH)*: Oversized monolithic barrel and god modules concentrate unrelated responsibilities.
- `FW-07-002` *(HIGH)*: Inconsistent package boundaries: only 2 of 10 `packages/*` directories declare a `package.json`.

### Cluster B — Native InDesign Compatibility, Calibration & Golden Corpus
- `FW-01-003` *(MEDIUM)*: Native InDesign compatibility, calibration, and live host transport remain unverified in baseline.
- `FW-06-004` *(HIGH)*: Native InDesign compatibility, host identity, and same-host write exclusion remain unverified.
- `FW-08-001` *(HIGH)*: IDML is a proprietary Adobe open XML package specification, not an ISO standard, with no native PDF/INDD rendering outside InDesign.
- `FW-08-002` *(HIGH)*: Adobe InDesign UXP DOM versioning (`require('indesign')`) supersedes legacy ExtendScript/CEP.
- `FW-07-004` *(HIGH)*: Proliferation of 5 side-by-side UXP native-inspector plugin bundles and a 1,133-line ExtendScript runtime.
- `FW-01-005` *(MEDIUM)*: Lack of authorized real-magazine golden corpus blocks Design DNA calibration and benchmarks.
- `FW-03-001` *(MEDIUM)*: Native-calibrated page-fit feedback tuple for issue planning.
- `FW-03-002` *(MEDIUM)*: Explicit drift-threshold sensitivity bands for design era partitioning.
- `FW-03-003` *(LOW)*: Deterministic structural-vs-native geometry tolerance manifest.
- `FW-03-006` *(MEDIUM)*: Self-contained offline verification bundle for native proof attestations.
- `FW-04-002` *(MEDIUM)*: Minimal FolioWeave-owned adapter vs. Nutria/Zach MCP remains unresolved without native measurements.
- `FW-04-003` *(MEDIUM)*: InDesign UXP-first plugin could eliminate local Express server for single-user shops.

### Cluster C — Documentation, Branch & PR Drift (Explicit Overlap Merge)
- `FW-02-002` *(HIGH)* ↔ `FW-04-006`: **Explicit overlap merged** — both identify stale `AGENTS.md` instructions drifting from current `README.md`, `package.json`, and persistent repository architecture. Distinct scope preserved: `FW-02-002` focuses on operational reconciliation; `FW-04-006` evaluates documentation drift as an alternative-solution governance risk.
- `FW-01-006` *(HIGH)*: Seven open PRs and divergent local branches create integration drift against `main`.
- `FW-02-005` *(MEDIUM)*: Reconcile 7 open PRs (mostly on stale bases) and historical `O-01..O-16` opportunities against current code.
- `FW-07-005` *(HIGH)*: Documentation sprawl: 114 files under `source/docs/` mix active specs with dated point-in-time reviews.

### Cluster D — Offline Composer, DOCX/IR & Academic Publishing
- `FW-01-001` *(HIGH)*: Offline IDML Story Composer uses regex-based XML parsing and rejects rich editorial markup.
- `FW-05-006` *(HIGH)*: Composer fails closed on tables, footnotes, hyperlinks, nested objects, and partial inline runs.
- `FW-03-004` *(HIGH)*: Verified bookmark-map sidecar contract for academic DOCX field references.
- `FW-03-005` *(HIGH)*: Single-pass wiring from DOCX Fidelity Compiler IR to Native Placement Ledger. **Note:** Per Domain 03/PR lineage, **PR #45 supersedes PR #43** for this scope.
- `FW-04-005` *(MEDIUM)*: JATS/XML-first intermediate representation is a stronger long-term contract than direct DOCX-to-IDML mapping.
- `FW-05-007` *(HIGH)*: No multi-format publishing targets (EPUB, HTML5, JATS XML, LaTeX/BibTeX/CSL) or academic identifiers (DOI/ORCID).
- `FW-08-004` *(HIGH)*: Scholarly XML publishing uses ANSI/NISO Z39.96-2024 (JATS 1.4) while authoring uses ISO/IEC 29500 (OOXML).

### Cluster E — Localization, Accessibility, Print Preflight & Font Governance
- `FW-05-001` *(HIGH)*: No RTL/BiDi script support or directionality metadata.
- `FW-05-002` *(HIGH)*: No Turkish hyphenation, justification, or diacritic-glyph verification.
- `FW-05-003` *(HIGH)*: No PDF/UA, Tagged PDF, Alt-Text export, or automated WCAG contrast verification.
- `FW-05-004` *(HIGH)*: No CMYK/Pantone/ICC color space, bleed, slug, or overprint preflight.
- `FW-05-005` *(HIGH)*: No font licensing, EULA, or `fsType` embedding-permission governance.
- `FW-08-003` *(HIGH)*: Print/accessibility standards have moved to PDF 2.0 via PDF/X-6 (ISO 15930-9) and PDF/UA-2 (ISO 14289-2).

### Cluster F — Security, Locking, Pairing & Runtime Diagnostics
- `FW-02-003` *(MEDIUM)*: Add explicit `FOLIOWEAVE_DATA_DIR` / data-root preflight check to the read-only MCP STDIO entrypoint.
- `FW-02-004` *(MEDIUM)*: Expose recorded PID and read-only inspection diagnostics when `acquireLocalDataLease` hits `EEXIST`.
- `FW-05-008` *(HIGH)*: Single-user local-only trust boundary without application-layer encryption or multi-user RBAC.
- `FW-06-001` *(HIGH)*: `LocalArtifactStore.audit()` omits the report object directory.
- `FW-06-002` *(HIGH)*: `LocalPairing.pair()` lacks per-client rate limiting, expired-session sweeping, and input type guard.
- `FW-06-003` *(HIGH)*: Application-layer backup encryption and manifest signing are not implemented.
- `FW-06-005` *(HIGH)*: Single-process, cooperative local-filesystem locking excludes multi-process and network writers.
- `FW-06-006` *(HIGH)*: Conditional Gemini AI consent is a same-origin local HTTP assertion rather than strong authentication.

### Cluster G — Strategic Alternatives & Baseline Viability
- `FW-04-001` *(HIGH)*: Explicit no-change baseline is viable for structural pre-flight, not native typesetting.
- `FW-04-004` *(LOW)*: Typesetting engine alternatives (Typst, LaTeX, Paged.js, Vivliostyle, Scribus) trade native `.indd` fidelity for reproducibility.
- `FW-08-005` *(HIGH)*: Modern programmable typesetting (CSS Paged Media / Paged.js, Typst, Knuth-Plass) offers open alternatives to proprietary preview.

---

## 4. Comparative Feasibility Table (Surviving Recommendations + No-Change Baseline)

| Option / Recommendation | Expected Benefit | Cost / Effort | Prerequisites | Evidence Strength | Risk |
| :--- | :--- | :--- | :--- | :---: | :--- |
| **Option 0 — No-Change / No-Action Baseline** (`FW-04-001`) | Zero engineering disruption; preserves structural pre-flight capability | None | None | **HIGH** | Unverified InDesign fidelity, excluded tests, and local security gaps persist. |
| **Option 1 — Test-Gate Fix & Local Hygiene** (`FW-01-002`, `FW-06-001`, `FW-06-002`, `FW-02-003`, `FW-02-004`) | Restores hidden regression coverage; closes `report` audit omission and pairing input/rate gaps | Low (days) | Owner authorization | **HIGH** | Low; fixing `FW-01-002` may surface latent failures in previously skipped tests (see §6 triage). |
| **Option 2 — Documentation & PR/Branch Reconciliation** (`FW-02-002`↔`FW-04-006`, `FW-01-006`, `FW-02-005`, `FW-07-005`) | Eliminates `AGENTS.md` drift; clarifies PR #45 superseding PR #43; archives stale docs | Low–Medium | Repo owner decision on 7 open PRs | **HIGH** | Stale branches may carry unmerged intent if closed hastily. |
| **Option 3 — Authorized Native InDesign Verification Harness** (`FW-01-003`, `FW-06-004`, `FW-01-005`, `FW-03-006`) | Establishes empirical ground truth for IDML round-trip, UXP transport, and page-fit calibration | High (requires licensed InDesign + golden corpus) | Adobe InDesign license, authorized real-magazine corpus | **MEDIUM** | Blocked until external host/license access exists. |
| **Option 4 — Incremental Modular Decomposition** (`FW-02-001`, `FW-07-001`..`004`) | Reduces change risk in `server.ts`, `App.tsx`, and 5 UXP plugin bundles | Medium–High | **Must follow Option 1 (`FW-01-002`)** | **HIGH** | Refactoring without fixed test globs risks silent regressions. |
| **Option 5 — Standards-Aligned IR & Open Typesetting Track** (`FW-04-004`, `FW-04-005`, `FW-08-004`, `FW-08-005`, `FW-05-007`) | Reduces proprietary IDML lock-in; enables JATS/EPUB/HTML5/Typst preview paths | High | Product scope confirmation | **LOW–MEDIUM** (`FW-04-004` is `LOW`) | Diverges from pure InDesign `.indd` fidelity workflows. |

---

## 5. Minority Views, Dissent, Unresolved Hypotheses & External Validation Needed

- **Minority / Low-Confidence Views Preserved:**
  - `FW-03-003` (`LOW`): Deterministic structural-vs-native geometry tolerance manifest may be premature before any native InDesign measurements exist.
  - `FW-04-004` (`LOW`): Replacing InDesign with Typst/LaTeX/Paged.js/Vivliostyle/Scribus trades away native `.indd` fidelity and requires stakeholder acceptance of non-InDesign output.
- **Unresolved Hypotheses:**
  - Whether a minimal FolioWeave-owned adapter outperforms Nutria/Zach MCP (`FW-04-002`).
  - Whether a UXP-first plugin eliminates the need for the local Express server for single-user shops (`FW-04-003`).
- **External Validation Still Needed:**
  - **Adobe InDesign compatibility = NOT TESTED** (IDML round-trip, UXP DOM versioning, ExtendScript deprecation behavior, live host identity, same-host write exclusion).
  - **Authorized real-magazine golden corpus** for Design DNA calibration and drift-threshold sensitivity testing.
  - **Dynamic security testing** for pairing rate limits, backup encryption/signing, and multi-process filesystem locking.
  - **RTL/BiDi, Turkish hyphenation/diacritics, ICC/CMYK/PDF-X-6, and PDF/UA-2** render verification against real publishing fonts and profiles.

### Cross-Cluster Compounding Edge Case (Cluster D × Cluster E)
Even if rich editorial markup parsing is added to the offline Story Composer (`FW-01-001`, `FW-05-006`), there is currently **no downstream IDML/IR carrier** for RTL directionality (`dir` / BiDi `FW-05-001`), Turkish hyphenation/diacritic metadata (`FW-05-002`), or Alt-Text / tagged-PDF accessibility metadata (`FW-05-003`). Markup recovery without corresponding target-schema carriers leaves Cluster E gaps unmitigated.

### Stakeholder Impact Matrix

| Stakeholder Group | Primary Findings Impacting Them | Risk / Cost Borne |
| :--- | :--- | :--- |
| **Editorial & Production Designers** | `FW-01-001`, `FW-01-003`, `FW-05-006`, `FW-06-004`, `FW-08-001` | Manual rework if IDML round-trip or rich markup fails in native InDesign. |
| **Academic Authors & Journal Editors** | `FW-03-004`, `FW-03-005`, `FW-04-005`, `FW-05-007`, `FW-08-004` | Loss of field references, DOI/ORCID, or JATS/EPUB/HTML5 portability. |
| **Print/Prepress & Accessibility Officers** | `FW-05-001`..`005`, `FW-08-003` | Non-compliant PDF/X-6 or PDF/UA-2 deliverables, missing ICC/bleed/font EULA checks. |
| **Security & IT Administrators** | `FW-05-008`, `FW-06-001`..`003`, `FW-06-005`, `FW-06-006` | Unencrypted backups, cooperative-only locking, un-rate-limited pairing. |
| **Maintainers & Developers** | `FW-01-002`, `FW-01-004`, `FW-01-006`, `FW-02-001`..`005`, `FW-07-001`..`005` | Silent test exclusions, monolith blast radius, stale `AGENTS.md` / PR drift. |

---

## 6. Single Next Justified Development Phase (Research Recommendation Only)

**Recommended Next Phase: Phase 0 — Test-Gate Integrity & Evidence-Lock Baseline**

1. Fix `tests/*.test.ts` glob exclusion (`FW-01-002`) so all in-package regression tests run and are counted.
   - **Failure-Mode Triage:** Fixing the test glob may expose pre-existing latent failures in previously skipped in-package tests. Triage any newly surfaced failures explicitly into *(a)* genuine regressions to fix in-phase vs. *(b)* quarantined legacy tests with tracked issues — do not assume a clean green run on first execution.
2. Close bounded local-audit/pairing hygiene gaps (`FW-06-001`, `FW-06-002`) and add read-only data-dir/lease diagnostics (`FW-02-003`, `FW-02-004`).
3. Reconcile `AGENTS.md` drift (`FW-02-002` ↔ `FW-04-006`) and document the disposition of the 7 open PRs (explicitly noting PR #45 supersedes PR #43 for `FW-03-005`).

**Phase 0 Exit Criteria (for transitioning to Option 3/4):**
- 100% of in-package tests discovered and triaged (zero silent exclusions).
- `LocalArtifactStore.audit()` covers the `report` object directory (`FW-06-001`).
- `LocalPairing.pair()` enforces testable per-client rate-limit rejection, expired-session sweep, and input type guard (`FW-06-002`).

> This is a **research recommendation only**. It carries **NO implementation authorization** and does not trigger any edits to `source/`.
