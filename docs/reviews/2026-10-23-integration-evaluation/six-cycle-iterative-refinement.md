# Six-Cycle Iterative Refinement — Third-Party Integration Strategy

**Date:** 2026-10-23  
**Sources:** [12 individual candidate dossiers](./README.md), [comparative architecture](./integration-decision-matrix-and-architecture.md), [pinned source ledger](./research-method-and-source-ledger.md), current FolioWeave A.5 source.  
**Method:** Six explicit *analytical* revisions. They are NOT six executed benchmarks or measured accuracy improvements.

## Cycle 1 — Challenge the product target and vendor-selection question

### Initial instinct
“Find another AI InDesign MCP with more tools, copy it and automatically build 20 article magazine issues.”

### Critique
Tool inventories are not high-quality layouts. FolioWeave needs 50-issue *style understanding*, 20-DOCX issue planning, **native editable InDesign drafts**, and minimal designer correction time. No single reviewed project has demonstrated all those capabilities. Human revision is integral, not a failure state.

### Search / alternatives
- MCP bridges: Nutria, Zach Shallbetter, lucdesign, ajfonthemove, MoebiusSt.
- Quality: Rusanivsky Audit MCP.
- IDML geometry and write-back: mjbooth, idmlkit.
- Vision/preview: HURIDOCS, DocLayout-YOLO, DesignCraft.
- Practitioners' scripts: danpinho.

### Revision R1
Decompose decision into **native writing**, **read-only audit**, **IDML geometry**, **source content**, **optional visual region analysis**, and **agent-knowledge support**. Never assign “overall winner” across fundamentally different jobs.

### Result
Nutria and Adobe MCP InDesign compete for *one native writer*; Audit MCP contributes separate check semantics; mjbooth addresses an upstream geometry blocker; idmlkit patches known runs; HURIDOCS remains optional visual aid.

## Cycle 2 — Separate impressive documentation from verified capabilities

### Initial instinct
A detailed README, large MCP tool count, MIT badge or “successful real world test” means production readiness.

### Critique and exact evidence
- Nutria [RecipeHandler.ts](https://github.com/nutriandrea/adobe-indesign-mcp/blob/26b01ad2876cfa00e2cfc88dad575a6c2ef95a78/src/handlers/RecipeHandler.ts) does implement a bounded `recipe_flowTextStory`, but sample [import-word.md](https://github.com/nutriandrea/adobe-indesign-mcp/blob/26b01ad2876cfa00e2cfc88dad575a6c2ef95a78/.opencode/skills/import-word.md) contains an overbroad paragraph-style assignment; no FolioWeave real-corpus proof.
- Nutria [`style-extractor.md`](https://github.com/nutriandrea/adobe-indesign-mcp/blob/26b01ad2876cfa00e2cfc88dad575a6c2ef95a78/.opencode/skills/style-extractor.md) is an agent recipe with code samples; it is not trained style inference from 50 issues.
- idmlkit [README roadmap](https://github.com/jimprivate/idmlkit/blob/0d781d445498e7e4ccd2ab178435a75bdf7c66ea/README.md) explicitly defers frame geometry, structured diff and full real-world corpus.
- DesignCraft's paragraph compositor and own renderer may differ from Adobe's.
- Rusanivsky's author measured **books**, not our art-directed magazines; valuable but bounded.
- InDesign MCP metadata and README tool counts often diverge; capture pinned commit and actual inventory.
- GitHub “pushed_at” does not prove a specific default-branch commit is new; DocLayout-YOLO `main` inspected commit is 2025-04-14.

### Revision R2
Adopt an **evidence taxonomy**: (1) source code path observed, (2) test exists, (3) self-reported upstream test, (4) local independent execution, (5) FolioWeave real issue plus native InDesign proof. Each dossier identifies its present category and missing gate.

### Result
Do not merge any runtime dependency without fresh tests on a target Mac and actual editable derivative.

## Cycle 3 — Red-team native integrations and licensing

### Initial instinct
A localhost MCP server is inherently safe; a license is irrelevant for personal use.

### Critique
- Nutria's optional HTTP [ExpressBridgeServer.ts](https://github.com/nutriandrea/adobe-indesign-mcp/blob/26b01ad2876cfa00e2cfc88dad575a6c2ef95a78/src/bridge/ExpressBridgeServer.ts) accepts arbitrary script execution; no authentication middleware when config token is empty.
- Nutria's [documentTarget.ts](https://github.com/nutriandrea/adobe-indesign-mcp/blob/26b01ad2876cfa00e2cfc88dad575a6c2ef95a78/src/bridge/documentTarget.ts) treats invalid targets as front document; dangerous for production writes.
- lucdesign default file allowed directory includes user's home and relies on `confirmDestructive` supplied by caller.
- Audit MCP explicitly exempts raw JSX from normal backup/text guarantees.
- FolioWeave own operation approval/precondition interpreter is not complete, and CI is red at source baseline.
- mjbooth, ajfonthemove, danpinho have no verified license, so direct source copying is not presumed authorized; DocLayout-YOLO is AGPL-3.0.
- Private manuscripts and font binaries must remain out of repositories and model logs.

### Revision R3
Mandatory trust gate before integration: exact project identity, source hash, derivative-only path, signed/durable user approval, allowlisted native operations, safe close/retry and actual original-byte checks. “Local” is a deployment property, **not** a replacement for authorization.

### Result
Reject wholesale MCP exposure to Codex. For every candidate, choose a bounded adapter or research-only status. No unlicensed code is copied.

## Cycle 4 — Refine architecture to avoid duplicate native writers and wrong coupling

### Initial instinct
Install Nutria, Audit MCP, Zach MCP, DesignCraft and the visual tools all at once, then have an agent select whichever works.

### Critique
- Two native bridges simultaneously mutating the same open InDesign document can interleave, invalidate undo groups and drift content hashes.
- Different engines may generate materially different page flow, folios and object geometry.
- Independent Python inference servers make local AI Studio cloud deployment and private asset handling more complex.
- More MCP tools means larger prompt context and more arbitrary side effects.
- FolioWeave already has useful domain types: `DesignProfile`, `VersionedIssuePlan`, `RendererAdapter`. Discarding them would increase rework.

### Revision R4
One **native worker/write lock** with a pluggable implementation and separate **read-only audit stage**. Keep JSON issue plan as canonical application state. Native writer can run Nutria *or* Zach package; conditional idmlkit patch on **derivative IDML**. Vision only when it yields material value. Strict claim labels for native proof vs structural preview.

### Result
Develop integration spec in [architecture](./integration-decision-matrix-and-architecture.md); no immediate “install everything” decision.

## Cycle 5 — Pressure-test with measurable experiments

### Initial instinct
Ask which repo feels more powerful and start with it.

### Critique
A cosmetic UI demo and documentation tests cannot tell us which candidate saves the magazine designer 10 hours without damaging typography.

### Revision R5
Two main spikes with a common test corpus:

**Spike A: Native bridge head-to-head**
- Nutria vs `adobe-mcp-indesign`, selected versions pinned;
- same 1 actual issue source, duplicate work copies, 2 Word manuscripts with italics/footnotes/one overset;
- verify wrong-target rejection, content preservation, paragraph/character styles, image links, export presets and native preflight coverage;
- measure operation cost/latency, crashes, timeouts, extra pages, status accuracy and **designer correction minutes**.
- no blind “auto backend” switching during a work unit.

**Spike B: Coordinate/Design DNA**
- 3–5 actual issue IDML/PDF pairs; manually annotated target frames, nested groups, rotated objects;
- implement independent affine math, page intersection and explicit uncertainty; compare ground truth;
- only after geometry passes can we infer archetypes.

**Secondary independent check:** Audit MCP coverage grammar and one real over/under-coverage case. **Optional:** idmlkit structural patch, HURIDOCS region detection if needed. DesignCraft only if source IDML fidelity tests justify it.

### Result
A winner means “passes criteria on our files,” not “highest README tool count.”

## Cycle 6 — Final gated decision and explicit non-goals

### Prior state
A.5 code exists, but CI discrepancy and untested real-magazine assumptions remain; 12 dependencies would be too much. User needs a research-backed route to reducing designer work.

### Revision R6: minimum dependency plan

| Track / order | Deliverable | Candidate chosen or gate | Failure condition |
|---|---|---|---|
| 0 | CI + operation safety A.5.1 | FolioWeave self | Red CI; no trustworthy approvals |
| 1 | Real corpus + geometry A.6 | mjbooth ideas **independently coded**; optional native metadata | Wrong page ownership, silent coordinate fallback |
| 2 | Native engine comparison (parallel small pilot) | **Nutria vs adobe-mcp-indesign** | Original changed, wrong doc edited, no editable INDD/native proof |
| 3 | Native proof/audit contract | Rusanivsky patterns; chosen single worker | Unknown/disabled checks presented as “pass” |
| 4 | Short surgical IDML patch experiment | idmlkit behind strict validator | Opens poorly or causes overset |
| 5 | Source-backed Design DNA B.1/B.2 | Own FolioWeave core, native style inventory | Rules without source page provenance |
| 6 | Smart issue planning and copyfit C/D | Own planner + chosen native bridge | Unapproved page/reflow changes |
| 7 | Optional visual analysis | HURIDOCS (then DocLayout benchmark only if necessary) | No improvement on real magazine data |
| 8 | Codex MCP E | **FolioWeave-owned limited MCP facade** | Direct unrestricted Adobe script exposed |

### Final decision matrix (concise)

- **Native write:** two finalists, **one eventual chosen adapter**: Nutria and Zach Shallbetter package.
- **Native QA:** Rusanivsky **coverage semantics and selected audits**, ideally one worker.
- **Geometry:** mjbooth **clean-room algorithmic inspiration only**.
- **Structured IDML patch:** idmlkit **limited derivative operation**.
- **Agent API knowledge:** MoebiusSt **read-only knowledge optional**.
- **Fallback native:** lucdesign **reference**, ajfonthemove **reference and license gate**.
- **Practical scripts:** danpinho **reference; no direct copy**.
- **PDF visual:** HURIDOCS **optional service**, DocLayout-YOLO **AGPL/licensing-gated research**.
- **Alternative renderer:** DesignCraft **independent comparative spike**, not an editable INDD guarantee.

## Adversarial questions for the next review

1. Does source IDML contain right-page and cross-gutter frames that our first-page assignment currently corrupts?
2. Can wrong document name or object ID change the wrong open file under either MCP?
3. What happens when DOCX has inline italic runs, comments, revision marks, tables and footnotes?
4. Can agent-originated source content act as prompt injection and reach raw script execution?
5. Do disabled preflight checks show as `not-measured` rather than `passed`?
6. After retry or crash, are output filenames/hashes idempotent and source immutable?
7. Is designer correction time lower than the baseline *after* accounting for all errors and setup?

If any primary safety/meaning fidelity check fails, stop dependent phase; **do not hide failure with a heuristic or a “successful export” badge**.

## What remains unproven

- A fully automatic ~50-issue designer-style learner.
- A high-fidelity 20-article editable magazine generated with minimal human edits.
- Correct license handling of all downloaded model weights.
- Automated safe tunnel from a Google AI Studio cloud workspace to a local private InDesign session.
- Native InDesign version compatibility and actual third-party build/test pass for all assessed repos.
- Formal measured performance improvements.

## Completion standard for this research-only PR

Source URLs pinned; per-candidate scope and selective integration decisions explicit; no ambiguous no-license candidate marked “safe to copy”; UI/source/no-native proof labels intact; separate follow-on implementation PRs; no claim tests or Adobe were executed. This analytical six-cycle result is *decision guidance*, not code authorization.
