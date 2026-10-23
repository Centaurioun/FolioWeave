# FolioWeave — Six-Cycle Iterative Refinement, Architecture Decisions & Review Plan

**Date:** 2026-10-23  
**Context:** Phase A.5 was committed to `main` as `2cc7a4310b423a43cf208dbba2dd69a55dec2259`. This review uses static code + CI logs + primary open-source documentation + selected practitioner discussions; no real authorized magazine corpus or InDesign render was executed in this research turn.

**Documents reviewed:** [Defects and gaps](./2026-10-23-defects-gaps-risk-register.md), [Opportunities](./2026-10-23-improvement-opportunities.md), [Source landscape](./2026-10-23-external-projects-and-design-md-research.md), [UI DESIGN.md](../../DESIGN.md).

## Executive conclusion

**Proceed with a controlled hybrid approach**, not immediate full automatic clustering of 50 issues and not a wholesale renderer rewrite. The real product is a *human-in-the-loop editorial first-draft producer*:
1. ingest historic magazine designs,
2. learn source-backed page archetypes and style eras,
3. map incoming Word content to accepted patterns,
4. place and measure via native or proven adapter,
5. deliver editable InDesign derivative and proof,
6. record designer corrections to improve future proposals.

The first scarce resource is **ground-truth editorial page geometry**, not model prompting. The first independent engineering blocker is **red GitHub CI**.

## Cycle 1 — Verify evidence, not delivery language

### Initial hypothesis
Phase A.5 is “fully verified” because the coding agent reported all tests passing and committed implementation and report.

### Counterevidence
GitHub Actions run [39959875307](https://github.com/Centaurioun/FolioWeave/actions/runs/39959875307) failed before any npm install/test/build; repository includes `bun.lock` while workflow requires npm cache and `npm ci`. The local private corpus test returns success when no real corpus exists.

### Refinement
Partition claims into: static code present, synthetic test definition, reported local execution, independent CI execution, real-corpus comparison, native InDesign proof. Show each as a distinct state.

### Decision / gate
**D1:** Repair reproducibility before promising future capabilities. CI must be green independently; real-file verification must be an explicit separate gate.

## Cycle 2 — Protect content and editable document semantics

### Initial hypothesis
A correctly parsed ZIP/XML document and source SHA is sufficient foundation for high-quality automated typesetting.

### Counterevidence
DOCX run offsets/inline styles are not fully retained; tables flatten to strings; single article-to-Story binding oversimplifies actual InDesign layout; preconditions/preserve fields are not executed; native adapter is not configured.

### Refinement
Use a typed loss-aware content and layout graph. Distinguish (a) original bytes (b) faithfully extracted content (c) layout intent (d) verified native output. Every edge has provenance and support status.

### Decision / gate
**D2:** No claim of lossless complete DOCX reconstruction or publication-ready IDML unless measured. Build condition evaluator and actual protected derivative-operation lifecycle before any native write step.

## Cycle 3 — Learn evidence-backed design, not average typography

### Initial hypothesis
Clustering all historic page coordinates and style tokens will produce the designer's “DNA.”

### Counterevidence
Every frame on a spread currently receives page zero, nested groups retain approximate geometry, historical issues may have different editorial art-direction eras and page roles.

### Refinement
First solve transform/page ownership. Then group by design era and editorial role, separate opener/continuation/spread-level patterns, attach source issue/page/proof evidence and designer review. Clustering output is **inferred candidate**, never automatically **approved**.

### Decision / gate
**D3:** Build B.1 only against 3–5 authorized real issues with geometry goldens. A 50-issue statistical cluster before this gate is likely to encode parser artifacts, not designer style.

## Cycle 4 — Compare architectures and third-party reuse

### Initial hypothesis
Build every IDML composition and agent tool from scratch, or delegate layout entirely to a generic AI/canvas editor.

### Researched alternatives
- Native InDesign UXP/scripting (reference engine).
- [idmlkit](https://github.com/jimprivate/idmlkit) (MIT; surgical IDML edits and MCP).
- [DesignCraft](https://github.com/storytold/designcraft) (MIT/Apache-2.0; alternate page editor/render engine/MCP).
- [SimpleIDML](https://github.com/Starou/SimpleIDML) (BSD-style; template composition).
- [IMG.LY CoDesign](https://github.com/imgly/codesign) (MIT plugin surface + separately licensed proprietary engine).
- Paged.js/Typst/Vivliostyle for alternative proof concepts, not automatic InDesign equivalents.

### Refinement
Introduce a capability-based renderer and patch adapter API:
- `inspect`: IDML structural summary and risk labels;
- `propose`: only approved operations and candidates;
- `apply_to_derivative`: deterministic changes on immutable source clone;
- `measure`: real overset / font/asset diagnostics when engine supports them;
- `proof`: uniquely labelled source / approximate / native;
- `export`: only format types actually supported.

### Decision / gate
**D4:** Native Adobe InDesign is the final fidelity reference. Conduct short, independent idmlkit and DesignCraft spikes on the same files; integrate neither merely for marketing feature lists. Preserve one core plan format independent of renderer.

## Cycle 5 — Optimize designer time, feedback and app coherence

### Initial hypothesis
The most advanced automatic AI generation creates the most product value.

### Counterevidence
Designer must still inspect and touch up work; inappropriate recommendations and hidden overflows increase correction time. Practitioners continue to rely on Word style mapping, parent pages and planned spread thumbnails. Current UI lacks durable correction feedback.

### Refinement
Build the **review loop** as first-class: matching evidence preview, recommended/alternative template, designer approve/reject/modify, recorded reason, measured subsequent correction minutes. Use native Word style mapping as baseline before inventing an expensive replacement.

**Two design systems:**
- Root Google-format `DESIGN.md` = the **software's UI contract**.
- Versioned `DesignProfile` and `LayoutArchetype` = **magazine-specific design grammar**.

### Decision / gate
**D5:** Do not train solely on inferred layouts or automatically generalize a one-off designer correction. Keep sparse data and model uncertainty explicit, with `no-match` a valid outcome.

## Cycle 6 — Stage risks and define quantitative exit criteria

### Initial hypothesis
One giant Google AI Studio/Codex prompt can implement all archive ingestion, clustering, typesetting and MCP services efficiently.

### Counterevidence
Dependencies compound: invalid page ownership poisons Design DNA; invalid Design DNA poisons layout selection; no native renderer prevents accurate copyfit; red CI prevents dependable baseline; privacy and licensing complicate external engines.

### Refinement
Small incremental PRs, each with failing-then-passing regression when fixing code, reliable CI and documented measured criteria. Parallelize only independent research/spikes.

### Decision / gate
**D6:** The following sequence minimizes rework:

| Phase | Outcome | Required evidence |
|---|---|---|
| A.5.1-1 | CI restored, package manager standardized | Green GitHub workflow on exact SHA |
| A.5.1-2 | Approval/operation safety and AI abstention | Negative unit tests for stale/forged operations and no-match |
| A.5.1-3 | Private/development exposure and ZIP lifecycle | Security regression tests and explicit private scope |
| A.6-1 | Real gold corpus prepared privately | Manifest of 3–5 actual authorized IDML+PDF pairs |
| A.6-2 | Canonical IDML page ownership, transforms | Gold-labeled page/frame comparisons |
| A.6-3 | DOCX range-accurate text model | Golden paragraph/run/table/footnote tests |
| B.1 | Source-backed Design DNA features | Evidence linking tokens to actual issue pages |
| B.2 | Time-aware, reviewed archetypes | Designer acceptance/rejection history |
| B.3 | Style mapping, candidate ranker and abstention | Reviewer top-k decisions; no invented fallback |
| C/D | One real article placed into InDesign and proofed | Editable derivative, actual overset checks and proof |
| E | Codex-facing MCP adapters | Scoped/authenticated, versioned tool calls and audits |

## Decision log

| Decision | Status | Rationale | Revisit when |
|---|---|---|---|
| Keep React + TypeScript + Express | **Proposed: retain** | Current working PoC contracts, no confirmed need to rewrite | Frontend/backend bottleneck demonstrated |
| Standardize package manager | **Needs choice** | CI is blocked by npm/Bun lock mismatch | Immediately |
| Add UI root `DESIGN.md` | **Document proposed in this branch** | Google's portable agent-readable UI format | After UI source-vs-token lint |
| Keep publication DNA out of UI DESIGN.md | **Proposed: strict separation** | Different scope, versioning and evidence | Never couple without explicit rationale |
| Keep native InDesign as reference | **Proposed: retain** | Editable output/real copy-fitting requirement | Alternative engine passes fidelity matrix |
| Study idmlkit before writing bespoke patch engine | **High-priority spike** | Existing MIT surgical edit API and MCP | Gold corpus experiment |
| Make 50-issue clustering immediate | **Rejected for now** | No geometry goldens, too much unvalidated inference | A.6 passes |
| Make MCP the application's core state | **Rejected** | Multi-agent availability requires independent service | If exclusive Codex use is formally chosen |
| Enable cloud AI for all manuscript content by default | **Rejected** | Confidential editorial data and paid model handling | Explicit authorized policy |
| Deploy publicly without auth | **Rejected** | Current unauthenticated raw-file API | Security gates pass |

## Superpowers-style review gates for each subsequent coding task

1. **Brainstorm:** Name exact user outcome, constraints, known facts and 2–3 viable alternatives; note uncertainty.
2. **Design:** Small approved API/data flow doc with proposed changes and no-go actions.
3. **Plan:** Dependency order, test cases, files, acceptance conditions and rollback path.
4. **Implement:** One feature/defect at a time, preferably red→green regression tests.
5. **Verify:** Run relevant commands on the exact current commit; inspect CI, real corpus and native outcomes separately.
6. **Review:** Compare against invariants; document what remains unsupported and link evidence.

These six steps are implementation hygiene; they are distinct from the **six cycles of analytical refinement** above.

## Proposed next session prompts (topics only, not executable code requests)

- First: CI lockfile/tooling decision and green pipeline.
- Second: one verified semantic precondition check and real approved operation record.
- Third: gold corpus collection protocol for IDML geometry, 3–5 magazine issues.
- Fourth: limited geometric transform and page ownership renderer-independent spike.
- Fifth: compare idmlkit vs DesignCraft vs native InDesign with one real article.

## Metric framework and stop rules

**Primary:** designer-corrective minutes per accepted issue. Compare with a baseline manual layout of the *same* article bundle, not a cherry-picked sample.  
**Safety:** zero silent manuscript losses on supported elements; no native write to original bytes; unresolved overset must block “native-verified.”  
**Model:** human ranking of suggested archetypes, rejection and abstention; do not optimize arbitrary self-reported model confidence.  
**Layout:** page ownership accuracy, frame location deviation, missing fonts/assets, wrong style mapping, copyfit corrections.  
**Cost:** pipeline latency, memory, API expense and engineer hours per successful issue.

**Stop condition:** If the A.6 pilot cannot reliably map spread frames to pages, do **not** begin automated arketype clustering; instead deepen geometry support, re-evaluate third-party parser, or build native InDesign metadata export as ground truth.

## Compliance, review and handoff

This documentation PR should not merge automatically. Future engineering work should be its own PR(s), not bundled into this research branch. References are source IDs and URLs, not package install authorization. No unapproved source code, paid/proprietary runtime, commercial fonts or private manuscripts are added to the repository.

### Six-cycle result, condensed

1. **Evidence:** CI and real data matter more than agent “done” claims.
2. **Fidelity:** Typed source graph, conditions and derivative verification before native edits.
3. **Learning:** Geometry + editorial role + era + provenance before clustering.
4. **Reuse:** Compare idmlkit/DesignCraft with native InDesign instead of rewriting everything.
5. **Human feedback:** Optimize designer correction time; keep review explicit.
6. **Execution:** Gated, small PRs and measured corpus results before expansion.

**Conclusion:** Invest next in independent verification and the smallest real document pipeline. The project is promising as an editorial production assistant, but *automated designer-style learning and final INDD composition remain unproven capabilities* at this revision.
