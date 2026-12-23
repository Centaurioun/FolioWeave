# FW-0.4.2 Admission Receipt

## Authority and pins

- Controller run: `FW-H0-RUN-20261223-01`.
- Co-Owner directive: EXCHANGE-0014 released bounded FW-0.4.2 qualification (RUL-060–061); EXCHANGE-0016 / RUL-067–076 authorized the task-local frozen dependency installation, evidence correction, active prerequisite work and continued independent frontier.
- Product baseline: `843dcdb4798126bd9f04c006ac994943386138be`, tree `7ed4b1e2d476e771062e96b17f4266901d6f7252`.
- Governance proposal: `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f`, tree `e4646b76735e373e04616b8d93b577a0cd86c105`; `TASK-CATALOG.json` blob `4b3198db82134bd52ecb6a82852c67a923fc024d`.
- No product implementation, schema change, integration, merge, InDesign operation or Antigravity access is authorized.

## Pre-install identity and preservation

The task is in a dedicated direct clone on `fw/v2/FW-H0-RUN-20261223-01/FW-0.4.2`, at the exact product baseline and tree above, with an independent `.git` common directory. No remote branch existed before task work. Product files were clean; the six pre-install qualification files were untracked under this task directory and preserved.

SHA-256 inventory captured before correction/install:

| File | SHA-256 |
|---|---|
| `COMPATIBILITY-EVIDENCE.md` | `2b266d8d3bb7c6d65a236f0b1ef90efa5505febd1798c1c2662043ddd03828f6` |
| `CONTRACT-GAP-REGISTER.md` | `9f35a6bba2399cfd5d0a115966729695becc6eafe1b432c57bf595af36cb5931` |
| `CONTRACT-MATRIX.json` | `5aa2e7242f12e0d8a5c133321c24972f20a50a5f88407a0073ea17f9527d35bf` |
| `CONTRACT-QUALIFICATION.md` | `68065322b060bd65e272f74e0616326e78020cbf133b8261506e08c34e19bb26` |
| `FINAL-VERIFICATION.md` | `fe35b705cad471151ee8ccf2ddbb51d435765965827baab2bca0ba99a97043fe` |
| `contract-fixtures.test.ts` | `f14db9508674cae1d748f06e025d0e45be89dfbe13ed98edb53ecfb53e525ede` |

Admission measurements: Bun 1.4.0; Node v26.12.1; `bun.lock` SHA-256 `652c7df732a1ae9874eaaa39ddebbddff4ebca86744150f700b505a546b85dc0`; 37 GiB free against a 20 GiB reserve; 25,769,803,776 bytes physical memory. No concurrent heavy install/test/build workload was observed. No Chromium installation was requested.

## Installation and exact fixture history

1. Before the install admission, the exact harness command exited 1 with 0 fixtures run because `zod` could not be resolved. This remains `BLOCKED_ENVIRONMENT`, not a product test failure.
2. Under RUL-067, `bun install --frozen-lockfile --ignore-scripts` from the verified task repository root exited 0 using the qualified Bun 1.4.0 executable. Bun reported 263 packages installed in 276 ms; `node_modules` measured 268 MiB. No scripts were enabled. The lockfile hash and product HEAD/tree remained unchanged; free disk remained 37 GiB at `df -h` resolution.
3. The first post-install harness invocation exited 1 before tests because the authored fixture imported nonexistent export `resolveNativeTargetEvidence`. This was a fixture-authoring error, not a product test failure. The task-local fixture was corrected to use the actual `resolveNativeTarget` export and a type-valid evidence fixture.
4. The corrected harness command from the verified task repository root exited 0 with 6 passed and 0 failed. See `COMPATIBILITY-EVIDENCE.md` for per-fixture conditions, expected behavior, observed behavior and classification.

The dependency-reuse identity is lockfile SHA-256, package manifest fingerprints, Bun version, Node version, OS/architecture, install flags and dependency integrity/module-resolution check. Reuse requires an exact identity match and one explicit owner; mutable dependency trees are not shared across independent writers.

## Tool-created local residue

Repository-required Trail lookups created the untracked repository-root file `.trail/.gitignore` containing only `cache/`. It is outside the FW-0.4.2 task directory. H0 did not remove or alter it and preserves it for disposition. Current `git status --short` therefore shows `?? .trail/.gitignore` and `?? docs/orchestration/`; product tracked files remain unchanged. This local residue must be included in the next ledger/Co-Owner update and must not be silently omitted from the final path inventory.

## Current scope and review state

The matrix lists all 16 direct catalog CONTRACT edges from FW-0.4.2. Four groups have substantive baseline inventory, and the matrix marks each remaining edge `NOT_QUALIFIED`, `STATICALLY_INSPECTED` or `PARTIALLY_QUALIFIED` with a reason. FW-0.4.1 prerequisite evidence is described in the qualification document; its independent Critic disposition remains pending. FW-5.3.1 audit behavior, FW-1.1.1/FW-1.1.2 threat model and FW-5.1.1 complete contract are not accepted by this receipt.

Independent Critic disposition: `PASS` for this bounded evidence package after H0 remediation; the Critic did not run tests. H0 ran the exact harness command recorded above. This documentation-only candidate is published as Draft PR #76. No FW-0.4.2 task acceptance or downstream contract release is claimed.
