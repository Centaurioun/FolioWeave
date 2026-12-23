# SWARM-AUDIT-01 — Domain 01: Evidence Traceability Matrix (v1)
> **Publication-candidate locator note:** This package contains documentation only; it does not include the pinned FolioWeave source tree or Audit Lab evidence files. Every `source/...` locator below is relative to the root of `Centaurioun/FolioWeave` at commit `843dcdb4798126bd9f04c006ac994943386138be`. That repository is private, so corresponding GitHub links require authenticated access and are not public citations. `evidence/...` and `<AUDIT_LAB>/...` locators refer to local-only campaign evidence that is not packaged here; evidence behind those locators cannot be independently reproduced from this Draft PR alone.


Pinned Baseline: `Centaurioun/FolioWeave` @ `843dcdb4798126bd9f04c006ac994943386138be`

| Finding ID | Claim | Exact File Path / Anchor | Line / Symbol / Key | Stage | Method |
|---|---|---|---|---|---|
| `FW-01-001` | Offline Story Composer uses regex-based XML parsing and rejects rich markup | `source/packages/idml-core/src/composer/index.ts` | Lines 86–120, `rewriteStoryXml` | A | Static code inspection |
| `FW-01-001` | Supported DOCX/IDML subset excludes tables, footnotes, links, images, tracked changes | `source/README.md` | Section 1 (Editable Issue Composer) | A | Documentation inspection |
| `FW-01-002` | Default test script only globs `tests/*.test.ts` (99 files) | `source/package.json` | Line 20, `scripts.test` | A | Static config inspection |
| `FW-01-002` | In-package regression test exists outside `tests/` | `source/packages/design-dna/src/correctness-regression.test.ts` | File path | A | Directory discovery |
| `FW-01-003` | Adobe InDesign compatibility is explicitly NOT TESTED | `source/README.md` | Section 1 & 2 | A | Documentation inspection |
| `FW-01-003` | Native pipeline tasks remain partial/historical/not-implemented | `evidence/reconciliation/FW-RECON-04-roadmap-ledger-68.md` | Goal A `#01–#09`, Goal B `#11`, Goal F `#39` | B/C | Ledger reconciliation |
| `FW-01-004` | Core orchestration files exceed 1,000 LOC each | `source/server.ts`, `source/src/App.tsx`, `source/packages/idml-core/src/index.ts`, `source/packages/docx-core/src/index.ts` | `1,626 / 1,035 / 1,505 / 1,128 LOC` | A | `wc -l` static metric |
| `FW-01-005` | Real-corpus calibration & benchmarks are `BLOCKED_EXTERNAL` | `evidence/reconciliation/FW-RECON-04-roadmap-ledger-68.md` | Goal B `#12`, Goal C `#21`, Goal J `#68` | B/C | Ledger reconciliation |
| `FW-01-006` | Seven open PRs target multiple bases/stale SHAs | `evidence/open-pull-requests/OPEN-PRS.json` | PRs `#10, #16, #33, #34, #43, #45, #62` | B/C | Metadata inspection |
| `FW-01-006` | Legacy local branches are 89–116 commits behind `origin/main` | `evidence/reconciliation/FW-RECON-05-branch-register.md` | `UNIQUE_PATCHES_SEMANTIC_REVIEW` rows | B/C | Branch register reconciliation |
