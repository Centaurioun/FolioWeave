# FolioWeave Independent Research, Audit & Innovation Campaign

**Campaign:** FW-SWARM-PREP-01 / SWARM-AUDIT-01

**Protocol version:** 1.0.0

**Baseline:** `Centaurioun/FolioWeave` commit `843dcdb4798126bd9f04c006ac994943386138be`

**Status:** Draft for Owner and Co-Owner review. This document authorizes research only after the Owner separately launches the campaign in the Owner-controlled environment.

## Purpose and authority

This protocol governs an independent, evidence-led examination of FolioWeave Studio's product assumptions, architecture, implementation, verification, alternatives, and future potential. It is deliberately critical: researchers must test whether current choices are justified, not merely explain or endorse them.

This is a research, analysis, and reporting mandate. It grants no authority to implement recommendations, change the application, alter existing documentation, run builds/tests/prototypes, interact with InDesign, or publish or merge anything. The Owner alone operates Antigravity and starts the campaign. Runtime isolation and skill invocation remain **UNVERIFIED — OWNER_CONTROLLED** until the Owner verifies them in that session.

## Canonical campaign documents

- [Research scope](RESEARCH-SCOPE.md) — questions and domain boundaries.
- [Execution boundaries](EXECUTION-BOUNDARIES.md) — permissions, source handling, and stop conditions.
- [Quality protocol](QUALITY-PROTOCOL.md) — six-cycle Builder–Critic process and fixed rubric.
- [Reporting standard](REPORTING-STANDARD.md) — finding schema, evidence classes, package structure.
- [Publication protocol](PUBLICATION-PROTOCOL.md) — controlled operator publication and Draft PR rules.
- [Owner launch checklist](OWNER-LAUNCH-CHECKLIST.md) — Owner-controlled launch prerequisites.
- [Machine-readable campaign manifest](campaign-manifest.json).

The source baseline and project evidence are pinned by commit. Historical specifications, roadmaps, and prior reviews evidence intent or prior analysis; they do not prove current behavior. Findings must inspect the baseline implementation and clearly separate observed behavior from inference.

## Campaign domains

The campaign must address all domains in [RESEARCH-SCOPE.md](RESEARCH-SCOPE.md): Problem Discovery; Improvement Discovery; Innovation Discovery; Alternative Solutions; Blind Spot Discovery; Quality & Verification Gaps; Simplification & Technical Debt; Scientific & Industry Research; and Consolidated Assessment. Research coverage includes architecture, native InDesign integration, Design DNA, layout intelligence, DOCX fidelity, academic publishing, security, persistence, recovery, performance, UX, interoperability, and long-term product potential. Do not impose finding-count quotas or manufacture novelty.

## Orchestration and staged evidence

The native Antigravity Swarm Coordinator determines the agent count, specialist assignments, parallelism, and decomposition. This protocol imposes no competing orchestration hierarchy. Use independent discovery before contextual reconciliation where practical. Staged disclosure is procedural unless the Owner creates and verifies stronger isolation; separate folders, prompts, local hooks, or a claimed sandbox do not prove confidentiality or access enforcement.

## Evidence and quality

Every substantive claim follows the evidence requirements in [REPORTING-STANDARD.md](REPORTING-STANDARD.md). Every substantive package receives exactly six documented Builder–Critic cycles followed by a distinct final verification gate, as specified in [QUALITY-PROTOCOL.md](QUALITY-PROTOCOL.md). Critical failures override scores; a passing score does not terminate cycles early.

Actual skill invocation must be recorded by exact installed identifier and evidence. Listing a skill, naming it in a prompt, or seeing it in a catalog is not invocation. If unavailable or not verifiable in the Owner-controlled session, record the limitation without claiming compliance. Local hooks are defense in depth for the trusted publisher only and are not server-side policy.

## Deliverables and publication

Keep the numbered `00`–`09` campaign taxonomy. Each substantive package normally contains `REPORT.md`, `FINDINGS.json`, `EVIDENCE.md`, `ALTERNATIVES.md`, `REFINEMENT-LEDGER.md`, and `FINAL-VERIFICATION.md`; consolidate or subdivide only when this improves reviewability. A planning expectation of roughly 6–12 PRs is not a quota. Every research PR is documentation-only, independently reviewable, and Draft. The consolidated assessment links packages and deduplicates overlapping findings.

Agents may prepare report packages in their authorized research workspace. Only a trusted Owner/Co-Owner/Codex publisher may transfer reviewed Markdown/JSON into the separate publisher clone, validate the entire pinned-baseline-to-candidate diff and commit history, and use the authenticated GitHub connector to open a Draft PR after the required review/authorization. Do not give research agents publisher `.git` access or credentials. Never merge, enable auto-merge, force-push, modify `main`, or present a Draft PR as accepted research.

## Research completion versus campaign acceptance

Each package reports unresolved hypotheses, missing evidence, conflicts, independence limitations, and external validation still needed. Do not represent synthetic or source-level evidence as native InDesign or production evidence. The Co-Owner reviews the submitted research packages and issues any campaign acceptance decision; a prepared protocol or Draft PR alone does not establish campaign completion.

## Governing references

- Baseline project contract: [`AGENTS.md`](https://github.com/Centaurioun/FolioWeave/blob/843dcdb4798126bd9f04c006ac994943386138be/AGENTS.md).
- Product overview and documented current limits: [`README.md`](https://github.com/Centaurioun/FolioWeave/blob/843dcdb4798126bd9f04c006ac994943386138be/README.md), [`DESIGN.md`](https://github.com/Centaurioun/FolioWeave/blob/843dcdb4798126bd9f04c006ac994943386138be/DESIGN.md).
- Prior integration evaluation: [`docs/reviews/2026-10-23-integration-evaluation/README.md`](https://github.com/Centaurioun/FolioWeave/blob/843dcdb4798126bd9f04c006ac994943386138be/docs/reviews/2026-10-23-integration-evaluation/README.md).
- Local research boundary: [`docs/workflows/local-research-workspace.md`](https://github.com/Centaurioun/FolioWeave/blob/843dcdb4798126bd9f04c006ac994943386138be/docs/workflows/local-research-workspace.md).
- Scientific brainstorming procedure used in authoring: Kassis, T., Agarwal, V., He, Y., Patel, D., & Brueckner, A. M. (2026). *Scientific Agent Skills: A Library of Procedural Knowledge for Research Agents* (v2). arXiv:2609.00065. https://doi.org/10.48550/arXiv.2609.00065. Its workflow supports ideation; it does not validate FolioWeave findings.
