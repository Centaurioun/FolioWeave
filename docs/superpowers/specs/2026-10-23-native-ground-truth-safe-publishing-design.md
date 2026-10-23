# FolioWeave — Native Ground Truth and Safe Publishing: Technical Design

**Status:** Proposed architecture and user-requested engineering plan source, NOT implemented  
**Date:** 2026-10-23  
**Source of decisions:** [Unmodified Triple Six-Cycle Refinement](../../reviews/2026-10-23-triple-six-cycle-refinement.md), [12-project integration review](../../reviews/2026-10-23-integration-evaluation/README.md), actual FolioWeave `main` source at `1af2d370c1a67e3c92b360988269557c480e2490`.  
**Companion:** [Executable task plan](../plans/2026-10-23-native-ground-truth-safe-publishing-implementation.md).  
**Review gate:** This document records a proposed design; code implementation requires the owner's separate Codex goal/approval.

## 1. User outcome and operational definitions

FolioWeave learns explainable layout conventions from ~50 permitted back issues (IDML + source PDF) and helps plan/place ~20 incoming DOCX manuscripts into a **designer-editable** native InDesign draft. Do not confuse a locally rendered SVG, web PDF, IDML ZIP, a PDF exported by InDesign, and a **fully validated native proof**.

Success is a designer-approved issue with (1) traceable complete source text and styles, (2) correct article/page/Story relationships, and (3) less designer correction time than the current manual workflow. No guaranteed time savings until measured.

### Constraints from root AGENTS.md

- Original input bytes and SHA-256 are immutable; **every** transformation operates on an authorized derivative and produces a new content-addressed artifact.
- No automatic prose rewrites, paragraph deletion, artificial word breaks, fake Story link, unknown font substitution or unannounced template expansion.
- Active Story only; orphan/master-only/unsupported threads fail closed. Preserve document fingerprint and issue-plan version.
- Source PDF = `source-proof-pdf`, structural IDML preview = `approximate-structural-idml`. “Native application produced” and “native verified” must remain different.
- Keep unpublished manuscripts, native files, licensed fonts, workspaces, local upstream source and logs out of Git and remote agent/model upload.
- Existing unauthenticated `0.0.0.0` dev server is *not* a secure remote-control endpoint; local-only loopback and explicit pairing are prerequisite to native operations.

## 2. What actually exists in the baseline

| Reality verified in source | Relevant path / consequence |
|---|---|
| `EditOperationSchema` and `validateStoryTarget` exist; schema declares `preconditions` and `preserve` but validator does not fully enforce their declared semantics | `packages/contracts/src/index.ts` — extend, don't rewrite |
| `POST /api/operations/validate` trusts request boolean `userApproved` to populate an approval set | `server.ts` — not durable or identity-bound; never let this authorize native writes |
| IDML inspector recurses groups but selects `pages[0]` for spread-level frame attribution and uses approximate nested geometry | `packages/idml-core/src/index.ts` — false Design DNA risk |
| DOCX parser models source blocks and loss accounting but lacks complete run-offset/table fidelity | `packages/docx-core/src/index.ts` — style/text ledger gap |
| `AdobeInDesignUxpRendererAdapter` returns `not-configured`; structural adapter does not write INDD | `packages/renderer-contracts/src/index.ts` — preserve honest output statuses |
| Repository state and file buffers are in-memory; `tests/local-corpus.test.ts` may succeed without any files | `src/server/repository.ts` / `tests/local-corpus.test.ts` — need persistent jobs and a separately required real-corpus gate |
| CI `.github/workflows/ci.yml` uses npm cache and `npm ci`, but repository currently uses `bun.lock` without `package-lock.json` | Fix reproducibility before runtime dependency merges; choose **one** lockfile strategy |
| 12 pinned upstream source trees are already at `.local/upstream-repos/` on owner's Mac, ignored by Git | Research inputs only; never vendor whole checkouts into production |

## 3. Architecture approaches considered (brainstorming)

**A. Adopt Nutria MCP wholesale:** fastest nominal capability exposure; rejected as default because generic ExtendScript, variable authentication, front-document fallback, huge tool surface and designer-specific behavior remain unverified.

**B. Adopt Zach Shallbetter Adobe MCP wholesale:** modular package and backend selection; rejected as default for same unbounded execution concerns and potentially divergent UXP/ExtendScript behavior.

**C. Write a 200-line “safe” custom driver:** attractive limited scope but size is unproven, and fixed scripts still require approval, artifact guarantees, errors, recovery and version tests. Retain as *experimental third candidate* only.

**D. FolioWeave-owned, capability-limited adapter with **one** chosen backend (recommended):** domain policy and audit remain in FolioWeave; actual native access is pluggable. Start **READ ONLY** and choose the native backend only after matched tests. Risks: initial contract work and availability of Adobe InDesign test host. Mitigations: small adapter seam, offline synthetic tests and explicit native-host gate.

**E. DesignCraft or PDF ML as primary composer:** does not guarantee native Adobe metrics and editable INDD fidelity; optional benchmarking only after authoritative ground truth.

The recommended route is D. No runtime engine has been selected. This design **does not authorize installation or native scripting**.

## 4. Target architecture

```text
Authorized IDML + source PDF + DOCX
        |
        v
FolioWeave Core: immutable asset index, DOCX loss ledger, IDML inspection,
EditOperation validator, issue-plan version, persistent scoped approvals
        |
   +----+----------------------------+
   |                                 |
   v                                 v
READ-ONLY NATIVE INSPECTOR       Deterministic IDML geometry
via single local worker          raw transform -> parent chain
hosted by real InDesign          -> world polygon -> page overlap
   |                                 |
   +------------+--------------------+
                v
     Source-provenance golden comparisons
     (differences, confidence, coverage)
                |
       [HUMAN REVIEW / GO-NO-GO]
                |
                v
   Selected Native Writer Adapter (ONE backend)
   capability allowlist, copy-on-write, lock, unknown-state recovery
                |
                v
    Native output + text ledger + preflight coverage
                |
                v
  Designer review, correction-time measurement,
    approved provenance for future Design DNA
```

**Threat boundaries:** UI/API does NOT invoke generic MCP `script_run`, `/execute` or raw native JSX; server decides permission from stored, scoped event and version; worker receives bounded capabilities and derivative path only. Worker runs local, paired/authenticated, no uncontrolled network listener. Separate read-only inspection and native write policies. No simultaneous native writers to the same InDesign instance.

## 5. Minimal contracts (illustrative proposed types, not current code)

Do **not** create seven overlapping services immediately. Extend `packages/contracts/src/index.ts` and existing `RendererAdapter` with versioned, additive changes; put narrow native bridge types in `packages/native-bridge/src/contracts.ts` **only if required by the first working slice**.

```ts
type NativeCapability =
  | "inspect-document" | "inspect-pages-and-frames"
  | "inspect-styles-and-stories" | "inspect-fonts-and-links"
  | "measure-overflow" | "place-docx" | "flow-story"
  | "export-page-proof" | "export-pdf" | "save-derivative";

type NativeJobState =
  | "queued" | "running" | "succeeded" | "failed"
  | "unknown-outcome" | "reconciliation-required";

interface NativeTarget {
  projectId: string;
  assetId: string;
  canonicalDerivativePath: string;
  expectedSourceSha256: string;
  expectedDerivativeSha256?: string;
  expectedIssuePlanVersion: number;
  nativeDocumentId?: string;
}
interface NativeJobEnvelope {
  schemaVersion: string;
  jobId: string;
  idempotencyKey: string;
  mode: "inspect" | "mutate";
  target: NativeTarget;
  capabilities: NativeCapability[];
  approvedOperationIds: string[];
  approvedOperationsDigest?: string;
  executionDeadlineMs: number;
}
interface NativeInspectionEnvelope {
  sourceAssetSha256: string;
  derivativeSha256: string;
  inDesignVersion: string;
  nativeDocumentId: string;
  filePath: string;
  spreadRecords: unknown[];    // replace with validated, paged Zod schemas
  pageRecords: unknown[];
  objectRecords: unknown[];    // ID, type, bounds, transform-chain confidence
  storyRecords: unknown[];     // Story/frame references, overflow
  styleRecords: unknown[];     // resolved/native style identifiers
  availability: { field: string; state: "measured" | "unsupported" | "unknown"; reason?: string }[];
}
interface NativeAuditCheck {
  checkId: string;
  state: "pass" | "finding" | "skipped" | "disabled" | "not-measured" | "error";
  profileId?: string;
  findingCount?: number;
  evidenceArtifactId?: string;
  reason?: string;
}
type ProofAttestation = "source-proof" | "structural-approximation" | "native-produced-unreviewed" | "native-app-verified";
```

These illustrative interfaces are **not** a mandate to introduce unsafe `unknown[]` into public responses. The implemented public contract must include strict per-record Zod schemas, bounded sizes and explicit unsupported cases. Preserve backward compatibility with current `validationStatus` and `RenderStatus` or version deliberately with migration tests; never silently change their interpretation.

## 6. Geometry truth model

For each item collect `sourceSha`, `spreadId`, `itemSelf`, original item path, parent group chain, raw affine transform, transformed polygon, candidate page intersections, overlay confidence, native observed geometry, source PDF page, and discrepancy flags.

- Math for points (x, y) and matrix [a c tx; b d ty; 0 0 1].
- Parent-to-world transform order must be formally specified and verified with noncommuting translate/rotate examples.
- Reject singular matrices and non-finite values; malformed transforms become **unresolved**, not identity-confidence.
- Derive page ownership by polygon/page intersection; ambiguous gutter-crossing objects return multi-page candidates or a flagged ambiguity instead of assigning `pages[0]`.
- Preserve master-spread distinction and whether overridden items have native mapping.
- Define tolerance based on actual InDesign-export precision + unit conversions; **do not invent a fixed tolerance before native measurements**.
- Native coordinates cannot automatically be compared to IDML numbers until page origin, spread offset, transform unit and host version are recorded.

**Golden corpus:** begin with three to five authorized IDML+original PDF issue pairs spanning years/layout eras; two- and one-page, nested groups, rotated frames, gutter crossings, master overrides, linked Stories. The private corpus and resulting native measurements remain inside `.local/test-corpus/` and `.local/artifacts/`; tracked tests use synthetic redistributable counterparts.

## 7. Text fidelity and placements

Raw DOCX ZIP SHA is an immutable **file identity**, not a text equivalence oracle. Source `ContentSegment.sourceBlockId`/ordering survives, while exact run positions, style names, footnote references, table cells and revisions get a versioned **content ledger**. Define a clear normalization policy only for native encoding/line endings, explicitly log every normalization; preserve source string as separate field.

`TextLedger` should include each source block ID, original text SHA over UTF-8 normalized under a declared profile (separate from raw bytes), run offsets in Unicode code points or UTF-16 as declared, paragraph/character styles, unsupported formatting flags, and native target Story/thread mapping. Tests must compare source vs extracted native text, order, footnotes, visual styling and unsupported cases. No guessing if complex content cannot be represented.

`place-docx` / `flow-story` are mutation capabilities, gated behind authorization and native app tests. Set a page budget and fail/review instead of inventing continuation spreads.

## 8. Trust, persistence and privacy

- No native mutation until a **recorded approval** bound to authenticated/pairing identity, operation digest, target source/derivative hash, version, allowed capability set, expiry and revocation state. A browser boolean (`userApproved`) is never sufficient.
- Secure local-only user model: in developer mode bind Express to `127.0.0.1`. Document that loopback exposure is **not** authentication. If remote access or multiple users are needed, design proper authentication before native work.
- Persist job ledger and limited approval events in private local storage with atomic writes or SQLite; use the smallest appropriate existing repo approach after measuring needs. No remote deployment of unencrypted manuscripts.
- One worker per InDesign instance; explicit job lock, queue, concurrency tests, deadline, cancellation and `unknown-outcome` reconciliation rather than blind replay.
- Source never `save`d. Native app opens a duplicate in a private work directory. Test that **opening a source file may itself mark it modified**, and inspect only a derivative copy.
- Model inputs/outputs are untrusted; no direct arbitrary ExtendScript/JSX, no unrestricted filesystem or home-directory allowlist, no unreviewed skills from `.local/upstream-repos`.
- Third-party code and model weights require license/dependency notice and vulnerability review prior to inclusion. No verified license → **reference only**.

## 9. Evidence and proof semantics

Each artifact carries source/derivative SHA, job ID, engine/version, created timestamp, output SHA, export preset, native target ID, and evidence class. Native audit includes exact profile ID and per-rule coverage with `pass/finding/skipped/disabled/not-measured/error`. A zero issue count when image resolution checks are disabled is **not** press-ready.

An InDesign PDF with changed creation timestamp is not visually different by definition. Compare stable page geometry/content/links and use visual diffs with tolerance. Conversely two equal page screenshots do not prove the hidden Story and source ledger are identical.

`native-produced-unreviewed` must precede `native-app-verified`. Promote only after all explicitly required checks pass; preserve blocking/unsupported evidence and human review requirements.

## 10. Proposed UX and designer control

Existing Turkish workbench can show: `Inspect native` (no write), evidence source and timestamp, object/frame mismatch overlay, clearly uncertain geometry, approval preview/diff of operations, job state, native output proof and preflight coverage. Never label a structural preview as an InDesign rendered page.

A designer reviews uncertain frame-page mappings and archetype grouping decisions. Keep corrections as private, source-linked signals; do not train on unverified or mislabeled geometry. **G6A can begin once G2 geometry goldens are accepted; do not block read-only Design DNA exploration on selecting a native writer.** Full manuscript fit and designer correction-time claims remain part of G6B after native proof G5.

## 11. Decision gates (acceptance before next capability)

| Gate | Mandatory evidence | Stop criteria |
|---|---|---|
| G0 — CI/authority | reproducible pinned install + green static suite; approval semantics tests | no lockfile, client boolean authorizes writes, source immutability violation |
| G1 — Read-only native oracle | actual installed InDesign, duplicate file, deterministic JSON object IDs and source linkage | wrong document targeted, original SHA changes, no comparable coordinate basis |
| G2 — Geometry | native reference and correct page/group mapping for explicitly supported cases | false `exact` attribution or silent identity fallback |
| G3 — Three-way bridge | same target/version/document on Nutria, Zach and minimal custom candidate | arbitrary code exposed, unexpected write, unknown state silently retried |
| G4 — Word placement | complete declared source text ledger and explicit unsupported flags; measured overset, editable output | text loss, unsupported footnotes silently dropped, page budget breached |
| G5 — Proof and audit | correctly classified source/structural/native; known disabled checks show disabled; missing fonts/overset block | native export falsely called verified, incomplete preflight called clean |
| G6A — Read-only Design DNA pilot (after G2) | source-provenance, era-aware human-reviewed layout features/archetypes | averages from wrong geometry, unverifiable source |
| G6B — Native placement fit (after G5) | actual source ledger + approved native proof + designer correction-time baseline | fabricated time savings or unverified full-issue publish claims |

For native-dependent gates, **cannot run is not pass**. If a host, a private corpus or licensed fonts are unavailable, record `BLOCKED-NOT-TESTED` with requirements; continue only with independent synthetic/contract tasks.

## 12. Parallel multi-subagent execution architecture

**Decision:** Use a **lead orchestrator + independent research/implementation agents + separate reviewers** to accelerate the approved engineering gates. The orchestrator plans a task **dependency DAG**, allocates exclusive file ownership, and integrates verified outputs. This is a *future execution policy*, not a claim that agents have run.

**Companion protocol:** [Parallel Subagent Execution Protocol](../plans/2026-10-23-parallel-subagent-execution-protocol.md) defines per-gate scheduling, lock semantics, agent task templates, scratch paths, integration/review checkpoints and six refinements specific to concurrency.

- **Parallel by actual independence:** G1 inspection schema/mock, G2 pure affine geometry and G4 DOCX content-ledger implementation are eligible for distinct worktrees **after their required G0 gates are accepted and separately authorized**. After G2 native goldens, G6A read-only Design DNA may run beside the G3 three-backend shootout.
- **Three-way native trial:** Nutria/Zach/custom source exploration and synthetic transport tests run concurrently in isolated workspaces; **actual calls to the same InDesign application are serialized under one exclusive native-host lock**, including read-only calls.
- **One writer per path:** Worker owns explicit source AND corresponding test files. Shared §packages/contracts/src/index.ts§, §server.ts§, §src/server/repository.ts§ and CI/lockfile migrations have **one designated integration writer** at a time. Separate worktrees alone do not prevent semantic conflicts.
- **Agent autonomy is bounded:** Workers cannot bypass a gate, merge PRs, access other workers' private files, run unapproved scripts, install packages or touch source masters. Explorers/reviewers are read-only except for uniquely owned reports.
- **Orchestrator-controlled assembly:** collect independent agent results, verify code/test evidence and security review, integrate compatible changes sequentially, rerun full suite, and open **one owner-reviewed PR per approved gate**. Actual parallel capacity follows available platform slots and CPU/memory; no assumption of 12 simultaneous tasks.
- **Explicit work locations:** optional private scratch/report under §.local/integration-lab/agent-runs/<gate>/<id>/§ and §.local/artifacts/agent-runs/<gate>/<id>/§; normal tracked code changes remain in isolated gate worktree branches and are reviewed before PR. Original licensed documents never enter worker report uploads.
- **Optimization objective:** reduce measured gate wall-clock time while retaining zero overlapping file writes, zero unsafe native calls, source SHA integrity, test coverage and human go/no-go milestones.

**Non-goal:** launching parallel writing agents onto one InDesign session or asking a team to implement all G0–G6 stages without separate user approval.

---

## 13. Explicit non-goals for this engineering phase

No large-scale automatic publisher, no embedding 12 source repos, no production internet-facing InDesign RPC, no simultaneous independent native writers, no end-to-end quality claims from only unit tests, no headless InDesign guarantee, no font redistribution, no direct AGPL model bundling, no automatic full archive ingestion until verified geometry and provenance.

**Next:** [Implementation plan](../plans/2026-10-23-native-ground-truth-safe-publishing-implementation.md) decomposes this specification into standalone test-first Codex deliverables. Read it in conjunction with root `AGENTS.md`.