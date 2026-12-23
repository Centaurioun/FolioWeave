# FolioWeave Throughput-First Orchestration v2

Status: PROPOSED — documentation-only; no implementation, execution, installation or merge authorization.
Reference baseline: `843dcdb4798126bd9f04c006ac994943386138be` (tree `7ed4b1e2d476e771062e96b17f4266901d6f7252`).
The eight H1 chapters are product outcomes, not sequential sprint barriers. The machine-readable catalog is a proposed initial graph, subject to adjudication, baseline qualification, and exact path ownership before dispatch. Historical achievements are not automatically undone; proposals are not factual defects.

## Architecture decision
Use a single durable H0 controller (Orchestrator), native Codex task threads as H3 accountable workers, and bounded H4 delegation within a worker. Separate BUILD, VERIFY and REPAIR queues; an independent Critic can start as soon as an immutable candidate arrives, without stopping unrelated BUILD work. One integrator owns the integration branch. The Owner controls scope, native operation permission and release; Co-Owner sets rulings, resolves architectural disputes, and accepts evidence within delegation. The Orchestrator dispatches within rulings, never self-authorizes scope or acceptance. Human communication is event-driven and persistent, not a promise of an endless live session.

Alternatives: serial H1 delivery minimizes coordination but delays independent work; unconstrained fan-out maximizes contention and false progress; a fixed number of workers cannot adapt to memory, quotas or verify backlog. Adopt rolling resource-constrained DAG scheduling with explicit contracts and adaptive capacity. Do not build a new distributed platform merely to coordinate Codex; start with supported native tools, Git and a durable ledger.

## Eight outcomes
| H1 | Objective | Exit evidence |
|---|---|---|
| 0 | Reliable foundation | preserved work; baseline receipts; correct test collection; architecture/contract register; qualified orchestration |
| 1 | Native InDesign foundation | fail-closed approval, bounded native runner, recovery and controlled host pilot |
| 2 | Academic/editorial fidelity | round-trip prose/structure, citations, tables/notes/math as supported; explicit rejection of unsupported content |
| 3 | Design DNA | source/era-bounded grammar, provenance, calibration, explainability |
| 4 | Intelligent layout | deterministic constraints, text flow, pagination, composition, editorial overrides |
| 5 | Publishing quality engine | structural/native/visual and print checks differentiated; artifact provenance; human review |
| 6 | Production qualification | integrated workflows, representative sanctioned corpus, operational and human acceptance |
| 7 | Advanced publishing | OPTIONAL, separate Owner business decision; no core completion dependency |

Core delivery is H1.0–6 with evidence, not percentage of task checkboxes. H1.7 may prepare interfaces/research but implementation requires release of optional scope. Do not confuse remote structural product with a verified current native publishing workflow.

## Typed graph and readiness
An edge is producer → consumer, with a type:
- hard: predecessor integrated and verified at relevant generation before consumer BUILD begins.
- contract: accepted version/hash of producer interface; consumer may build against a frozen, explicitly approved stub while producer implements; integration requires real compatibility.
- soft: preference/reuse guidance only; never blocks readiness; changes may trigger reconsideration.
- resource: mutual exclusion or capacity constraint, not precedence; represented by resource requirements and leases, never fabricated as a DAG ordering.
- acceptance: consumer cannot receive ACCEPTED (or integrate a non-speculative output that depends on the missing evidence) until named evidence is accepted; read-only preparation or authorized speculative build may proceed separately.
Only directed hard/contract/acceptance edges form the precedence DAG; build readiness and acceptance closure are different predicates. Reject cycles and dangling IDs at every graph revision; soft edges can be ignored in timing; resource edges evaluated by lease manager. Every task has a generation and evidence status. Mark change impact transitively along typed edges, not all tasks in a chapter. Completed evidence tied to old producer hashes is stale until equivalence or retest is established.

## Rolling frontier
1. Reconcile baseline and candidate evidence; mark CLOSED_EQUIVALENT (verified existing), READY, BLOCKED, BLOCKED_EXTERNAL, CONDITIONAL, DEFERRED or STALE_IN_FLIGHT. No historical replay by default.
2. Select ready H3s by longest remaining critical chain (estimated durations + remaining resource/acceptance bottlenecks), then high-risk unblockers, expected successor unlocks, age and cost. Estimate P50/P90 from measured comparable tasks; no fabricated due dates.
3. Before dispatch: exact base commit, branch/worktree, allowed paths, dependencies and pinned contract versions, tests, acceptance owner, deadline/heartbeat, resource budget and lease IDs, task-specific authorization.
4. Bind fresh native thread to exact worktree; require observed native identity, ack and verified path/base. Apply write lock; read-only preflight before first write.
5. Candidate receipt opens independent VERIFY, while ready builds continue. Critic reviews immutable head and evidence; REPAIR only with new generation and affected tests. Integrator serializes admitted candidates; checks final composed tree and invalidates stale downstream receipts as needed.
6. Recompute frontier on every completion, block, transfer, contract change, integration or resource change. If no eligible work, report the actual blocker rather than spawning idle workers.

Speculation: allowed only for explicitly bounded contracts/fixtures, no native mutations, credentials, shared schemas, persistent migration, or irreversible actions. Mark SPECULATIVE and never count as accepted throughput; separate worktree, disposable commit, pinned assumptions and maximum rework budget. On contract mismatch, quarantine as STALE_IN_FLIGHT and replan/retest; do not merge speculative branches on hope.

## H1 parallel matrix (conditional, not blanket permission)
Legend P = independent/disjoint tasks can overlap; C = overlap only against accepted contract or non-writing preparation; G = downstream gate for completion (preparation can overlap); O = optional only after Owner release.
| |0|1|2|3|4|5|6|7|
|---|---|---|---|---|---|---|---|---|
|0|—|C|C|C|C|C|G|O|
|1|C|—|P|P|C|C|G|O|
|2|C|P|—|P|C|C|G|O|
|3|C|P|P|—|C|C|G|O|
|4|C|C|C|C|—|C|G|O|
|5|C|C|C|C|C|—|G|O|
|6|G|G|G|G|G|G|—|O|
|7|O|O|O|O|O|O|O|—|

Examples after the initial baseline/release: DNA corpus/provenance, academic source-preservation tests, native approval threat model, QC rule fixtures and deterministic layout contracts can run concurrently if ownership is disjoint. Native host runs are serial globally. Native renderer, academic semantics and DNA engines can implement independently behind accepted interfaces; final layout composition and publishing acceptance cannot bypass producer evidence. Production test planning can run early; pilot and sign-off cannot.

The catalog computes the dependency-only longest path under unit weights as a structural indicator, NOT a duration forecast. Runtime critical path uses durations, remaining acceptance gates, native-host lease queue, integration and Critic availability; may shift from native foundation to corpus/layout or human review. Record estimated and observed times, compare and replan. See OPERATIONS.md and TASK-CATALOG.json.


### Concrete rolling frontier examples
| Eligible cohort (only after actual predicate) | Can overlap | Must wait / exclusion |
|---|---|---|
| After qualified baseline, lineage and runtime | FW-0.2.1 adjudication, FW-0.6.1 lineage, FW-0.5.1 runtime preflight | FW-0.3.2 discovery corrections await disposition; write release requires FW-0.5.2 globally |
| After contract freeze | FW-1.1.1 threat preflight, FW-2.1.1 fidelity, FW-3.1.1 corpus, FW-6.1.1 fixture design | shared contract writer cannot overlap other changes to same paths |
| After individual contract receipts | FW-2.2.1 DOCX, FW-3.2.1 extraction, FW-4.2.1 flow, FW-5.2.1 structural QC | contract mismatch fences affected candidate; only approved stub speculation |
| Native synthetic and other builds | FW-1.2.2 bounded runner, FW-2.4.2 reference, FW-3.5.1 recommendations | native-runner writer excludes FW-1.4.2; native host FW-1.6.1 and FW-6.4.2 cannot overlap |
| Candidate arrived | unrelated BUILD and independent VERIFY of exact candidate; REPAIR elsewhere if paths/leases disjoint | single integration writer; review backlog limits launch |
| Qualification | FW-6.2.1 synthetic E2E, FW-6.3.1 security qualification, early FW-6.1.1 preparation | FW-6.4.2 real pilot & FW-6.6.1 release await accepted evidence; optional H1.7 not a dependency |

These are illustrative cohorts, not claims that all predicates are satisfied. Exact path sets may reduce parallelism. If a required core gate is externally blocked, report BLOCKED_EXTERNAL; only Owner-approved scope revision may remove it, preserving historical lineage. No implicit descope to make release green.

Contract edge receipt: stable edge contract ID, producer and consumer H3 IDs, interface/artifact name, exact producer generation/head/tree, version and content SHA-256, compatibility oracle/fixture, authority/ruling, state (PROPOSED/FROZEN/ACCEPTED/REVOKED), and any stub scope/expiry/rework budget. Producer and consumer must both record same digest before non-speculative integration. A frozen stub grants only bounded build, not accepted producer evidence. Contract IDs in catalog identify proposed receipt slots, not actual frozen interfaces.

Current initial readiness: all 67 H3 are PROPOSED, zero READY, because only documentation has been released. FW-0.1.1 is the sole structural root, not an authorized dispatch. The future standalone qualification ruling permits the four bootstrap receipts specified in the catalog.
