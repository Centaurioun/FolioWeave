# Goal G Editorial Workspace Design

## Intent

Help a magazine designer inspect a source PDF beside IDML structure, understand the limits of both sources, locate uncertain geometry and validation findings, and keep article, Story, plan, and Composer context visible while reviewing. Preserve existing FolioWeave workflows and Turkish interface language.

## Goals

- Keep the existing separate source-proof and structural-preview modes, and add a responsive side-by-side comparison mode.
- Make PDF proof identity and `source-proof-pdf` provenance visible; keep IDML reconstruction labeled `approximate-structural-idml` and approximate.
- Provide independently navigable panes and explicit unmatched/unavailable correspondence when no verified mapping exists.
- Add reversible overlay controls and selectable structural objects using Goal B's versioned raw/resolved geometry and page-assignment evidence.
- Connect structural findings to affected frames, Stories, files, articles, issue planning, and Composer output reopening where existing APIs support it.
- Improve accessible controls, keyboard use, focus, announcements, overflow handling, and layouts at 375, 768, 1024, and 1440 CSS pixels.
- Add synthetic regression coverage without new dependencies or changes to backend/contracts.

## Non-goals and anti-goals

- No PDF page alignment unless a verified correspondence API exists; current API evidence has no such mapping.
- No native rendering, fabricated proof, native InDesign execution, editing of orphan or master-only Story targets, or false designer-approval record.
- No third-party dependencies or changes to Goal F/backend packages, server, shared CI, or dependency lockfiles.
- No visual redesign outside the editorial FolioWeave design language.

## Constraints

- Work from main SHA `3aba9c8879aad912f2b52ed92e3cf72fe3dd6d15` in branch `goal/g-editorial-ux-2026-10-25`.
- Goal G owns `src/App.tsx`, `src/components/`, frontend-specific UI tests, and Goal G design/review documentation. Coordinate any `src/lib/api.ts` changes.
- Preserve project persistence, IDML inspection, DOCX library, Design DNA, issue planning, layout workspace, multi-article Composer, structural QC, export, and artifact reopening.
- Only synthetic fixtures may be committed. Do not access private magazine files or send source documents to external services.
- Report browser testing only when actually performed.

## Approaches

1. **Replace the two existing viewing modes with a comparison view.** Rejected because it removes the current useful separate-pane workflow and forces a narrow layout.
2. **Keep separate modes and add a third side-by-side mode.** Selected because it preserves the current interaction while allowing direct visual inspection. Each pane gets its own scroll context; page correspondence remains unavailable unless evidence establishes it.
3. **Build a new proof/comparison service and alignment contract.** Rejected for this goal because backend and proof contracts belong to concurrent Goal F and the objective forbids inventing alignment evidence.

## Design decisions

- Comparison uses existing uploaded source PDFs and parsed IDML reports only.
- Structural spread selection remains independent from the native PDF viewer's page navigation. The UI states that synchronization is unavailable and explains the missing correspondence evidence.
- Geometry overlays derive from the Goal B versioned evidence. Raw and resolved bounds are labeled distinctly. Ambiguous or unsupported geometry is marked and never presented as exact.
- Text and image frames are selectable using semantic keyboard-accessible controls. Inspector content includes stable IDs, Story association and edit safety, source spread/page, evidence version, raw/resolved coordinates, confidence/status, and matching findings.
- Findings that identify a visible frame can route to the layout workspace with the corresponding file/spread/frame selected. Stories that are orphaned, hidden-only, or master-only remain inspection-only.
- Selection context is retained at the application boundary when navigating between workspace sections. No approval control is introduced.
- Eight refinement cycles will be recorded with a concrete observation, change, and verification artifact or command for each cycle.

## Open implementation choices

- The builder may choose focused component boundaries and CSS grid breakpoints that fit the existing Tailwind setup.
- Browser interaction coverage will use the available local browser environment if present; otherwise existing tooling will be assessed before any dependency addition.
