# Domain 08: Scientific & Industry Research — SWARM-AUDIT-01 (v6)

- **Campaign:** `SWARM-AUDIT-01`
- **Baseline:** `Centaurioun/FolioWeave` @ `843dcdb4798126bd9f04c006ac994943386138be`
- **Accessed Date:** `2026-12-23`
- **Skill Disclosure:** `builder-critic-quality` is **NOT installed locally** in this environment.

## Executive Summary

This report synthesizes primary technical specifications, international standards, peer-reviewed typesetting literature, and industry practice relevant to **FolioWeave Studio**'s local editorial pipeline (`.docx` ingestion → issue planning → structural `.idml` derivative composition).

Five findings (`FW-08-001` through `FW-08-005`) are recorded in [FINDINGS.json](FINDINGS.json):

1. **FW-08-001 (P1 — Standards Alignment Gap):** IDML is a proprietary open XML-in-ZIP specification maintained by Adobe (CS4–CS6 baseline), not an ISO standard. Because FolioWeave's Adobe InDesign compatibility is explicitly untested and no native PDF/INDD rendering exists, structural QC cannot substitute for visual overset/font verification.
2. **FW-08-002 (P2 — Industry Practice Gap):** Adobe InDesign extensibility has moved to UXP with explicit module loading (`require("indesign")`) and DOM version pinning (`require("indesign-18.0")`), superseding legacy ExtendScript (ES3) and CEP workflows.
3. **FW-08-003 (P2 — Standards Alignment Gap):** Print exchange and accessibility standards have converged on **PDF 2.0 (ISO 32000-2)** via **PDF/X-6 (ISO 15930-9:2020)** and **PDF/UA-2 (ISO 14289-2:2024)**.
4. **FW-08-004 (P2 — Interoperability Opportunity):** Scholarly publishing pipelines bridge presentation-oriented **OOXML (ISO/IEC 29500)** authoring into semantic **JATS 1.4 (ANSI/NISO Z39.96-2024)** before multi-channel typesetting.
5. **FW-08-005 (P3 — Research Evidence):** Open programmable typesetting stacks—**W3C CSS Paged Media Level 3 + Paged.js (MIT)** and **Typst**—grounded in classical line-breaking algorithms (**Knuth & Plass, 1981**), offer viable future offline proofing backends behind a shared semantic IR.

## Stakeholder Impact & Dual-Engine Failure Modes (Cycle 2 Expansion)

- **FW-08-003 Stakeholder Impact:** Turkish commercial print shops typically preflight against **PDF/X-4** (and increasingly **PDF/X-6** for PDF 2.0 RIPs), expecting embedded ICC profiles, live transparency, and CMYK/spot separation fidelity. Institutional publishers and public-sector regulators increasingly require **PDF/UA-2** structural tagging (reading order, `Title`/`Aside`, alt text, MathML). Losing semantic tags or color intents during DOCX → IDML composition pushes manual remediation cost downstream onto prepress operators and accessibility auditors.
- **FW-08-005 Dual-Engine Proofing Drift:** Introducing an open proofing backend (Paged.js or Typst) alongside InDesign creates concrete failure modes: (1) **line-break divergence** between greedy/Knuth-Plass justification in open engines and Adobe's proprietary Paragraph Composer; (2) **hyphenation divergence**, especially for Turkish (`İ`/`ı`, agglutinative word breaks, soft hyphens `U+00AD`); and (3) **page-count drift** causing editorial sign-off on a proof that later overflows or underflows inside InDesign. Any non-InDesign proof must be explicitly watermarked as a structural/reading proof rather than a press-ready layout proof.

## Scope & Methodological Limits

- All repository facts are drawn from static, read-only inspection of `Centaurioun/FolioWeave` commit `843dcdb4798126bd9f04c006ac994943386138be`.
- No FolioWeave tests, builds, scripts, or Adobe InDesign binaries were executed.
- Web sources were accessed on `2026-12-23`. Commercial ISO normative texts were summarized from authoritative public overviews (PDF Association, PDF/UA World, NISO, iTeh).
