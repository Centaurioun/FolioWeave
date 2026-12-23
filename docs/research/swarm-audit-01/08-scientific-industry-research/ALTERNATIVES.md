# Alternatives Analysis — Domain 08 (SWARM-AUDIT-01 v6)

## Option 0: No-Change Baseline (Explicit Baseline)

Keep FolioWeave's current offline DOCX → structural IDML derivative architecture with approximate coordinate preview and untested InDesign compatibility.

- **Pros:** Zero new dependencies, no Adobe licensing required, preserves strict fail-closed safety.
- **Cons:** Cannot verify overset text, real typography, PDF/X-6 print prepress, or PDF/UA-2 accessibility; tightly couples DOCX quirks to IDML output.

## Option 1: Optional Local Adobe UXP Verification Bridge

Add an optional UXP companion script using `require("indesign")` with pinned DOM versioning to open generated IDML derivatives inside a licensed local InDesign instance and report overset/missing-link diagnostics.

- **Pros:** Ground-truth verification against Adobe's real Paragraph Composer; aligns with Adobe's supported plugin architecture.
- **Cons:** Requires commercial Adobe InDesign license on operator machine; unsuitable for headless CI.

## Option 2: JATS-Inspired Semantic IR + Multi-Backend Proofing (Paged.js / Typst)

Introduce an internal semantic IR separating DOCX ingestion from layout targets, with optional non-InDesign proofing via W3C CSS Paged Media / Paged.js (MIT) or Typst.

- **Pros:** Decouples authoring quirks from output formats; enables offline paginated proofing and future JATS/PDF/UA-2/ePub outputs without Adobe licenses.
- **Cons:** High engineering effort; risk of visual drift between open proofing engine and final InDesign render.
- **Cost/Value Gate:** Defer Option 2 until FolioWeave requires multi-channel outputs (web/ePub/JATS) or headless non-Adobe proofing at scale; while print-magazine IDML remains the sole target, Option 1 (optional local UXP verification bridge) delivers higher verification fidelity at lower cost.
