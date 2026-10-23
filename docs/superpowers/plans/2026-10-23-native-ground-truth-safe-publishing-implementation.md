# FolioWeave Native Ground Truth & Safe Publishing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. **Do NOT execute this plan merely because it is on main.** Wait for the owner's separate Codex Goal and use one bounded PR per gate.

**Goal:** Establish safe, source-verifiable Adobe InDesign metadata extraction and IDML/DOCX fidelity before selecting and enabling controlled native publishing, auditing and era-aware Design DNA.

**Architecture:** FolioWeave remains the authority for source bytes, approvals, semantic contracts and artifact attestations. An independent, narrowly typed **read-only native inspector** provides ground truth for a deterministic IDML geometry resolver; only then compare three mutually exclusive native writing backends (Nutria, Zach, small custom bridge). Promote exports only with a verified content ledger and coverage-aware preflight.

**Tech Stack:** Current TypeScript/Node 22/Express/React/Vite, Zod 4, JSZip, fast-xml-parser, Node test runner/tsx, local macOS + licensed Adobe InDesign **only when available and explicitly approved**. No default Python/ML, Rust or 12-repo vendoring.

**Spec:** [Native Ground Truth & Safe Publishing Design](../specs/2026-10-23-native-ground-truth-safe-publishing-design.md)  
**Evidence:** [Triple Six-Cycle Report](../../reviews/2026-10-23-triple-six-cycle-refinement.md), [source ledger and prior decisions](../../reviews/2026-10-23-integration-evaluation/README.md).  
**Baseline read:** `main@1af2d370c1a67e3c92b360988269557c480e2490`, rebase/inspect fresh HEAD before executing.  
**Current state:** Everything below is PLANNED/UNCHECKED. No tasks are implemented by committing this document.

## Global constraints

1. **User authorization and phase boundaries:** separate Goal per gate; no autonomous execution of a later gate; explicit user approval for any local InDesign invocation, private-corpus access or code vendoring.
2. **Original-byte immutability:** all work on unique derivative path; before/after original SHA; no source save, no licensed font/file in Git.
3. **Git branch discipline:** start each gate from updated `main` using a dedicated branch or Codex native worktree; one PR/gate, no merge without explicit owner authorization. Use `superpowers:using-git-worktrees` for implementation isolation. Do not mix unrelated tasks. `.local/` continues ignored.
4. **Skills and parallel delegation:** lead orchestrator assigns independent agents, owned source+test files and exclusive resources per [parallel execution protocol](2026-10-23-parallel-subagent-execution-protocol.md); before each task invoke relevant `superpowers:brainstorming` (if scope changes), `writing-plans` (when splitting tasks), `test-driven-development`, `systematic-debugging` on unexpected failures, `verification-before-completion`, `requesting-code-review` and `subagent-driven-development`/`dispatching-parallel-agents` only for genuinely independent files/tasks. Avoid conflicting edits; one native instance = one writer.
5. **Evidence:** review claims and source paths against fresh code, state `NOT TESTED` when true. Demo artifacts must distinguish synthetic, source proof, native-produced, native-verified.
6. **Existing contracts:** additive or versioned schema evolution. Preserve current `SCHEMA_VERSION='1.0.0'` compatibility; do not break current UI silently. No new “validateStoryTarget” clone or 7 service framework by default.
7. **Git hygiene:** no commit of `.local/upstream-repos/`, `.local/test-corpus/`, `.local/artifacts/`, `.venv/`, real `.indd`, `.idml`, private `.docx`/PDF, OTF/fonts, API keys. Print file hashes/IDs, never private source text.
8. **Dependency policy:** inspect current `bun.lock` versus npm CI before choosing a package manager. Pin exact versions and licenses; avoid accidental untrusted postinstall execution. No “headless Adobe InDesign” assumptions.
9. **No remote native script RPC:** default dev host `127.0.0.1`, local paired worker; loopback by itself does not authenticate. Native bridge never executes model-supplied arbitrary code.
10. **Test status:** synthetic and contract tests run in CI; real private/native goldens are optional locally but **mandatory gate evidence** to declare native correctness. A skip cannot become a pass.

## Review focus — cases the plan must actually pin

- Two native documents open; **invalid target** must reject, not fall back to frontmost.
- Original source might be marked dirty **on open**; always inspect a duplicate and verify original hash.
- Read-only field absent or coordinates reported in different origins/units; must report `unknown`, not zero or “exact”.
- DOCX with Turkish diacritics, italic partial runs, deletion/insertions, footnotes, table and literal markup; no silent loss.
- InDesign returns PDF then disconnects before response; retry must become `unknown-outcome` and reconcile, never blindly mutate a second time.

These are part of the relevant task tests below, not optional future work.

## Parallel execution mandate for Codex

**Required execution approach:** On each separately approved gate, the lead Codex agent must apply **Superpowers §dispatching-parallel-agents§ / §subagent-driven-development§** where available and real independence exists. Use a dependency DAG and isolated worktrees/branches; launch multiple agents together for independent tasks, and have a separate reviewer examine each completed change. **Do not claim concurrency unless the runtime actually dispatched simultaneous agents.**

**Read and follow:** [Parallel Subagent Execution Protocol](2026-10-23-parallel-subagent-execution-protocol.md). That protocol is part of this plan, not optional commentary. It specifies the orchestration task ledger, per-agent source **plus test** file ownership, role prompts, native-host lock, shared contracts/server ownership, verification checks, and actual concurrency reporting.

- **Start-of-goal:** inspect accepted prerequisites, branch state and available agent slots. Partition into ready independent tasks; select up to actual resource capacity (initial practical target 4–6 only where enough ready tasks exist). Assign exact exclusive files and a unique ignored §.local/§ report path to each agent.
- **Accelerate independent tracks:** after applicable G0 gate approvals, run G1-SCHEMA and G2-MATH independently in isolated branches/worktrees; G4-CONTENT is another candidate when its contract changes cannot collide. Within G3, Nutria/Zach/custom read-only code audits and synthetic tests can run in parallel. After G2-GOLDEN, run G6A read-only Design DNA alongside G3 if separately authorized.
- **No unsafe overlap:** only one writer for §packages/contracts/src/index.ts§, §server.ts§, §src/server/repository.ts§ and shared CI files at any instant. Only one session/operator may make live **InDesign calls**, whether inspection or write. A dependency gate must pass before downstream tasks start.
- **TDD ownership:** code agent writes its own failing test, confirms RED, implements minimal GREEN and confirms tests, while reviewer checks the result in a separate unique review report. Source reviewers/read-only exploration do not require worktrees.
- **Integration:** lead reviews files/branches, merges accepted worker changes into the gate branch **serially**, checks §git diff --check§, runs full test/lint/build, verifies privacy and source hashes, and opens only the gate's PR. **Never auto-merge** or start the next gate without user authorization.
- **Honest speed reporting:** number of actual parallel workers, task wall times, lock waits, conflicts and clean verification; no promised speedup or arbitrary “12 agents” requirement.

**Agent allocation example:** At G3, three subagents analyze/test three backend candidates simultaneously with exclusive output directories while the orchestrator separately evaluates the test rubric. The actual native host comparisons then run **one at a time** on equivalent derivative files, followed by a single integration/decision review. At G0-CI, multiple *read-only* investigators may explore alternatives while only one agent edits the lockfile and workflow.

---

## Phase dependency diagram

```mermaid
flowchart TD
 A[Gate G0: reproducible CI + access + approval semantics] --> B[Gate G1: read-only native inspection contract]
 A --> C[Gate G2a: independent affine geometry math]
 B --> D[Gate G2b: compare native vs IDML golden]
 C --> D
 D --> E[Gate G3: 3-backend native read-only shootout]
 E --> F[Gate G4: controlled derivative-only DOCX placement]
 F --> G[Gate G5: coverage-aware audit and proof]
 G --> H[Gate G6B: manuscript fit + correction-time validation]
 D --> I[Gate G6A: read-only Design DNA feature inventory]
 I --> H
```

G1 can implement **synthetic-only inspection contract/fixture** without a native Mac; completing G1 native proof requires real licensed host. G2a is independent of G1, but G2b must wait for both. A branch from an earlier gate cannot be treated as merged until owner accepts it.

## Phase G0 — Reliability, trust boundary and reproducibility (separate PR)

**Goal:** Make the current project reproducibly testable and prohibit client-supplied claims from authorizing native modifications.

### Task G0.1 — Resolve package manager / CI baseline

**Files**
- Inspect: `package.json`, `bun.lock`, `.github/workflows/ci.yml`, `README.md`.
- Modify: `.github/workflows/ci.yml`, `package.json` and a **single authoritative lockfile** as selected; `README.md` install instructions.
- Test: CI workflow on PR, plus `npm test`/`npm run lint`/`npm run build` (or coherent Bun equivalents).

**Interfaces:** No product API changes; produces an auditable pinned install strategy and verified CI pipeline.

- [ ] **Step 1 — Reproduce red baseline.** Record `git status`, installed tool versions, actual lockfiles, GitHub Actions previous failure reason. Do not pretend an old CI failure means today's branch fails; reproduce or inspect current run.
- [ ] **Step 2 — Choose a coherent strategy.** Either (a) commit an npm lock and use `npm ci` with npm cache, or (b) use Bun frozen lock install with appropriate setup/cache and explicit `bun test` or `bun run ...`; document reproducibility and macOS impact. Do not mix `bun.lock` with `npm ci` without an npm lock.
- [ ] **Step 3 — Minimal config correction.** Update only chosen lock/workflow/readme; no dependency upgrade unless independently necessary.
- [ ] **Step 4 — Verify.** Fresh install on clean isolated checkout and full test/lint/build; verify PR workflow actually reaches all four stages. Record exact output and failures.
- [ ] **Step 5 — PR.** Separate narrow PR; no native dependencies introduced.

**Acceptance:** clean frozen install, test/lint/build and GitHub job outcomes recorded as PASS/FAIL with commit; no untracked lockfile/secret.

### Task G0.2 — Enforce complete semantic EditOperation invariants

**Files**
- Modify: `packages/contracts/src/index.ts` (existing `EditOperationSchema` and `validateStoryTarget`).
- Tests: `tests/core.test.ts` plus focused `tests/operation-preconditions.test.ts`.
- Optional: a small helper `packages/contracts/src/operation-preconditions.ts` only if the current file becomes unmanageable.

**Consumes:** Existing `SemanticDocumentContext` and `EditOperation`.  
**Produces:** `evaluateOperationPreconditions(op, resolvedFieldSnapshot)` and `validatePreserveConstraints(before, after)`, signatures refined in test and schema plan; no silently ignored operators.

- [ ] **RED:** tests for `equals` mismatch, missing `exists`, stale `unchanged-hash`, unknown field path, duplicate/contradictory preconditions, malformed values, preserving unrelated Story frame links, unauthorized write and active/orphan/master-only Story.
- [ ] **GREEN:** enforce supported field-path allowlist and typed lookups; unresolved field or `preserve` constraint fails **closed** with actionable error, never silently ignores input.
- [ ] **REFACTOR:** preserve existing return shape and Turkish error handling where practical; document unsupported preservation rules.
- [ ] **VERIFY:** original `validateStoryTarget` unit tests and full suite remain valid. No arbitrary object-property-path evaluation.

**Acceptance:** every declared precondition/preserve rule either enforced or explicitly rejected; no pass-through for unknown conditions.

### Task G0.3 — Decouple client confirmation from actual approval

**Files**
- Modify: `server.ts` `/api/operations/validate` (current `userApproved` behavior).
- Extend: `src/server/repository.ts` for durable approval/job storage or add smallest local durable module `src/server/approval-store.ts`; choose JSON atomic storage vs SQLite **after** comparing testability and multi-process concerns.
- Tests: new `tests/approval-gates.test.ts` / `tests/server-approval.test.ts`.

**Consumes:** `EditOperation` and issue-plan version; **produces** server-recorded `ApprovalRecord` keyed by project, source SHA, operation digest, version, scope, expiry, actor/local pairing and revocation.  
**Critical nuance:** A persisted row proves a **recorded event**, not an authenticated human identity unless login/pairing is implemented. Until then native mutation remains unavailable.

- [ ] **RED:** `userApproved:true` without stored approval rejected; copy approval to different project/file SHA/version rejected; expired/revoked approval rejected; stale plan version rejected; restart continuity tested; forged/local IPC token rejected.
- [ ] **GREEN:** read-only validation may remain available as a check; create explicit controlled approval action with durable event and authenticated/pairing identity; restrict dev mode to loopback and do not expose a public native writer.
- [ ] **REFACTOR:** scope file paths by project, ensure atomic write/reload, avoid logging manuscript or bearer token. Preserve existing API consumers with clear migration messaging.
- [ ] **VERIFY:** integration tests with restart/stale digest and clean Git status.

**Acceptance:** unauthenticated/boolean-only requests cannot obtain native write capability; any remaining unauthenticated dev capability visibly marked LOCAL-ONLY and not trusted for native writes.

### Task G0.4 — Durable job record and immutable artifact policy

**Files**
- Create: `src/server/native-job-store.ts` and `src/server/artifact-store.ts` only as needed, not a generic SaaS database rewrite.
- Modify: `packages/contracts/src/index.ts` add versioned `NativeJobState`/`ArtifactProvenance`, preserving old `RenderArtifact`; integrate with `src/server/repository.ts`.
- Test: `tests/native-job-store.test.ts`.

- [ ] **RED:** original-file path as output rejected; symlink traversing out of allowed derivative directory rejected; same idempotency key with changed payload rejected; crash after native return but before response becomes `unknown-outcome`; expired output store cleanup never touches input.
- [ ] **GREEN:** per-project private workdir, content SHA on creation, atomic manifest, state transitions, safe rerun/reconciliation and last known engine/version.
- [ ] **REFACTOR:** no file bytes or secrets in job state summaries.
- [ ] **VERIFY:** unit + integration tests and a disk persistence/restart negative test.

**G0 exit gate:** Reproducible CI, operation semantic checks, server-owned approvals with a trustworthy local identity/pairing design and derivative-only artifact mechanism. **No InDesign script execution until this gate is accepted.**

## Phase G1 — A read-only native inspection oracle (separate PR after G0)

**Goal:** Obtain trusted, correctly identified native object metadata from a licensed InDesign instance on a derivative without changing the original document.

### Task G1.1 — Versioned inspection schema and fake transport

**Files**
- Modify: `packages/contracts/src/index.ts`, additive schema for `NativeInspectionEnvelope`; include Zod-bounded `NativePageRecord`, `NativeObjectRecord`, `NativeStoryRecord`, `NativeStyleRecord`, missing-data statuses and host provenance.
- Create: `packages/native-bridge/src/contracts.ts`, `packages/native-bridge/src/mock-readonly.ts` (names contingent on module organization).
- Tests: `tests/native-inspection-contract.test.ts`, `tests/fixtures/native-inspection-synthetic.json` (synthetic only).

**Consumes:** stored source/derivative IDs/SHAs and `NativeTarget`; **produces** deterministic normalized inspection output and explicit unsupported fields.

- [ ] **RED:** invalid/foreign document identity; missing required source fingerprint; NaN/Infinity coords; truncated page counts; unknown frame Story; absent style treated as exact; unsupported host version; pathological large result.
- [ ] **GREEN:** tiny typed `inspect` surface with capability discovery, no `script_run` passthrough; bound payload sizes; schema versioning and structured error categories.
- [ ] **REFACTOR:** normalize record ordering by stable IDs, retain raw native units separately, report exact host metadata.
- [ ] **VERIFY:** fixtures contain no real magazine metadata and no licensed font assets.

**Acceptance:** mock oracle passes standalone without Adobe; no claim of native compatibility.

### Task G1.2 — Local-only native transport: read-only, exact target

**Files**
- Create: `packages/native-bridge/src/local-inspector.ts`, `packages/native-bridge/src/target-resolver.ts`; a limited local script/host manifest if needed under `tools/native-inspector/` (no general command evaluator).
- Tests: `tests/native-targeting.test.ts` plus local-only `.local/artifacts/native-g1/`.
- Do not import/license-vendor full Nutria/Zach automatically; select a **minimal read-only transport experiment** as reviewed in source ledger.

- [ ] **RED:** two opened native documents, nonexistent target, same basename different paths, unsaved active doc, mismatched hash, closed doc and implicit `front` fallback all rejected; fake host rejecting or disconnecting.
- [ ] **GREEN:** worker resolves exact native document ID and canonical derivative path, verifies source hash and disallows save/replace/execute-arbitrary; loopback+scoped pairing or stdio with strict parent authorization; timeouts and cancel.
- [ ] **REFACTOR:** export host-independent mapping, ensure logs contain only IDs/hashes/summary.
- [ ] **VERIFY:** no native command occurs on invalid target; require actual local InDesign *only in owner-approved live check*.

**Stop condition:** no installed InDesign or access? Mark `BLOCKED-NATIVE-HOST`; synthetic parts may merge, **not** native verification.

### Task G1.3 — Native metadata scope and provenance

**Files**
- Extend `packages/native-bridge/src/local-inspector.ts` and schema.
- Tests: `tests/native-inspection-contract.test.ts`; owner-authorized local golden JSON in `.local/test-corpus/native-goldens/` (ignored).

- [ ] **RED:** mixed spread/page units, rotated/grouped frame, master-only item, nonexistent Story reference, missing glyph/font/link, InDesign marks opened source as modified.
- [ ] **GREEN:** collect host/app version, document unique ID and derivative path, pages/spreads, page bounds/origin, frame/object bounds/transforms, grouping, linked Story IDs/thread edges, style IDs, overset, link/font availability with per-field `measured|unsupported|unknown`.
- [ ] **VERIFY:** duplicate from original, record original pre/post SHA/mtime and actual app modified flag; no source save. Private JSON remains ignored and not sent to cloud.
- [ ] **DELIVER:** a readable ground-truth inspection JSON + field coverage report, native host version and source/derivative provenance.

**G1 exit gate:** one accepted real read-only native case with exact target and supported fields, or explicitly BLOCKED (not a pass).

## Phase G2 — Deterministic IDML geometry and annotated goldens

### Task G2.1 — Pure affine geometry and shape provenance (can run parallel with G1 contract)

**Files**
- Create: `packages/idml-core/src/geometry/affine.ts`, `packages/idml-core/src/geometry/polygons.ts`, `packages/idml-core/src/geometry/page-assignment.ts`.
- Test: `tests/idml-geometry.test.ts` using synthetic fixtures; update `packages/fixtures/src/index.ts` only for fully redistributable IDML test builders.

**Consumes:** item-local path/bounds and transforms, parent chain, page polygons. **Produces:** `ResolvedLayoutItem` world polygon, page candidate intersections and explicit confidence/ambiguity.

- [ ] **RED:** noncommutative translate/rotate composition, nested groups, negative scale, 90°/15° rotation, shear, singular transform, missing transform tokens, off-page and gutter crossing, near-zero intersection, compound paths.
- [ ] **GREEN:** explicit affine order, polygon transform, page overlaps, finite-coord checks; unsupported objects report unresolved status, no silently confident identity fallback.
- [ ] **REFACTOR:** pure deterministic functions, no global logger of private item names.
- [ ] **VERIFY:** mathematical property tests (identity/inverse round trip where invertible) and goldens; code **independently implemented** — mjbooth has no verified code license.

**Acceptance:** every fixture either correct with referenced coordinate system, or intentionally `ambiguous/unsupported`; no `pages[0]` shortcut.

### Task G2.2 — Integrate geometry resolver into IDML inspection

**Files**
- Modify: `packages/idml-core/src/index.ts`, `packages/contracts/src/index.ts` (additive fields/new confidence states).
- Test: `tests/core.test.ts` and `tests/idml-geometry.test.ts`.

- [ ] **RED:** facing spread frame assigned wrong page; crossing-gutter frame, master override, nested group missing transform, orphan Story incorrectly promoted active.
- [ ] **GREEN:** replace default spread-level `pages[0]` attribution with geometry-based candidate ownership, source IDs, transform chain and measured confidence. Keep master-only and thread safety semantics.
- [ ] **REFACTOR:** preserve existing caller-visible report shape through migration fields; mark unresolved rather than mutating old confidence label silently.
- [ ] **VERIFY:** no regression to ZIP bomb/XXE/thread validations.

### Task G2.3 — Private native-vs-IDML golden comparator

**Files**
- Create: `packages/idml-core/src/geometry/compare-native.ts`, `tests/idml-native-comparator.test.ts`; optionally local helper `scripts/compare-native-layout.ts` (no private fixture paths embedded).
- Private inputs (outside Git): `.local/test-corpus/{idml-pdf-pairs,native-goldens}/`.

- [ ] **RED:** mismatched coordinate frames/units; nonunique object IDs; native object missing; page mismatch, master instance vs source master, geometry precision; false match with same display name.
- [ ] **GREEN:** match on robust source-native object identity, annotate unmapped elements, convert units explicitly, compare polygons/bounds with a documented tolerance derived from real samples (no arbitrary numeric “pass” cutoff).
- [ ] **VERIFY:** minimum **3–5** authorized historical issue pairs spanning layout eras, with human-annotated disputed pages. Export histogram of positional deltas and complete coverage counts to ignored artifact directory.
- [ ] **STOP:** if native data cannot be collected, deliver comparator + synthetic tests but mark **REAL-GEOMETRY-UNVALIDATED**, and block Design DNA learning.

**G2 exit gate:** correct supported page ownership and group transformations with measurable native reference; no unsupported result presented as reliable. This is a dependency for Phase G6.

## Phase G3 — Nutria vs Zach vs custom native read-only adapter shootout

### Task G3.1 — Test harness and capability inventory

**Files**
- Prefer local-only experimental driver contracts and test harness under `.local/integration-lab/native-shootout/`; create `packages/native-bridge/src/backends/backend-interface.ts` **only after** a passing experiment proves the product needs it.
- Test: local-only backend contract tests in the same ignored experiment area; promote a synthetic redistributable subset to `tests/native-backend-contract.test.ts` only if a chosen production adapter warrants it.
- Output: `.local/artifacts/native-shootout/{nutria,zach,custom}/` (ignored).
- Pinned upstream inputs: exact commits already inventoried under `.local/upstream-repos/`.

- [ ] **RED:** a backend falsely advertises unsupported operation, maps unspecified target to active doc, mutates in inspect mode or returns a fabricated preview.
- [ ] **GREEN:** shared *minimal* backend test interface for `inspect, read-styles, page-preview, measure-overflow` and error mapping. Do not add a large backend plugin ecosystem.
- [ ] **VERIFY:** identical derivative corpus, native host/version, fonts, preset and constraints; independent temporal runs with isolated output directories.
- [ ] **NOTE:** build/install outside third-party repos only on user-approved local Mac sandbox after dependency+license review; no blind `postinstall`.

### Task G3.2 — Execute three read-only pilots, one at a time

- [ ] **PILOT A:** selected Nutria endpoints with unrestricted `/execute` disabled, credentialed local transport, verified target, no front fallback.
- [ ] **PILOT B:** Zach `adobe-mcp-indesign` narrow module/adapter with pinned backend (not silent `auto` switching).
- [ ] **PILOT C:** small custom read-only IPC/ExtendScript/UXP proof-of-concept, **no “200 LOC production” guarantee**.
- [ ] For each, record exact install SHA + dependency tree, InDesign version, capability inventory, start/reconnect time, wrong-target behavior, inspection completeness, error semantics, isolation, ease of removal/patching.
- [ ] Red-team wrong-target, native app closed, multi-open docs, timeout, fake doc ID, UI-modal blockage and unavailable permission.
- [ ] Independent reviewer checks each assertion against actual output. **No write to document during this task.**

### Task G3.3 — Backend decision ADR

**Files**
- Create: `docs/architecture/adr-native-backend-selection.md` only once a measured decision exists, otherwise `docs/architecture/adr-native-backend-pending.md`. Never assert tested behavior before live execution.
- Compare: **security/fidelity first**, then developer cost, platform/version compatibility, maintenance, performance, memory, package licenses and ability to produce a real InDesign-origin measurement.
- [ ] **STOP** if no candidate rejects wrong targets or keeps sources immutable; custom fallback requires additional redesign, not a best-of-bad-options selection.
- [ ] **DECIDE** one implementation backend, with documented runner-up and exit plan; do not concurrently install writers. Subsequent phases must be gated on approved ADR.

**G3 exit gate:** chosen native inspector backend is defensible by measured evidence, not tool counts. Any native write experiment is a distinct next user-approved task.

## Phase G4 — Controlled DOCX placement and editable derivative

### Task G4.1 — Extend content ledger for exact source representation

**Files**
- Modify: `packages/docx-core/src/index.ts`, `packages/contracts/src/index.ts` (versioned/additive run and table metadata).
- Create: `packages/docx-core/src/content-ledger.ts`, `tests/docx-fidelity.test.ts`; synthetic DOCX generator additions in `packages/fixtures/src/index.ts`.

**Consumes:** `StructuredArticle`, source blocks and revision accounting. **Produces:** `ContentLedger` with stable source-block IDs, run offsets and styles, table cell/row order, footnotes and declared unsupported features.

- [ ] **RED:** Turkish Ş/İ/ı/ğ, astral Unicode, tabs/whitespace, split italic run, hyperlinked text, tracked deletions, footnotes, nested table/cells, unsupported inline object, raw DOCX hash incorrectly used as text hash.
- [ ] **GREEN:** extract stable text + inline spans/cell order + original byte fingerprint; fail/review for unsupported constructs without changing source text. Define declared Unicode offset metric and normalization version.
- [ ] **REFACTOR:** source text identity separate from transformation reporting; keep legacy `ContentSegment` consumers working.
- [ ] **VERIFY:** source preservation assertion and regression tests including empty/complex article.

### Task G4.2 — Authorized local native placement (derivative ONLY)

**Files**
- Modify: `packages/renderer-contracts/src/index.ts` and chosen local backend to expose only reviewed `place-docx` / `flow-story`; `server.ts` scopes and approvals.
- Create: `tests/native-write-contract.test.ts`; local derivative fixtures `.local/test-corpus/native-placement/`.

- [ ] **RED:** missing approval, expired digest, stale plan version, target on source path, wrong Story, orphan/master-only Story, locked frame, unrelated Story modification, page-budget overrun, partial mutation then timeout, foreign open document.
- [ ] **GREEN:** generate unique derivative, check source+target SHA, retain operation digest and native doc identity, apply only specific approved file/Story/layout; enforce page budget, bounded retries, `unknown-outcome` state and safe reconciliation.
- [ ] **VERIFY:** exact text ledger vs *native-extracted* ordered Story text/run styles, tables/footnotes (supported or explicit review), native overset flags, fonts/links, original SHA before/after, editable saved derivative.
- [ ] **HUMAN:** designer reviews layout and flags nonmatching role/page continuity; don't silently auto-insert pages across issue plan.

**G4 exit gate:** a real editable derivative in InDesign with complete supported source accounting and original unchanged; otherwise `BLOCKED` / fail.

## Phase G5 — Native preflight, truthful proof and evidence

### Task G5.1 — Coverage-aware native audit contract

**Files**
- Extend: `packages/contracts/src/index.ts` and `packages/renderer-contracts/src/index.ts`; if needed create `packages/native-bridge/src/audit.ts`.
- Tests: `tests/native-audit-contract.test.ts`.
- Upstream reference: Rusanivsky `src/preflight/summarise.ts` (MIT, includes `./types.js`); assess notice/deps before extracting. Prefer concept/contract initially.

- [ ] **RED:** disabled image-resolution check returns pass; skipped/unknown check represented as zero; nonboolean wait result treated as finished; malformed result drops occurrence; Turkish typography subjected to irrelevant language rule.
- [ ] **GREEN:** `pass|finding|skipped|disabled|not-measured|error`, source profile ID, checked rule IDs, observed values/units, blocking policy with explainable causes.
- [ ] **VERIFY:** known overset, missing font/link, low-DPI image, disabled resolution rule, report count/coverage, duplicate private source unchanged.

### Task G5.2 — Proof attestation and designer-facing result

**Files**
- Extend: `packages/contracts/src/index.ts` `RenderArtifact`/`RenderStatus` with additive versioned state model.
- Modify: `packages/renderer-contracts/src/index.ts`; `server.ts` proof result route(s); relevant `src/components/*` in a **separate UI PR** if needed.
- Tests: `tests/native-proof.test.ts`, synthetic PDF metadata counterexample fixtures only.

- [ ] **RED:** an InDesign-created PDF marked `native-app-verified` without preflight; incomplete profile hides warning; wrong source/output SHA; PDF byte hash changes solely due to timestamp; structural SVG passed off as native.
- [ ] **GREEN:** artifact provenance: source/derivative SHA, job ID, engine/host version, output hash, actual PDF preset, profile+rule coverage, Story ledger status, original SHA. Initially `native-produced-unreviewed`, elevate to `native-app-verified` only after all required policy checks and review.
- [ ] **VERIFY:** visual comparisons separate from metadata normalization; no false `native-app-verified` for host unavailable.
- [ ] **HUMAN:** designer reviews PDF and derivative file, logs corrections/time; do not replace approval with a generic “0 violations” badge.

**G5 exit gate:** native proof with documented limitations and no false green. Trustworthiness outranks formatting polish.

## Phase G6 — Source-backed, era-aware Design DNA pilot

**Parallelization after plan review:** **G6A read-only feature extraction may start immediately after the accepted G2-GOLDEN gate**, in parallel with G3 native adapter experiments. G6B manuscript placement/fit and designer correction-time validation still depends on G5 proof. Do not hold G6A hostage to choosing a native writer; do not claim a full magazine publishing win until G6B.

### Task G6A.1 — Extract provenance-rich layout features (read-only; after G2-GOLDEN)

**Files**
- Extend: `packages/contracts/src/index.ts` `DesignProfile`/`DesignRule` only additively; create `packages/design-dna/src/extract-features.ts`, `tests/design-dna.test.ts`.
- Consumes **accepted G2 geometry goldens** and G1 native style inventory; source IDML report and reviewed design era.

- [ ] **RED:** object misattributed page, missing native provenance, two magazine eras averaged together, unknown geometric confidence marked as exact, master-only elements counted as article body.
- [ ] **GREEN:** source-linked layout features (page dimensions, body columns, title position/style, image occupancy, white-space, continuation mechanics), with issue/year/page/Story/frame IDs and evidence class.
- [ ] **VERIFY:** designer can trace each archetype suggestion to its source page and reject uncertain cases; avoid directly summarizing 50 issues before accepted 3–5 golden issues.

### Task G6A.2 — First designer-reviewed archetype ranking (read-only)

**Files**
- Extend: `packages/issue-planner/src/index.ts` (use existing `UNASSIGNED_ARCHETYPE_ID` and version guards); optional `packages/design-dna/src/retrieve-archetypes.ts`; `tests/design-dna-ranking.test.ts`.
- [ ] **RED:** no matching design must return `no-match`, not first archetype; unsupported long poem/photo-essay must decline; stale year/style mismatches penalized, unknown provenance withheld.
- [ ] **GREEN:** deterministic retrieval features and explainable scores/uncertainty, with designer review; no Gemini auto-draft mutation.
- [ ] **VERIFY:** compare to blind baseline on held-out issue pages; report coverage, designer decisions and measured correction minutes without inventing improvements.
- [ ] **OPTIONAL ONLY AFTER G6:** local HURIDOCS visual detection benchmark, idmlkit surgical patch, DesignCraft composition trial, DocLayout-YOLO AGPL and model-weight permission gates; no default installs.

### Task G6B.1 — End-to-end placement fit and correction-time evidence (after G5)

**Files**
- Extend `packages/issue-planner/src/index.ts` and optionally `packages/design-dna/src/fit-feedback.ts`; test `tests/design-dna-fit.test.ts` and private ignored designer timing log.
- [ ] **RED:** wrong era/article type selected, text ledger fails, native overset hidden, no approved layout, missing baseline correction-time data erroneously reported as improvement.
- [ ] **GREEN:** score candidates only with approved G6A evidence and actual native G5 proof; capture review outcome, rejection rationale, corrected-frame/page counts and time per accepted page without leaking manuscripts.
- [ ] **VERIFY:** compare held-out designer-selected baseline versus assisted derivative for the same article type, font environment and issue era; report sample size, distribution and limitations. An unmeasured benefit stays `unknown`.

**G6 exit gate:** G6A delivers real source-provenanced editor-reviewable Design DNA candidates after G2. G6B adds independently proven native publishing results and designer correction measurements after G5. Scaling to all 50 issues remains a separately approved plan.

## Work package / PR schedule (not time estimates)

| PR track | Allowed scope | Dependencies | Independent verification requirement |
|---|---|---|---|
| `G0-CI` | package lock/workflow/readme | none | clean frozen install, PR CI green |
| `G0-POLICY` | operation preconditions and approval | G0-CI | malicious/stale input negatives, restart |
| `G0-STATE` | durable job/artifact and immutability | G0-POLICY | symlink/unknown-outcome/restart tests |
| `G1-SCHEMA` | inspection schema + mock | G0-POLICY | Zod + fixture, no native runs |
| `G1-NATIVE` | read-only local inspector | G0-STATE, G1-SCHEMA | real licensed host+derivative, exact target |
| `G2-MATH` | pure affine geometry | G0-CI | property and regression tests, independently reviewable |
| `G2-IDML` | geometry parser integration | G2-MATH | synthetic page/Story tests |
| `G2-GOLDEN` | native comparison + private evidence | G1-NATIVE, G2-IDML | ≥3–5 real issue pairs or documented BLOCKED |
| `G3-SHOOTOUT` | controlled three-backend research | G2-GOLDEN | read-only metrics and ADR |
| `G4-CONTENT` | DOCX ledger | G0-CI | Unicode/formatting/footnotes/tables |
| `G4-WRITE` | approved native placement | G0-STATE,G3,G4-CONTENT | real derivative + no original-byte changes |
| `G5-AUDIT` | preflight coverage | G1-NATIVE | positive/negative/disabled test |
| `G5-PROOF` | attestation and UI | G4-WRITE,G5-AUDIT | independent proof and native status |
| `G6A-DNA-READ` | provenance-based read-only feature extraction and ranking | G2-GOLDEN | source goldens + designer labels; no write |
| `G6B-DNA-FIT` | manuscript fit and designer correction-time evidence | G6A-DNA-READ,G5-PROOF | approved derivative, content ledger, correction-time comparison |

**Parallelization rule:** apply the [parallel subagent execution protocol](2026-10-23-parallel-subagent-execution-protocol.md) with exclusive file ownership, staged dependency approval and a single native-host operator. G2-MATH and G4-CONTENT may run after stable G0; G1-SCHEMA can run alongside G2-MATH; G6A-DNA-READ may run beside G3-SHOOTOUT after G2-GOLDEN; audit-contract-only tests can run without host. **Never parallelize mutation jobs on the same InDesign instance or task groups changing `packages/contracts/src/index.ts` without assigned owner/merge sequencing**. Native pilots (G1/G3/G4/G5) run sequentially on isolated derivatives.

## Preflight checklist for Codex before **each** gate

- [ ] Read root `AGENTS.md`, this plan, [parallel agent protocol](2026-10-23-parallel-subagent-execution-protocol.md), design spec and prior completed PR docs.
- [ ] Inspect current `main` and local `.local/` state; preserve owner's `.venv`, original corpus, upstream pinned clones.
- [ ] Obtain explicit execution approval for this **specific gate**, not blanket all-phases authorization.
- [ ] Resolve whether the gate is synthetic-only or requires a user-operated native InDesign host.
- [ ] Lead Codex orchestrator creates a per-gate dependency/ownership manifest, dispatches ready independent tasks concurrently in separately owned branches/worktrees where supported, and records actual subagent count. Create clean, dedicated worktrees/branches without forcing repository operations.
- [ ] For every task: run RED failing test → minimal GREEN → full suite → refactor → full suite → reviewer.
- [ ] Lead integrator serially reviews/assembles agent changes, independently reruns targeted + full suite, and records actual parallel workers, lock waits and integration conflicts. Record exact commands, exit codes, source hashes, test counts, host version and permission scope; no secret/private text in artifacts.
- [ ] Verify project source files changed match named task paths; inspect `git diff --check`, `git status`, staged files, ignore boundaries and license notice obligations.
- [ ] Present PR with pass/fail/blockers/unknown state; do not merge it without owner.
- [ ] Stop on failed gate, ask for next scoped Codex Goal. Never skip a required real native proof by calling the synthetic test “equivalent”.

## Shared failure/recovery policy

- **Auth/approval failure:** no native command issued. Preserve failed audit as a minimal private record.
- **InDesign app missing:** run only synthetic tasks; return `BLOCKED-NATIVE-HOST` and do not mark G1+ native done.
- **Source SHA changed:** halt entire job, quarantine derivative, do not attempt source repair or overwrite.
- **Wrong document/ambiguous target:** reject rather than select active/frontmost document.
- **Disconnected after mutation:** `unknown-outcome`; inspect native state and exact derivative before any replay.
- **Unsupported markup/font/footnote/table:** preserve source block, mark review/unsupported; never drop silently.
- **Unlicensed upstream code/model/media:** reference-only; independently implement mathematical idea, maintain separate notices where permitted.
- **Coverage incomplete:** show `not-measured`/`disabled`; do not count skipped checks as clean.

## Final Codex delivery format for any gate

State branch, base SHA and PR URL; files created/modified; test commands with exact PASS/FAIL; actual native host and version or `NOT RUN`; artifacts location (never raw private files); original source-hash checks; negative-case outcomes; known gaps; GO/NO-GO recommendation and the exact owner action needed for the next gate. Cite code and PR evidence, not expectations.

**This plan is intentionally a series of independently reviewable gates**, not permission for one AI agent to autonomously implement all publication automation. The [Six-Cycle Review of This Plan](../../reviews/2026-10-23-native-plan-six-cycle-review.md) records corrections that shaped its final sequence.