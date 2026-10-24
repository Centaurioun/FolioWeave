# FolioWeave Superpowers Engineering Specs & Plans

**Status: planning material only.** No code in this directory constitutes an implemented feature. Root [AGENTS.md](../../AGENTS.md) controls all future Codex/other agent work.

## 2026-10-23 Native Ground Truth and Safe Publishing track

1. **[Primary evidence: Triple Six-Cycle Refinement](../reviews/2026-10-23-triple-six-cycle-refinement.md)** — preserves the original Turkish 18-cycle (Codex 6 + Antigravity 6 + final synthesis 6) report *verbatim* as uploaded. No new tests implied.
2. **[Engineering design specification](specs/2026-10-23-native-ground-truth-safe-publishing-design.md)** — options considered, why a bounded FolioWeave-owned adapter, native inspection oracle, geometric goldens, ledger, privacy/approval and proof semantics.
3. **[Task-by-task implementation plan](plans/2026-10-23-native-ground-truth-safe-publishing-implementation.md)** — gated engineering tasks, named future files, interfaces, TDD steps, negative tests, PR boundaries, explicit native host requirements and stop conditions.
4. **[Parallel Subagent Execution Protocol](plans/2026-10-23-parallel-subagent-execution-protocol.md)** — multi-agent DAG, branch/worktree isolation, exclusive file ownership, native-host single-writer lock, per-gate integration/test/review and measured concurrency.
5. **[Six-Cycle Iterative Refinement of the plan](../reviews/2026-10-23-native-plan-six-cycle-review.md)** — separate 6 iterations examining project fit, overengineering, security, scheduling, empirical tests and Codex execution. Revisions already applied to the plan/spec.
6. **[Previous 12-project source review](../reviews/2026-10-23-integration-evaluation/README.md)** — pinned upstream IDs, licenses, candidate comparisons; do not conflate source review with runtime proof.
7. **[G1.2 read-only transport and exact targeting plan](plans/2026-10-24-g1-native-readonly-transport-targeting.md)** — synthetic trusted-target guard and fail-closed host boundary; native host verification remains separately gated.
8. **[G1 native pilot preflight design](specs/2026-10-24-g1-native-pilot-preflight-design.md)** and **[implementation plan](plans/2026-10-24-g1-native-pilot-preflight.md)** — sourced UXP feasibility, static read-only probe candidate, local inventory, and synthetic-only pilot gate; no live InDesign invocation.
9. **[G1 native pilot owner approval packet](plans/2026-10-24-g1-native-pilot-approval-packet.md)** — synthetic child IPC boundary, candidate hashes, measured/not-measured facts, future read-only procedure, and explicit no-go gate for native dispatch.

## Launch policy

**Do not hand Codex the complete plan as an unconditional “implement everything” goal.** Each gate is a separate assignment and a separate code PR. **Within an authorized gate, Codex MUST delegate independent tasks to multiple subagents when supported and actually safe**; the parent integration agent assigns unique files, uses isolated worktrees and runs full verification after serialized merging. The native InDesign host must never be driven concurrently. Recommended first assignment after the owner explicitly approves execution: **G0-CI** — reconcile the npm/Bun lockfile/workflow and establish green test/lint/build evidence. Ask for the next gate only after review; no PR auto-merge.

Use `superpowers:brainstorming` when scope changes; `writing-plans` when decomposing tasks; `test-driven-development` when writing code; `systematic-debugging` for failures; `using-git-worktrees` for isolated implementation; `dispatching-parallel-agents` only for independent tasks; `verification-before-completion` and `requesting-code-review` as release gates. The uploaded report is an evidence source, **not** a substitute for fresh Codex inspection.

### Gate summary

| Gate | Milestone | May run without local Adobe InDesign? | Depends on |
|---|---|---|---|
| G0 | CI + semantic safety, approval, derivative storage | Yes | None |
| G1 | Read-only native inspection, strict exact target | Synthetic contract yes; native truth no | G0 |
| G2 | Affine geometry and IDML/native golden comparison | Math yes; native comparison no | G0, G1 for goldens |
| G3 | Nutria vs Zach vs Custom read-only adapter shootout | No (live verdict) | G2 |
| G4 | DOCX run ledger + approved native placement | Ledger yes; placement no | G0 + G3 |
| G5 | Preflight coverage and native proof attestation | Schema yes; native proof no | G4 |
| G6A | Read-only, source-backed Design DNA extraction | With accepted real G2 goldens | G2 |
| G6B | First document-fit and designer correction-time validation | No | G5, G6A |

**Runtime privacy:** User's local root `/Users/yusuf/Repos/FolioWeave` and everything in `.local/` remain local and ignored. Original IDML/INDD/DOCX/PDF, fonts, private corpus and native proof must never be added to GitHub or hosted Google AI Studio without separate authorization.

### Research vs implementation

The planning PR adding these documents contains no native bridge installation, code change, dependency change or verified native test. If the required local InDesign version, licensed assets, private issue pairs, or an authorized test operator are missing, record the affected milestone as **BLOCKED / NOT TESTED** rather than passing it.
