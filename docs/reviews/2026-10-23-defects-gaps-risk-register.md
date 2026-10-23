# FolioWeave Studio — Phase A.5 Defects, Gaps & Risk Register

**Date:** 2026-10-23  
**Review baseline:** `main` at `2cc7a4310b423a43cf208dbba2dd69a55dec2259`  
**Scope:** Static source-code review, GitHub Actions run, contract and test review. **No independent local execution, no real private IDML/DOCX corpus, and no verified Adobe InDesign render.**  
**Disposition:** Advisory; no application code changed in this review.  
**Companion documents:** [Opportunities](./2026-10-23-improvement-opportunities.md), [Prior art](./2026-10-23-external-projects-and-design-md-research.md), [Six-cycle synthesis](./2026-10-23-six-cycle-refinement-and-decisions.md), [root DESIGN.md](../../DESIGN.md).

## How to read this register

- **CONFIRMED:** Repository source, test definition, or GitHub execution log directly establishes the finding.
- **CODE-BASED RISK:** Incomplete control/logic is observable, but impact or exploitability is not independently reproduced.
- **VALIDATION GAP:** No reliable end-to-end evidence for the real-world claim.
- **P0:** Blocks trustworthy CI, external exposure, or future destructive writes; **P1:** blocks reliable archival analysis/Design DNA; **P2:** important before mature product adoption.
- Each entry has evidence, causal mechanism, consequence, suggested bounded investigation, and an acceptance gate. This is not a claim that all cases fail in every real document.

## Executive defect register

| ID | Priority | Evidence | Category | Finding | Gate |
|---|---|---|---|---|---|
| D-01 | P0 | CONFIRMED | CI / reproducibility | GitHub CI failed before install/test/build because the npm lockfile was absent | A.5.1 |
| D-02 | P0 before edits | CONFIRMED | Change safety | `EditOperation.preconditions` and `preserve` are declared but not enforced in the validator | Before native writes |
| D-03 | P0 before edits | CONFIRMED | Approval / trust | Request `userApproved` can serve as approval without persistent authenticated authorization | Before native writes |
| D-04 | P1 | CONFIRMED | IDML coordinates | All text frames on a spread inherit the first page's `pageId/pageName` | Before B.1 |
| D-05 | P1 | CONFIRMED | Geometry | Nested-group geometry is discovered but not transformed into reliable page coordinates | Before B.1 |
| D-06 | P1 | CONFIRMED | AI decisions | Invalid AI archetypes fall back silently to the first catalog item | Before B.3 |
| D-07 | P1 | CONFIRMED | Real-world tests | Missing real local corpus exits successfully, without tested real documents | Before B.1 |
| D-08 | P1 | CONFIRMED | DOCX fidelity | Table structure is flattened into joined strings rather than preserved as cell graph | Before structured placement |
| D-09 | P1 | CONFIRMED | DOCX fidelity | Inline bold/italic/underline represented by flags, without exact character ranges | Before typographic placement |
| D-10 | P1 | CODE-BASED RISK | ZIP boundary | Raw central-directory pass does not require the scanned entry count to match the declared count | Harden importer |
| D-11 | P1 | CODE-BASED RISK | Memory lifecycle | Files held in unbounded process-level Maps; failed imports may retain bytes | Before 50-issue import |
| D-12 | P0 if networked | CONFIRMED | Exposure | Express binds `0.0.0.0` without authenticated routes | Before network/public use |
| D-13 | P1 | VALIDATION GAP | InDesign compatibility | No opened, edited, rendered real InDesign document is independently verified | Before production claims |
| D-14 | P1 | CODE-BASED RISK | IDML traversal | Not all coordinate transforms, clipping, applied-master overrides, anchored objects are resolved | Before B.1 |
| D-15 | P1 | CONFIRMED | Data continuity | Ephemeral memory prevents durable 50-issue archive, retries, and reviews | Before serious corpus |
| D-16 | P2 | CONFIRMED | Semantic schema | Current issue plan maps at most one target Story per article item | Before complex article assembly |
| D-17 | P2 | CODE-BASED RISK | ZIP format | ZIP64 / structural contradictions / directory-size exactness untested | Import hardening |
| D-18 | P2 | VALIDATION GAP | UI and reporting | Manual browser checks reported; no repository-level E2E regression suite established | Before broader rollout |

## 1. P0 — CI and change safety

### D-01 — GitHub Actions is not green

**Evidence:** [GitHub Actions run 39959875307](https://github.com/Centaurioun/FolioWeave/actions/runs/39959875307) for the reviewed commit concluded **failure**. Job logs report: "Dependencies lock file is not found ... package-lock.json, npm-shrinkwrap.json, yarn.lock." The failure occurs in `actions/setup-node@v4` while `cache: npm` is configured. Current tree has `bun.lock` but not `package-lock.json`. `.github/workflows/ci.yml` subsequently calls `npm ci`; installation, `npm test`, `npm run lint`, and build were **skipped**, not failed. [Workflow](../../.github/workflows/ci.yml), [package.json](../../package.json).

**Mechanism:** Package manager and lockfile disagree. This is an independently observed CI failure, not proof that the TypeScript code is incorrect.

**Action options:** (A) standardize on npm and commit a generated, dependency-consistent `package-lock.json`; or (B) standardize on Bun and update action, cache and install commands. Do **not** commit two divergent locks.

**Acceptance:** Clean hosted run installs from a committed lock, type-checks, executes tests, builds, and reports an actual green status on the target commit. Add minimal check status to the PR template.

### D-02 — Edit operation semantics are not enforced

**Evidence:** [Contract validator](../../packages/contracts/src/index.ts): `EditOperationSchema` accepts `preconditions` and `preserve`. `validateStoryTarget` checks fingerprint, target category, certain Story safety flags, confirmation and approval—but does **not** evaluate each supplied `equals`, `exists`, or `unchanged-hash` precondition, nor `preserve` invariants.

**Mechanism:** Schema validity is being mistaken for semantic execution safety. A populated precondition array may be accepted without being evaluated.

**Impact:** Future native write adapter could accept stale or unsafe operations despite apparently rich contracts. No actual native rewrite currently exists, so do not claim a data-loss incident.

**Acceptance:** Define typed precondition registry, enforce all preconditions against current immutable document state, reject unknown fields/operators, verify postconditions before publishing derivative artifacts, add negative tests with stale hashes and preserved-target mutation.

### D-03 — Approval is request-supplied, not a durable authorization event

**Evidence:** [server.ts](../../server.ts), `POST /api/operations/validate`, derives approved operation IDs from incoming user approval; [contracts](../../packages/contracts/src/index.ts) checks membership in that set. There is no authenticated approval identity, immutable operation digest, expiry, recorded grant, or persistently audited approval store.

**Mechanism:** The client can assert the decision the validator is meant to independently prove. This is acceptable only as a clearly labeled non-destructive proof-of-concept UI interaction, not as a security boundary.

**Acceptance:** Use server-held approval records bound to project, actor/session, exact operation digest, document fingerprint and version; require explicit approval for destructive classes, expire/revoke grants, and refuse replay against changed documents. Test forged booleans.

### D-12 — Development server exposure

**Evidence:** [server.ts](../../server.ts) listens on `0.0.0.0` by default; existing API routes do not authenticate users. [README](../../README.md) correctly warns against public deployment.

**Mechanism:** Binding all interfaces can expose source uploads and read/write APIs to reachable peers even though the UI says private development only.

**Acceptance:** Loopback-only default for local Node development; deployment-specific explicit hostname config for AI Studio; authentication/authorization before remote use; tests for unauthorized requests; no public access to original manuscripts.

## 2. P1 — IDML geometric and semantic accuracy

### D-04 — Spread-first-page ownership assignment

**Evidence:** [packages/idml-core/src/index.ts](../../packages/idml-core/src/index.ts), around lines 671–685 and 768–775: `defaultPageName = pages[0]?.name` and `defaultPageId = pages[0]?.pageId` are applied to each spread-level text frame.

**Cause:** Spread-level objects do not directly carry a resolved single-page identity; the current code assigns an expedient default.

**Consequence:** Objects on the right page may be attributed to the left page in two-page spreads. Training layout archetypes on these labels would encode wrong spatial patterns. One spread may also contain objects across the gutter, on pasteboard, or on multiple pages.

**Acceptance:** Use object-space transformations and page geometry intersection, return 0/1/multiple owning-page candidates with coverage and confidence, preserve spread-level identity. Compare against manual page labels from real InDesign/PDF goldens. Never force an ambiguous object onto page zero.

### D-05 — Group transform chain is incomplete

**Evidence:** `collectFramesRecursively` carries `parentGroupId`/`nestingDepth` and labels groups `nested-group-approximate`, while `extractBoundsFromGeometry` does not visibly compose all parent transformations into document coordinates.

**Consequence:** The same apparent layout may have incomparable stored bounds. This severely biases spatial clustering.

**Acceptance:** Compose affine transforms from item → groups → spread → page; record transform lineage and unresolved sources; add rotations, shears, mirrored transforms, nested group and crossing-gutter fixtures; compare actual coordinates to InDesign.

### D-14 — Complex IDML object semantics and applied masters

**Evidence:** A.5 parser handles several frame tags and master vs document-spread Stories, but cannot claim exhaustive IDML semantics: applied-master inheritance/overrides, anchored structures, layers, locked/hidden, clipping and masks, rotated objects, and artboard transforms require dedicated validation.

**Status:** **Risk requiring fixtures**, not a demonstrated universal failure.

**Acceptance:** Explicit support matrix per construct, warnings for unsupported semantics, corpus coverage counters, no `safe-editable` claim for unresolved destructive targets.

### D-16 — One article can span multiple Story roles

**Evidence:** [Issue plan contract](../../packages/contracts/src/index.ts) has optional `targetIssueFileId` and `targetStoryId` at article level. Existing example distinguishes headline vs body Stories.

**Consequence:** A planned article is not necessarily a single InDesign Story. For future layout, model ``Article → Segment → Placement Slot → Story → Frame → Page`` as many-to-many, with confirmed binding and provenance.

**Acceptance:** Test article with headline/credit/body/pull-quote in different Stories; allow multiple slots and multiple page continuations without duplicating content.

## 3. P1 — DOCX source integrity and planning accuracy

### D-08 — Flattened table hierarchy

**Evidence:** [packages/docx-core/src/index.ts](../../packages/docx-core/src/index.ts), `extractTableSummary` joins cell texts with ` | ` and paragraphs with ` / `, returning row/column counts and a string rather than cell IDs, spans, merged cells and footnote references. It correctly labels the block `review-required`.

**Consequence:** Future exact table placement cannot reconstruct source structure from current `ContentSegment` alone.

**Acceptance:** Represent tables as separate loss-aware tree with rows, cells, merged spans, paragraphs and run/footnote/image links; retain source offsets; reject claims of losslessness until tested.

### D-09 — No text run span map

**Evidence:** [DOCX contracts](../../packages/contracts/src/index.ts), `inlineFormatting` has booleans, `isPartialRunFormatting`, not per-offset spans. [DOCX parser](../../packages/docx-core/src/index.ts) counts formatted runs but does not persist the exact italic/bold range boundaries in the article contract.

**Consequence:** InDesign cannot reapply partial italics, emphasis, hyperlinks or character styles to exactly the original words.

**Acceptance:** Source-run graph with Unicode-safe offsets, style inheritance, link targets, annotations and revision policy. Golden tests for Turkish text, combining marks, emojis, italics inside a title, and footnote marker adjacency.

### D-07 — Real-corpus harness can pass with no real corpus

**Evidence:** [tests/local-corpus.test.ts](../../tests/local-corpus.test.ts) returns normally if the private fixture directory does not exist or is empty; if populated, assertions largely check trivial count/hash fields.

**Consequence:** "12/12 tests passed" is not evidence of even one real IDML/PDF layout match.

**Acceptance:** Split `unit` (always) from `corpus:real` (explicit required-count gate); report tested documents/pages, parser warnings, unsupported constructs and measured geometry accuracy. Fail a requested real-corpus run when no fixtures exist.

### D-06 — AI fallback hides rejection

**Evidence:** [AI provider](../../packages/ai-provider/src/index.ts), after filtering hallucinated IDs, `if (filteredIds.length === 0) filteredIds.push(validArchetypeIds[0])`.

**Consequence:** A failed model match is disguised as the first archetype. Catalog ordering inadvertently determines the decision.

**Acceptance:** Return explicit `no-match`/`needs-review`; do not auto-approve; include reason and verified candidate evidence; test unknown and empty model results.

## 4. P1 — Storage and security lifecycle

### D-10 — Central-directory scan completeness

**Evidence:** [IDML ZIP code](../../packages/idml-core/src/index.ts) reads `totalEntriesDeclared` and loops through central directory headers; a nonmatching signature `break` does not lead to an explicit final equality check. JSZip may independently reject malformed cases.

**Consequence:** Custom security pre-scan may accept an incomplete inspection; the downstream library is not a substitute for an explicit fail-closed invariant.

**Acceptance:** Verify entry count, parsed offset to exact central-directory end, no duplicate/ambiguous paths, valid local-vs-central metadata, ZIP64 policy. Build deliberately malformed ZIP tests before claiming exploitability.

### D-11 — Bytes retained in memory and import lifecycle

**Evidence:** [Repository](../../src/server/repository.ts) maintains Maps for raw buffers, reports and articles. Ingestion order and rejected-path cleanup need direct error-path verification. Files are not durably persisted or subjected to a project memory quota.

**Consequence:** 50 old issues cannot be handled as durable, restart-resilient archival work; rejected uploads may increase memory pressure. This is a bounded-resource risk, not a reproduced denial of service.

**Acceptance:** Atomic staging → parse/validate → publish metadata; cleanup/reject policy; per-project quotas; content-addressed storage with eviction; restart test; no file bytes in diagnostics.

### D-15 — Ephemeral project lifetime

**Evidence:** [README](../../README.md) and [repository](../../src/server/repository.ts) explicitly use in-memory storage.

**Consequence:** A server restart removes user imports, approved design rules, review decisions, and plans. Before a 50-issue archival pilot, choose local SQLite + private blob directory, or private cloud storage, according to execution environment.

### D-17 — ZIP parser edge cases

**Evidence:** Current pre-scan reads 16-bit EOCD entry counts and 32-bit sizes/offsets; no explicit ZIP64 interpretation shown. Other gaps include conflicting duplicate names, local header discrepancies and deeply nested directory/path variants.

**Acceptance:** Explicitly reject unsupported ZIP64 with diagnostic or implement it; parser differential tests vs reference readers; bound CPU and stream aborts; add fuzzing with timeout guard. Do not present an untested bypass as proven exploit.

## 5. Validation and product gaps

### D-13 — No native rendering proof

The UXP adapter is explicitly `not-configured` and dry-run emits structural reports. This is correct labeling. Do not mistake XML parse success for InDesign opening or press readiness. **Gate:** at least one real file round-trip opened in InDesign, Story overflow measured, missing fonts reported and a PDF proof reviewed.

### D-18 — UI regression and CI test absence

The repository has source tests, but no committed browser E2E suite for uploads, project reset, error/empty states, AI opt-in, screen-reader flows or narrow responsive widths. Screenshots from one earlier browser session do not establish these regressions.

**Acceptance:** Headless browser smoke tests on PRs; upload tests with honest proof labels; accessibility checks; keyboard review of nine panels; no sample-to-real contamination.

### Other gaps to record (not classified as confirmed defects)

- **Archive scale:** no job queue, resumability, idempotent re-import, deduplication or archival lineage grouping yet.
- **Style inheritance:** object/paragraph/character style hierarchy and locally overridden attributes need corpus-backed verification before inferring designer rules.
- **Vision:** source PDF is displayed, not semantically aligned with IDML page objects for visual verification.
- **Workflow:** no stable provenance for designer accept/reject events or historical design-era boundaries.
- **Model governance:** no approved-only candidate policy, confidence calibration dataset, or failure/abstention benchmark.
- **Source rights:** copyright, licensed fonts and unpublished editorial contents must not be uploaded to public fixtures or external model calls without authorization.

## 6. A.5.1 and A.6 recommended work packages

**A.5.1 / high-confidence, bounded fixes:** D-01 first; then D-02/D-03 policy/contract proof; D-06; loopback/private exposure D-12; real-corpus gating D-07. Include D-10 as parser-hardening test suite, not as an assumed exploit fix. Do not mix all changes in one PR.

**A.6 / archival geometry spike:** D-04, D-05, D-14, D-16 with 3–5 authorized real IDML/PDF pairs. Before unsupervised Design DNA clustering, report page ownership and transform comparison against ground truth.

**After pilot / content and persistence:** D-08/D-09 run-level manuscript fidelity, D-11/D-15 durable batch import, D-18 E2E gates.

## 7. Evidence inventory and reproducibility

Repository baseline: [FolioWeave main @ 2cc7a431](https://github.com/Centaurioun/FolioWeave/tree/2cc7a4310b423a43cf208dbba2dd69a55dec2259). CI: [failure run](https://github.com/Centaurioun/FolioWeave/actions/runs/39959875307). Key files: [workflow](../../.github/workflows/ci.yml), [IDML core](../../packages/idml-core/src/index.ts), [DOCX core](../../packages/docx-core/src/index.ts), [contracts](../../packages/contracts/src/index.ts), [AI](../../packages/ai-provider/src/index.ts), [server](../../server.ts), [repository](../../src/server/repository.ts), [tests](../../tests/core.test.ts), [local corpus](../../tests/local-corpus.test.ts), [original A.5 verification report](./phase-a5-verification-report.md).

Review method: read repository metadata, code, test definitions and CI execution logs; inspect required behaviors by call path; label direct observation vs risk vs untested claim. No application build or runtime test performed during this document-only review. **Do not claim a fix is complete until fresh commands and artifact checks pass.**
