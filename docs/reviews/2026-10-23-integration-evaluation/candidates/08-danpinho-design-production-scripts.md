# Candidate 08 — danpinho/design-production-scripts

**Source:** https://github.com/danpinho/design-production-scripts  
**Commit:** `25a9d3260716825ed55cb779fd8fa7654e9982ad` (2026-07-21)  
**License:** **No license file or GitHub SPDX declaration verified**.  
**Type:** Collection of ExtendScript/JSX, AppleScript and Python production helpers, not an integrated magazine engine.  
**Decision:** **BORROW PRACTICAL WORKFLOW IDEAS; REIMPLEMENT NARROWLY IF NEEDED; DO NOT COPY CODE UNTIL REUSE RIGHTS VERIFIED.**

## Relevant sources

- [README](https://github.com/danpinho/design-production-scripts/blob/25a9d3260716825ed55cb779fd8fa7654e9982ad/README.md): script inventory.
- [apply-markdown.jsx](https://github.com/danpinho/design-production-scripts/blob/25a9d3260716825ed55cb779fd8fa7654e9982ad/indesign/apply-markdown.jsx): heading/list/bold/italic/table → InDesign named styles, illustrative of structured content mapping.
- [save-version.jsx](https://github.com/danpinho/design-production-scripts/blob/25a9d3260716825ed55cb779fd8fa7654e9982ad/indesign/save-version.jsx): saves INDD version snapshot and companion PDF.
- [batch-export-pdf.jsx](https://github.com/danpinho/design-production-scripts/blob/25a9d3260716825ed55cb779fd8fa7654e9982ad/indesign/batch-export-pdf.jsx): batch export.
- [xml-tags-to-styles.jsx](https://github.com/danpinho/design-production-scripts/blob/25a9d3260716825ed55cb779fd8fa7654e9982ad/indesign/xml-tags-to-styles.jsx): style bootstrap from XML tags.

## Application to FolioWeave

- **Style mapping:** DOCX structured runs → approved InDesign paragraph/character styles (not Markdown as mandatory intermediate).
- **Versioned derivatives:** Every accepted native batch receives a new filename and corresponding PDF proof/hash.
- **Batch export:** After human acceptance, export several variants with recorded preset and active preflight coverage.
- **Document preparation:** set expected layer categories, but NEVER indiscriminately alter an existing magazine's custom layering.

## Risk: lossy conversion and brittle global find/replace

The Markdown converter's regular expressions can affect literary text containing literal asterisks, pipes, nested formatting, line breaks and tables. Replacing styles by global GREP is too broad for published manuscripts. Native style mapping should operate on **source-aligned ContentSegment/run spans**, preserve author content exactly and be reviewable.

The version script saves the active document before making the snapshot; FolioWeave's immutable source invariant means **always duplicate/copy first**, then work on the derivative, rather than interpreting an existing mutable working INDD as the immutable original.

Scripts presume local filesystem folder naming; FolioWeave requires content-addressed job outputs and authenticated publication-scoped storage.

## Pilot

One full article with headings, italic book titles, footnote references, literal Markdown chars, a table and two photos. Apply structural source mapping on a native derivative; verify each run/paragraph style, source text hash, table fidelity and proof export. Compare with InDesign Place/import options as a lower-cost baseline.

**Take:** workflow patterns for mapping, versioning, batch output.  
**Not take:** whole scripts/code without licensing; global regex as source-truth mapper.  
**Status:** **GOOD PRACTITIONER WORKFLOW REFERENCE**, low direct integration value.
