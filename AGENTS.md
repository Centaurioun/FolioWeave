# AGENTS.md — FolioWeave Studio Engineering & Agent Contract

This repository implements **FolioWeave Studio**, a human-in-the-loop magazine layout analysis and issue planning workbench. Any autonomous or assistive coding agent (Codex, Claude Code, Antigravity, Gemini Build Agent) working in this repository MUST obey the following invariant rules.

## 1. Non-Negotiable Core Invariants

1. **Never Silently Rewrite Editorial Prose**: Source `.docx` manuscripts represent authored editorial text. Parsers, planners, and AI adapters must preserve exact source block ordering (`block-1`, `block-2`, ...) and character fidelity. AI may propose metadata classifications or layout archetype rankings, never unapproved text rewrites.
2. **Preserve Immutable Source Bytes & SHA-256 Fingerprints**: Imported `.idml`, `.docx`, `.pdf`, and image files must never be overwritten in place. Every export or draft artifact must carry a new filename, a SHA-256 hash, and an explicit `validationStatus`.
3. **Active vs. Orphan Story Resolution (`Self="uc29"` Guard)**: In InDesign IDML archives, a `Stories/Story_*.xml` file may exist in the archive without being referenced by any visible `TextFrame` (`ParentStory`). Before proposing or executing `replace_story_content` or binding an article to a story, the engine MUST verify that the target `Story` is actively referenced by at least one visible `TextFrame` on a spread (`validateStoryTarget`).
4. **Honest Proof & Renderer Labelling**:
   - Reconstructions from `.idml` coordinates are **approximate structural previews** (`approximate-structural-idml`), NOT rendered InDesign pages.
   - PDFs uploaded by the user are **source proofs** (`source-proof-pdf`).
   - Only a verified renderer adapter (e.g. local Adobe InDesign UXP bridge in Phase D) may produce a `native-app-verified` proof or `.indd` file. Never fabricate `.indd` or PDF exports in browser/Node code.
5. **Deterministic Validation Before Execution**: All AI outputs and edit proposals must be validated with Zod schemas (`packages/contracts/src/index.ts`) and checked against document fingerprints and `expectedVersion` optimistic concurrency locks.
6. **Archive & XML Security**: All ZIP/IDML/DOCX imports must enforce size limits, compression ratio bounds (zip-bomb defense), path traversal checks (`..`, leading slashes), and disable XML DOCTYPE / external entity expansion (`<!DOCTYPE`, `<!ENTITY`).
7. **Privacy & Git Hygiene**: Never commit real unpublished manuscripts, private magazine `.indd`/`.idml` archives, licensed font binaries, or API keys to Git. Only redistributable or synthetic test fixtures are permitted in `packages/fixtures/` and `tests/`.

## 2. Module Boundaries

- `packages/contracts/src/index.ts` — Versioned domain types (`schemaVersion: '1.0.0'`), Zod schemas, `EditOperation`, and `validateStoryTarget`.
- `packages/idml-core/src/index.ts` — Deterministic IDML ZIP/XML inspector, `designmap.xml`, `Spreads/*`, `Stories/*`, `Resources/*` parser, active/orphan Story resolver, and thread cycle detector.
- `packages/docx-core/src/index.ts` — Deterministic DOCX ZIP/XML parser preserving paragraph/table/footnote order (`sourceBlockId`) and generating loss-accounting reports.
- `packages/issue-planner/src/index.ts` — Heuristic page range estimator (`heuristic-unmeasured`), `VersionedIssuePlan` validator, and `expectedVersion` concurrency guard.
- `packages/renderer-contracts/src/index.ts` — `RendererAdapter` implementations (`DryRunStructuralRendererAdapter` and `AdobeInDesignUxpRendererAdapter`).
- `packages/ai-provider/src/index.ts` — Opt-in server-side `@google/genai` adapter. Never imported in client code; never called automatically on startup.
- `packages/fixtures/src/index.ts` — Synthetic redistributable binary fixture builders for unit/integration tests and interactive parser verification.
- `src/server/repository.ts` & `server.ts` — Ephemeral in-memory project repository and Express API routes.
- `src/App.tsx` & `src/components/*` — Turkish editorial workbench UI.

## 3. Commands

```bash
# Run development server (Express + Vite middleware on port 3000)
npm run dev

# Run deterministic unit & contract tests (IDML, DOCX, Issue Plan, Security)
npm test
# or directly:
./node_modules/.bin/tsx --test tests/core.test.ts

# Typecheck
npm run lint

# Build production frontend bundle
npm run build
```
