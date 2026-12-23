# Problem Register

## P-001 — Projectless thread default directory

- **Symptom:** initial Builder A and verifier turns ran in generated Codex output folders rather than their assigned Git worktrees.
- **Evidence:** initial `git rev-parse` failed before any write; both threads returned a no-write stop.
- **Affected scope:** first turn of each thread only.
- **Root cause:** projectless `create_thread` selected an output directory as its execution cwd; prompt did not require an explicit `cd` before identity checks.
- **Repair:** sent direct follow-up messages instructing explicit `cd`, exact worktree/branch/commit/tree checks, and fail-closed behavior.
- **Recovery evidence:** both subsequent worktree checks succeeded; Builder A then wrote only its own receipt; verifier continued read-only.
- **Disposition:** recovered. Keep explicit `cd` in future projectless thread prompts.

## P-002 — First execution intervals did not overlap

- **Symptom:** the first Builder B and Builder A 12-second intervals were sequential.
- **Evidence:** B ended 11:40:14.575 UTC; A started 11:40:23.108 UTC.
- **Repair:** both Builders received simultaneous second-round requests for one 30-second interval and append-only updates to their existing unique receipts.
- **Disposition:** Q05 evidence now shows 29.241 seconds of observed overlap, pending verifier confirmation.

## P-003 — Controlled interruption capability absent

- **Symptom:** current app tool inventory exposes create, send, read, wait, handoff, and worktree operations but no dedicated native thread cancel/interrupt operation.
- **Impact:** controlled interruption and recovery cannot be safely exercised with the supported discovered surface.
- **Disposition:** Q09 unqualified; do not use a handoff or unrelated operation as a substitute.

## P-004 — Proposal commit is separate from product baseline

- **Symptom:** PR #73 proposal commit is not present in the original canonical local object store.
- **Repair:** pinned proposal blobs were retrieved through the authorized GitHub API and each of the nine named files was inspected; exact commit/tree verified.
- **Disposition:** proposal remains a read-only architecture reference; product baseline remains remote main at the separate exact pin.

## P-005 — Lifecycle controls remain unqualified

- **Symptom:** worker turn completion can be observed, but no safe worker resource release, global cooperative pause, or controller succession procedure was verified; no dedicated general thread cancellation API was found.
- **Evidence:** Lane A native read-only review of `list_threads`, `wait_threads`, and exposed thread operations; no stop/cancel action was invoked.
- **Impact:** do not report Q08 lifecycle closure or Q09 cancellation recovery. A completed turn does not prove subprocess quiescence.
- **Disposition:** keep Q08-A/B/C/D separate, preserve unsupported forced cancellation, and define only cooperative checkpoint/dispatch controls. No unsafe cancellation attempt.

## P-006 — Baseline test command omits an in-package regression test

- **Symptom:** `tests/*.test.ts` does not match `packages/design-dna/src/correctness-regression.test.ts`.
- **Evidence:** static package-script and file inventory in Lane B; 99 root test matches, one identified in-package test, four separately configured E2E specs.
- **Impact:** default test command under-discovers package-level coverage. No current test case was run and no count is claimed as a passing result.
- **Disposition:** record FW-01-002 as a static discovery defect; defer product source correction to a separate release. Historical 704/24 values are not current execution evidence.

## P-007 — Shared lab clone root has staged tracked deletions

- **Symptom:** lab shared clone root at the exact product baseline reports many staged deletions; linked task worktrees remain at their separate expected refs.
- **Evidence:** read-only `git status --short --branch` in the shared root; `git worktree list --porcelain` confirmed distinct worktree paths. The state is not explained.
- **Impact:** shared clone root is not safe for task work. No worker was directed to write there.
- **Disposition:** preserve state. No `restore`, reset, cleanup, or worktree administration. Escalate for provenance review; continue only in individually verified task worktrees.
# Problem FW-0 — Canonical Checkout Routing Incident

- **Symptom:** During FW-0.3.2 setup, H0 issued Git commands without an explicit `git -C` and briefly created a local worktree/branch under the canonical checkout. H0 removed only the worktree and branch it created. It also set the canonical `origin` to `https://github.com/Centaurioun/FolioWeave.git`.
- **Reproduction/evidence:** Shell history for this run plus subsequent exact `git worktree list`, branch and `git remote -v` checks; current origin value is verified. The pre-operation origin value was not captured.
- **Affected task/generation:** FW-0.3.2 setup; no product source edits and no remote publication from the canonical checkout.
- **Root cause:** H0 failed to scope Git administration commands explicitly to the assigned execution repository.
- **Failed approaches:** None; no source recovery was needed. Prior origin value is unavailable, so restoration cannot be verified.
- **Recovery:** Removed H0-created worktree and branch; preserved the canonical checkout's pre-existing dirty/unpublished content. Switched candidate and ledger operations to fresh direct GitHub clones with separate Git common directories.
- **Downstream impact:** Prior canonical `origin` configuration is unknown. Do not claim it was unchanged or restored. Co-Owner disclosure required. Quarantined shared lab root remains separately quarantined.
- **Disposition:** Incident remains open for Co-Owner awareness; no further canonical Git administration.

## Reconciliation under Co-Owner RUL-050–052

The bounded read-only reconciliation verified the canonical main HEAD/tree against the pre-incident Q10 record and confirmed that the expected repository URL is the current origin. The pre-incident durable record does not retain the prior origin value or a path-by-path dirty inventory. Therefore the prior URL is `PRIOR_REMOTE_CONFIGURATION_UNKNOWN`; no restoration was attempted or is authorized. Current status remains dirty, and the existing H0 record states that pre-existing dirty work was preserved. No FW-H0 task branch or task worktree is currently registered in the canonical repository. Other existing registrations, including prunable entries, were left untouched. This incident remains open and contained. For each future Git mutation, H0 must verify and use an explicit repository target and common directory.

## FW-0.3.2-R1 review finding — resolved in successor

- **Finding:** The first R1 candidate globally excluded any path component named `helpers`, which could omit valid package source tests such as `packages/demo/src/helpers/parser.test.ts`.
- **Evidence:** Independent Critic review of `0923f129e9fa97773471e3691baa297ba610e60c` returned NEEDS WORK (P2). The exact successor `d21c5f9cd6a036a6f048659b80e2a928dd6b98ac` removes that broad exclusion and adds a positive synthetic package-helper regression while retaining the root `tests/helpers` support exclusion.
- **Verification:** Independent Critic re-review returned PASS; focused regression 8/8, full default gate 727/727, lint passed, final candidate worktree clean.
- **Recovery disposition:** Resolved in the successor. Published to the existing Draft PR #75 after PASS. Co-Owner RUL-058 accepted FW-0.3.2 at the exact candidate; hosted Actions run 51351781496 later completed successfully. Integration remains separate and unauthorized.

## Administrative incident disposition under Co-Owner RUL-064

The bounded incident investigation is administratively concluded as `INVESTIGATION_COMPLETE — CONTAINED — PRIOR_CONFIGURATION_UNKNOWN`. The unauthorized Git operation remains recorded as an authority-boundary violation. The current origin points to the expected repository, but its prior value and full path-by-path dirty inventory are not recoverable from the available durable records. No restoration was performed. No further canonical checkout operation is planned unless the Owner requests it or new evidence indicates material impact. RUL-065 keeps explicit repository targeting mandatory for all later Git mutations.

## FW-5.3.1 synthetic artifact audit evidence

- **Observed behavior:** On exact baseline `843dcdb4798126bd9f04c006ac994943386138be`, a synthetic seven-case matrix using the existing `LocalArtifactStore` found: valid report passes; modified report bytes and changed manifest digest mark the report corrupt; missing report and missing primary object are reported missing; malformed JSON rejects during `load()`; an unmanifested report object is not returned as an orphan.
- **Independent evidence review:** Critic `01a2a316-436f-7413-91ff-5bfe71a1cec8`, turn `01a2a342-e099-7422-9e23-3261412708f5`, returned PASS after comparing the preserved matrix with the exact baseline source and tests. The Critic did not rerun the matrix.
- **Interpretation:** The report-directory enumeration gap is reproduced as behavior. Whether orphan reports must be reported, retained, ignored, or handled elsewhere is still a contract question; do not label it a product defect or authorize deletion until the audit contract is established.
- **Scope and disposition:** No product files changed, no dependencies installed, and no product tests were run. This does not satisfy all of FW-5.3.1's catalog exit (hash, provenance and reviewer records with tamper-negative evidence) and does not discharge its FW-0.4.2/FW-5.1.1 contract edges.

## P-008 — FW-4.1.2 → FW-5.1.1 consumed contract not fingerprinted

- **Symptom:** Catalog declares `C:FW-4.1.2>FW-5.1.1`, but existing source separates native inspection geometry/story envelope from QC audit taxonomy, and no paired producer/consumer receipt with a common digest and compatibility fixture was found.
- **Evidence:** H0 read-only assessment at current baseline `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f`, exact catalog pin from PR #73, and independent Critic PASS of the bounded assessment.
- **Impact:** RUL-104 static taxonomy deliverable remains accepted, but RUL-105 dependency-qualified H3 acceptance cannot be closed on this edge.
- **Disposition:** keep edge OPEN; ask Co-Owner whether to define a narrow shared artifact contract or revise the catalog edge. No implementation or waiver.

## P-009 — FW-0.4.2 report-object inventory contract unresolved

- **Symptom:** Existing artifact-store orphan enumeration scans source/derivative blobs; report/reviewer object ownership and a frozen compatible inventory contract are not established.
- **Evidence:** FW-0.4.2 receipt commit `8cbd40a57a7380314584abeb6c6b16a8b59b3a3e`, FW-5.3.1 proposal and independent Critic review. Existing evidence distinguishes known-artifact byte validation from orphan enumeration and restore-payload checks.
- **Impact:** FW-5.3.1 implementation could target the wrong store/API or duplicate the accepted QC contract.
- **Disposition:** retain `C:FW-0.4.2>FW-5.3.1` OPEN; require exact owner/schema/digest plus consumer compatibility fixture before any product write.


## P-010 — Ledger reconciliation requires final consistency pass

- **Symptom:** Independent review found RUL-102 absent from a claimed RUL-101–113 range, stale FW-5.3.1 Critic status, and a proposal event without a final review event.
- **Evidence:** Critic review of the ledger delta from `2069597ff6340e923ffda13fc2d14335be32fd00`.
- **Impact:** A durable checkpoint could overstate ruling continuity or leave the current review state ambiguous.
- **Disposition:** RUL-102 added explicitly; D-039 corrected after final proposal PASS; final proposal-review event appended. A successor review is required before push.
