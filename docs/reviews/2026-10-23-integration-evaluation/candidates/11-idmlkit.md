# Candidate 11 — idmlkit (existing prior-art comparator)

**Source:** https://github.com/jimprivate/idmlkit  
**Commit:** `0d781d445498e7e4ccd2ab178435a75bdf7c66ea` (2026-07-19)  
**License:** MIT verified. **Not the same category as a live InDesign MCP:** works on IDML ZIP/XML without Adobe installed.  
**Decision:** **SHORTLIST FOR IDML INSPECTION, SURGICAL TEXT-PATCH AND DIFF; NOT NATIVE PAGINATION.**

## Current repository-supported functionality

[README](https://github.com/jimprivate/idmlkit/blob/0d781d445498e7e4ccd2ab178435a75bdf7c66ea/README.md): Node/TypeScript library, CLI, four MCP tools `idml_summarize` / `idml_get_story` / `idml_set_text` / `idml_relink_image`; indexed text runs and preserving unrelated ZIP entries are documented.

The project's roadmap marks page-to-frame geometry mapping, template-fill, structured story diff, overflow heuristics, broad corpus tests as **not completed**. Its marketing line “perfectly laid-out IDML” is **not equivalent** to demonstrated Adobe InDesign line breaks or no overset.

## What to integrate

- Read-only structured story-run inventory as alternative reference to FolioWeave's own IDML parser.
- Surgical, transactionally applied IDML XML edits on an immutable derivative; source SHA preserved, every changed ZIP member explicitly accounted for.
- ZIP entry diff as one part of audit report.
- Compare MCP method signatures against FolioWeave's `EditOperation`/`preserve` contract.
- Potentially use as fallback for changes to **already tagged** known Story-run positions in templates.

## Why partial

A Story can run over multiple frames and pages; altering run text length changes composition even when ZIP structure is unchanged. This tool cannot independently certify overflow, font substitution, picture cropping or output press readiness. Its current roadmap lacks robust geometry for the Design DNA features we need.

## Pilot

Baseline 3–5 verified real IDML packages, run summary and patch known caption/headline, diff output member map, reopen in Adobe InDesign, compare native page appearance, Story overflow and source text. Fail if unknown IDs, missing fonts or unsupported constructs are “fixed” by coercion. Test wrong hash and multi-session concurrency with wrapper, not just upstream CLI.

**Take:** targeted IDML edits, summary and diff design.  
**Not take:** substitute for native proof/engine, unguarded write actions.  
**Status:** **HIGH-PRIORITY STRUCTURAL COMPLEMENT**, already recorded in earlier review; now compared explicitly against live MCPs.
