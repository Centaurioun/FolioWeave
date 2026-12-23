# Quality Protocol

## Required methods and skill invocation

Use the actual installed instructions for each available skill and record exact identifier, version/source, invocation evidence, output, and limitations. The requested methods are:

| Method | Intended use | Invocation rule |
|---|---|---|
| `brainstorming` | Generate research hypotheses and alternative approaches | Invoke the installed identifier if available; preserve independent first-pass ideas. |
| `dispatching-parallel-agents` | Independent research decomposition compatible with the native Swarm Coordinator | Use only if available and compatible; do not create a competing coordinator. |
| `systematic-debugging` | Investigate reported defects without remediation | Trace evidence and hypotheses only; stop before fixes or execution. |
| `writing-plans` | Research and verification plans | Plans may describe evidence-gathering only, never product implementation. |
| `requesting-code-review`, `receiving-code-review` | Independent criticism and evidence-based resolution | Review research claims and report artifacts; do not request code changes. |
| `verification-before-completion` | Final research, source, and publication checks | Record observed checks separately from planned checks. |
| `using-git-worktrees` | Isolated report workspaces where necessary | Use only for campaign report files; preserve the pinned baseline and existing work. |
| `scientific-brainstorming` | Scientific and algorithmic innovation research | Treat output as ideas/hypotheses; never as empirical validation. |
| `builder-critic-quality` | Six-cycle refinement of research deliverables | Apply the object-specific lifecycle table below and actual installed skill instructions. |

The `builder-critic-quality` lifecycle identifiers are `PLANNING`, `CURRENT_AUDIT`, and `FINAL_AUDIT`; intents are `REFINE`, `REVIEW_ONLY`, and `REVIEW_AND_IMPROVE`. Use: research planning = `PLANNING / REFINE`; existing FolioWeave implementation = `CURRENT_AUDIT / REVIEW_ONLY`; final research deliverable = `FINAL_AUDIT / REFINE`. No cycle authorizes implementation changes.

If a named skill is unavailable, cannot be invoked, or its use cannot be verified, disclose that fact and its effect. Do not silently substitute another method or claim compliance. A catalog listing or instruction in this protocol is not proof of invocation. Antigravity-specific availability and invocation must be verified by the Owner in the Owner-controlled session.

## Six-cycle Builder–Critic contract

For each substantive package, perform exactly six documented, cumulative Builder–Critic cycles, followed by a separate final verification. A package is one coherent research deliverable or linked domain grouping with its own findings, evidence, alternatives, and conclusion; report the decomposition and rationale before review, and do not split or combine work to evade or multiply cycle obligations. Do not stop after an early pass. Establish and freeze the task brief, rubric, and scoring anchors before cycle 1. Each cycle records artifact version, lifecycle/intent, Critic, evidence reviewed, ranked issues and evidence state, weighted score, Builder action or justified no-change, checks, regressions, and remaining uncertainty. Before substantive work, the Swarm Coordinator records a provisional package inventory, domain coverage, dependencies, and estimated six-cycle plus final-gate review load; the Owner decides whether the scope fits available review capacity. The 6–12 PR expectation is not a package-count quota. If available capacity is insufficient, reduce or consolidate scope while retaining coherent packages, sequence work, or pause for Owner/Co-Owner direction. Never waive cycles, lower the threshold, or claim unfinished work complete to fit capacity.

Use a fresh independent Critic for every cycle where supported. Provide the Critic the canonical brief, stable rubric, current artifact, authoritative references, and verification evidence, but withhold Builder justifications and earlier issue lists until its first assessment is complete. A Critic must not edit the artifact during its assessment. If isolated critics are unavailable, use clearly separated review passes and disclose that they are not independent agents. Do not describe shared workspace/context as isolation. “Independently reviewable” at PR level means all required artifacts, evidence links, six-cycle ledger, final gate, and limitations are present and understandable without relying on private agent context; it does not replace the per-cycle Critic independence requirement.

Acceptance score is at least 8.0/10 using the unrounded weighted result. No early termination after passing. Critical failures override numerical scores and must be corrected or remain a blocker. No issue should be invented to create activity; remaining cycles can verify, check regressions, consistency, coverage, clarity, or evidence. After cycle six, a distinct final gate checks the brief, all criteria, final version, evidence currency, unsupported claims, regressions, temporary artifacts, and authorization/privacy boundaries. The consolidated assessment must include an acceptance matrix for every domain 01–09, linking each domain to findings/packages and supporting evidence, or explicitly marking it `NOT_ASSESSED` with a reason, impact, and required follow-up. Domain 09 must also demonstrate cross-domain synthesis, duplicate resolution, trade-offs, dissent/uncertainty, and the next justified phase.

### Fixed evaluation rubric

| Criterion | Weight |
|---|---:|
| Technical correctness | 25% |
| Evidence reliability | 25% |
| Coverage | 15% |
| Feasibility and value | 15% |
| Critical evaluation | 10% |
| Originality | 5% |
| Clarity and traceability | 5% |

Use anchored 0–10 ratings per criterion and state evidence and uncertainty. Weighted score = sum of (criterion rating × weight), with weights as proportions. Report score to one decimal, but compare the unrounded value to 8.0. A score cannot compensate for a critical blocker, unsupported high-impact claim, missing required evidence, or authorization breach.

### Suggested cycle emphasis

1. Requirements, factual accuracy, authority, and traceability.
2. Coverage, edge cases, stakeholders, and failure modes.
3. Ambiguity, internal consistency, and evidence classification.
4. Alternatives, feasibility, dependencies, value, risks, and counterarguments.
5. Verification design, independence, security/privacy boundaries, and provenance.
6. Execution readiness, clarity, regression review, and complete acceptance mapping.

This sequence is emphasis, not a reason to ignore a higher-severity issue in another dimension.

## Research planning and hypothesis quality

Set the focal question, decision owner, audience, horizon, scope, constraints, knowns/unknowns, and prohibited outputs. Generate independently before sharing prior conclusions where practical. Label each item as idea, assumption, prediction, located evidence, or decision. Separate ideation from literature assessment and empirical validation; make disconfirming evidence and alternative explanations explicit. Criteria and weights must precede prioritization. Preserve minority views, abstentions, negative findings, and uncertainty; scores do not decide automatically.

## Protocol authoring quality cycle record

This protocol received six sequential fresh, read-only Critic-agent passes against the fixed rubric above. Each Critic had a separate context and was not given earlier Critic findings; all shared the same filesystem, were prohibited from editing, and this is context-level independence rather than OS/filesystem isolation. The following ledger was compiled from the original review messages after cycle six; it is retrospective, not a contemporaneously captured machine log. All cycles used the same canonical task brief and rubric. The repository HEAD stayed at pinned baseline `843dcdb4798126bd9f04c006ac994943386138be`; cycle drafts were uncommitted working-tree states. Exact historical per-cycle tree/content hashes and timestamps were not captured and are unavailable. Do not infer byte-identical intermediate versions from the labels below.

| Cycle | Draft state | Lifecycle / intent | Critic and evidence reviewed | Ranked issues / evidence state | Builder response | Checks, regression, remaining uncertainty | Score |
|---:|---|---|---|---|---|---|---:|
| 1 | `draft-0`: initial eight documents; uncommitted, exact tree hash unavailable | `PLANNING / REFINE` | Critic-01, fresh read-only agent context; all eight docs and the campaign brief; no implementation/runtime evidence | P2: domain 09 final acceptance evidence mapping was implicit; `OBSERVED_CURRENT` in draft text | Added an explicit final domain 01–09 acceptance matrix and domain 09 synthesis requirements | Critic checked baseline HEAD, eight-file inventory, JSON parse; no regressions reported. Remaining uncertainty: all campaign behavior is future/unverified. | 8.8 |
| 2 | `draft-1`: after cycle-1 mapping correction; exact tree hash unavailable | `PLANNING / REFINE` | Critic-02, fresh read-only agent context; current eight docs and brief; no prior review notes | P2: manifest omitted itself; publication refinement wording ambiguous; capacity plan not operationalized; `OBSERVED_CURRENT` | Added manifest self-entry, restricted refinement to candidate-created files, and required capacity-aware planning | Critic checked baseline HEAD and eight-file inventory; no regressions reported. Remaining uncertainty: actual capacity belongs to Owner launch planning. | 8.4 |
| 3 | `draft-2`: after cycle-2 corrections; exact tree hash unavailable | `PLANNING / REFINE` | Critic-03, fresh read-only agent context; current eight docs and brief; no prior review notes | P2: write path/package definition/reviewability ambiguous; `INFERRED` from protocol text | Designated Owner-rooted `research-output/`, defined coherent packages and independent reviewability | Critic checked baseline identity and inventory; no contradictions found. Remaining uncertainty: Owner must verify runtime path controls. | 8.8 |
| 4 | `draft-3`: after cycle-3 corrections; exact tree hash unavailable | `PLANNING / REFINE` | Critic-04, fresh read-only agent context; current eight docs and brief; no prior review notes | P2: capacity estimate and prioritization method lacked actionable steps; P3: consolidated comparative feasibility needed clearer expression; `OBSERVED_CURRENT` in text | Required provisional package/dependency/review-load plan, Owner capacity decision, qualitative comparisons including no-action, and cross-recommendation feasibility comparison | Critic found all nine domains, boundaries, package semantics, and publication rules present; no regressions reported. Remaining uncertainty: no actual campaign packages exist. | 8.6 |
| 5 | `draft-4`: after cycle-4 corrections; exact tree hash unavailable | `PLANNING / REFINE` | Critic-05, fresh read-only agent context; current eight docs and brief; no prior review notes | P2: JSON example lacked structured source-to-claim provenance; P3: recency exception rule unclear; `OBSERVED_CURRENT` in text | Added structured source records, evidence links, revision/access dates, and stale/undated-source handling | Critic found stated evidence requirements strong but schema less checkable; no runtime/source verification performed. Remaining uncertainty: future source truth and licensing require campaign-time research. | 8.1 |
| 6 | `draft-5`: after cycle-5 corrections; exact tree hash unavailable | `PLANNING / REFINE` | Critic-06, fresh read-only agent context; current eight docs and brief; no prior review notes | P1 launch gate: Owner canary/isolation/skill/capacity checks remain pending (`UNVERIFIED — OWNER_CONTROLLED`); P2 cycle-ledger traceability and required-field JSON validation were underspecified (`OBSERVED_CURRENT`) | Clarified that Owner checks block campaign launch, added this retrospective per-cycle record, and specified minimum JSON validation contract | Critic checked eight-file inventory, links, manifest fields, and boundaries. The launch gate remains intentionally unresolved; record fidelity is limited by missing contemporaneous hashes/timestamps. | 9.1 |

All six reviewer scores exceed 8.0/10. No Critic found a critical defect preventing a documentation-only Draft PR, but cycle six identified a traceability gap in the ledger itself. This table closes it only as a retrospective account and explicitly preserves unavailable metadata; it is not equivalent to a contemporaneous audit log. The Owner launch checks remain hard blockers to campaign start, not grounds to misstate the protocol as executed. A distinct independent final verifier must assess the corrected artifact after cycle six.

During this protocol authoring, the local `builder-critic-quality` and `scientific-brainstorming` instructions were consulted and applied. The local catalog did not provide the requested Superpowers skills or the named `brainstorming`, `dispatching-parallel-agents`, `systematic-debugging`, `writing-plans`, `requesting-code-review`, `receiving-code-review`, `verification-before-completion`, or `using-git-worktrees` skill instructions; Antigravity-specific catalog state and skill invocation remain Owner-controlled and unverified. The six Critic reviews are actual agent reviews, not claims that those missing skill workflows were invoked. The Owner/Co-Owner PR review remains an additional human gate.
