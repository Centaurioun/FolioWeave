# Adaptive Engineering Governance v2

Status date: 2026-12-26. This is a dated campaign protocol, not a rewrite of earlier project governance. Root and nested repository instructions remain binding; this campaign record cannot override them or any protected historical boundary.

Authority is Owner directive `FW-STITCH-R15` / exchange 0026, with the latest applicable restore and governance ruling `FW-STITCH-R18` / exchange 0032 in the authorized campaign conversation linked from the README. The historical product-delivery controller remains suspended. This campaign protocol does not resume it; any resumption requires a separate, explicit, recorded Owner ruling.

## Decision model

Manage PRs by problem, architectural contribution, dependency, and integration cost. Same-family candidates can be competing, complementary, or partially reusable. Record exact candidate head, target, changed-file scope, evidence, disposition, and residual limitations for each decision.

Use compact review for low-risk changes, Builder–Critic–Quality plus targeted regressions for medium-risk changes, and cumulative refinement with adversarial cases for high-risk security, persistence, concurrency, approval, and architecture changes. Do not describe a review as independent unless a separate reviewer actually performed it. Passing CI is necessary when required but does not establish architectural suitability or product acceptance.

## Candidate lifecycle

1. Discover with paginated or partitioned queries; reconcile exact counts and PR identities.
2. Map the problem family and inspect exact head, target, files, dependencies, baseline, tests, and relevant historical records.
3. Qualify with synthetic, non-destructive reproductions. Keep real user documents, production data, native execution, and real approval operations outside synthetic qualification.
4. Refine only with a concrete defect, bounded request, exact head, acceptance criteria, and hosted requalification requirement. Reassess architecture after repeated failed revisions instead of looping.
5. Record disposition. Acceptance means technically qualified for the stated scope; it does not mean integrated.
6. Integrate only through the canonical single lane after legitimate executor permissions are available and exact target requalification passes.

## Evidence reuse

Reuse a test result only when the exact source identity, dependency environment, and test scope match. A changed head invalidates candidate-specific checks. Preserve distinction among hosted CI, local tests, static source review, synthetic reproduction, and configuration-only reasoning. A cold cache pass does not demonstrate cache-hit performance. Configuration analysis does not demonstrate actual workflow cancellation behavior.

## Rolling frontier and communication

Keep independent work moving while asynchronous refinements are pending. Avoid concurrent writes to shared contracts or files. Communicate at completed family dispositions, material defects or disagreements, portfolio-state changes, boundary conflicts, and consolidated checkpoints. Do not wait for routine acknowledgements when standing authority and gates are sufficient.

## Safety and environment

Use isolated worktrees and dependency directories for qualification. Preserve the Owner's existing work and never install dependencies into an unintended checkout. Use only synthetic keys and fixtures for security tests. Do not perform native InDesign execution, production writes, real approval consumption/replay, or destructive restore against user data under this campaign.

## Integration executor and historical blocker

`FW-STITCH-BLOCKER-001` records the earlier GitHub connector merge HTTP 403. Under FW-STITCH-R19, the existing authenticated GitHub CLI was qualified as the canonical integration executor by the exact-head #113 merge and successful post-merge CI. Retire the campaign integration hold after that verification; preserve the connector error and its unresolved cause as historical evidence. Continue using exact-head guards, target and expected-tree checks, normal repository permissions, and post-merge verification. Never use alternate accounts, unauthorized credentials, admin bypass, force-push, or weakened protections.

## Governance incident control

`FW-STITCH-INCIDENT-002`: a force-push updated the isolated governance branch despite the repository's explicit prohibition. At containment the branch was at `9ebdae11966fafb5d3e2aede076cbca3089dac85`; subsequent corrections have used forward commits. No second history rewrite will be used to reverse it. Before any history-altering Git command, reread the applicable repository instructions and verify that the operation is allowed.

## Trail advisory disposition

`trail check` reports no conflicts. Its latest run reports four non-blocking lexical matches: README.md:7, operating-protocol.md:3, and qualification-register.md:7 match a historical security branch learning, which the tool itself labels unrelated to these files; operating-protocol.md:11 matches a versioned-plan learning because it states that CI is necessary when required. These passages preserve campaign boundaries and evidence standards; none reintroduces the rejected paired-session gate or a product plan-validation rule.
