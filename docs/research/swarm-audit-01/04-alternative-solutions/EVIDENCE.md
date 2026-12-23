# SWARM-AUDIT-01 — Domain 04: Evidence Traceability Matrix
> **Publication-candidate locator note:** This package contains documentation only; it does not include the pinned FolioWeave source tree or Audit Lab evidence files. Every `source/...` locator below is relative to the root of `Centaurioun/FolioWeave` at commit `843dcdb4798126bd9f04c006ac994943386138be`. That repository is private, so corresponding GitHub links require authenticated access and are not public citations. `evidence/...` and `<AUDIT_LAB>/...` locators refer to local-only campaign evidence that is not packaged here; evidence behind those locators cannot be independently reproduced from this Draft PR alone.


Exact file paths, symbols, and line ranges inspected in read-only mode against pinned commit `843dcdb4798126bd9f04c006ac994943386138be`.

| Finding ID | Claim | Source File / Artifact | Lines / Symbols | Method |
|---|---|---|---|---|
| `FW-04-001` | Local workbench is single-user loopback `127.0.0.1` with honest `not-configured` native adapter | `source/README.md`, `source/packages/renderer-contracts/src/index.ts` | `README.md` §1–§2; `DryRunStructuralRendererAdapter`, `AdobeInDesignUxpRendererAdapter` (`L16-L83`) | Read-only file inspection |
| `FW-04-002` | Nutria MCP, Zach Adobe MCP, and FolioWeave-owned adapter have no winner selected and no native host measurements | `source/docs/reviews/2026-10-25-native-adapter-comparison.md`, `source/docs/reviews/2026-10-23-integration-evaluation/README.md` | Whole files (`L1-L45`, `L1-L44`) | Read-only doc reconciliation |
| `FW-04-003` | Current runtime includes Express + Vite + 10 packages + MCP stdio server + native-inspector tools | `source/package.json`, `source/packages/`, `source/src/server/`, `source/tools/native-inspector/` | `package.json` `L1-L54`; directory listings | Read-only inspection |
| `FW-04-004` | Alternative layout engines (Typst/LaTeX/Paged.js/Vivliostyle/Scribus) are not present in repo dependencies | `source/package.json` | `dependencies` and `devDependencies` (`L22-L53`) | Read-only inspection |
| `FW-04-005` | Current DOCX subset rejects tables, footnotes, hyperlinks, tracked changes, images, and partial inline runs | `source/README.md` | `README.md` §1 (`Editable Issue Composer` & `Desteklenen DOCX alt kümesi`) | Read-only inspection |
| `FW-04-006` | `AGENTS.md` §2 lists 7 packages, omitting `design-dna`, `native-bridge`, and `story-flow` present in `source/packages/` | `source/AGENTS.md`, `source/packages/` | `AGENTS.md` §2 (`L24-L34`); `ls -la source/packages` | Read-only comparison |
