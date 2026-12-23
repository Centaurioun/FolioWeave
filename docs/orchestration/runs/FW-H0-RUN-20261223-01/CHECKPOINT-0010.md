# Checkpoint 0010 — Executable Contract Evidence and Integration Readiness

Run: `FW-H0-RUN-20261223-01`
Response: Co-Owner `EXCHANGE-0016`; next request submitted as `EXCHANGE-0017`
Product baseline: `843dcdb4798126bd9f04c006ac994943386138be` / tree `7ed4b1e2d476e771062e96b17f4266901d6f7252`
Governance: proposed PR #73 commit `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f` / tree `e4646b76735e373e04616b8d93b577a0cd86c105`

## FW-0.4.2 bounded qualification evidence

The task-local frozen install was admitted after verifying the isolated repository, exact product baseline, Bun and lockfile identity, preserved qualification files, storage reserve, and absence of a competing heavy workload. `bun install --frozen-lockfile --ignore-scripts` completed with exit 0; Bun reported 263 packages and the resulting `node_modules` footprint was 268 MiB. The lockfile remained unchanged and lifecycle scripts were disabled. Free storage was 37 GiB at the task-local pre/post measurements, leaving the required 20 GiB reserve.

The task-local FW-0.4.2 admission receipt records 37 GiB free both before and after installation. This is distinct from the general host snapshot of approximately 39 GiB used in earlier capacity reporting.

The original fixture invocation remains recorded as `BLOCKED_ENVIRONMENT`: exit 1, zero fixtures, because `zod` could not be resolved before installation. The first post-install fixture attempt exposed two fixture-authoring errors (an unavailable symbol and an incorrect metadata field); both were corrected within the qualification scope. The final command `bun test docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-0.4.2/contract-fixtures.test.ts` exited 0 with 6 passed and 0 failed. It exercised metadata acceptance and round trip, missing digest, invalid type/version, job payload valid/missing/type/version cases, project-target mismatch rejection, and LocalArtifactStore source persistence/reopen/list/read.

The matrix covers all 16 direct contract edges in the pinned catalog: 13 `NOT_QUALIFIED`, 2 `PARTIALLY_QUALIFIED`, and 1 `STATICALLY_INSPECTED`. The exact candidate is `cdfb5d7c83209e6b13668187af0a55471b3d8d83`, tree `7a13b28c6bd58db746a6bfa9ec2030a5cbb23d88`, parent `a20c2a4af9702a2095d4266017340f23367efc7e`; PR [#76](https://github.com/Centaurioun/FolioWeave/pull/76) is open, Draft and unmerged at this candidate. An independent Critic reviewed the exact evidence package and returned PASS; the Critic did not run the fixtures. This package is not full FW-0.4.2 acceptance. FW-0.4.1 prerequisite disposition and unqualified contract groups remain open. No product source/schema, API, store, approval implementation, migration or dependency version was changed.

## FW-5.3.1 independent synthetic reproduction

An independent Critic used synthetic artifacts in an operating-system temporary directory against the pinned baseline. It reproduced report-byte tampering and a changed manifest digest; in each case the referenced report appeared in `corruptArtifactIds`. An unreferenced report object produced empty orphan, missing and corrupt lists. Source inspection explains that orphan enumeration covers source and derivative object directories, not report objects. No declared orphan-report policy was found. This is observed behavior; whether it violates the intended audit scope remains unresolved. Detection/classification and deletion remain separate; no deletion or product implementation was authorized.

FW-5.1.1 remains an unaccepted CONTRACT dependency. Its structural/native/visual/print taxonomy and severity policy still require qualification. FW-5.3.1 is not accepted.

## FW-1.1.1 / FW-1.1.2

Both remain active in preflight/threat-model scope. A complete current authority-chain receipt is still outstanding. Existing evidence distinguishes pairing secret possession from authenticated actor identity, a recorded actor ID from verified identity, approval validation from durable single-use consumption, and offline checks from native dispatch. No product or native operation occurred.

## FW-0.3.2 integration readiness

PR [#75](https://github.com/Centaurioun/FolioWeave/pull/75) remains open, Draft and unmerged at the Co-Owner accepted candidate `d21c5f9cd6a036a6f048659b80e2a928dd6b98ac`. Remote `main` remains at the product baseline; the candidate is four commits ahead, zero behind, with the baseline as merge base. Hosted Actions run [51351781496](https://github.com/Centaurioun/FolioWeave/actions/runs/51351781496) is associated with the candidate; job `158648993755` completed successfully and ran frozen install, lint, tests, build and E2E. At the EXCHANGE-0017 snapshot, H0 had prepared a read-only integration recommendation and had not created an integration commit, changed Draft status or merged. The subsequent EXCHANGE-0018 section records the later controlled integration authorization and execution.

## Current frontier

- BUILD: FW-0.4.2 evidence package is published for review; approval threat-model and FW-5.1.1 classification work remain open.
- VERIFY: independent Critic PASS for FW-0.4.2 evidence; independent synthetic reproduction for referenced report integrity and report-orphan omission; FW-0.4.1 prerequisite and remaining contract groups still require disposition.
- INTEGRATE: FW-0.3.2 candidate is integrated on the controlled branch, actual-checkout default tests passed, independent Critic PASS, and PR #77 is Draft/open/unmerged; main merge remains unauthorized.
- BLOCKED: product schema/store/approval changes, merge, native InDesign and Antigravity.
- Governance: PR #74 description requires reconciliation with current evidence after this checkpoint receives independent review. PR #76 remains Draft and unmerged.

EXCHANGE-0018 was received completely and is recorded below; H0 is applying its bounded directives. Statements before the EXCHANGE-0018 section describe the pre-ruling snapshot; the later section records the subsequent integration execution.

## Co-Owner EXCHANGE-0018 ruling and first integration execution

EXCHANGE-0018 issued RUL-077–088. PR #76 and its partial evidence were recognized; FW-0.4.1 acceptance remains withheld pending exact independent review; FW-0.4.2 remains partial with full acceptance withheld. Managed report objects are in the intended audit scope. Unreferenced objects must be identified and classified without automatic deletion. A narrow FW-5.3.1 remediation design is authorized, while product implementation remains gated. FW-5.1.1 bounded QC taxonomy/severity qualification and FW-1.1.1/.2 authority-chain qualification are released. FW-0.3.2 controlled integration is authorized; main merge remains unauthorized. RUL-086 permits exact-tree evidence reuse while requiring the default test gate in the actual integration checkout. RUL-087 requires stale ledger/PR metadata reconciliation. RUL-088 continues to prohibit main merge, native mutation, automatic artifact deletion and unrestricted product implementation.

H0 created a fresh direct clone for the authorized integration, verified `main` at the exact baseline and the remote candidate branch at `d21c5f9cd6a036a6f048659b80e2a928dd6b98ac`, then created branch `fw/v2/integration/FW-H0-RUN-20261223-01/01`. Standard `--no-ff` merge produced candidate `ec5c6adcbfc6d9bd2f024c503c303807fa0892a4`; its ordered parents are the exact baseline followed by the accepted candidate. Its tree is byte-identical to the accepted candidate tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`. The parent diff contains only `package.json`, `scripts/run-unit-tests.ts`, and `tests/test-discovery-regression.test.ts`; no conflict or product edit was required. `git diff --check` passed.

The frozen install was admitted in this isolated integration checkout after a storage check at 37 GiB available and 24 GiB physical memory, with a 20 GiB reserve. An initial invocation without the qualified executable in PATH exited 127 before Bun ran; the command was then run with the qualified Bun 1.4.0 executable: `bun install --frozen-lockfile --ignore-scripts`, exit 0, 263 packages, lock SHA unchanged. The corrected default gate was run in the integration checkout and passed 727/727, 0 failed, 0 skipped. Its regression tests include discovery of current root and package tests, additions without a frozen inventory, exclusions, missing tracked tests, symlinks, de-duplication, and child failure propagation. As the integration tree exactly equals the accepted candidate tree, the existing successful hosted build/E2E evidence for the accepted candidate remains applicable; neither was redundantly rerun locally. The branch was pushed after independent Critic PASS. Draft PR [#77](https://github.com/Centaurioun/FolioWeave/pull/77) is open, unmerged and targets `main`, with head `ec5c6adcbfc6d9bd2f024c503c303807fa0892a4`; remote `main` remains at the pinned baseline. Main merge is not authorized.

The independent Critic verified exact integration parents/tree, the three authorized changed paths, clean worktree, and receipt consistency. Co-Owner RUL-086 evidence reuse was applied: the actual integration checkout default test gate ran; hosted lint/build/E2E were reused only because the integration tree is byte-identical to the accepted candidate. Critic did not rerun tests.
