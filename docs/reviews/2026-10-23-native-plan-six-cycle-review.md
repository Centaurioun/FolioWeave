# FolioWeave — Six-Cycle Iterative Refinement of the *Implementation Plan*

**Date:** 2026-10-23  
**Status:** Design and engineering review only; all implementation checklist items in the plan remain unchecked.  
**Source:** [Original 18-cycle Triple Refinement](./2026-10-23-triple-six-cycle-refinement.md), [engineering design](../superpowers/specs/2026-10-23-native-ground-truth-safe-publishing-design.md), [task-by-task implementation plan](../superpowers/plans/2026-10-23-native-ground-truth-safe-publishing-implementation.md), current `main@1af2d370c1a67e3c92b360988269557c480e2490`.

**Method:** Reviewed the proposed plan through Superpowers `brainstorming` (alternatives, YAGNI), `writing-plans` (standalone testable delivery), `receiving-code-review` (challenge external agent findings), `systematic-debugging` (reproduce root cause before “fix”), `dispatching-parallel-agents` (independent work only), `test-driven-development` (future code must pass RED/GREEN), and `verification-before-completion` (claims need fresh evidence). No independent subagents were dispatched in this review; do not interpret the six iterations as six executed runtime experiments.

## Cycle 1 — Does the plan optimize for the actual designer's outcome?

**Initial version:** A bridge connecting FolioWeave to InDesign is the main product milestone. Native export succeeding could be called the phase’s success.

**Adversarial critique:** A local native exporter might produce a PDF while ruining paragraph styles, splitting poetry awkwardly, skipping a footnote or causing designer rework. Tool counts, code size and API success are weak proxies. The user wants source-grounded learning from ~50 issues, a first editable draft for ~20 DOCX manuscripts, and less correction time.

**Revision made:**
- Three distinct measured outcomes: content/style preservation; native page-object/layout fidelity; **designer correction minutes per approved page**.
- Native PDF is `native-produced-unreviewed` until audit and content-check policy passes; a source proof and web SVG have separate labels.
- Make designer review and no-match/abstention a core gate instead of a polished UI afterthought.

**Remaining uncertainty:** There is no empirical correction-time baseline in our sources; the plan directs a human-approved baseline to be collected rather than assuming a numeric improvement.

**Result R1:** Keep the human-designer workflow as the product acceptance test.

## Cycle 2 — Is a large multi-service refactor justified before the first native observation?

**Initial version:** Design seven native service interfaces, a queue, complex approvals, a persistent DB, separate audit process, ML pipeline and new UI before any Adobe experiment.

**Adversarial critique:** Existing `RendererAdapter`, `EditOperation`, `StructuredArticle`, `IdmlInspectionReport` and `VersionedIssuePlan` already provide usable boundaries. Recreating these schemas or introducing a permanent backend plugin framework before testing native transport creates integration work without proving native accuracy. The project is still an unauthenticated single-user, in-memory prototype.

**Revision made:**
- Extend existing `packages/contracts/src/index.ts` and `packages/renderer-contracts` additively; introduce the smallest `NativeJobEnvelope` and typed read-only inspector.
- Only split `packages/native-bridge` when the first working mock requires it.
- For three-way MCP pilot, build local experimental adapters in `.local/integration-lab` first; **do not merge a production backend registry merely to run the pilot**.
- Persist only scoped job/approval event facts first; select SQLite vs atomic JSON on tests and reliability, not enterprise aspirations.

**New finding:** “Tiny custom adapter” and “wholesale MCP package” are both hypotheses, not architectural baselines. A narrow FolioWeave-owned *contract* is the durable decision; engine is replaceable.

**Result R2:** Prefer the smallest product boundary that can falsify native assumptions.

## Cycle 3 — Does the proposed sequence accidentally permit unsafe native commands?

**Initial version:** Fix CI and supply server approval records; then test all native MCP features.

**Adversarial critique:** An event stored in an unauthenticated server is not evidence of user identity. Current `server.ts` listens on `0.0.0.0` and takes user-supplied `userApproved`. Even read-only file inspection can disclose private issue content. Generic JSX/ExtendScript endpoints, wrong-document fallback, symlink traversal, app host re-entrancy, and uncertain outcome after a disconnect are distinct attack/failure paths.

**Revision made:**
- Gate G0 contains CI, semantic `preconditions`/`preserve` enforcement, trustworthy local pairing/identity, durable approval digest bound to file SHA/version, and private derivative/job storage.
- Native read-only inspector uses **explicit capability allowlist** and canonical derivative target, no raw script endpoint. Only authorized owner-controlled local runtime.
- “Wrong target” is a **negative acceptance test** in G1, G3 and G4; two open documents must not cause frontmost fallback.
- No simultaneous native writer; disconnect after mutation means `unknown-outcome` and reconciliation, not blind retry.
- Retain zero-public-network default for single-user app; never assume localhost itself authenticates.

**Counterargument:** Build-out of full SaaS authentication before read-only proof would delay work. **Resolution:** a narrowly paired local-only worker may satisfy the prototype trust boundary; multi-user internet exposure remains out of scope and blocked without proper auth.

**Result R3:** Security capability is defined by tested behavior, not fixed script count or “local” label.

## Cycle 4 — What is the minimum ground-truth path before learning design patterns?

**Initial version:** Make Design DNA classifying the historical magazine archive dependent on selecting a final native renderer and building the entire export pipeline.

**Adversarial critique:** A valid pure geometry implementation and read-only native object measurements can be built before any publishing write. Tying provenance-rich feature extraction to native write makes a valuable, independent line of work unnecessarily serial. Conversely attempting archetype learning before the IDML first-page/group-transform bug is fixed contaminates results.

**Revision made:**
- Two independent preliminaries: G1 read-only native metadata + G2 pure affine geometry; compare at G2 golden gate.
- **After G2-GOLDEN, begin G6A — read-only Design DNA feature inventory and designer tagging** without waiting for G4/G5 native writing.
- G6B — manuscript-to-archetype fit, native-layout trial and correction-time metric — remains downstream of G5 where actual proof/copyfit matters.
- Ensure native “ground truth” itself is measured with explicit coordinate origin, units, page/spread transform and Adobe version; it is not magic just because it comes from InDesign.

**New finding:** This is the highest-leverage scheduling change produced by the review: genuine independence without losing geometry safety.

**Result R4:** Parallelize verified geometry-based Design DNA **read** work with bridge experimentation; gate any *write* and final productivity claims.

## Cycle 5 — Are experimental proof criteria reproducible and falsifiable?

**Initial version:** Compare Nutria, Zach and custom on a “test file” and run some PDFs; use broad pass/fail labels.

**Adversarial critique:** Different fonts, import options, InDesign host versions, page presets and file derivatives invalidate comparisons. A PDF binary hash difference due to timestamps does not indicate visual difference. A DOCX raw file SHA cannot equal its native Story text SHA. Real corpus tests may silently skip when files are absent.

**Revision made:**
- Preserve 12 upstream commits in local manifest; pin the exact package entrypoint and runtime per candidate.
- Same real InDesign version, same two-open-document wrong-target negatives, same 3–5 IDML+PDF golden issue pairs, same DOCX sample and style policy.
- Use per-source-block text/run ledger rather than raw file SHA for content equivalence; keep raw input SHA only for immutable asset identity.
- Geometry comparison has declared coordinate origin/unit and an empirically derived tolerance; missing/skipped fields are visible.
- Report `BLOCKED-NOT-TESTED` when host/fixtures unavailable. CI alone cannot validate native output.
- Require source pre/post SHA, generated derivative SHA, native document ID, job trace and coverage status.

**Result R5:** Every gate has a negative case that would disprove an overconfident claim; evidence and artifacts remain private.

## Cycle 6 — Can Codex implement this without a risky mega-PR?

**Initial version:** Hand Codex a 50+ page monolithic goal to implement everything, then review final app.

**Adversarial critique:** Repeated writes to `packages/contracts/src/index.ts` in parallel create conflicts; native host single GUI process is shared state; six phases span distinct safety, geometry, cross-platform and editorial decisions. A single merge risks losing a useful stopping point and obscures what passed.

**Revision made:**
- Split into individually testable, named **G0-CI, G0-POLICY, G0-STATE, G1-SCHEMA, G1-NATIVE, G2-MATH, G2-IDML, G2-GOLDEN, G3-SHOOTOUT, G4-CONTENT, G4-WRITE, G5-AUDIT, G5-PROOF, G6A-DNA-READ, G6B-DNA-FIT** PR tracks.
- Each code task has owner, explicit files, RED/GREEN/VERIFY steps, negative cases, test commands, and bounded acceptance.
- G1 native, G3 native, G4 and G5 native phases are sequential on one licensed host. G2-MATH and G4-CONTENT may be independent after core gate; G6A starts after G2 verified, not after writer.
- Before every PR: separate Codex goal, dedicated branch/worktree, source SHA, privacy/license checks and code review. Never auto-merge; owner controls each gate.
- Reserve design-adjacent ML/DesignCraft/idmlkit experiments for conditional, measurable benefit rather than an automatic dependency.

**Final result R6:** **Do not give Codex a “build the complete FolioWeave native publishing platform now” command.** Use one task group at a time; return a GO/NO-GO report at each milestone.

## Final architecture recommendation after six revisions

```text
G0-CI + G0-POLICY + G0-STATE
         |
     +---+----------+
     |              |
G1 Native      G2 Pure affine geometry
READ ONLY           |
     +---------+----+
               v
       G2 verified goldens
               |
       +-------+-------------+
       |                     |
G6A Read-only           G3 Nutria vs Zach
Design DNA pilot        vs Custom inspector
                             |
                        G4 DOCX ledger +
                        approved native write
                             |
                        G5 Audit and proof
                             |
                       G6B Design DNA fit
                       + designer timing
```

**Only one chosen writer backend**, protected by FolioWeave's own contracts and provenance. Reuse InDesign Audit MCP's coverage model; never treat unavailable checks as clean. Independently implement affine geometry due to absent mjbooth license; idmlkit is an optional derivative-only structural write experiment, not native proof. HURIDOCS and other visual tools remain optional only when they add measured value on real magazine spreads.

## Decisions and reasons ledger

| ID | Decision | Why | Confidence | Required next evidence |
|---|---|---|---|---|
| P-01 | Native read-only oracle before native writes | reveals IDML geometry errors safely | architectural inference | installed host with correct source/derivative identity |
| P-02 | Extend `validateStoryTarget` and existing contracts | prevents duplicate logic | source verified | negative tests for declared preconditions/preserve |
| P-03 | Durable approval/pairing before mutation | request boolean is spoofable | source verified | fake approval/digest/restart/adversarial tests |
| P-04 | Coordinate-resolved page mapping before Design DNA | avoids wrong training examples | source verified + inference | 3–5 verified real issues |
| P-05 | Nutria, Zach and custom all stay candidates | no measured native winner | source reviews | same host and repeated native trials |
| P-06 | Copyfit must account for styles and all text | successful Place != editorial fidelity | current parser + reasoning | source/native run-span ledger |
| P-07 | Audit status must include skipped/disabled/unknown | “0 errors” can conceal untested rules | Audit MCP source evidence | disabled-profile fixture |
| P-08 | G6A read-only Design DNA can precede native writer | task independence | architecture refinement | accepted G2 goldens |
| P-09 | G6B requires real designer correction evidence | product intent | owner outcome | baseline and reviewed real pilot |
| P-10 | Phase-specific PRs and stop rules | prevents uncontrolled mega-merge | implementation discipline | per-PR review, green gates |

## What was **not** established

No 12 upstream projects installed/run during this plan review; no InDesign test, no geometric accuracy benchmark, no measured latency/correction-time win, no verified model-weight license, no integration PR implementing any native code, no product artifact. Previous agent report claims remain differentiated from measured proofs.

**Implementation readiness:** Plan is detailed enough to split into Codex tasks, but native stages require local Mac/InDesign permission and **explicit owner instruction** for each gate. The first recommended implementation request is **G0-CI**, not the entire roadmap.

---

## Post-review amendment: parallel multi-subagent implementation

**Requested after original six-cycle plan review.** This amendment does **not** rewrite the original historical six cycles and does not claim that any implementation agents have actually run.

The updated [execution plan](../superpowers/plans/2026-10-23-native-ground-truth-safe-publishing-implementation.md) now incorporates [Parallel Subagent Execution Protocol](../superpowers/plans/2026-10-23-parallel-subagent-execution-protocol.md). The concurrency design itself is refined in six short checks:

1. **“More agents is always faster” → dependency DAG:** only ready, genuinely independent work can run together.
2. **“Git worktree prevents collisions” → explicit semantic ownership:** no overlapping source, test, contract, server or lockfile writers.
3. **“Three native backends can race in parallel” → only synthetic pilots in parallel:** actual InDesign access is serialized, including read-only inspection, to keep global state and benchmarks reliable.
4. **“Agents can merge their own work” → one integration owner:** independent branch outputs are reviewed and integrated one at a time, followed by full tests, lint/build and source/privacy checks.
5. **“A green subagent summary is sufficient” → evidence-first verification:** inspect diffs, commands, negative cases, actual agent count and independent reviewer findings.
6. **“Parallel implementation can bypass gates” → separately authorized PR milestones:** accelerate **within** a reviewed gate, never silently advance G0 through G6.

**Scheduling improvement retained:** G1-SCHEMA, G2-MATH and G4-CONTENT may overlap only after their corresponding G0 gates are approved and their shared contract writes serialized; G6A can overlap G3 following G2-GOLDEN. Nutria, Zach and custom backend **analysis/synthetic tests** can occur in parallel, but the native host uses a single exclusive lock.

**Risk accepted:** coordination and integration overhead may outweigh parallel benefits for small gates. The orchestrator records real wall-clock duration, active worker count, lock contention and merge conflicts, and is permitted to run serially when the tasks are not independent.

**No native code, application integration, benchmarks or agent runs were performed by this documentation-only amendment.**
