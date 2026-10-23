# FolioWeave — Third-Party Integration Decision Matrix and Technical Architecture

**Review date:** 2026-10-23 | **FolioWeave baseline:** `main@2cc7a4310b423a43cf208dbba2dd69a55dec2259`  
**Review scope:** 12 GitHub repositories (10 newly searched/assessed + idmlkit and DesignCraft benchmarks), selected source files, license declarations, integration feasibility and trust boundaries.  
**Status:** **Recommendations, NOT implemented integrations.** We did not install or execute any third-party engine, did not edit application source, and did not run Adobe InDesign against the private magazine corpus. Full per-candidate dossiers in [candidates/](./candidates/); [six-cycle refinement](./six-cycle-iterative-refinement.md).

## 1. Objective and decision rules

FolioWeave is a designer-in-the-loop magazine producer: learn the design grammar of ~50 historical issues and assemble a first *editable* draft from ~20 incoming Word manuscripts, leaving refinement to the designer. The goal is **fewer designer correction minutes with exact content accounting**, not replacing Adobe InDesign or producing a decorative PDF mockup.

Evaluated each candidate by **product function**, evidence of code, interface/deployment fitness with React+Express/Node, native fidelity and editable handoff, safety/security, license, maintenance, workload to embed, and confidence of proof. Strict selection order:

1. **Legal and security gates:** known license; no uncontrolled source writes; no unapproved model-to-script pathway.
2. **Compatibility gates:** applicable platform/version, canonical filenames/Story references, native file opens, reproducible errors.
3. **Truthfulness gates:** real InDesign proof distinguished from source PDF and approximate SVG; unsupported semantics explicit.
4. **Utility/cost ranking:** code reuse, developer time saved, performance, deterministic API and actual correction-minute reductions.

Marketing tool counts, stars and “supports IDML” do **not** substitute for steps 1–3. No license is inferred from the repo being publicly readable.

## 2. Complete candidate assessment (decision after independent code reading)

| # | Project (per-candidate report) | Direct use in FolioWeave | Whole or partial? | Legal status | Selected role / priority |
|---|---|---|---|---|---|
| 01 | [Nutria InDesign MCP](./candidates/01-nutria-indesign-mcp.md) | Native InDesign operations, selected copyfit recipe, visual proof, style inventory | **Partial adapter**, compare as primary bridge | MIT; script safety gate | **P0 native spike** |
| 02 | [InDesign Audit MCP](./candidates/02-indesign-audit-mcp.md) | Preflight coverage schema, color/bleed/DPI/overset detection | **Pattern + selective read-only** | MIT | **P1 QA contract** |
| 03 | [mjbooth IDML Automation](./candidates/03-mjbooth-idml-automation.md) | Affine transform hierarchy, page ownership, SVG overlay | **Concept-only / clean room** | **No license verified** | **P0 geometry design** |
| 04 | [MoebiusSt InDesign Scripting MCP](./candidates/04-moebius-indesign-scripting-mcp.md) | Searchable Adobe DOM database, gotchas, script error normalization | **Reference / optional read-only MCP** | MIT | **P2 agent help** |
| 05 | [Zach Shallbetter adobe-mcp InDesign](./candidates/05-zachshallbetter-adobe-mcp.md) | Competing local native bridge, app-module interface, UXP/ExtendScript selection | **Partial adapter candidate** | MIT | **P0 compare to Nutria** |
| 06 | [lucdesign InDesign MCP](./candidates/06-lucdesign-indesign-mcp-server.md) | Minimal AppleScript/ExtendScript examples | **Reference/fallback** | MIT | P3 |
| 07 | [ajfonthemove InDesign MCP](./candidates/07-ajfonthemove-indesign-mcp.md) | Local preview/screenshots, simple tool groups | **Concept-only** | **No license verified** | P3 |
| 08 | [danpinho Production Scripts](./candidates/08-danpinho-design-production-scripts.md) | Word/Markdown styling and versioned native PDF exports | **Workflow ideas only** | **No license verified** | P2 |
| 09 | [HURIDOCS PDF Layout Analysis](./candidates/09-huridocs-pdf-document-layout-analysis.md) | Visual PDF region detection as Design DNA cross-check | **Optional independent service** | Apache-2.0; weights/deps TBD | P2 |
| 10 | [DocLayout-YOLO](./candidates/10-doclayout-yolo.md) | Visual region-detection benchmark | **Research/offline evaluation** | AGPL-3.0 + model licensing | P3 |
| 11 | [idmlkit](./candidates/11-idmlkit.md) | ZIP-aware Story summary, targeted IDML patch and diff | **Partial structural engine** | MIT | **P1 structural spike** |
| 12 | [DesignCraft](./candidates/12-designcraft.md) | Alternative composer/editor/control and comparison benchmark | **Research pilot, not primary renderer** | MIT/Apache-2.0 | P2 |

### Two findings with disproportionate product value

- **Nutria's actual `recipe_flowTextStory`** is close to the tedious part of issue production: place imported Word content and keep creating/linking frames until InDesign reports no overset or until a hard cap. It can reduce agent round-trips, but cannot be allowed to freely insert pages and break established spread design.
- **mjbooth's canonical transform pipeline** addresses exactly the *A.5 geometry gap* (spread frames wrongly assigned to first page, nested transforms approximate). Its repository does not establish direct code copying rights. Reimplement tested affine math independently with documented inspiration.

## 3. Why a “full MCP install” is the wrong integration boundary

An external MCP server may offer all native InDesign powers, including generic scripting. An agent may accidentally call write tools before the designer approves the plan. Tool count is not a guarantee of consistent parameter names, safe targeting or strong authentication.

**Separate FolioWeave's stable API from every upstream server:**

- **Fol ioWeave Core** (existing): `IdmlInspectionReport`, `StructuredArticle`, `VersionedIssuePlan`, `DesignProfile`, `EditOperation`, `RendererAdapter`.
- **Renderer job coordinator** (new): owns persisted job state and immutable artifacts.
- **Native Worker** (new, local): one selected upstream MCP library/driver; accepts only typed, allowlisted jobs, not arbitrary agent tool names.
- **Audit engine** (new contract): measured native checks and explicit coverage; may run on same worker after a render, **not a second competing writer**.
- **Optional Vision Worker:** PDF segmentations that complement, never replace, native IDML objects.
- **Agent Facade (later):** Codex/Claude/Antigravity/ChatGPT MCP tools call the FolioWeave service; only the service can issue operations.

Design invariant: `AI proposes → server validates → human explicitly approves → local worker executes on derivative → native audit/proof → designer accepts or rejects`.

## 4. Proposed bounded capability contracts

**Planning-only TypeScript illustrative API; not committed application code.** Integrate with existing contracts rather than creating a competing story schema.

```ts
type NativeEngine = "nutria" | "adobe-mcp-indesign" | "custom-uxp";
type ProofClass = "source-proof-pdf" | "approximate-structural-idml" | "native-app-verified";
type CheckState = "passed" | "finding" | "skipped" | "disabled" | "not-measured" | "error";

interface TargetDocument {
  documentId: string;                 // resolved from native app
  canonicalPath: string;              // in private derivative job directory
  expectedSourceSha256: string;
  expectedDocumentVersion: number;
}
interface NativeCapabilities {
  engine: NativeEngine;
  platform: "macos" | "windows";
  inDesignVersion: string;
  operations: Array<"inspect" | "style-inventory" | "place-docx" | "flow-story" | "measure-overflow" | "raster-proof" | "preflight" | "pdf-export" | "save-derivative">;
  supportsUndoGrouping: boolean;
  isConnected: boolean;
}
interface NativeRenderJob {
  jobId: string;
  idempotencyKey: string;
  target: TargetDocument;
  approvedOperationIds: string[];
  approvedOperationDigest: string;
  issuePlanId: string;
  issuePlanVersion: number;
  allowlist: NativeCapabilities["operations"];
  pageBudget: { current: number; maxNewPages: number };
  outputDirectory: string;
}
interface NativeAuditCheck {
  checkId: string;
  state: CheckState;
  observedValue?: number | string;
  ruleId?: string;
  coverage: { checked: number; skipped: number; notMeasured: number; disabled: number };
  limitations: string[];
  evidencePaths: string[];
}
interface NativeArtifact {
  path: string;
  sha256: string;
  kind: "indd" | "idml" | "pdf" | "page-image" | "report";
  proofClass: ProofClass;
  rendererVersion: string;
  validationStatus: "pending" | "structural" | "native-reviewed" | "blocked";
}
```

**Validation before invoking native tool:** check project authority, source path containment (realpath/symlink aware), full SHA, approval event bound to operation digest and version, supported source Story/frame mapping, destination exclusively in derivative directory, live target document ID and no pre-existing foreign open target.

**Validation after execution:** unchanged original SHA; derivative path + new SHA; ordered source text accounting; overset, font links, images, active preflight checks, cross-document mutations and undo/rollback state. Mark `native-app-verified` only after actual native render/inspection meets stated policy; no structural SVG can acquire this state.

### HTTP/MCP bridge threat boundary

- **Local default:** native worker listens only on loopback or communicates via stdio/Unix socket; no unauthenticated public HTTP. Avoid allowing remote web client or Gemini to call an upstream `/execute` directly.
- **Explicit scoped pairing:** a short-lived token + explicit project and capability allowlist; reject empty token, reject invalid destination, stale source/hash, wrong target or unknown operation.
- **Untrusted inputs:** Word/IDML text is document data, never agent instructions. Tool output is untrusted; agents must not obey embedded source prose as commands.
- **Job queue:** one native writer process per InDesign instance; serialize mutations, allow safe cancellation between batches, timeout/retry with idempotency, trace each action, quarantine partial results.
- **Secrets/logs:** server secrets not in browser or repo; no full unpublished content in verbose MCP logs; model vision opt-in for source PDF pages.
- **Script escape hatch:** off by default. If essential, require a separately reviewed signed script and explicit human confirmation; never route arbitrary model-supplied string into native exec.

## 5. Two parallel research spikes, not 12 integrations

### Native bridge comparative spike (Nutria vs adobe-mcp-indesign)

**Corpus:** 1 real authorized issue derivative, 2 Word articles (short, long), 1 complex table/footnote, valid fonts/images; a second different document open to prove no cross-target edits. **Runs:** each engine pinned to commit/runtime versions, same six steps, each in isolated test process/working folder:

1. Inspect source and create derivative with unique hash.
2. Import DOCX with exact style mapping and no editorial text loss.
3. Flow one Story across a known continuation spread; respect page budget; record remaining overset.
4. Export actual PDF proof and page image; check print preset.
5. Inspect missing fonts/links, paragraphs/character styles, Story continuity and active InDesign preflight coverage.
6. Disconnect mid-job; retry/reconcile; verify source unchanged and no foreign doc affected.

Measure elapsed wall time, bridge failure/timeout rate, agent round-trips, false success labels, change diff and designer correction minutes. **Winner chosen on safety/fidelity, not tool count.**

### Geometry spike (mjbooth conceptual reference + FolioWeave implementation)

**Corpus:** 3–5 real IDML+source PDF pairs with page labels. Implement affine chain and page intersection in typed module. Validate rotations, nested groups, flipped objects, crossing gutter, pasted objects and compound paths against native InDesign item measurements; mark unsupported explicitly. **Stop Design DNA clustering** until supported frame-page mapping is verified.

### Optional additional experiments

- Audit MCP: adapt coverage model; check disabled preflight profile and true no-overset cases.
- idmlkit: surgical edit of a known short headline/run in a copy and open it in native app.
- HURIDOCS vs DocLayout-YOLO: same annotated 12–20 page image set and license review; only retain if incremental improvement beyond PDF geometry and native IDML checks.
- DesignCraft: export/round-trip same issue and compare native lines/fonts, do not treat its renderer as equivalent to Adobe.

## 6. Implementation tracks and existing FolioWeave gaps

| FolioWeave package/area | Current limitation | Proposed track and source influence |
|---|---|---|
| `packages/renderer-contracts` | Native adapter returns `not-configured` | Select one worker/adapter (Nutria or Adobe MCP InDesign) |
| `packages/contracts` | `preconditions` and `preserve` not semantically enforced | Operation interpreter, approvals, job/proof/audit schema **before writes** |
| `packages/idml-core` | Right/left page ownership and group transform gaps | Implement tested affine geometry; mjbooth as non-copied reference |
| `packages/docx-core` | partial inline-run offsets/tables | Native Place baseline, structured run mapping + loss-accounting; danpinho ideas |
| `packages/ai-provider` | bad candidate fallback can hide no-match | Abstention and approved-pattern retrieval; exclude raw native exec |
| `src/server/repository.ts` | process-memory-only storage | durable job + assets + approvals before ~50 issues |
| `Quality Control UI` | structural checks without actual native measurements | Audit MCP's coverage-aware statuses + proof links |
| `Design DNA UI` | synthetic archetypes | source-backed geometry and optional HURIDOCS images |
| Future `MCP` | no FolioWeave-owned external agent tools | versioned and scoped service facade later |

**Existing independent blocker:** [FolioWeave CI run](https://github.com/Centaurioun/FolioWeave/actions/runs/39959875307) failed during Node setup due to `bun.lock` vs npm lock/cache mismatch. No native bridge should be merged into a red-reproducibility baseline.

## 7. Stop/go checklist for third-party integration

- [ ] Exact upstream commit and license notices recorded; SBOM/dependency risk reviewed.
- [ ] Upstream tests/build independently executed on target host (not inferred from badge).
- [ ] No model-supplied arbitrary scripts or host-home directory access.
- [ ] Zero original-byte mutations in known-negative and happy-path cases.
- [ ] Target document verified, wrong target rejected, not frontmost fallback.
- [ ] Native behavior tested on real issue+manuscripts, output remains editable.
- [ ] Proof type and preflight coverage accurate; no fake “press ready.”
- [ ] Fonts, links, CMYK/DPI, overset, sections and folios included or explicitly out of scope.
- [ ] Agent disconnect, retry, timeouts, partial cleanup deterministic.
- [ ] Human designer correction time measured; adoption decision written with evidence.

## 8. Legal/operational summary

- **MIT/Apache** candidates may generally be used under their licenses with notices; copy only audited portions and respect bundled fonts/images, dependency license and distribution conditions.
- **No declared license** (mjbooth, ajfonthemove, danpinho) means no presumed redistribution/derivative permission. Public visibility is not an open-source license.
- **AGPL-3.0** DocLayout-YOLO requires deployment/network/source compliance analysis; “private use” does not remove all other obligations and doesn't solve model-weight licensing.
- **Commercial/proprietary** engines and licensed InDesign must be separately authorized; never bypass licensing or access controls to reduce development cost.

## 9. Decision summary

**Default proposal:** keep FolioWeave as the sovereign planner and validation authority; select **one** native write adapter after a head-to-head pilot; use Audit MCP's *coverage model* in our own contracts; clean-room implement geometry inspired by mjbooth; consider idmlkit for surgical IDML changes; keep heavy PDF vision optional. Do **not** install all 12 as dependencies.

The precise engineer-ready dependencies, six cycles and stop rules are in [Six-Cycle Iterative Refinement](./six-cycle-iterative-refinement.md). Candidate-specific repo paths, licenses and precise pilot instructions are in each separate dossier.
