# Domain 05: Blind Spot Discovery — Audit Report (v6)

- **Campaign:** `SWARM-AUDIT-01`
- **Package:** `05-blind-spot-discovery`
- **Builder:** `pkg05-builder`
- **Baseline:** `Centaurioun/FolioWeave` @ `843dcdb4798126bd9f04c006ac994943386138be` (tree `7ed4b1e2d476e771062e96b17f4266901d6f7252`)
- **Accessed Date:** `2026-12-23`
- **Tooling Disclosure:** `builder-critic-quality` is **NOT installed locally** in this environment. Validation of `FINDINGS.json` uses Python `json` syntax and schema/referential-integrity checks only.

---

## Executive Summary

A staged read-only audit of FolioWeave (`source/AGENTS.md`, `source/README.md`, `source/DESIGN.md`, `source/packages/`, `source/src/`, `source/tools/` in **Stage A**, followed by `source/docs/` and `evidence/` in **Stage B/C**) identified **8 concrete blind spots** spanning typography/localization, accessibility, print/color production, font/asset licensing, complex editorial structures, academic/digital export formats, multi-user operations, and at-rest data protection.

While FolioWeave demonstrates unusually strong engineering discipline around **immutable source bytes, ZIP/XML security, active-vs-orphan Story guards (`Self="uc29"`), and honest proof labeling**, its scope omits several requirements essential for real-world Turkish, academic, accessible, and print-ready publishing.

---

## Key Blind Spots (`FW-05-001` – `FW-05-008`)

| ID | Severity | Title | Historical Coverage |
|---|---|---|---|
| `FW-05-001` | high | No RTL/BiDi Script Support or Directionality Metadata | Unmentioned in source, docs, and roadmap |
| `FW-05-002` | high | No Turkish Hyphenation, Justification, or Diacritic-Glyph Verification | Mentioned only as general hyphenation in external research docs; `tr-TR` only used for lowercase classification |
| `FW-05-003` | high | No PDF/UA, Tagged PDF, Alt-Text Export, or Automated WCAG Contrast Verification | `DESIGN.md` proposes manual contrast QA; no PDF/UA or alt-text pipeline exists |
| `FW-05-004` | high | No CMYK/Pantone/ICC Color Space, Bleed, Slug, or Overprint Preflight | Roadmap & integration candidate `02-indesign-audit-mcp` mention CMYK/bleed as future optional plugin; code extracts swatch names only |
| `FW-05-005` | medium | No Font Licensing, EULA, or `fsType` Embedding-Permission Governance | `AGENTS.md` forbids committing licensed font binaries; no runtime license/embedding check exists |
| `FW-05-006` | high | Composer Fails Closed on Tables, Footnotes, Hyperlinks, Nested Objects, and Partial Inline Runs | Explicitly documented in `README.md` as unsupported subset, creating a production gap for academic/editorial magazines |
| `FW-05-007` | medium | No Multi-Format Publishing Targets (EPUB, HTML5, JATS XML, LaTeX/BibTeX/CSL) or Academic Identifiers (DOI/ORCID) | Unmentioned as implemented; only `issnOrCode` and ISBN regex exist |
| `FW-05-008` | medium | Single-User Local-Only Trust Boundary Without Application-Layer Encryption or Multi-User RBAC | Explicitly documented in `README.md` and `docs/security/local-data-protection.md` (`applicationEncryptionAtRest: "not-implemented"`) |

---

## Staged Reconciliation Summary

- **Stage A (Source Code & Contracts):** Confirmed directly from `packages/idml-core/src/index.ts` (swatch names only), `packages/idml-core/src/composer/index.ts` (rejects `<Table>`, `<Footnote>`, `<Note>`, `<Br>`, `<HyperlinkTextSource>`, `<TextFrame>`, `<Rectangle>`, `<ContentType>`, `<TextVariable>`, CDATA, comments), `packages/issue-planner/src/article-classification.ts` (`tr-TR` locale only for lowercasing), `src/server/local-backup.ts` (integrity SHA-256 only, no encryption), and `src/App.tsx` (only `issnOrCode` field).
- **Stage B/C (Historical Docs & Evidence):** `evidence/remote-baseline/BASELINE.json` confirms the exact commit `843dcdb4798126bd9f04c006ac994943386138be`. Historical docs acknowledge CMYK/bleed/DPI (`docs/roadmap/FolioWeave_Roadmap_2026-10-26.json`, `candidates/02-indesign-audit-mcp.md`), hyphenation (`candidates/12-designcraft.md`), manual WCAG contrast QA (`DESIGN.md`), and lack of at-rest encryption (`docs/security/local-data-protection.md`). **RTL/BiDi, Turkish hyphenation rules, PDF/UA/alt-text export, font `fsType`/EULA checks, and EPUB/JATS/LaTeX/DOI/ORCID workflows remain genuine unaddressed blind spots.**

---

## Priority Tiering: Turkish Print-Production Blockers vs. Future Academic/Digital Export

Per Cycle 1 Critic (`w2-critic-1`, P3) feedback, blind spots are separated by operational urgency:

### Tier 1 — Immediate Turkish Print-Production & Editorial Blockers
- **`FW-05-004` (CMYK / Pantone / ICC / Bleed / Overprint):** Directly blocks commercial offset/digital press preflight.
- **`FW-05-002` (Turkish Hyphenation & Diacritic Glyphs):** Directly affects Turkish line-breaking, justification, and glyph integrity (`ğ`, `ş`, `ı`, `İ`, `ö`, `ü`, `ç`).
- **`FW-05-006` (Composer Rejects Tables / Footnotes / Hyperlinks / Partial Runs):** Blocks real-world magazine and journal articles from using the Editable Issue Composer. *UX failure mode (P3):* When `rewriteStoryXml` rejects partial inline runs on mixed Turkish/multilingual DOCX inputs, the operator receives a whole-Story abort rather than per-block diagnostics preserving unaffected paragraphs.
- **`FW-05-001` (RTL / BiDi Directionality):** Blocks multilingual issues containing Arabic, Ottoman Turkish, Hebrew, or Persian excerpts.

### Tier 2 — Institutional, Governance & Multi-Format Export Gaps
- **`FW-05-003` (PDF/UA, Alt-Text & Automated WCAG):** Required for institutional/statutory accessibility compliance and reliable UI contrast verification.
- **`FW-05-005` (Font Licensing / EULA / `fsType`):** Required for legal distribution and commercial PDF preflight governance.
- **`FW-05-008` (Single-User Loopback / No App-Level Encryption):** Blocks multi-user networked collaboration and unencrypted portable backup sharing.
- **`FW-05-007` (EPUB / HTML5 / JATS XML / LaTeX / DOI / ORCID):** Future-facing scholarly indexing and multi-format digital export targets.

---

## Scope & Limitations

- Read-only inspection only; no FolioWeave tests, builds, scripts, or Adobe InDesign execution were performed.
- No files outside `research-output/docs/research/swarm-audit-01/05-blind-spot-discovery/` were created or modified.
- `FINAL-VERIFICATION.md` is intentionally NOT created by the builder.
- **Canonical schema status (Cycle 2):** `FINDINGS.json` is normalized to the exact `REPORTING-STANDARD.md` schema (4 top-level keys, 21 exact finding keys, embedded globally unique `sources[]`, `evidenceLinks[].sourceIds`, and uppercase canonical enums).
