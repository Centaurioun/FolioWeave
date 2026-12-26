# FolioWeave Stitch Portfolio Governance

Campaign: `FW-STITCH-PR-PORTFOLIO-01`
Protocol: Adaptive Engineering Governance v2
Status date: 2026-12-26

This directory is the durable campaign record for portfolio discovery, candidate decisions, qualification receipts, integration blockers, and current handoff. It supplements the repository's existing security and architectural records; it does not replace them. Historical decisions remain in their original records and are superseded only by dated entries here.

## Current authority and boundaries

Under Owner directive FW-STITCH-R15 (FW-STITCH-EXCHANGE-0026), delegated Co-Owner authority is active for routine in-scope investigation, qualification, documentation, and candidate decisions. This campaign delegation does not reactivate the historical product-delivery controller, which remains suspended; resuming that controller requires a separate recorded Owner ruling. Security, persistence, concurrency, authority, and architecture changes require evidence proportional to their risk and a separate acceptance gate. Protected native InDesign execution, production mutation, real approval issuance or replay, and destructive operations against user data remain outside this campaign's authority.

The root [AGENTS.md](../../../AGENTS.md) and existing R67, #110, and #111 records remain governing historical authority and evidence; this campaign makes no change to them. If this handoff conflicts with those records, the repository instructions and applicable historical ruling control until a specific superseding authority decision is recorded.

Candidate acceptance is separate from integration. Integration uses one canonical lane, exact head and target guards, impact-based requalification, expected-tree checks, and post-integration verification. Under FW-STITCH-R19, the existing authenticated GitHub CLI was qualified as the canonical integration executor by the successful guarded #113 merge and post-merge CI. `FW-STITCH-BLOCKER-001` is retired for this campaign; the earlier connector HTTP 403 remains recorded as an unresolved connector-path incident, not a repository-wide restriction.

Current governance artifact: [draft PR #185](https://github.com/Centaurioun/FolioWeave/pull/185), branch `codex/fw-adaptive-governance-v2`, originally qualified against `c6e644f7d07546173fe8bef410967950529b704a`. `main` now includes the verified #113 merge at `262d4227b466be0bcf39206c970376fe6224547a`; the governance branch remains documentation-only and is not integrated.

## Canonical records

- [Portfolio ledger](portfolio-ledger.md): discovered cohort, current candidates, and dispositions.
- [Operating protocol](operating-protocol.md): risk-adaptive workflow, evidence reuse rules, and communication checkpoints.
- [Qualification and residual register](qualification-register.md): exact identities, evidence, limitations, and unresolved risks.

Authority provenance: Owner directive `FW-STITCH-R15` / `FW-STITCH-EXCHANGE-0026`, restore and governance review `FW-STITCH-R18` / `FW-STITCH-EXCHANGE-0032`, and CLI integration authorization `FW-STITCH-R19` / `FW-STITCH-EXCHANGE-0033` in the [authorized FolioWeave campaign conversation](https://chatgpt.com/g/g-p-6b1696ea49ac819181dbb531720c1528-folioweave/c/6b2dc095-4758-83ed-8242-76a33d663fef). These records are authority inputs; this repository ledger is evidence and a handoff, not an independent source of Owner authority.

## Current checkpoint

The complete paginated inventory query `gh pr list --state all --limit 500` at 2026-12-26T03:34Z returned 184 PRs: 103 open, 78 merged, and 3 closed. It found 71 open Stitch-authored PRs, 32 other open PRs, and 26 open drafts. The original Stitch cohort is #112–#178 (67 PRs); #179–#184 are six newly discovered Stitch PRs, with current states recorded per candidate. #46 is an issue in GitHub's shared issue/PR number sequence, not an omitted pull request. These totals are dated observations, not a permanent portfolio boundary.

Five candidates have bounded technical acceptance: #163, #152, #131, #113, and #180. #113 is the first campaign integration. Its merge and repository integrity are verified, and one push to a branch containing the merged workflow produced only the expected PR CI run. Concurrency cancellation and cache performance remain unmeasured. The other four remain unintegrated and need impact-based requalification against current `main`. #119 is partially qualified for STDIO MCP read-only behavior and remains on architectural hold. #123 is closed as redundant after comparative tests showed no unique contribution beyond #131 under the correct preview contract. #180 additionally requires target requalification for its publication-race residual. The complete family evidence and residual limits are in the qualification register.
