# Domain 05: Evidence Register (v6)
> **Publication-candidate locator note:** This package contains documentation only; it does not include the pinned FolioWeave source tree or Audit Lab evidence files. Every `source/...` locator below is relative to the root of `Centaurioun/FolioWeave` at commit `843dcdb4798126bd9f04c006ac994943386138be`. That repository is private, so corresponding GitHub links require authenticated access and are not public citations. `evidence/...` and `<AUDIT_LAB>/...` locators refer to local-only campaign evidence that is not packaged here; evidence behind those locators cannot be independently reproduced from this Draft PR alone.


All evidence below is derived from read-only inspection of `Centaurioun/FolioWeave` @ `843dcdb4798126bd9f04c006ac994943386138be` on `2026-12-23`.

| Source ID | Kind | Path / Location | Observed Fact |
|---|---|---|---|
| `SRC-05-001` | `repository` | `source/AGENTS.md` (lines 1-71) | Defines non-negotiable invariants including Turkish communication default, immutable source bytes, `Self="uc29"` orphan Story guard, honest proof labeling, ZIP/XML security, and prohibition on committing licensed font binaries. |
| `SRC-05-002` | `repository` | `source/README.md` (lines 1-119) | Documents Phase A/A.5 capabilities, unsupported DOCX subset (tables, footnotes, links, tracked changes, images, partial inline runs), single-user `127.0.0.1` scope, and explicit notice that Adobe InDesign compatibility is NOT tested. |
| `SRC-05-003` | `repository` | `source/DESIGN.md` (lines 1-212) | Defines warm paper UI tokens (`#F7F4EE`, `#1C1917`, `#9A3412`), notes Turkish `İ/ı` capitalization awareness, and states WCAG contrast has NOT been claimed as passed or automatically verified. |
| `SRC-05-004` | `repository` | `source/packages/idml-core/src/composer/index.ts` (lines 88-126) | `rewriteStoryXml` explicitly throws on `<Table>`, `<Footnote>`, `<Note>`, `<Br>`, `<HyperlinkTextSource>`, `<TextFrame>`, `<Rectangle>`, `<ContentType>`, `<TextVariable>`, CDATA, or XML comments. |
| `SRC-05-005` | `repository` | `source/packages/idml-core/src/index.ts` (lines 1406-1498) | Parses `Resources/Graphic.xml` swatches by `@_Name` / `@_Self` string only; no color space (CMYK/RGB/Lab/Pantone), ICC profile, ink coverage, or overprint parsing. |
| `SRC-05-006` | `repository` | `source/packages/issue-planner/src/article-classification.ts` (lines 27, 179-182, 208) | Uses `toLocaleLowerCase('tr-TR')` and ISBN regex for classification; no hyphenation, justification, or RTL/BiDi handling. |
| `SRC-05-007` | `repository` | `source/docs/security/local-data-protection.md` (lines 36-48) | Explicitly states `"applicationEncryptionAtRest":"not-implemented"` and delegates confidentiality to OS-level FileVault / encrypted backup volumes. |
| `SRC-05-008` | `repository` | `source/docs/security/mcp-services.md` (line 18) | Explicitly states MCP services do not claim user authentication, tenant isolation, or authorization beyond project-scoped lookup. |
| `SRC-05-009` | `repository` | `source/docs/reviews/2026-10-23-integration-evaluation/candidates/02-indesign-audit-mcp.md` (lines 27, 35, 47) | Historical research identifies ink/CMYK/bleed/resolution checks as an optional native plugin/adapter candidate (`0.1.0` prototype). |
| `SRC-05-010` | `repository` | `source/docs/reviews/2026-10-23-integration-evaluation/candidates/12-designcraft.md` (lines 11, 38) | Historical research mentions hyphenation/line-wrap/overset only in the context of evaluating an external alternative engine (DesignCraft). |
| `SRC-05-011` | `repository` | `evidence/remote-baseline/BASELINE.json` (lines 1-12) | Confirms pinned baseline `Centaurioun/FolioWeave`, commit `843dcdb4798126bd9f04c006ac994943386138be`, tree `7ed4b1e2d476e771062e96b17f4266901d6f7252`, `matches_accepted_baseline: true`. |
| `SRC-05-012` | `repository` | `source/packages/contracts/src/index.ts` (line 1903) & `source/src/App.tsx` (lines 147, 268) | Exposes only `issnOrCode` metadata field; no DOI, ORCID, CSL, BibTeX, JATS, or EPUB schemas found. |

## 1:1 Mapping: `EVIDENCE.md` (`SRC-05-*`) ↔ `FINDINGS.json` (`FW05-*-S*`)

Because `REPORTING-STANDARD.md` requires globally unique embedded `sources[].sourceId` inside each finding, each logical source above maps directly to the following per-finding `sourceId` entries in `FINDINGS.json`:

| Logical ID (`EVIDENCE.md`) | Finding-Scoped `sourceId`s (`FINDINGS.json`) |
|---|---|
| `SRC-05-001` (`AGENTS.md`) | `FW05-005-S01` |
| `SRC-05-002` (`README.md`) | `FW05-001-S01`, `FW05-003-S01`, `FW05-005-S02`, `FW05-006-S01`, `FW05-007-S01`, `FW05-008-S01` |
| `SRC-05-003` (`DESIGN.md`) | `FW05-002-S01`, `FW05-003-S02` |
| `SRC-05-004` (`composer/index.ts`) | `FW05-006-S02` |
| `SRC-05-005` (`idml-core/src/index.ts`) | `FW05-004-S01` |
| `SRC-05-006` (`article-classification.ts`) | `FW05-001-S02`, `FW05-002-S02`, `FW05-007-S02` |
| `SRC-05-007` (`local-data-protection.md`) | `FW05-008-S02` |
| `SRC-05-008` (`mcp-services.md`) | `FW05-008-S03` |
| `SRC-05-009` (`02-indesign-audit-mcp.md`) | `FW05-004-S02` |
| `SRC-05-010` (`12-designcraft.md`) | `FW05-002-S03` |
| `SRC-05-011` (`BASELINE.json`) | `FW05-001-S03` |
| `SRC-05-012` (`contracts/src/index.ts`) | `FW05-007-S03` |
