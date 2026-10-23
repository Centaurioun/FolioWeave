---
version: alpha
name: FolioWeave Studio
description: Editorial production workbench UI design system for the FolioWeave React application; not a learned magazine style profile.
colors:
  primary: "#1C1917"
  secondary: "#57534E"
  tertiary: "#9A3412"
  neutral: "#F7F4EE"
  surface: "#FBF9F5"
  panel: "#FFFFFF"
  border: "#E7E2D8"
  muted: "#78716C"
  warning: "#F59E0B"
  success: "#15803D"
typography:
  heading:
    fontFamily: Fraunces
    fontSize: 30px
    fontWeight: 600
    lineHeight: 1.2
  body-md:
    fontFamily: Plus Jakarta Sans
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.5
  label-sm:
    fontFamily: Plus Jakarta Sans
    fontSize: 12px
    fontWeight: 500
    lineHeight: 1.4
  code-sm:
    fontFamily: IBM Plex Mono
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1.4
spacing:
  xs: 4px
  sm: 8px
  md: 16px
  lg: 24px
  xl: 32px
rounded:
  sm: 4px
  md: 8px
---

# FolioWeave Studio — UI DESIGN.md

**Document status:** Proposed agent-facing interface contract based on the existing React source and screenshots, 2026-10-23.  
**Specification:** [Google Labs open DESIGN.md draft](https://github.com/google-labs-code/design.md) and [format spec](https://github.com/google-labs-code/design.md/blob/main/docs/spec.md).  
**Evidence:** Current [`src/index.css`](src/index.css), [`src/App.tsx`](src/App.tsx), existing views in [`src/components/`](src/components/).  
**IMPORTANT:** This document governs the **FolioWeave application's interface**, not the visual style of any imported magazine. Learned magazine typography/grid/folios belong to project-specific, versioned `DesignProfile` records supported by real evidence.

## Overview / design intent

A restrained, modern **editorial control room**: sophisticated literary typography combined with precise technical readouts. Calm warm paper surfaces, charcoal text, narrow rules, low-decoration panels, clear evidence tables, one purposeful terracotta interactive accent. The interface should look like a publishing instrument, **not** a marketing landing page or an ersatz magazine cover.

Preserve the current nine-section architecture and Turkish end-user copy, unless a separate product decision explicitly changes them. Developer-facing source code and reports may be in English.

## Evidence classification: observed versus proposed

**Directly observed in current CSS:**
- Page background `#F7F4EE`; primary text `#1C1917`.
- Display font variable `'Fraunces', Georgia, serif`; interface sans `'Plus Jakarta Sans'`; diagnostic mono `'IBM Plex Mono'`.
- `h1`, `h2` and `.font-serif-editorial` use display family; `code`, `pre` and `.font-mono-tabular` use mono.
- Tabular figures used for status and count readouts.

**Observed across current React view class names (representative, not exhaustive):**
- Warm panels `#FBF9F5`, borders `#E7E2D8`, subdued text `#57534E` and `#78716C`.
- Rust/terracotta emphasis `#9A3412` and warning yellow `#F59E0B`.
- Tailwind utility classes and Lucide iconography.

**Proposed for consistency (not audited as existing components everywhere):**
- Semantic `surface/panel/border` tokens in YAML above; reusable token variables.
- Fixed scale for spacing/rounded/typography; body/font sizes are normalized reference values, not an extraction proving every component currently uses those exact values.
- Standardized feedback/approval states, responsive layout and accessibility checks.

Agents must not write “pixel-matched” or “fully compliant” without a measured screenshot and code check.

## Color semantics and contrast

- **Primary `#1C1917`:** main navigation selected state, body headings, primary information, focus/action surfaces with appropriate contrasting text.
- **Neutral `#F7F4EE`:** warm outer page/background; avoid large saturated gradients.
- **Surface `#FBF9F5`:** document-style cards and diagnostic blocks.
- **Panel `#FFFFFF`:** information-dense tables, file panels, input controls where depth is necessary.
- **Secondary `#57534E`** / **muted `#78716C`:** secondary text and metadata. Ensure sufficient contrast for tiny text; if a candidate fails WCAG, darken the text token—not the entire design.
- **Tertiary `#9A3412`:** restrained action accent and active interactive text (do not use red as the universal danger color).
- **Warning `#F59E0B`:** warning borders or indicator; pair with dark text and explicit words.
- **Success `#15803D`:** positive state, always paired with a textual status.
- **Border `#E7E2D8`:** hairline separators, compact card outlines.

**Accessibility requirement:** Test foreground/background contrast in actual rendered combinations and keyboard focus visibility. Never claim the palette passed WCAG solely because hex tokens exist; run the official DESIGN.md linter plus visual contrast QA.

## Typography

Use Fraunces for page titles and editorial subsection headings—never for dense data tables or small buttons. Use Plus Jakarta Sans for navigation, forms, body instructions and controls. Use IBM Plex Mono for code, source IDs, hashes, schema versions, JSON fragments, counts and diagnostic states.

Hierarchy:
1. Workspace page heading: display serif, strong contrast, short 1–2 line wrap.
2. Section heading: smaller serif or strong sans depending on density.
3. Operational text: compact sans with readable line-height and generous line length for descriptions.
4. Metadata: very small only where nonessential; do not shrink important warnings below usable reading size.
5. IDs/status/hash: mono with tabular numerals and overflow/clipboard affordance.

Avoid uppercase letterspacing for whole paragraphs. Support Turkish capitalization/diacritics correctly, including uppercase İ/ı. Truncate long archive filenames visibly only when full names are available by tooltip or detail view.

## Layout and navigation

Current app uses a permanent left navigation for nine workspace sections and a horizontal top navigation for common areas. Preserve this hierarchy but avoid duplicate pathways that confuse focus. Desktop content should be constrained to a comfortable reading width, with full-width exceptions for evidence-rich tables and layout comparison views.

Nine sections:
1. Control Center
2. Magazine Archive (IDML)
3. Design DNA
4. Manuscript Library (DOCX)
5. Issue Planner
6. Layout Workspace
7. Quality Control
8. Export
9. Settings

**Responsive intent (proposed):**
- Desktop ≥1200px: sidebar + main; three-column layout workspace only if column minimum widths remain readable.
- 768–1199px: collapsible sidebar; reduce layout inspector to two-column or tabs.
- Below 768px: one-column reading/workflow with tabbed inspector and horizontal scrolling for wide tables; no overlapping sticky toolbars.

No unsupported inference about actual responsive behavior from desktop screenshots; test each breakpoint.

## Components and interaction states

### Buttons and selections

Primary action: dark or terracotta solid with plain-language verb, bounded loading state and disabled styling. Secondary action: subdued outlined. Destructive action: clear text, explicit confirmation when changing original project artifacts. Never show an inert button promising export that only generates an unverified placeholder.

Keyboard and screen reader affordances required: labelled controls, visible focus, error summary, status announcement, consistent navigation order.

### File import/status tables

Each file row should convey: filename, type, original/derivative/sample provenance, parse status, SHA digest (abridged with full accessible), findings count, source/preview type and action. Never conflate “parsed” with “ready for publication.”

### Provenance and evidence cards

Every learned `DesignRule`/`LayoutArchetype` must show: inferred/approved/rejected/sample state, contributing issues/pages, confidence where measured, source proof thumbnail and review action. Avoid colorful cards for every status; use compact text and small meaningful icons.

### Warnings, errors and empty states

- **Sample:** prominent “SAMPLE DATA / DEMO” notice and explicit clean-project path.
- **Approximate structural preview:** explicitly “NOT an Adobe InDesign render.”
- **Source proof PDF:** user-uploaded provenance; never label as generated.
- **Renderer not connected:** direct actionable “Native InDesign not configured” rather than fake PDF button.
- **No real corpus:** show “No real IDML issue imported”, not “Analysis complete”.
- **AI no-match:** neutral uncertainty with review CTA; never silently substitute the first template.
- **Processing:** progress/job stage, cancellation safe point and retry rather than a global indefinite spinner.

Use status text and icons instead of relying on hue alone.

## Core workspace patterns

### Three-pane layout workbench

- Left: page list / spread thumbnails / active Story/frame selectors.
- Center: page image or honest structural approximation; visual overlays must state coordinate certainty and source.
- Right: evidence, validation, proposed edits, approval/diff, warnings.
- Keep source PDF and approximate SVG previews visibly distinct and never silently switch between them.

### Inspector tables

Keep IDML Self IDs, ParentStory, thread link IDs, page indices, applied masters and type tokens in monospaced cells. Allow filtering to active/orphan/master-only/unsupported frames. For every warning, link back to affected source object.

### Issue planner

Show content role, approved candidate archetypes, placement status, estimate classification (`heuristic-unmeasured` vs renderer-measured), page budget conflicts and locking. An “unassigned” candidate is valid; it is better than a fabricated match.

## Do nots (explicit anti-patterns)

- No marketing gradients, oversized decorative hero cards, fake animated AI pulses or unrelated stock imagery.
- No visual claim of press-ready status without an actual native proof.
- No deletion/rewriting of original manuscript content without explicit confirmed editing workflow.
- No hidden coupling between app UI colors and imported magazine page color palettes.
- No modal-driven workflow for each small metadata action; prefer panels and reversible inline operations.
- No unreviewed use of proprietary fonts or third-party brand styles from public DESIGN.md libraries.
- No progress status falsely labelled as a measured result when only a heuristic ran.

## Implementation guidance for Argon/Codex/Claude/Antigravity

1. Read [`AGENTS.md`](AGENTS.md) first for safety, file privacy and architecture constraints.
2. Read this `DESIGN.md` before changing React/CSS. Treat numeric tokens as source-observed where explicitly stated, and proposed elsewhere.
3. Preserve the existing React + TypeScript + Tailwind architecture and Turkish UX language.
4. Prefer semantic CSS variables / Tailwind abstractions over adding new one-off hex classes; migrate incrementally with visual regression screenshots.
5. Keep existing behaviors and file labels stable; modify only the requested interface.
6. Run `npm run lint`, `npm test`, `npm run build` and browser E2E when available **in the actual implementation turn**, report truthful results and unresolved limitations.
7. Where applicable, lint this file with `npx @google/design.md lint DESIGN.md` after verifying the CLI version. **The lint command has not been executed for this initial documentation contribution.**
8. Any designer-requested change to the software UI contract should update this document and attach a before/after screenshot or tested state.

## Suggested UI QA checklist

- Source/design status labeling correct for synthetic vs real artifacts.
- Screen widths at 375 / 768 / 1024 / 1440.
- Sidebar labels and long filenames fully discoverable.
- Tabs, inputs, tables and buttons keyboard-operable.
- ARIA announcements for upload errors and validation.
- Distinct source PDF, approximate preview, native render.
- Readability and contrast against the warm paper palette.
- Loading, empty, error and permission states represented honestly.
- No preview implies successful native InDesign output.

## References and versioning

This is a **proposed baseline** grounded in the current UI. Version with the app; keep first-party source links and avoid untested claims. A future automated DESIGN.md extractor can report differences between the implemented CSS and these tokens.

[Google DESIGN.md draft](https://github.com/google-labs-code/design.md) · [Specification](https://github.com/google-labs-code/design.md/blob/main/docs/spec.md) · [FolioWeave 2026-10-23 external research](docs/reviews/2026-10-23-external-projects-and-design-md-research.md).
