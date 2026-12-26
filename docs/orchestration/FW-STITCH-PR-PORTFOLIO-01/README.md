# FolioWeave Stitch Portfolio Governance

Campaign: `FW-STITCH-PR-PORTFOLIO-01`
Protocol: Adaptive Engineering Governance v2
Status date: 2026-12-26

This directory is the durable campaign record for portfolio discovery, candidate decisions, qualification receipts, integration blockers, and current handoff. It supplements the repository's existing security and architectural records; it does not replace them. Historical decisions remain in their original records and are superseded only by dated entries here.

## Current authority and boundaries

Owner-delegated Co-Owner and Principal Architect authority is active for routine in-scope investigation, qualification, documentation, and candidate decisions. Security, persistence, concurrency, authority, and architecture changes require evidence proportional to their risk and a separate acceptance gate. Protected native InDesign execution, production mutation, real approval issuance or replay, and destructive operations against user data remain outside this campaign's authority.

Candidate acceptance is separate from integration. Integration uses one canonical lane, exact head and target guards, impact-based requalification, expected-tree checks, and post-integration verification. `FW-STITCH-BLOCKER-001` records an observed GitHub HTTP 403 on merge execution; no alternate executor or permission repair is established. Do not route around the blocker.

## Canonical records

- [Portfolio ledger](portfolio-ledger.md): discovered cohort, current candidates, and dispositions.
- [Operating protocol](operating-protocol.md): risk-adaptive workflow, evidence reuse rules, and communication checkpoints.
- [Qualification and residual register](qualification-register.md): exact identities, evidence, limitations, and unresolved risks.

## Current checkpoint

Live complete inventory query after creating governance PR #185 and closing redundant #123 returned 184 PRs: 104 open, 77 merged, and 3 closed. It found 72 open Stitch-authored PRs, 32 other open PRs, and 26 open drafts. The original Stitch cohort is #112–#178 (67 PRs); #179–#184 are six newly discovered open Stitch candidates. #46 is an issue in GitHub's shared issue/PR number sequence, not an omitted pull request. These totals are dated observations, not a permanent portfolio boundary.

Four candidates have full technical acceptance, with zero integrated by this campaign: #163, #152, #131, and #113. #119 is partially qualified for the STDIO MCP read-only behavior and remains on architectural hold. #123 is closed as redundant after #131 passed the project-switch behavior under the correct preview contract. The complete family evidence and residual limits are in the qualification register.
