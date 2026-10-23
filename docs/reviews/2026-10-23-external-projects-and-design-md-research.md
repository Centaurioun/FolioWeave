# FolioWeave — External Project Landscape, DESIGN.md Standard & Reverse-Engineering Research

**Research date:** 2026-10-23  
**Purpose:** Identify reusable libraries, architecture patterns, optional tools and competitive workflow lessons for a privately used, AI-assisted, designer-in-the-loop InDesign magazine production system.  
**Evidence rule:** “Project says it can do X” is **maintainer claim**, not an independently measured compatibility benchmark. Exact repository links are included. Licensing checked from repository license files where noted; dependencies, assets and paid engines may carry separate terms.

## 1. Executive summary

**Most relevant immediate experiments:**
1. [idmlkit](https://github.com/jimprivate/idmlkit): deterministic surgical IDML parsing/write-back + MCP; fast structural proof-of-concept, **not yet proof of identical page reflow**.
2. [DesignCraft](https://github.com/storytold/designcraft): editor, composer, IDML import/export and MCP; cross-renderer fidelity and maturity are the risks.
3. [SimpleIDML](https://github.com/Starou/SimpleIDML): mature *pattern* of composing IDML pages from templates and content, with published production use history; would introduce a Python adapter.
4. [Google Stitch DESIGN.md](https://github.com/google-labs-code/design.md): agent-readable **application UI design system**, *not* an executable InDesign publication-layout specification.
5. [IMG.LY CoDesign](https://github.com/imgly/codesign): instructive agent-to-production-engine adapter; engine is proprietary despite MIT integration repository.
6. [EasyCatalog](https://www.65bit.com/software/easycatalog/modules/pagination-module/): evidence that data-dependent template choice, flow- and parent-page pagination are mature commercial workflow patterns.

**Avoid immediately** replacing native InDesign with an alternate renderer, copying an app without checking its license, or treating one tool's promotional export claim as measured typographic fidelity.

## 2. DESIGN.md — official format, exact role and recommended adoption

### Official primary sources

- Google Labs repository: **[google-labs-code/design.md](https://github.com/google-labs-code/design.md)**; [README](https://github.com/google-labs-code/design.md/blob/main/README.md); [draft specification](https://github.com/google-labs-code/design.md/blob/main/docs/spec.md); license **Apache-2.0** ([LICENSE](https://github.com/google-labs-code/design.md/blob/main/LICENSE)).
- Google blog announcement: [Stitch's DESIGN.md format open-sourced](https://blog.google/innovation-and-ai/models-and-research/google-labs/stitch-design-md/) (2026-04-21).
- Google Labs companion: [google-labs-code/stitch-skills](https://github.com/google-labs-code/stitch-skills), [design-md skill](https://github.com/google-labs-code/stitch-skills/tree/main/plugins/stitch-utilities/skills/design-md), license **Apache-2.0**.
- Community ecosystem (not normative): [VoltAgent/official-design-md](https://github.com/VoltAgent/official-design-md), [no7z/design-pact](https://github.com/no7z/design-pact), [danieloleary/design-md-for-codex](https://github.com/danieloleary/design-md-for-codex).

### Verified semantics

A root `DESIGN.md` includes machine-readable **YAML front matter** or interleaved YAML tokens and Markdown design rationale. It describes **UI colors, typography, spacing, radii, components and usage intent**; Google's repo documents `npx @google/design.md lint DESIGN.md` and `diff`. Its draft spec allows versioned tokens and references like `{colors.primary}`. This is a portable visual instruction format for coding/design agents, not an InDesign layout renderer.

### What this means for FolioWeave

- Create **one root `DESIGN.md`** for the existing FolioWeave React web app, using values **observed** in `src/index.css` and source components. Add only clearly labeled proposed guidance for future screens.
- Have AI Studio/Argon, Codex and Antigravity **read `AGENTS.md` + `DESIGN.md`** before editing UI.
- Use Google CLI lint on the file in a follow-up CI enhancement; this review **did not execute that CLI**.
- Do **not** put the 50 historical magazine issues' extracted styles into root `DESIGN.md`. Store each magazine's style “DNA” as versioned `DesignProfile` records with source-page provenance. A future *export publication design brief* may derive a human-readable file from such evidence; not the same format or purpose.
- Avoid copy/pasting third-party visual branding into FolioWeave. Curated DESIGN.md collections illustrate structure, but publication rights and originality still matter.

### Example implementation contract

- UI: application surface `#F7F4EE` and ink `#1C1917`; Fraunces headings, Plus Jakarta Sans interface, IBM Plex Mono diagnostics **observed from current CSS**; component colors seen elsewhere should be treated as observed only where verified.
- Publication: `DesignProfile` stores detected publication fonts/grid/folio and approved layout constraints **per period/source issue**.
- Native output: `RendererAdapter` consumes approved `IssuePlan`, not raw Gemini-generated XML.
- Agent instruction: “Never infer publication typography from the application UI's DESIGN.md.”

## 3. Candidate open-source and source-available repositories

### P1 — Native IDML and agent-control candidates (highest relevance)

#### [DesignCraft — storytold/designcraft](https://github.com/storytold/designcraft)

- **Type:** Rust-based desktop/page-layout editor and renderer, IDML I/O, JSON control channel + MCP, text flow and sample magazine.
- **Licensing:** MIT OR Apache-2.0 per project [README](https://github.com/storytold/designcraft/blob/main/README.md) and [MIT file](https://github.com/storytold/designcraft/blob/main/LICENSE-MIT). Confirm all asset/font dependencies separately.
- **Reuse:** Study Story/frame graph, parent page handling, algorithmic copyfit, stateful undo, MCP control protocol; optionally evaluate as local rendering/preview adapter.
- **Hard questions:** Does it open and round-trip **your** real IDML corpus? How do text metrics, applied masters, commercial fonts, nested transforms and PDF proofs compare with InDesign? Does it produce *editable INDD*? Do not infer from PDF output.
- **Recommendation:** **Bounded spike**, not production engine adoption pending native comparison.

#### [idmlkit — jimprivate/idmlkit](https://github.com/jimprivate/idmlkit)

- **Type:** Node/TypeScript IDML parser, summary, surgical text-run write-back, relink image and `idml-mcp` server.
- **Licensing:** [MIT license](https://github.com/jimprivate/idmlkit/blob/main/LICENSE), verified by reading repository license.
- **Claims:** Maintainer states unrelated IDML ZIP entries stay byte-identical and tested Adobe sample documents round-trip structurally; these are project claims, not a FolioWeave benchmark. Replacing text may still change line breaks or overset.
- **Reuse:** Best immediate proof of abstract edit operations, content-addressed diff, MCP tool naming and targeted ZIP patching. Compare against FolioWeave's own `EditOperation` validator.
- **Spike:** Open real IDML → summary/Story mapping → controlled one-run change → compare untouched members → open in InDesign → check overflows/PDF.
- **Recommendation:** **High-priority integration evaluation**.

#### [SimpleIDML — Starou/SimpleIDML](https://github.com/Starou/SimpleIDML)

- **Type:** Python IDML composition, splitting/merging templates and content; README describes real magazine classified-ad production at Le Figaro.
- **Licensing:** BSD 3-clause-like [LICENSE](https://github.com/Starou/SimpleIDML/blob/master/LICENSE), verified from terms; include notices if reused.
- **Reuse:** Architecture for template library + content composition; regression test fixture design; investigate compatibility with modern InDesign versions.
- **Costs:** Python service boundary, maintenance footprint and old format conventions. Read production claim as historical evidence, not verification of current use.
- **Recommendation:** **Design/reference study and small offline test**.

#### [DeepIDML — Heng-xiu/DeepIDML](https://github.com/Heng-xiu/DeepIDML)

- **Type:** JS/TS style extraction from IDML Styles.xml to JSON/CSS.
- **Licensing:** [MIT](https://github.com/Heng-xiu/DeepIDML/blob/main/LICENSE), verified.
- **Reuse:** Study `BasedOn` style inheritance and serialization for Design DNA, **not** a general InDesign editing engine.
- **Recommendation:** **Targeted code reading**, compare to existing styles parser; shallow direct integration possible after tests.

### P2 — Editable editor adapters and page engines

#### [CoDesign — imgly/codesign](https://github.com/imgly/codesign)

- **Type:** Agent plugin + MCP for an editable production design engine with InDesign/PDF imports and print outputs, powered by IMG.LY CE.SDK.
- **Licensing:** GitHub plugin/manifests/docs repo **MIT** ([LICENSE](https://github.com/imgly/codesign/blob/main/LICENSE)); **MCP engine is proprietary** and distributed as `@imgly/codesign-mcp` with a separate license. The README makes this distinction explicit.
- **Reuse:** MCP facade architecture, preview/history/edit/export UX, proofing capability boundaries. Test import and output licensing before any runtime dependency.
- **Recommendation:** **Prototype/architecture reference; conditional commercial engine trial**.

#### [IMG.LY IDML importer — imgly/idml-importer](https://github.com/imgly/idml-importer)

- **Type:** IDML → browser-editable CE.SDK scene import.
- **Licensing/maturity:** [AGPL-3.0](https://github.com/imgly/idml-importer/blob/main/LICENSE.md); **public repo archived 2026-04-17**, current development private. CE.SDK runtime carries separate terms.
- **Reuse:** Study import path, nested groups, line-height conversion, image clipping and dependency separation. Read-only comparison permitted; direct copy/integration must honor AGPL obligations and downstream licensing.
- **Recommendation:** **Research only pending licensing and maintenance review**.

#### [Paged.js — pagedjs/pagedjs](https://github.com/pagedjs/pagedjs)

- **Type:** JavaScript/CSS paged-media composition in browser.
- **Licensing:** [MIT](https://github.com/pagedjs/pagedjs/blob/main/LICENSE.md), verified.
- **Reuse:** Optional web preview of editorial compositions, paged-content QA and CSS print controls.
- **Limit:** Browser flow ≠ InDesign font metrics or editable INDD; compare only as secondary proof/mockup.
- **Recommendation:** **Optional preview renderer**.

#### [Vivliostyle.js — Vivliostyle/vivliostyle.js](https://github.com/Vivliostyle/vivliostyle.js)

- **Type:** Web-based CSS paged document renderer.
- **Licensing:** [AGPL-3.0](https://github.com/Vivliostyle/vivliostyle.js/blob/master/LICENSE), verified. Version/license combinations of distributions must be individually checked.
- **Reuse:** Layout/pagination concepts and proof alternatives; likely poor fit for direct inclusion in proprietary closed deployments without obligations assessment.
- **Recommendation:** **Architecture comparison, conditional trial**.

#### [Typst — typst/typst](https://github.com/typst/typst)

- **Type:** Typesetting language/compiler with deterministic document generation.
- **Licensing:** [Apache-2.0](https://github.com/typst/typst/blob/main/LICENSE), verified.
- **Reuse:** Learn declarative document constraints and fast proof generation; not an InDesign interchange substitute.
- **Recommendation:** **Low-priority research**.

### P3 — Perception and indexing

#### [LayoutParser — Layout-Parser/layout-parser](https://github.com/Layout-Parser/layout-parser)

- **Type:** Computer vision toolkit for document-page segmentation.
- **Licensing:** [Apache-2.0](https://github.com/Layout-Parser/layout-parser/blob/main/LICENSE), verified.
- **Reuse:** Secondary PDF/image region detection when IDML structure is unavailable. Models and weights can have separate licenses; performance on actual magazines must be measured.
- **Recommendation:** **Conditional visual fallback**.

#### [Awesome IDML — paged-media/awesome-idml](https://github.com/paged-media/awesome-idml)

- **Type:** Curated ecosystem map (parsers, writers, apps, converters, plugins, official references).
- **Reuse:** Discovery list only; each linked project's capabilities, security, license and maintenance require independent verification.
- **Recommendation:** **Continuously maintained research starting point**.

### Additional candidates requiring deeper technical verification

- [@kaos-intelligence/idml-parser](https://www.npmjs.com/package/%40kaos-intelligence/idml-parser) — npm advertises TypeScript style cascade, Stories and reading order; **exact GitHub origin and dependency license not verified in this pass**; do not integrate by assumption.
- [transpect/idml2xml](https://github.com/transpect/idml2xml) — IDML-to-publishing XML pipeline; inspect licensing and maintenance before reuse.
- [outdesign](https://github.com/paged-media/awesome-idml) (index link to GitLab origin) — IDML–Pandoc conversion; verify canonical source and license before experimental integration.
- [Apache Tika](https://github.com/apache/tika) — indexing/extraction alternative; strong ecosystem, but does not replace geometric InDesign analysis.
- [Scribus](https://www.scribus.net/) — open-source desktop layout and IDML importer; alternative manual/fallback visual comparison, not guaranteed round-trip.
- [Markzware IDMarkz](https://markzware.com/products/idmarkz/) — proprietary INDD conversion/preview option when only binary INDD archives exist; test licensing and output.
- [Affinity Publisher](https://affinity.serif.com/) and [VivaDesigner](https://viva.systems/) — possible alternate human editing tools; format fidelity cannot be assumed.

## 4. Commercial products and lessons (not open-source code to copy)

| Product / site | Relevant demonstrated workflow | Borrow the idea, not the code |
|---|---|---|
| [EasyCatalog](https://www.65bit.com/software/easycatalog/modules/pagination-module/) (65bit) | Flow-based, guide-based, positional, parent-page and template-based pagination; record-driven Product Style selection | Select archetype based on typed content; test overflows |
| [Typefi](https://www.typefi.com/) | Word/content automation into designed publishing workflows | Separate structured content and output templates |
| [priint:comet](https://www.priint.com/en/software/priint-comet) | Data-driven InDesign publishing and reusable rules | Stable content-to-layout binding; user-editable rules |
| [WoodWing Studio](https://www.woodwing.com/products/woodwing-studio) | Editorial workflow + InDesign-linked production | Assignment/review/approval + issue state |
| [Adobe InDesign / UXP](https://developer.adobe.com/indesign/uxp/) | Native script/plugin document object model; [Story.overflows](https://developer.adobe.com/indesign/uxp/dom/api/s/story/) | Canonical source of final copyfit, editable file and proof |
| [EasyCatalog 2026 release notes](https://www.65bit.com/easycatalog-2026-release-notes/) | Incremental/decremental filling until overset; bounded pagination iteration | Propose–measure–repair, not heuristic-only page counts |

**Procurement note:** No purchasing recommendation or quoted cost estimate in this audit. Offerings, trial licensing and usage terms may change.

## 5. Practitioner evidence from Reddit (qualitative, not a census)

1. [Word → InDesign custom style mapping, 2026-09-25](https://www.reddit.com/r/indesign/comments/1wpkt3b/transferring_styles_from_microsoft_word_to_adobe/). Community advice: `File → Place → Show Import Options → Preserve Styles / Custom Mapping`; check style overrides. **Product inference:** prioritize Word-style mapping and override inspection.
2. [Long Word import frustration, 2026-05-31](https://www.reddit.com/r/indesign/comments/1tsqzky/best_way_to_handle_client_word_files_with_heavy/). Style complexity drives manual cleanup. **Inference:** show manuscript readiness/cleanup warnings and a reusable publication mapping scheme.
3. [From WORD to INDESIGN, 2025-07-14](https://www.reddit.com/r/indesign/comments/1lzshpd/from_word_to_indesign/). Commenters emphasize consistent Word style names, paragraph/character styles, and avoid assuming one-click exact fidelity. **Inference:** human review and explicit mapping.
4. [Magazine layout with overflow continuation, 2025-06-22](https://www.reddit.com/r/indesign/comments/1lhbh1c). Designers describe spread maps and balancing gaps with selected images/pull quotes. **Inference:** planner needs section pacing, continuation and image slots—not just per-article page counts.
5. [Automation of large catalogs, 2023-12-24](https://www.reddit.com/r/indesign/comments/18prify). Practitioner says EasyCatalog automated much of a large catalog after substantial setup. **Inference:** focus on reusable setup/learning investment and calibration, not “zero setup.”
6. [Editorial design decisions, 2026-02-05](https://www.reddit.com/r/indesign/comments/1qwm75s/how_much_of_an_editorial_layout_comes_from_the/). Designers discuss decisions not always provided by editorial manuscripts. **Inference:** capture human creative approval boundaries.

**Methodological caution:** These are selected discussion threads; votes and individual experiences are not proof of representative performance or a validated industry consensus.

## 6. Reverse-engineering and license gate

“Private, non-commercial use” **does not erase copyright, AGPL obligations, binary restrictions or license requirements**.

Acceptable paths to evaluate:
- **Black-box interoperability benchmarking:** use legally accessible software with permission and compare documented I/O and functional behavior, subject to applicable terms.
- **Clean-room design study:** extract public workflows and independently implement interfaces, recording sources and decisions.
- **License-compliant code reuse:** keep full license notices and check derivative/commercial/network obligations. MIT/Apache/BSD can often be reused with required notices; AGPL and proprietary components require more careful case-specific evaluation.
- **Avoid** copying closed proprietary source or assets, bypassing access controls, removing protections or misrepresenting third-party code as ours.
- **Before integration:** inventory transitive dependencies, bundled fonts/media, binary licenses and patents; record SPDX status, pinned commit, vulnerability review and test evidence.

## 7. Side-by-side evaluation protocol (recommended before integrating any engine)

Create a matrix of the same 3–5 authorized real IDML files and relevant DOCX manuscripts. For each candidate:
1. Can it read the real package without hiding unsupported objects?
2. Are page count, Story IDs, threads, master pages, styles and linked assets resolved?
3. Can it change one approved text span without altering unrelated ZIP entries?
4. Does the changed document open in the target InDesign version?
5. Are overset, font replacements, image placement, styles, and folios preserved after native render?
6. Can it produce an editable artifact or only a PDF/image/foreign scene?
7. Does the API fit Node TypeScript, MCP and local macOS?
8. What is the legal license status for the actual runtime engine?
9. Is maintenance active, and is there evidence of a representative production test?
10. Does it save designer minutes compared to native Place/style mapping?

Scoring recommendation: **Gate first**, not weighted star counts: native open/roundtrip, content fidelity, approved licensing, data privacy. Only after pass, compare convenience, performance and development cost.

## 8. Six-cycle iterative refinement of external research

- **Cycle 1 — Intent:** Stop asking “what can draw pages?”; ask “what reduces designer work while preserving editable InDesign handoff?”
- **Cycle 2 — Evidence:** Separate repo self-description from our own tested behavior and source licenses.
- **Cycle 3 — Architecture:** Prefer composable deterministic IDML tools and native InDesign verifier over a wholesale renderer replacement.
- **Cycle 4 — Discovery:** Use official DESIGN.md for **software UI**; use empirical Design DNA for **magazine styles**. Avoid conflation.
- **Cycle 5 — Rights:** Verify code vs proprietary runtime licensing; prefer clean-room architecture ideas if rights are uncertain.
- **Cycle 6 — Pilot:** Compare idmlkit, DesignCraft and native InDesign on identical authorized goldens before a binding integration decision.

## 9. Source ledger (direct official/repository URLs)

**Google / UI**
- https://github.com/google-labs-code/design.md
- https://github.com/google-labs-code/design.md/blob/main/docs/spec.md
- https://github.com/google-labs-code/stitch-skills
- https://blog.google/innovation-and-ai/models-and-research/google-labs/stitch-design-md/

**Open / source-available**
- https://github.com/storytold/designcraft
- https://github.com/jimprivate/idmlkit
- https://github.com/Starou/SimpleIDML
- https://github.com/Heng-xiu/DeepIDML
- https://github.com/imgly/codesign
- https://github.com/imgly/idml-importer
- https://github.com/pagedjs/pagedjs
- https://github.com/Vivliostyle/vivliostyle.js
- https://github.com/typst/typst
- https://github.com/Layout-Parser/layout-parser
- https://github.com/paged-media/awesome-idml
- https://github.com/transpect/idml2xml
- https://github.com/apache/tika

**Commercial / practitioners**
- https://www.65bit.com/software/easycatalog/modules/pagination-module/
- https://www.typefi.com/
- https://www.priint.com/en/software/priint-comet
- https://www.woodwing.com/products/woodwing-studio
- https://developer.adobe.com/indesign/uxp/dom/api/s/story/
- https://www.reddit.com/r/indesign/comments/1wpkt3b/transferring_styles_from_microsoft_word_to_adobe/
- https://www.reddit.com/r/indesign/comments/1tsqzky/best_way_to_handle_client_word_files_with_heavy/
- https://www.reddit.com/r/indesign/comments/1lzshpd/from_word_to_indesign/
- https://www.reddit.com/r/indesign/comments/1lhbh1c
- https://www.reddit.com/r/indesign/comments/18prify
- https://www.reddit.com/r/indesign/comments/1qwm75s/how_much_of_an_editorial_layout_comes_from_the/

**Unresolved:** Unknown precise licensed InDesign version, publication-specific fonts/images and actual archived IDML/INDD/PDF availability; no closed-source tool was reverse engineered or executed; no benchmark against real FolioWeave magazine pages yet.
