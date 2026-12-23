# Domain 05: Alternatives Analysis (v1)

Every finding in `FINDINGS.json` is evaluated against an explicit **no-change baseline**.

## Baseline Option: No Change (Status Quo)

- **Description:** Keep FolioWeave strictly as a single-user, loopback, LTR-only, structural IDML/DOCX workbench with no CMYK/bleed/PDF-UA/RTL/hyphenation/font-license checks, fail-closed composer rejection of tables/footnotes/hyperlinks, and OS-level-only encryption.
- **Pros:** Zero implementation risk; preserves current minimal surface area, immutable-byte guarantees, and honest status labeling.
- **Cons:** Blocks adoption for RTL multilingual issues, Turkish print typography QA, academic/institutional accessibility mandates (WCAG / PDF/UA), commercial press preflight (CMYK/bleed/font EULA), and articles containing tables/footnotes/hyperlinks.

---

## Evaluated Remediation Options

| Blind Spot | Option A (Minimal / Contract-First) | Option B (Native / Full Pipeline) | Recommended |
|---|---|---|---|
| **RTL/BiDi (`FW-05-001`)** | Add explicit `writingDirection` (`ltr` / `rtl` / `mixed`) metadata and fail-closed warning when RTL Unicode blocks are detected in DOCX/IDML. | Full BiDi shaping and mirrored spread geometry support across preview, planner, and native bridge. | Option A first |
| **Turkish Hyphenation (`FW-05-002`)** | Add `tr-TR` diacritic glyph coverage audit against IDML font declarations and document hyphenation dictionary assumptions. | Bundle a verified Turkish hyphenation pattern dictionary (e.g., TeX `hyph-tr`) for estimation and warn on InDesign dictionary mismatches. | Option A, then B |
| **Accessibility / PDF/UA (`FW-05-003`)** | Add automated WCAG contrast checks in CI for UI tokens (`DESIGN.md`) and preserve DOCX alt-text metadata in the content ledger. | Integrate PDF/UA tag tree & reading-order validation when native PDF export is connected. | Option A first |
| **CMYK / Bleed / ICC (`FW-05-004`)** | Extend `packages/idml-core` swatch parser to capture color space (`CMYK`/`RGB`/`Lab`), spot ink flags, and spread bleed/slug attributes. | Add native preflight rule execution via optional InDesign UXP adapter (`candidates/02-indesign-audit-mcp.md`). | Option A first |
| **Font Licensing / EULA (`FW-05-005`)** | Parse font family/style usage and record explicit operator attestation fields for license/embedding status without bundling binaries. | Inspect local OS font `OS/2` `fsType` bits when permitted by operator consent to flag restricted-embedding fonts. | Option A first |
| **Complex DOCX/IDML Composer (`FW-05-006`)** | Expand diagnostic reporting with exact per-block rejection reasons and preserve rich metadata in delivery ZIP. | Phased composer support for tables, footnotes, hyperlinks, and partial inline runs with round-trip structural QC. | Phased B after Option A |
| **Multi-Format / Academic (`FW-05-007`)** | Extend project/article contracts with optional `doi`, `orcid`, `licenseUrl`, and citation export stubs. | Add deterministic Markdown/HTML5/EPUB/JATS XML export pipelines from the immutable content ledger. | Option A first |
| **Multi-User & Encryption (`FW-05-008`)** | Keep explicit single-user loopback policy and add startup OS volume-encryption check reminder (non-blocking). | Add authenticated multi-user RBAC service and OS Keychain-backed envelope encryption for portable backups. | Keep Option A until multi-user scope is approved |

---

## Dependency Ordering & Scope Counterargument (Cycle 4)

- **Explicit dependency ordering (`FW-05-002` ↔ `FW-05-006`):** Land `FW-05-002` Option A (Turkish diacritic glyph-coverage audit and dictionary documentation) *before* expanding `FW-05-006` Option B (phased composer support for partial inline runs, hyperlinks, footnotes, and tables). Expanding the composer without Turkish glyph/hyphenation checks increases the volume of composed output that can silently break Turkish line breaks or drop diacritics.
- **Counterargument for intentionally minimal LTR-only scope (`FW-05-001`):** Until validated multilingual (Arabic/Ottoman/Hebrew/Persian) magazine demand exists, keeping the layout preview and composer strictly LTR avoids introducing complex BiDi mirroring and shaping bugs into the single-user Latin/Turkish baseline. Implementing only `FW-05-001` Option A (fail-closed RTL Unicode detection and warning) captures the safety benefit without premature complexity.
