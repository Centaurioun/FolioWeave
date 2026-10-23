# FolioWeave — Independent InDesign/MCP Integration Evaluation

**Date:** 2026-10-23  
**Baseline:** `Centaurioun/FolioWeave@2cc7a4310b423a43cf208dbba2dd69a55dec2259`  
**Delivery status:** Documentation-only research. No external MCP server or native Adobe InDesign integration has been installed or run.

This research evaluates **12 GitHub candidates individually** for what can be reused in a designer-in-the-loop magazine production platform, using actual source files wherever possible, verified/unknown licenses and concrete integration tests. It updates—but does not modify—the earlier [FolioWeave review PR #1](https://github.com/Centaurioun/FolioWeave/pull/1), which remained open when inspected.

## Reading order

1. **[Integration decision matrix and technical architecture](./integration-decision-matrix-and-architecture.md)** — complete shortlist, use all vs parts vs none decision, typed adapter contract, security boundary, pilot test design and priorities.
2. **[Twelve candidate-specific technical dossiers](./candidates/)** — independent project assessments below, with pinned source commits, code-level links, identifiable modules, safety and licenses, acceptance criteria.
3. **[Six-Cycle Iterative Refinement](./six-cycle-iterative-refinement.md)** — six analytical challenges, successive architecture refinements, final inclusion/exclusion choices and staged implementation gates.
4. **[Research method and pinned source ledger](./research-method-and-source-ledger.md)** — canonical repository URLs, 12 pinned commit hashes, licensing/claims boundaries and baseline FolioWeave references.

## Candidate dossier directory

| # | Project | Verdict |
|---|---|---|
| 01 | [Nutria Adobe InDesign MCP](./candidates/01-nutria-indesign-mcp.md) | **Primary native adapter finalist** — selected tool/recipe subset; not unrestricted MCP |
| 02 | [InDesign Audit MCP](./candidates/02-indesign-audit-mcp.md) | Audit coverage and native checks; no independent second writer |
| 03 | [mjbooth IDML Automation](./candidates/03-mjbooth-idml-automation.md) | Affine page geometry inspiration; **license blocks copying** |
| 04 | [MoebiusSt Scripting MCP](./candidates/04-moebius-indesign-scripting-mcp.md) | Read-only searchable DOM/gotchas; Windows runtime optional |
| 05 | [Zach Shallbetter Adobe MCP InDesign](./candidates/05-zachshallbetter-adobe-mcp.md) | **Second native adapter finalist**, compare directly with Nutria |
| 06 | [lucdesign InDesign MCP](./candidates/06-lucdesign-indesign-mcp-server.md) | Lightweight bridge reference, not production favorite |
| 07 | [ajfonthemove InDesign MCP](./candidates/07-ajfonthemove-indesign-mcp.md) | Visual preview design reference; **license unverified** |
| 08 | [danpinho Production Scripts](./candidates/08-danpinho-design-production-scripts.md) | Content style and version/export workflow inspiration; **license unverified** |
| 09 | [HURIDOCS PDF Layout Analysis](./candidates/09-huridocs-pdf-document-layout-analysis.md) | Optional bounded local vision worker |
| 10 | [DocLayout-YOLO](./candidates/10-doclayout-yolo.md) | AGPL-3.0/license-gated offline region detection benchmark |
| 11 | [idmlkit](./candidates/11-idmlkit.md) | Structural summary/surgical IDML edit on derivative, native verification required |
| 12 | [DesignCraft](./candidates/12-designcraft.md) | Alternative renderer comparison, **not** automatic editable INDD fidelity |

## Immediate recommendation

**Do not deploy all these projects.** Stabilize FolioWeave A.5 safety/CI first. Run two scoped pilots on authorized real files: (a) **Nutria vs Zach** for native InDesign execution and editable derivatives; (b) **independent IDML transform geometry** using mjbooth only as a mathematical/architectural reference. Adopt **Audit MCP coverage semantics** as a first-class FolioWeave contract. Use HURIDOCS or other ML only if measured incremental value on magazine proof pages exists.

**Hard gates:** protect original bytes; forbid raw model-origin ExtendScript; require versioned approval + exact document target; enforce limited output dirs and local pairing; label all proof types honestly; assess model-weight and third-party code licensing before bundling.

## Status and provenance

- **Observed:** GitHub source and specified versions, repository license files, currently existing FolioWeave contracts.
- **Reported by upstream:** headline tool counts, SDK maturity, runtime benchmarks and “works in InDesign” examples.
- **Not independently verified:** installing/compiling these libraries, operating them against our real magazine issues, comparing actual native PDF typesetting, or changes to designer correction time.
- **No product code changes, no secrets/private assets, and no production-deployment instructions executed** in this research-only contribution.
