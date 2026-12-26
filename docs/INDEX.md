# FolioWeave Documentation Index (`docs/INDEX.md`)

This index catalogs **active engineering contracts and operational specifications** separately from **point-in-time historical reviews, integration checkpoints, planning specs, and roadmaps**. Historical documents are preserved read-only for provenance and audit traceability; they must not be treated as proof of unverified runtime behavior or supersede [AGENTS.md](../AGENTS.md).

---

## 1. Active Contracts, Specifications & Security Boundaries

### Root Project Contracts
| Document | Role | Authority / Notes |
|---|---|---|
| [AGENTS.md](../AGENTS.md) | Root engineering & agent contract | Authoritative non-negotiable invariants, 10-package & server module boundaries, `bun@1.4.0` commands, and Stage 0/local research rules. |
| [README.md](../README.md) | Turkish workspace overview & runbook | User-facing capabilities, honest native InDesign disclosure (`TEST EDİLMEDİ`), security limits, and local run/test commands. |
| [DESIGN.md](../DESIGN.md) | Application UI design contract | Governs the FolioWeave editorial workbench React/Tailwind UI (NOT imported magazine Design DNA). |

### Security & Operational Policies
| Document | Role | Scope |
|---|---|---|
| [docs/security/local-data-protection.md](security/local-data-protection.md) | Local backup, restore & AI privacy policy | Cold data-root lease, durable store policy (`projects-v1`, `artifacts-v1`, `native-jobs-v1`), volume encryption policy, and conditional minimized Gemini disclosure. |
| [docs/security/mcp-services.md](security/mcp-services.md) | Read-only STDIO MCP trust boundary | Scope and fail-closed caps (`100` projects / `200` files / `100` plans) for `bun run mcp:stdio` (`list_projects`, `get_project_overview`). |
| [docs/security/offline-proof-bundle-risk-waiver.md](security/offline-proof-bundle-risk-waiver.md) | Temporary risk-acceptance waiver for `verifyOfflineProofBundle` | Documents 4 unmitigated trust-boundary bypasses at HEAD `c6e644f`, prohibits using `verifyOfflineProofBundle` to enforce Invariant 4 or gate print release until Option 1 or Option 2 is implemented. |

### Active Workflows & Package Designs
| Document | Role | Scope |
|---|---|---|
| [docs/workflows/local-research-workspace.md](workflows/local-research-workspace.md) | Stage 0 local research workspace playbook | Git ignore rules, `.local/` topology, and stage boundaries for external research inputs. |
| [docs/workflows/story-structural-qc-limitation.md](workflows/story-structural-qc-limitation.md) | Story structural QC operator limitation | Post-#153 Story child allowlist (`ParagraphStyleRange`, `Properties`, `StoryPreference`, `InCopyExportOption`), source-vs-output metadata skeleton QC (`QC_STORY_METADATA_CHANGED`), rejected non-allowlisted Story children (`QC_UNSUPPORTED_STORY_STRUCTURE`), and structural-only `nativeLayoutVerified: false` boundaries. |
| [docs/designs/package2-story-flow.md](designs/package2-story-flow.md) | Story Flow package design | Design boundary for `packages/story-flow` read-only graph analysis and hypothetical continuation planning. |

### Active Orchestration & Frozen Contract Ledger (`docs/orchestration/`)
| Run / Task | Key Artifacts | Purpose |
|---|---|---|
| `FW-0.2.1` | [SWARM-AND-ROADMAP-CLOSURE-RECEIPT.md](orchestration/runs/FW-H0-RUN-20261223-01/FW-0.2.1/SWARM-AND-ROADMAP-CLOSURE-RECEIPT.md) · [SWARM-AND-ROADMAP-RECONCILIATION-v1.json](orchestration/runs/FW-H0-RUN-20261223-01/FW-0.2.1/SWARM-AND-ROADMAP-RECONCILIATION-v1.json) | Formal reconciliation of all 52 Swarm findings (`FW-01-001`..`FW-09-005`) and 68 roadmap rows against `main`. |
| `FW-0.4.2` | [CONTRACT-QUALIFICATION.md](orchestration/runs/FW-H0-RUN-20261223-01/FW-0.4.2/CONTRACT-QUALIFICATION.md) · [CONTRACT-MATRIX.json](orchestration/runs/FW-H0-RUN-20261223-01/FW-0.4.2/CONTRACT-MATRIX.json) · [CONTRACT-GAP-REGISTER.md](orchestration/runs/FW-H0-RUN-20261223-01/FW-0.4.2/CONTRACT-GAP-REGISTER.md) · [COMPATIBILITY-EVIDENCE.md](orchestration/runs/FW-H0-RUN-20261223-01/FW-0.4.2/COMPATIBILITY-EVIDENCE.md) · `edges/*.json` | Frozen producer–consumer contract descriptors, canonical `schemaFingerprint`s, paired receipts, and registered contract gaps. |
| `FW-0.6.1` | [PR-LINEAGE-DISPOSITION-v1.md](orchestration/runs/FW-H0-RUN-20261223-01/FW-0.6.1/PR-LINEAGE-DISPOSITION-v1.md) · [PR-LINEAGE-MATRIX-v1.json](orchestration/runs/FW-H0-RUN-20261223-01/FW-0.6.1/PR-LINEAGE-MATRIX-v1.json) | Read-only triage of legacy PRs and opportunities `O-01`..`O-16`. |
| `FW-1.1.2` | [CONTRACT-GROUP-01-DISPOSITION.md](orchestration/runs/FW-H0-RUN-20261223-01/FW-1.1.2/CONTRACT-GROUP-01-DISPOSITION.md) · [AUTHORITY-LIFECYCLE-THREAT-DESIGN.md](orchestration/runs/FW-H0-RUN-20261223-01/FW-1.1.2/AUTHORITY-LIFECYCLE-THREAT-DESIGN.md) · [CANONICALIZATION-SPEC-v1.md](orchestration/runs/FW-H0-RUN-20261223-01/FW-1.1.2/CANONICALIZATION-SPEC-v1.md) · [CONTRACT-RECEIPT-v1.md](orchestration/runs/FW-H0-RUN-20261223-01/FW-1.1.2/CONTRACT-RECEIPT-v1.md) · [EXECUTION-RECEIPT-v2.md](orchestration/runs/FW-H0-RUN-20261223-01/FW-1.1.2/EXECUTION-RECEIPT-v2.md) | Native authority lifecycle threat qualification and `NC01–NC10` test vectors (`C:FW-0.4.2>FW-1.1.2`). |
| `FW-1.3.1` | [CONTRACT-RECEIPT-v1.md](orchestration/runs/FW-H0-RUN-20261223-01/FW-1.3.1/CONTRACT-RECEIPT-v1.md) · [CANONICALIZATION-SPEC-v1.md](orchestration/runs/FW-H0-RUN-20261223-01/FW-1.3.1/CANONICALIZATION-SPEC-v1.md) · [CRASH-WINDOW-RECOVERY-TABLE.md](orchestration/runs/FW-H0-RUN-20261223-01/FW-1.3.1/CRASH-WINDOW-RECOVERY-TABLE.md) · [OPTIONS-ABC-EVALUATION.md](orchestration/runs/FW-H0-RUN-20261223-01/FW-1.3.1/OPTIONS-ABC-EVALUATION.md) | Approval-consumption preflight and crash-window recovery specification (`C:FW-0.4.2>FW-1.3.1`). |

---

## 2. Point-in-Time Historical Records (Preserved Read-Only)

These documents reflect dated snapshots, research assessments, or pre-implementation planning packets. They are retained intact for traceability and **do not** override current code, tests, or `AGENTS.md`.

### Integration Checkpoint Records (`docs/integration/`, 2026-11-07)
- [design-dna-2026-11-07.md](integration/design-dna-2026-11-07.md) — Package 5 Design DNA geometry/provenance consolidation.
- [docx-fidelity-2026-11-07.md](integration/docx-fidelity-2026-11-07.md) — Atomic DOCX fidelity integration checkpoint.
- [issue-planning-2026-11-07.md](integration/issue-planning-2026-11-07.md) — Issue planner integration checkpoint.
- [pr-consolidation-2026-11-07.md](integration/pr-consolidation-2026-11-07.md) — PR consolidation workspace checkpoint.
- [readonly-mcp-2026-11-07.md](integration/readonly-mcp-2026-11-07.md) — Read-only STDIO MCP integration record.
- [reliability-ux-2026-11-07.md](integration/reliability-ux-2026-11-07.md) — Reliability, backup, AI consent, and editorial recovery checkpoint.

### Independent Reviews & Research Evaluations (`docs/reviews/`)
- **2026-10-23 Baseline Audit & Research:**
  - [2026-10-23-review-index.md](reviews/2026-10-23-review-index.md) — Index for defects/gaps (`D-01`..`D-18`), opportunities (`O-01`..`O-16`), external research, and 6-cycle decisions.
  - [2026-10-23-defects-gaps-risk-register.md](reviews/2026-10-23-defects-gaps-risk-register.md), [2026-10-23-improvement-opportunities.md](reviews/2026-10-23-improvement-opportunities.md), [2026-10-23-external-projects-and-design-md-research.md](reviews/2026-10-23-external-projects-and-design-md-research.md), [2026-10-23-six-cycle-refinement-and-decisions.md](reviews/2026-10-23-six-cycle-refinement-and-decisions.md)
  - [2026-10-23-triple-six-cycle-refinement.md](reviews/2026-10-23-triple-six-cycle-refinement.md) & [2026-10-23-native-plan-six-cycle-review.md](reviews/2026-10-23-native-plan-six-cycle-review.md)
  - [2026-10-23-integration-evaluation/README.md](reviews/2026-10-23-integration-evaluation/README.md) — 12 external candidate evaluations (`candidates/01..12`), decision matrix, and source ledger.
- **2026-10-25 / 2026-10-26 Goal & Phase Reviews:**
  - [phase-a-six-cycle.md](reviews/phase-a-six-cycle.md), [phase-a5-verification-report.md](reviews/phase-a5-verification-report.md)
  - [2026-10-25-editable-issue-composer-six-cycle-review.md](reviews/2026-10-25-editable-issue-composer-six-cycle-review.md), [2026-10-25-consolidated-native-integration-milestone.md](reviews/2026-10-25-consolidated-native-integration-milestone.md), [2026-10-25-g1-native-readonly-oracle-closeout.md](reviews/2026-10-25-g1-native-readonly-oracle-closeout.md)
  - [2026-10-25-goal-a3-4-idml-host-identity.md](reviews/2026-10-25-goal-a3-4-idml-host-identity.md), [2026-10-25-goal-a3-5-zero-document-host-discovery.md](reviews/2026-10-25-goal-a3-5-zero-document-host-discovery.md), [2026-10-25-goal-a3-controlled-indesign-pilot-readiness.md](reviews/2026-10-25-goal-a3-controlled-indesign-pilot-readiness.md)
  - [2026-10-25-goal-b-geometry/README.md](reviews/2026-10-25-goal-b-geometry/README.md), [2026-10-25-goal-d-docx-fidelity-eight-cycles.md](reviews/2026-10-25-goal-d-docx-fidelity-eight-cycles.md), [2026-10-26-goal-d-docx-media-six-cycle-review.md](reviews/2026-10-26-goal-d-docx-media-six-cycle-review.md)
  - [2026-10-25-goal-g-editorial-ux/README.md](reviews/2026-10-25-goal-g-editorial-ux/README.md), [2026-10-25-goal-g2-editorial-e2e.md](reviews/2026-10-25-goal-g2-editorial-e2e.md), [2026-10-25-goal-i-reliability-review.md](reviews/2026-10-25-goal-i-reliability-review.md), [2026-10-25-native-adapter-comparison.md](reviews/2026-10-25-native-adapter-comparison.md)
  - `docs/reviews/goal-a/` (`a01r-root-cause-recovery.md`, `task-01-report.md`, `task-02-report.md`)

### Planning Specs, Implementation Plans & Reports (`docs/superpowers/`)
- [docs/superpowers/README.md](superpowers/README.md) — Explicitly marked **planning material only** (Gate `G0–G6B` summary and launch policy).
- `docs/superpowers/specs/*` — Dated feature design specs (`2026-10-23` through `2026-11-07`).
- `docs/superpowers/plans/*` — Dated gated implementation plans and owner authorization packets.
- `docs/superpowers/reviews/*` — Dated security and preflight reviews (`goal-a3-5`, `goal-f`).
- `docs/superpowers/reports/*` — Dated Goal I (`#59`, `#60a`, `#60b`, `#60c`, `#61`, local data protection) point-in-time reports.

### Historical Roadmap Snapshots (`docs/roadmap/`)
- [FolioWeave_Roadmap_2026-10-26.json](roadmap/FolioWeave_Roadmap_2026-10-26.json) — 68-row baseline snapshot (`referenceMainSha: 1ab5b96a`).
- [FolioWeave_Roadmap_2026-11-07.json](roadmap/FolioWeave_Roadmap_2026-11-07.json) — 2026-11-07 roadmap snapshot (`referenceMainSha: ab938f99`).

---

## 3. Precedence & Maintenance Rules

1. **Code & Tests Over Historical Plans**: When a point-in-time file under `docs/reviews/`, `docs/superpowers/`, `docs/integration/`, or `docs/roadmap/` differs from `packages/*`, `src/*`, or `tests/*`, verify against the live repository source and [SWARM-AND-ROADMAP-CLOSURE-RECEIPT.md](orchestration/runs/FW-H0-RUN-20261223-01/FW-0.2.1/SWARM-AND-ROADMAP-CLOSURE-RECEIPT.md).
2. **No Silent Deletion**: Historical reviews, plans, and roadmap snapshots remain preserved in place for audit lineage.
3. **No Inflated Native Claims**: Native Adobe InDesign execution remains gated/untested offline unless an explicit verified execution receipt says otherwise.
