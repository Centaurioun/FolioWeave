# Candidate 09 — HURIDOCS PDF Document Layout Analysis

**Repository:** https://github.com/huridocs/pdf-document-layout-analysis  
**Commit:** `aa4e87658fec7b7a3b81bba4a36df67c386b5a5b` (2026-10-06)  
**License:** Apache-2.0 verified [LICENSE](https://github.com/huridocs/pdf-document-layout-analysis/blob/aa4e87658fec7b7a3b81bba4a36df67c386b5a5b/LICENSE). **Dependency/model/dataset weights require separate checks.**  
**Runtime:** Python ≥3.10, FastAPI, PyTorch/LightGBM; Docker/GPU useful but not necessarily always required.  
**Decision:** **OPTIONAL LOCAL VISUAL ANALYSIS SERVICE FOR HISTORICAL PDF PROOFS; DO NOT SUBSTITUTE FOR IDML GEOMETRY.**

## Why relevant

Folios, headline-image hierarchies, designer whitespace and page rhythm cannot always be inferred from IDML style names alone. HURIDOCS offers PDF region segmentation and reading order through an HTTP API plus visual diagnostics; it can complement structural data to build evidence-backed Design DNA.

## Direct source

- [README](https://github.com/huridocs/pdf-document-layout-analysis/blob/aa4e87658fec7b7a3b81bba4a36df67c386b5a5b/README.md): PDF analysis API and classes text/title/picture/table/formula, segmentation, reading order and export to JSON/Markdown/HTML.
- [pyproject.toml](https://github.com/huridocs/pdf-document-layout-analysis/blob/aa4e87658fec7b7a3b81bba4a36df67c386b5a5b/pyproject.toml): pinned Python packages, model stack and dependencies; significant operational footprint.
- [tests](https://github.com/huridocs/pdf-document-layout-analysis/tree/aa4e87658fec7b7a3b81bba4a36df67c386b5a5b/src/tests) and [test PDFs](https://github.com/huridocs/pdf-document-layout-analysis/tree/aa4e87658fec7b7a3b81bba4a36df67c386b5a5b/test_pdfs) provide a candidate benchmark structure.

## Reuse approach

**Do not fold Python inference directly into the React/Express request thread.** Introduce optional localhost asynchronous worker:
`POST /vision/analyze-page` input an authorized *private* source-PDF page image (or secure file reference), output normalized region boxes `{type,bboxNorm,confidence,readingOrder,sourceHash,pageIndex,modelVersion}`. Keep OCR text optional to avoid leaking unpublished or licensed content.

Align HURIDOCS page boxes against `ResolvedLayoutItem` from IDML. Disagreement is a **diagnostic**, not proof that XML parser or ML is wrong. Highlight regions with no IDML match and IDML objects invisible in source proof.

## Biggest limits

- Layout models trained on general reports/legal/research PDFs may be inaccurate for literary spreads with multi-column stories, art-directed graphics, rotated captions and negative space.
- No direct native InDesign file edits, Word style application or copyfit. Not a production renderer.
- Additional Python/Docker/ML operational cost; optional model download may process external content—review data policy.
- Model weights and ancillary licenses independent from repository Apache-2.0.
- Extracted reading order may not match the semantic article order of a spread with multiple independent Stories.
- If original IDML+source PDF already available, deterministic cross-check should remain primary.

## Pilot contract

Choose 12–20 annotated pages drawn from interview opener, essay text page, image-essay, poetry and table. Record manually labeled region type/bounds/order; run locally (no outbound text) and calculate per-class precision/recall/overlap against labels. Compare value over simpler native PDF object extraction. Measure CPU/GPU time and storage. Only include as optional backend if it identifies important regions the deterministic parser misses.

**Take:** visual segmentation API, diagnostics, bounded region data.  
**Not take:** entire Docker stack into main Express app, blanket OCR of private magazines, generated “designer style” claims from model output alone.  
**Status:** **CONDITIONAL B.1 VISUAL ADD-ON**, not critical-path dependency.
