# Source-to-stage reconciliation ledger

## Interpretation and control

This is an inventory crosswalk, not a product-completion ledger or authorization to start implementation. The first route in each row owns disposition; following routes are consumers or shared gates, not duplicate tasks. Every original roadmap ID and every Swarm ID must receive an H2/H3 disposition in the execution ledger (linked to task catalog ID, evidence/artifact digest, authority, and acceptance criteria); splitting/combining work must retain all lineage edges. Route labels below are H2 scope descriptions; task catalog identifiers govern scheduling. Scheduling status must stay separate from historical implementation and acceptance status. No row is technically requalified by writing this document. Verify the exact current baseline and source before starting work.

H1 stages: 0 Reliable foundation; 1 Native InDesign; 2 Academic fidelity; 3 Design DNA; 4 Intelligent layout; 5 Publishing QC; 6 Production qualification; 7 Advanced publishing (optional, scope approval required). H1.7 is not a mandatory release dependency unless Owner explicitly promotes a capability and records its acceptance gate. Production qualification may start corpus admission and test design early; final release acceptance waits for all core outputs.

## Original 68 roadmap tasks

Source: revised Co-Owner-accepted inventory attached as `FW-RECON-04-roadmap-ledger-68(1).md` (revised attached version, all 98 lines read; attachment version digest not captured in the source receipt). It cites the original roadmap `origin/integration/nutria-mcp-gateway-2026-10-25:docs/roadmap/FolioWeave_Roadmap_2026-10-26.md`. The attached ledger is the status source; no independent reconstruction of original branch history claimed here. Its baseline is `843dcdb4798126bd9f04c006ac994943386138be`. Labels retain the original status vocabulary, not present acceptance. #38's known non-blocking status correction is not automatically applied: structural implementation exists, but the revised ledger still says NOT_IMPLEMENTED for the full designer-approved native issue. Record scope split and adjudicate implementation separately. No current full-issue acceptance established.

Historical notes: #04 legacy equal pilot is not itself a requirement to repeat already rejected experiments without a decision; compare current adapter options and explicitly resolve/waive original criterion under Owner/Co-Owner authority, retaining evidence. #05 current bounded AppleEvent/ExtendScript decision is conditional, not qualified host acceptance. PR55/57 resolved prior PR41 static correctness, not corpus calibration. PR61's #34 implementation is independent of #62. Historical #06 placement bypassed/self-issued approval; #08 proof did not establish print readiness. PR39/43/45 integrated via #50; do not equate open PR metadata with missing implementation.

| Roadmap ID/title | Ledger primary status | Original criterion (ledger summary) | Current acceptance gap (ledger summary) | Route (H1/H2 scope) |
|---|---|---|---|---|
| Goal A — #01 Open generated IDML derivative in InDesign | PARTIALLY_IMPLEMENTED | Opening result, warnings, source/derivative SHA | Open a current generated derivative under approved host protocol; record warnings and hashes | 1/native derivative opening |
| Goal A — #02 Native read-only Story/frame/page/style inspector | ACCEPTED_HISTORICAL | Identity-verified native metadata JSON | Reproduce against current supported host/current document-identity contract | 1/identity-verified read-only inspection |
| Goal A — #03 Bounded UXP/ExtendScript bridge host test | PARTIALLY_IMPLEMENTED | Wrong target refused and source unchanged | Requalify target refusal and immutable-source checks through intended current transport | 1/transport and negative authorization |
| Goal A — #04 Equal native pilot Nutria/Zach/custom adapter | NOT_IMPLEMENTED | Same-environment security/scope matrix for all three | Approved, isolated, side-by-side pilot and evidence matrix | 1/backend alternatives and ADR |
| Goal A — #05 Native backend decision/ADR | PARTIALLY_IMPLEMENTED | Winner, runner-up, limits and exit plan documented | Approve decision record based on representative pilot | 1/backend ADR |
| Goal A — #06 Approved DOCX-to-native Story placement | PARTIALLY_IMPLEMENTED | Only approved Story written; source SHA unchanged | Requalify with independent trusted approval and exact current host identity | 1/approval-to-dispatch binding; 2/fidelity |
| Goal A — #07 Save editable derivative INDD | PARTIALLY_IMPLEMENTED | Opens/editable derivative, source preserved | Reopen/review derivative under approved qualification and verify no source mutation | 1/editable derivative |
| Goal A — #08 Export InDesign PDF proof | ACCEPTED_HISTORICAL | PDF, host version, preset and hash | Independently inspect proof and validate chosen workflow/preset | 1/PDF proof export; 5/print QC |
| Goal A — #09 Native timeout/lock/wrong-target/crash recovery | INTEGRATED_NOT_REQUALIFIED | Unknown outcome never silently re-executes | Current intended transport qualification, host crash/unknown outcome drills | 1/recovery and unknown-outcome drills |
| Goal B — #10 Affine geometry/groups/transforms/multipage | ACCEPTED_HISTORICAL | Deterministic gutter/rotation/master tests | Native coordinate calibration remains separate #11 | 3/structural geometry; 4/layout |
| Goal B — #11 Compare IDML geometry to native geometry | NOT_IMPLEMENTED | Unit/axis transform and deviation report | Approved InDesign-measured calibration data | 1/native geometry comparator; 3/calibration |
| Goal B — #12 Golden corpus of 3–5 real IDML/PDF issue pairs | BLOCKED_EXTERNAL | Private permitted references spanning eras | Obtain authorized private corpus and retain out of Git | 6/private permitted corpus admission; 3/calibration |
| Goal B — #13 Wrong page mapping/master override mismatch | PARTIALLY_IMPLEMENTED | Ambiguous links report without false certainty | Adversarial mismatch fixtures and native comparison | 3/structural geometry; 5/QC |
| Goal B — #14 Source/output page visual difference layer | NOT_IMPLEMENTED | Visual difference separated from structural/native evidence | Implement/qualify source-vs-output visual diff and proof labels | 5/visual difference |
| Goal C — #15 Extract typography/grid/whitespace/image proportions | PARTIALLY_IMPLEMENTED | Every feature linked to issue/page/object | Validate evidence links and measurement correctness on authorized real samples | 3/typography and design extraction |
| Goal C — #16 Source-based layout archetype library | PARTIALLY_IMPLEMENTED | Repeated candidates grouped with source examples | Designer-reviewed archetype examples and grouping | 3/archetype library |
| Goal C — #17 Model design eras separately | PARTIALLY_IMPLEMENTED | No averaging across eras | Real multi-era calibration and designer validation | 3/era calibration |
| Goal C — #18 Full provenance for every design suggestion | PARTIALLY_IMPLEMENTED | Issue/page/Story/frame source link resolvable | Demonstrate resolvable provenance end-to-end in UI | 3/provenance |
| Goal C — #19 Designer approve/reject/correct rules/archetypes | NOT_IMPLEMENTED | Persistent traceable decision and reason | Implement and verify durable, reversible decisions | 3/designer decision workflow |
| Goal C — #20 Validate design features against PDF reference images | NOT_IMPLEMENTED | Visual and structural sources side-by-side | Authorized references + labeled visual review | 3/visual reference calibration; 5/visual QC |
| Goal C — #21 Scale validated 3–5 issue model to ~50 issues | BLOCKED_EXTERNAL | Batched intake and coverage/sample report | Authorization, safe private corpus and representative sampling | 3/scale and coverage; 6/corpus admission |
| Goal C — #22 Explainable source-backed article archetype scores | PARTIALLY_IMPLEMENTED | No-match and confidence uncertainty truthful | Designer agreement and held-out calibration | 3/explainable scores and uncertainty |
| Goal D — #23 DOCX partial bold/italic/underline fidelity | PARTIALLY_IMPLEMENTED | Character ranges/styling lossless round-trip | Native style round-trip and fidelity evidence | 2/style fidelity; 1/native round-trip |
| Goal D — #24 DOCX table cell/row placement | PARTIALLY_IMPLEMENTED | Native order and text verified | Supported table subset and native verified placement | 2/table fidelity; 1/native round-trip |
| Goal D — #25 Footnote/endnote placement/links | PARTIALLY_IMPLEMENTED | Body-note links and loss checked | Native linked-note round-trip | 2/notes fidelity; 1/native round-trip |
| Goal D — #26 Hyperlinks/references/character styles | PARTIALLY_IMPLEMENTED | Supported subset traceable; remainder explicitly refused | Qualify chosen native subset and exact limitation messages | 2/field/reference fidelity |
| Goal D — #27 Tracked Changes policy | ACCEPTED_HISTORICAL | Revisions never silently merged into main text | Reconfirm current DOCX integration covers all revision cases | 2/revision policy |
| Goal D — #28 Image/caption/rights/provenance library | PARTIALLY_IMPLEMENTED | Permission, size, caption, content relation tracked | Rights policy and native asset placement qualification | 2/media rights and provenance |
| Goal D — #29 Image crop/layout/aspect policy | NOT_IMPLEMENTED | Layout/effect DPI/authorized crop evidenced | Define and test placement/crop policy on permitted assets | 4/image crop and aspect policy; 2/rights |
| Goal D — #30 DOCX source ledger vs native Story compare | PARTIALLY_IMPLEMENTED | Unicode/order/style/loss/support report | Compare full supported content classes against native Story output | 2/fidelity comparator; 1/native output |
| Goal E — #31 Article/headline/deck/image/role classification | PARTIALLY_IMPLEMENTED | Coverage, uncertainty and source-block evidence | Measure on approved editorial corpus and review uncertainty | 4/article-role classifier |
| Goal E — #32 Design DNA whole-issue plan for ~20 stories | PARTIALLY_IMPLEMENTED | Explainable archetype/order, designer-approved | Authorize corpus and conduct designer acceptance | 4/whole-issue plan; 3/DNA |
| Goal E — #33 Real fit measurement for page need | PARTIALLY_IMPLEMENTED | Native-measured page range distinct from estimate | Native measurement API and calibrated fit behavior | 4/page fit; 1/native measurement |
| Goal E — #34 Budget/locked section/start-page optimization | INTEGRATED_NOT_REQUALIFIED | Versioned plan respects hard constraints | Qualify PR61 constraint behavior independently; PR62 is a separate track and not required | 4/constraint optimization |
| Goal E — #35 Flow Story across multiple frames/pages | NOT_IMPLEMENTED | Native thread and text integrity verified | Native continuation execution and integrity gate | 4/native continuation; 1/transport |
| Goal E — #36 Overflow continuation page/archetype retry | NOT_IMPLEMENTED | Bounded retry, else human decision | Native safe retry and human escalation | 4/overflow retry; 1/recovery |
| Goal E — #37 Compare alternative layouts side-by-side | PARTIALLY_IMPLEMENTED | Alternatives and reason visible | Usability and native-rendered comparison acceptance | 4/alternatives comparison |
| Goal E — #38 Full issue consistent rhythm/composition | NOT_IMPLEMENTED | Designer-approved issue-wide order/flow | Full issue workflow and design acceptance | 4/issue composition and rhythm; 6/designer acceptance |
| Goal F — #39 Real InDesign overset measurement | ACCEPTED_HISTORICAL | Native target Story overflow measured | Current host/transport qualification and representative documents | 5/overset; 1/native measurement |
| Goal F — #40 Missing font/substitution/style check | PARTIALLY_IMPLEMENTED | Real host font list and error report | Missing-font and substitution controlled fixtures on current host | 5/font and style preflight |
| Goal F — #41 Broken links/effective DPI/color profile | PARTIALLY_IMPLEMENTED | Skipped rules never PASS | Real link/DPI/profile cases and scope-aware reporting | 5/link/DPI/profile preflight |
| Goal F — #42 PDF preset/print profile validation | PARTIALLY_IMPLEMENTED | Preset, source and rule scope recorded | Validate exact requested production preset/profile and settings | 5/print preset validation |
| Goal F — #43 Preflight schema/state classification | INTEGRATED_NOT_REQUALIFIED | Pass/finding/skipped/disabled/not-measured/error distinct | Requalify completeness and user-facing truthful states | 5/truthful preflight state |
| Goal F — #44 Visual/structural difference check | PARTIALLY_IMPLEMENTED | Scope, visual diff and content separate | Add/qualify visual and structural comparison evidence | 5/visual/structural difference |
| Goal F — #45 Native-proof attestation and print-ready promotion | PARTIALLY_IMPLEMENTED | No false green; human approval | Formal review and bounded publication-ready criteria | 5/proof attestation and print promotion; 6/human acceptance |
| Goal G — #46 Source/new layout side-by-side | PARTIALLY_IMPLEMENTED | Source/approximate/native proof clearly labeled | E2E UI evidence across all three proof classes | 4/source/new layout preview; 5/proof labeling |
| Goal G — #47 Story/frame/error overlays | PARTIALLY_IMPLEMENTED | Defect selectable by source identity | Verify issue-to-source selection and accessible overlay | 4/diagnostic overlays; 5/QC |
| Goal G — #48 Design DNA gallery/accept/reject | NOT_IMPLEMENTED | Evidence, sample page and review UI | Build and test evidence-backed review workflow | 3/DNA review gallery |
| Goal G — #49 Native QC/export end-to-end UI | PARTIALLY_IMPLEMENTED | Source→operation→evidence→download visible | Connect only after approval/identity/transport design and qualification | 1/app dispatch and evidence; 5/export UI |
| Goal G — #50 Progress/cancel/retry/recovery UI | PARTIALLY_IMPLEMENTED | Unknown state never reported success | Current transport-backed cancellation/reconciliation UI tests | 1/progress, cancellation and recovery |
| Goal G — #51 Real file-picker E2E/accessibility/responsive QA | PARTIALLY_IMPLEMENTED | 375/768/1024/1440 import-to-download tested | Inspect exact coverage and qualify required viewport/accessibility set | 6/usability/accessibility/responsive QA |
| Goal H — #52 Gemini suggestions on real source | PARTIALLY_IMPLEMENTED | Opt-in, minimal sharing, measured accuracy | Approved data handling, real-source evaluation, measured quality | 7/optional AI evaluation and consent |
| Goal H — #53 AI archetype vs designer/baseline | NOT_IMPLEMENTED | Model compared to deterministic baseline | Blind labeled evaluation and statistical report | 7/optional AI archetype benchmark |
| Goal H — #54 MCP exposes existing services | ACCEPTED_HISTORICAL | Official SDK, schemas, validated local client | Requalify supported local client/version and launcher environment | 0/read-only MCP requalification |
| Goal H — #55 Local agent MCP workflow | PARTIALLY_IMPLEMENTED | Inspect, propose plan, request approval | Agent workflow end-to-end with explicit human grant and scope | 7/optional controlled MCP workflow |
| Goal H — #56 MCP capability allowlist/export gates | PARTIALLY_IMPLEMENTED | Unknown/unauthorized commands not executed | Explicit capability policy and negative tests before adding mutating tools | 7/optional MCP capability gates; 0/security |
| Goal H — #57 Authenticated remote MCP | NOT_IMPLEMENTED | Threat model/requirements before enabling | Separate approved remote identity/threat model before work | 7/optional remote MCP threat model |
| Goal I — #58 Cross-store fault injection | INTEGRATED_NOT_REQUALIFIED | Restart/replay/corruption negatives per boundary | Requalify against current baseline and full write-boundary inventory | 0/store fault recovery |
| Goal I — #59 Native concurrency lock/unknown outcome | INTEGRATED_NOT_REQUALIFIED | Same Adobe host rejects concurrent writes | Host concurrency and unknown-outcome qualification on supported transport | 1/native exclusive lock and recovery |
| Goal I — #60 Local private file backup/access/encryption | PARTIALLY_IMPLEMENTED | Restore, integrity, permissions tested | Verify exact permissions/encryption and recovery behavior on current environment | 0/privacy, backup and restore |
| Goal I — #61 External AI processing/consent/retention | INTEGRATED_NOT_REQUALIFIED | Separate documented user consent | Review current retention wording and provider/data minimization behavior | 0/AI privacy and retention contract; 7/optional AI |
| Goal I — #62 Vite warnings/chunk/maintenance | ACCEPTED_HISTORICAL | Warnings documented and safe fix measured | Current exact build status only if later requested; no rerun here | 0/build measurement and maintenance |
| Goal I — #63 README/design docs aligned with PR15 | ACCEPTED_HISTORICAL | Structural IDML behavior and native boundary accurate | Reconcile current docs for post-PR15 behavior if documentation pass requested | 0/docs alignment |
| Goal J — #64 Save designer corrections with source | NOT_IMPLEMENTED | Authorized, reversible and provenance-linked | Define event model and demonstrate reversible provenance | 3/reversible designer corrections; 7/learning |
| Goal J — #65 Improve archetype rank from corrections | NOT_IMPLEMENTED | Measured data source; no unsafe auto-learning | Approved training/evaluation method and human control | 7/optional learning from corrections |
| Goal J — #66 FolioWeave vs manual design benchmark | NOT_IMPLEMENTED | Blind comparative experiment recorded | Run approved controlled study with comparable task/sample | 6/manual comparative benchmark |
| Goal J — #67 Time/acceptance/overset/error KPIs | NOT_IMPLEMENTED | Before/after time and acceptance measured | Define and collect valid study measures | 6/production KPIs |
| Goal J — #68 Independent recommendations across issues/eras | BLOCKED_EXTERNAL | Held-out sample and designer decisions | Authorized multi-issue corpus plus blind design evaluation | 6/held-out external validation; 3/DNA |

## Swarm 52 finding IDs (47 domain + 5 synthesis)

All nine pinned `FINDINGS.json` files were retrieved in full through GitHub connector. Source PRs #64–#72 are drafts, not authoritative product changes. Their statuses/priorities below are the **report authors' labels**, not this architecture's adjudications or dispatch authorizations. Even `OBSERVED_CURRENT` and `CONFIRMED_DEFECT` are unverified here; reproduce, rule out supersession, validate applicability and get sign-off before scheduling implementation. `HISTORICAL`/ `UNVERIFIED` / `INFERRED` / `CONTRADICTED` must not become confirmed merely by inclusion. A finding may be accepted, rejected, superseded, deferred, or not reproducible, with evidence. Synthesis #09 is not five independent engineering defects. The original 55 research files were preserved in prior submission; publication-only remediations and 56-document publication do not prove research correctness. Seven critic score components missing, final Domain 09 status contradictory, source-work count not independently deduplicated, campaign-local evidence missing from PR, runtime isolation Owner-controlled. Native compatibility not tested.

Commit-pinned source index:

- [Package 01-problem-discovery — PR #64 FINDINGS.json](https://github.com/Centaurioun/FolioWeave/blob/06e45f67feb62e2f00c10e0cb84630b3a650342c/docs/research/swarm-audit-01/01-problem-discovery/FINDINGS.json), blob `958ddc68b64085b32df8a09c7e0a7d2ea43039b5` (6 IDs).
- [Package 02-improvement-discovery — PR #65 FINDINGS.json](https://github.com/Centaurioun/FolioWeave/blob/3a4e80c41899629590bd6a8b31673ba4293df0e9/docs/research/swarm-audit-01/02-improvement-discovery/FINDINGS.json), blob `064165e938df41eeaba2ae6a21deb507d5f52312` (5 IDs).
- [Package 03-innovation-discovery — PR #66 FINDINGS.json](https://github.com/Centaurioun/FolioWeave/blob/2d3f6e4be74a913faf892f58fe4cce6e27fe7597/docs/research/swarm-audit-01/03-innovation-discovery/FINDINGS.json), blob `db17bd2c19a8fcd56f0d586bef8be1cb41b681b7` (6 IDs).
- [Package 04-alternative-solutions — PR #67 FINDINGS.json](https://github.com/Centaurioun/FolioWeave/blob/6bb959d86c7cae2d42d84a560139a743147c1ee9/docs/research/swarm-audit-01/04-alternative-solutions/FINDINGS.json), blob `d2b12a2180cd6bbf37693cffc8ee9e8952ddbd87` (6 IDs).
- [Package 05-blind-spot-discovery — PR #68 FINDINGS.json](https://github.com/Centaurioun/FolioWeave/blob/ee12f9195899f17ee7d0f1ce65ab4b842b8845df/docs/research/swarm-audit-01/05-blind-spot-discovery/FINDINGS.json), blob `8ab4112a2840410f07939872439a7c4e90a29045` (8 IDs).
- [Package 06-quality-verification-gaps — PR #69 FINDINGS.json](https://github.com/Centaurioun/FolioWeave/blob/9a72307e2d96e7f6e1e7f4179cf1293dc847edb6/docs/research/swarm-audit-01/06-quality-verification-gaps/FINDINGS.json), blob `f542aef074f692402917b4b32742612676711e78` (6 IDs).
- [Package 07-simplification-tech-debt — PR #70 FINDINGS.json](https://github.com/Centaurioun/FolioWeave/blob/ff19cfbe9c2c5f89e64b0461e0fdbdad331f3f39/docs/research/swarm-audit-01/07-simplification-tech-debt/FINDINGS.json), blob `7cf204f02d1aa6334ed39454885080167502506e` (5 IDs).
- [Package 08-scientific-industry-research — PR #71 FINDINGS.json](https://github.com/Centaurioun/FolioWeave/blob/a5331c35bb970f556b220677beb1ae21970946c5/docs/research/swarm-audit-01/08-scientific-industry-research/FINDINGS.json), blob `6a42c3f261b81abf5d7d501bed1121e933ea2e37` (5 IDs).
- [Package 09-consolidated-assessment — PR #72 FINDINGS.json](https://github.com/Centaurioun/FolioWeave/blob/d633d228b422b926ec611535e9957fff2d9288c4/docs/research/swarm-audit-01/09-consolidated-assessment/FINDINGS.json), blob `b38b3daded33f2f042fbf486bf81ad9bc97dd2c8` (5 IDs).

### 01-problem-discovery

| Finding ID/title | Report type / status / priority | Route (H1/H2 scope) | Adjudication gate (proposal only) |
|---|---|---|---|
| FW-01-001: Offline IDML Story Composer uses regex-based XML parsing and rejects rich editorial markup | CONFIRMED_DEFECT / OBSERVED_CURRENT / P1 | 2/markup parser and fidelity | Reproduce supported/rejected classes before changing parser; safe refusal is not automatically a defect. |
| FW-01-002: Package test glob (tests/*.test.ts) silently excludes in-package regression tests | CONFIRMED_DEFECT / OBSERVED_CURRENT / P1 | 0/test discovery and baseline | Confirm omitted in-package tests; enable only verified intended test suites. |
| FW-01-003: Native InDesign compatibility, calibration, and live host transport remain unverified in baseline | SUSPECTED_DEFECT / HISTORICAL / P2 | 1/host qualification | Current host/transport unverified; separate historical receipt from current qualification. |
| FW-01-004: Monolithic server.ts (1,626 LOC) and src/App.tsx (1,035 LOC) increase change risk | IMPROVEMENT / OBSERVED_CURRENT / P2 | 0/module decomposition | After test-discovery gate; verify true boundaries. |
| FW-01-005: Lack of authorized real-magazine golden corpus blocks Design DNA calibration and benchmarks | RESEARCH_HYPOTHESIS / INFERRED / P2 | 6/corpus admission; 3/DNA | External authorization and representativeness gate. |
| FW-01-006: Seven open PRs and divergent local branches create integration drift against main | IMPROVEMENT / PRIMARY_SOURCE_SUPPORTED / P1 | 0/lineage reconciliation | Reconcile against current main; no PR closure or merge by implication. |

### 02-improvement-discovery

| Finding ID/title | Report type / status / priority | Route (H1/H2 scope) | Adjudication gate (proposal only) |
|---|---|---|---|
| FW-02-001: Decompose monolithic server.ts (1,626 lines, 48 routes) and App.tsx (1,035 lines) into domain-scoped modules | IMPROVEMENT / OBSERVED_CURRENT / P1 | 0/module decomposition | Deduplicate with FW-01-004, FW-07-001, FW-07-003 and avoid broad rewrites. |
| FW-02-002: Reconcile stale AGENTS.md instructions with current README.md, package.json, and persistent repository architecture | IMPROVEMENT / OBSERVED_CURRENT / P2 | 0/docs alignment | Compare actual AGENTS/README/config and revise only after verification. |
| FW-02-003: Add explicit FOLIOWEAVE_DATA_DIR / data-root preflight check to the read-only MCP STDIO entrypoint | IMPROVEMENT / OBSERVED_CURRENT / P2 | 0/MCP read-only reliability | Reproduce wrong/missing data root; no write capability. |
| FW-02-004: Expose recorded PID and read-only inspection diagnostics when acquireLocalDataLease hits EEXIST | IMPROVEMENT / OBSERVED_CURRENT / P2 | 0/store concurrency and diagnostics | Reproduce lease contention and preserve fail-closed behavior. |
| FW-02-005: Reconcile 7 open PRs (mostly on stale bases) and historical O-01..O-16 opportunities against current code | RESEARCH_HYPOTHESIS / HISTORICAL / P2 | 0/lineage reconciliation | Review 7 historical PRs and opportunities only; not current-state count. |

### 03-innovation-discovery

| Finding ID/title | Report type / status / priority | Route (H1/H2 scope) | Adjudication gate (proposal only) |
|---|---|---|---|
| FW-03-001: Native-Calibrated Page-Fit Feedback Tuple for Issue Planning | INNOVATION / INFERRED / P2 | 4/native fit calibration; 1/measurement | Hypothesis; prototype against contract and evaluate against native data. |
| FW-03-002: Explicit Drift-Threshold Sensitivity Bands for Design Era Partitioning | INNOVATION / OBSERVED_CURRENT / P2 | 3/era sensitivity | Model/threshold experiment; held-out corpus and designer review. |
| FW-03-003: Deterministic Structural-vs-Native Geometry Tolerance Manifest | RESEARCH_HYPOTHESIS / INFERRED / P2 | 1/geometry comparator; 3/calibration | Hypothesis; define tolerance/coordinate contract and validate live. |
| FW-03-004: Verified Bookmark-Map Sidecar Contract for Academic DOCX Field References | INNOVATION / OBSERVED_CURRENT / P1 | 2/reference fidelity | Verify field-reference cases; sidecar contract and negative paths. |
| FW-03-005: Single-Pass Wiring from DOCX Fidelity Compiler IR to Native Placement Ledger | IMPROVEMENT / OBSERVED_CURRENT / P1 | 2/native fidelity IR; 1/placement contract | Verify existing producer-consumer wiring; preserve source. |
| FW-03-006: Self-Contained Offline Verification Bundle for Native Proof Attestations | INNOVATION / OBSERVED_CURRENT / P2 | 5/proof attestation | Offline verification bundle design is candidate, not existing guarantee. |

### 04-alternative-solutions

| Finding ID/title | Report type / status / priority | Route (H1/H2 scope) | Adjudication gate (proposal only) |
|---|---|---|---|
| FW-04-001: Explicit No-Change Baseline Is Viable for Structural Pre-Flight, Not Native Typesetting | IMPROVEMENT / OBSERVED_CURRENT / P1 | 1/native scope; 0/baseline qualification | Keep structural preflight available as bounded fallback, not equivalent native output. |
| FW-04-002: Minimal FolioWeave-Owned Adapter vs. Nutria/Zach MCP Remains Unresolved Without Native Measurements | IMPROVEMENT / PRIMARY_SOURCE_SUPPORTED / P1 | 1/backend ADR | Benchmark comparable adapters only when authorized; current conditional AppleEvent decision remains unless disconfirmed. |
| FW-04-003: InDesign UXP-First Plugin Could Eliminate Local Express Server for Single-User Shops | INNOVATION / INFERRED / P2 | 7/optional UXP architecture research; 1/native ADR | Defer replacement; revisit only if bounded runner fails requirements. |
| FW-04-004: Typesetting Engine Alternatives (Typst, LaTeX, Paged.js, Vivliostyle, Scribus) Trade Native .indd Fidelity for Reproducibility | RESEARCH_HYPOTHESIS / UNVERIFIED / P2 | 7/optional typesetting alternatives | No proprietary-native parity claim; evaluate on explicit tradeoffs. |
| FW-04-005: JATS/XML-First Intermediate Representation Is a Stronger Long-Term Contract Than Direct DOCX-to-IDML Mapping | IMPROVEMENT / INFERRED / P2 | 7/optional JATS architecture; 2/IR seam | Do not force migration; compare contract/scope after existing fidelity. |
| FW-04-006: AGENTS.md Module Boundary Inventory Drifts From Current source/packages/ Layout | CONFIRMED_DEFECT / OBSERVED_CURRENT / P2 | 0/docs/module boundaries | Deduplicate with FW-02-002. |

### 05-blind-spot-discovery

| Finding ID/title | Report type / status / priority | Route (H1/H2 scope) | Adjudication gate (proposal only) |
|---|---|---|---|
| FW-05-001: No RTL/BiDi Script Support or Directionality Metadata | IMPROVEMENT / OBSERVED_CURRENT / P1 | 2/direction metadata; 4/RTL; 5/QC | Verify Turkish and RTL scope with Owner; retain explicit unsupported states. |
| FW-05-002: No Turkish Hyphenation, Justification, or Diacritic-Glyph Verification | IMPROVEMENT / OBSERVED_CURRENT / P1 | 4/Turkish typography; 5/QC | Real font/language/line-breaking evidence required. |
| FW-05-003: No PDF/UA, Tagged PDF, Alt-Text Export, or Automated WCAG Contrast Verification | IMPROVEMENT / OBSERVED_CURRENT / P1 | 5/accessibility proof | Verify publication target scope; structural UI accessibility differs from PDF/UA. |
| FW-05-004: No CMYK/Pantone/ICC Color Space, Bleed, Slug, or Overprint Preflight | IMPROVEMENT / OBSERVED_CURRENT / P1 | 5/production print preflight | Confirm requested print profile; do not promise blanket conformance. |
| FW-05-005: No Font Licensing, EULA, or fsType Embedding-Permission Governance | IMPROVEMENT / OBSERVED_CURRENT / P2 | 5/font rights and embedding | Policy/permissions evidence required, legal review if necessary. |
| FW-05-006: Composer Fails Closed on Tables, Footnotes, Hyperlinks, Nested Objects, and Partial Inline Runs | IMPROVEMENT / OBSERVED_CURRENT / P1 | 2/content fidelity | Overlap FW-01-001; intentional refusal stays until verified supported path. |
| FW-05-007: No Multi-Format Publishing Targets (EPUB, HTML5, JATS XML, LaTeX/BibTeX/CSL) or Academic Identifiers (DOI/ORCID) | IMPROVEMENT / OBSERVED_CURRENT / P2 | 7/optional multiformat and identifiers | Conditional product scope; no new output promise. |
| FW-05-008: Single-User Local-Only Trust Boundary Without Application-Layer Encryption or Multi-User RBAC | IMPROVEMENT / OBSERVED_CURRENT / P2 | 0/local security; 7/optional multi-user | Do not infer multi-user requirement from local-only design; threat model first. |

### 06-quality-verification-gaps

| Finding ID/title | Report type / status / priority | Route (H1/H2 scope) | Adjudication gate (proposal only) |
|---|---|---|---|
| FW-06-001: LocalArtifactStore.audit() omits the report object directory | CONFIRMED_DEFECT / OBSERVED_CURRENT / P2 | 0/artifact audit; 5/QC | Reproduce missing report objects; audit negative tests. |
| FW-06-002: LocalPairing.pair() lacks per-client rate limiting, expired-session sweeping, and input type guard | CONFIRMED_DEFECT / OBSERVED_CURRENT / P3 | 0/pairing security | Reproduce API threat cases and define security policy. |
| FW-06-003: Application-layer backup encryption and manifest signing are not implemented | IMPROVEMENT / PRIMARY_SOURCE_SUPPORTED / P1 | 0/backup and integrity | Verify backup threat model and current protections; signing/key lifecycle requires decision. |
| FW-06-004: Native InDesign compatibility, host identity, and same-host write exclusion remain unverified | RESEARCH_HYPOTHESIS / PRIMARY_SOURCE_SUPPORTED / P1 | 1/host lock and qualification | No native evidence accepted; overlap FW-01-003, FW-09-002. |
| FW-06-005: Single-process, cooperative local-filesystem locking excludes multi-process and network writers | IMPROVEMENT / OBSERVED_CURRENT / P2 | 0/store locking; 1/native lock | Current process/network limits; expand only if target deployment requires. |
| FW-06-006: Conditional Gemini AI consent is a same-origin local HTTP assertion rather than strong authentication | IMPROVEMENT / OBSERVED_CURRENT / P2 | 0/AI consent and auth; 7/optional AI | Validate data boundaries; do not assume local same-origin is human authentication. |

### 07-simplification-tech-debt

| Finding ID/title | Report type / status / priority | Route (H1/H2 scope) | Adjudication gate (proposal only) |
|---|---|---|---|
| FW-07-001: Monolithic server.ts composition root mixes routing, uploads, dev hosting, and domain orchestration | IMPROVEMENT / OBSERVED_CURRENT / P1 | 0/module decomposition | Deduplicate monolith cluster after safety net. |
| FW-07-002: Inconsistent package boundaries: only 2 of 10 packages/* directories declare a package.json | IMPROVEMENT / OBSERVED_CURRENT / P1 | 0/package boundaries | Confirm architecture intent before adding package manifests. |
| FW-07-003: Oversized monolithic barrel and god modules concentrate unrelated responsibilities | IMPROVEMENT / OBSERVED_CURRENT / P2 | 0/module decomposition | Combine related refactors under exclusive writer/cohort contracts. |
| FW-07-004: Proliferation of 5 side-by-side UXP native-inspector plugin bundles and a 1,133-line ExtendScript runtime | IMPROVEMENT / OBSERVED_CURRENT / P2 | 1/native runtime inventory; 7/UXP alternatives | Preserve alternatives; assess maintenance cost without deleting history. |
| FW-07-005: Documentation sprawl: 114 files under source/docs/ mix active specs with dated point-in-time reviews | IMPROVEMENT / OBSERVED_CURRENT / P3 | 0/docs alignment | Classify active normative vs historical; do not delete evidence. |

### 08-scientific-industry-research

| Finding ID/title | Report type / status / priority | Route (H1/H2 scope) | Adjudication gate (proposal only) |
|---|---|---|---|
| FW-08-001: IDML is a proprietary Adobe open XML package specification, not an ISO standard, with no native PDF/INDD rendering outside InDesign | IMPROVEMENT / OBSERVED_CURRENT / P1 | 1/native format scope; 0/docs | Check technical claims against official sources; structural IDML not native rendering. |
| FW-08-002: Adobe InDesign UXP DOM versioning (require('indesign')) supersedes legacy ExtendScript/CEP | IMPROVEMENT / OBSERVED_CURRENT / P2 | 7/optional UXP architecture; 1/backend ADR | Verify version/runtime claims; no auto-migration or implied deprecation date. |
| FW-08-003: Print/accessibility standards have moved to PDF 2.0 via PDF/X-6 (ISO 15930-9) and PDF/UA-2 (ISO 14289-2) | IMPROVEMENT / OBSERVED_CURRENT / P2 | 5/print and accessibility target profiles | Validate target standards/revision; no automatic certification. |
| FW-08-004: Scholarly XML publishing uses ANSI/NISO Z39.96-2024 (JATS 1.4) while authoring uses ISO/IEC 29500 (OOXML) | INNOVATION / OBSERVED_CURRENT / P2 | 7/optional JATS architecture; 2/content contract | Verify standard/version and interoperability needs. |
| FW-08-005: Modern programmable typesetting (CSS Paged Media / Paged.js, Typst, Knuth-Plass) offers open alternatives to proprietary preview | RESEARCH_HYPOTHESIS / PRIMARY_SOURCE_SUPPORTED / P3 | 7/optional alternative typesetting; 4/fit research | No native parity claim; compare on representative fixtures. |

### 09-consolidated-assessment

| Finding ID/title | Report type / status / priority | Route (H1/H2 scope) | Adjudication gate (proposal only) |
|---|---|---|---|
| FW-09-001: Test-glob exclusion (FW-01-002) must be fixed before monolithic refactoring (FW-02-001, FW-07-001, FW-07-003) | IMPROVEMENT / HISTORICAL / P1 | 0/test safety then decomposition | Synthesis of prior IDs; no new defect count; confirm test-discovery reproduction. |
| FW-09-002: Native Adobe InDesign compatibility, calibration, and write exclusion remain empirically untested across four domains | RESEARCH_HYPOTHESIS / UNVERIFIED / P2 | 1/native host and geometry | Synthesis; empirical qualification separate. |
| FW-09-003: Documentation and PR lineage drift require explicit overlap merging (FW-02-002 <-> FW-04-006) and supersession tracking (PR #45 supersedes PR #43) | IMPROVEMENT / HISTORICAL / P2 | 0/docs and PR lineage | Synthesis; proposed PR #45/#43 supersession wording must be rechecked against atomic #50 integration. |
| FW-09-004: Local security, locking, and audit-completeness gaps require bounded hardening before multi-user or automated exposure | IMPROVEMENT / HISTORICAL / P2 | 0/security and audit; 1/native lock | Synthesis; bounded local hardening separate from optional remote/multi-user. |
| FW-09-005: Historical Domain 09 final-verification statements conflict; publication assessment is unresolved | IMPROVEMENT / CONTRADICTED / P2 | 0/research adjudication | Contradiction remains unresolved; not an engineering defect or accepted gate. |


## Deduplication and disposition policy

- Test discovery (FW-01-002/FW-09-001) is a **candidate prerequisite** for monolith refactor; confirm the exclusion first. Existing baseline qualification is independently required regardless of finding disposition.
- Modularization cluster FW-01-004/FW-02-001/FW-07-001/FW-07-002/FW-07-003 shares contracts and tests; partition writers by module, serialize changes to shared entrypoints and barrels. No one-to-one PR-per-finding assumption.
- Native gap FW-01-003/FW-04-001/FW-04-002/FW-06-004/FW-08-001/FW-09-002 meets roadmap #01–09, #11, #33, #35–45, #49–50, #59. Separate host qualification, native identity, approval, mutation, output proof and human acceptance. Historical execution ≠ current safe native workflow.
- Fidelity cluster FW-01-001/FW-03-004/FW-03-005/FW-05-006 meets roadmap #23–30; explicit refusal remains safe until the class is implemented and qualified. Optional alternative formats/JATS are not forced changes to the contract.
- Corpus and design cluster FW-01-005/FW-03-002/FW-03-003 meets #10–22, #32–33, #38, #64–68. Owner supplies rights-cleared references privately; synthetic contracts can proceed but held-out measurements and final acceptance cannot.
- Security and artifact cluster FW-02-003/FW-02-004/FW-05-008/FW-06-001–006/FW-09-004 meets #09, #54–61. Keep local single-user authority as baseline; broader deployment requires explicit product decision, threat model and qualification. Do not auto-grant native writes.
- Docs and lineage cluster FW-01-006/FW-02-002/FW-02-005/FW-04-006/FW-07-005/FW-09-003 meets #63 and every stale PR disposition. Existing PRs stay untouched under this PR's scope.
- FW-09-005 is a provenance issue; preserve contradiction. No fabricated final-gate pass, no repeated Swarm required.

## Coverage receipt

68/68 legacy row IDs and 52/52 Swarm finding IDs represented once as primary records. Multiple routes are declared explicitly; no counts are aggregated into a product-completion percentage. This crosswalk does not authorize a finding as a new mandatory feature, indicate native or application execution, or close any original task. A proposed route unrepresented by an existing executable H2 must be explicitly parked or added as a revised DAG node, with constraints and approval; never silently omit it.


## Exact scheduling ownership crosswalk
Each original ID has one primary H2 and accountable terminal H3; other routes above are contextual dependencies, not duplicated work. The primary H3 must issue a disposition (existing equivalent, verified issue, conditional/blocked, deferred, rejected or split with linked child ID). No implied release.

| Source ID | Primary H2 | Accountable H3 |
|---|---|---|
| Roadmap #01 | FW-1.6 | FW-1.6.1 |
| Roadmap #02 | FW-1.6 | FW-1.6.1 |
| Roadmap #03 | FW-1.4 | FW-1.4.2 |
| Roadmap #04 | FW-1.1 | FW-1.1.2 |
| Roadmap #05 | FW-1.1 | FW-1.1.2 |
| Roadmap #06 | FW-1.5 | FW-1.5.1 |
| Roadmap #07 | FW-1.6 | FW-1.6.1 |
| Roadmap #08 | FW-1.6 | FW-1.6.1 |
| Roadmap #09 | FW-1.4 | FW-1.4.2 |
| Roadmap #10 | FW-3.2 | FW-3.2.1 |
| Roadmap #11 | FW-3.4 | FW-3.4.2 |
| Roadmap #12 | FW-6.1 | FW-6.1.1 |
| Roadmap #13 | FW-3.2 | FW-3.2.1 |
| Roadmap #14 | FW-5.4 | FW-5.4.2 |
| Roadmap #15 | FW-3.2 | FW-3.2.1 |
| Roadmap #16 | FW-3.3 | FW-3.3.1 |
| Roadmap #17 | FW-3.4 | FW-3.4.2 |
| Roadmap #18 | FW-3.5 | FW-3.5.1 |
| Roadmap #19 | FW-3.5 | FW-3.5.1 |
| Roadmap #20 | FW-3.4 | FW-3.4.2 |
| Roadmap #21 | FW-3.4 | FW-3.4.2 |
| Roadmap #22 | FW-3.5 | FW-3.5.1 |
| Roadmap #23 | FW-2.2 | FW-2.2.1 |
| Roadmap #24 | FW-2.3 | FW-2.3.2 |
| Roadmap #25 | FW-2.4 | FW-2.4.2 |
| Roadmap #26 | FW-2.4 | FW-2.4.2 |
| Roadmap #27 | FW-2.5 | FW-2.5.1 |
| Roadmap #28 | FW-2.3 | FW-2.3.2 |
| Roadmap #29 | FW-4.3 | FW-4.3.1 |
| Roadmap #30 | FW-2.6 | FW-2.6.1 |
| Roadmap #31 | FW-4.4 | FW-4.4.2 |
| Roadmap #32 | FW-4.4 | FW-4.4.2 |
| Roadmap #33 | FW-4.6 | FW-4.6.1 |
| Roadmap #34 | FW-4.4 | FW-4.4.2 |
| Roadmap #35 | FW-4.2 | FW-4.2.1 |
| Roadmap #36 | FW-4.2 | FW-4.2.1 |
| Roadmap #37 | FW-4.5 | FW-4.5.1 |
| Roadmap #38 | FW-4.6 | FW-4.6.1 |
| Roadmap #39 | FW-5.4 | FW-5.4.2 |
| Roadmap #40 | FW-5.4 | FW-5.4.2 |
| Roadmap #41 | FW-5.4 | FW-5.4.2 |
| Roadmap #42 | FW-5.4 | FW-5.4.2 |
| Roadmap #43 | FW-5.1 | FW-5.1.1 |
| Roadmap #44 | FW-5.4 | FW-5.4.2 |
| Roadmap #45 | FW-5.6 | FW-5.6.1 |
| Roadmap #46 | FW-4.5 | FW-4.5.1 |
| Roadmap #47 | FW-4.5 | FW-4.5.1 |
| Roadmap #48 | FW-3.5 | FW-3.5.1 |
| Roadmap #49 | FW-1.5 | FW-1.5.1 |
| Roadmap #50 | FW-1.5 | FW-1.5.1 |
| Roadmap #51 | FW-6.2 | FW-6.2.1 |
| Roadmap #52 | FW-7.2 | FW-7.2.1 |
| Roadmap #53 | FW-7.2 | FW-7.2.1 |
| Roadmap #54 | FW-0.9 | FW-0.9.1 |
| Roadmap #55 | FW-7.2 | FW-7.2.1 |
| Roadmap #56 | FW-7.2 | FW-7.2.1 |
| Roadmap #57 | FW-7.2 | FW-7.2.1 |
| Roadmap #58 | FW-0.8 | FW-0.8.1 |
| Roadmap #59 | FW-1.4 | FW-1.4.2 |
| Roadmap #60 | FW-0.8 | FW-0.8.1 |
| Roadmap #61 | FW-0.8 | FW-0.8.1 |
| Roadmap #62 | FW-0.9 | FW-0.9.1 |
| Roadmap #63 | FW-0.7 | FW-0.7.1 |
| Roadmap #64 | FW-3.5 | FW-3.5.1 |
| Roadmap #65 | FW-7.2 | FW-7.2.1 |
| Roadmap #66 | FW-6.5 | FW-6.5.1 |
| Roadmap #67 | FW-6.5 | FW-6.5.1 |
| Roadmap #68 | FW-6.4 | FW-6.4.2 |
| FW-01-001 | FW-2.2 | FW-2.2.1 |
| FW-01-002 | FW-0.3 | FW-0.3.2 |
| FW-01-003 | FW-1.6 | FW-1.6.1 |
| FW-01-004 | FW-0.7 | FW-0.7.1 |
| FW-01-005 | FW-6.1 | FW-6.1.1 |
| FW-01-006 | FW-0.6 | FW-0.6.1 |
| FW-02-001 | FW-0.7 | FW-0.7.1 |
| FW-02-002 | FW-0.7 | FW-0.7.1 |
| FW-02-003 | FW-0.9 | FW-0.9.1 |
| FW-02-004 | FW-0.8 | FW-0.8.1 |
| FW-02-005 | FW-0.6 | FW-0.6.1 |
| FW-03-001 | FW-4.6 | FW-4.6.1 |
| FW-03-002 | FW-3.4 | FW-3.4.2 |
| FW-03-003 | FW-3.4 | FW-3.4.2 |
| FW-03-004 | FW-2.4 | FW-2.4.2 |
| FW-03-005 | FW-2.6 | FW-2.6.1 |
| FW-03-006 | FW-5.3 | FW-5.3.1 |
| FW-04-001 | FW-1.1 | FW-1.1.2 |
| FW-04-002 | FW-1.1 | FW-1.1.2 |
| FW-04-003 | FW-7.1 | FW-7.1.1 |
| FW-04-004 | FW-7.1 | FW-7.1.1 |
| FW-04-005 | FW-7.1 | FW-7.1.1 |
| FW-04-006 | FW-0.7 | FW-0.7.1 |
| FW-05-001 | FW-4.3 | FW-4.3.1 |
| FW-05-002 | FW-4.3 | FW-4.3.1 |
| FW-05-003 | FW-5.4 | FW-5.4.2 |
| FW-05-004 | FW-5.4 | FW-5.4.2 |
| FW-05-005 | FW-5.4 | FW-5.4.2 |
| FW-05-006 | FW-2.3 | FW-2.3.2 |
| FW-05-007 | FW-7.5 | FW-7.5.1 |
| FW-05-008 | FW-0.8 | FW-0.8.1 |
| FW-06-001 | FW-5.3 | FW-5.3.1 |
| FW-06-002 | FW-0.8 | FW-0.8.1 |
| FW-06-003 | FW-0.8 | FW-0.8.1 |
| FW-06-004 | FW-1.4 | FW-1.4.2 |
| FW-06-005 | FW-0.8 | FW-0.8.1 |
| FW-06-006 | FW-0.8 | FW-0.8.1 |
| FW-07-001 | FW-0.7 | FW-0.7.1 |
| FW-07-002 | FW-0.7 | FW-0.7.1 |
| FW-07-003 | FW-0.7 | FW-0.7.1 |
| FW-07-004 | FW-1.1 | FW-1.1.2 |
| FW-07-005 | FW-0.7 | FW-0.7.1 |
| FW-08-001 | FW-1.1 | FW-1.1.2 |
| FW-08-002 | FW-7.1 | FW-7.1.1 |
| FW-08-003 | FW-5.4 | FW-5.4.2 |
| FW-08-004 | FW-7.1 | FW-7.1.1 |
| FW-08-005 | FW-7.1 | FW-7.1.1 |
| FW-09-001 | FW-0.3 | FW-0.3.2 |
| FW-09-002 | FW-1.6 | FW-1.6.1 |
| FW-09-003 | FW-0.6 | FW-0.6.1 |
| FW-09-004 | FW-0.8 | FW-0.8.1 |
| FW-09-005 | FW-0.2 | FW-0.2.1 |
