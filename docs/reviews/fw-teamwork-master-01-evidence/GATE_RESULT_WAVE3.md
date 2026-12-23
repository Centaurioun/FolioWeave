# GATE_RESULT_WAVE3 — Wave 3 Integration Gate 1 Verification

- **Verdict:** `FAIL` (strict suite: `git diff --check` exited `2` due to trailing whitespace in 2 Markdown files; `lint`, `test`, and `build` all exited `0`)
- **Worktree:** `<LAB_WORKTREES>/integration-wave3`
- **Branch:** `fw/tw/integration-wave3`
- **HEAD Commit:** `1301374b616569757dbdb15160e09425fad5215d`
- **HEAD Tree:** `de29b121ad9375e271f1d01f39ce972ab6597a18`
- **Diff Base:** `6a9768ad55a704577ee29106b97cbd15728cfe33`
- **Worktree Cleanliness (`git status --short`):** clean (empty before and after verification)
- **Edits Made:** none (zero product/test edits, zero commits)

## 1. Environment & Preflight

- **Disk (`df -h /System/Volumes/Data`):** `926Gi` total, `851Gi` used, **`38Gi` available** (`96%` capacity; comfortably above 20 GiB).
- **Dependencies:** `node_modules` was absent; ran `bun install --frozen-lockfile` (`bun install v1.4.0 (34cbb9a40)`), exit code `0`, `263 packages installed [159.00ms]`.
- **Git Identity Verification:**
  - `git branch --show-current`: `fw/tw/integration-wave3`
  - `git rev-parse HEAD`: `1301374b616569757dbdb15160e09425fad5215d`
  - `git rev-parse HEAD^{tree}`: `de29b121ad9375e271f1d01f39ce972ab6597a18`
  - `git status --short`: clean

## 2. Gate 1 Verification Matrix

| Check | Command | Exit Code | Result | Key Details |
| --- | --- | --- | --- | --- |
| Lint / Typecheck | `bun run lint` (`tsc --noEmit`) | `0` | PASS | Clean output, no diagnostics |
| Unit Tests | `bun run test` (`tsx scripts/run-unit-tests.ts`) | `0` | PASS | 121 tracked test files; `tests 877`, `pass 877`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 18099.215` |
| Production Build | `bun run build` (`vite build`) | `0` | PASS (2 warnings) | `1782 modules transformed`, built in `201ms`, 13 emitted files in `dist/` |
| Diff Hygiene | `git diff --check 6a9768ad55a704577ee29106b97cbd15728cfe33..HEAD` | `2` | FAIL | Trailing whitespace on 5 lines across 2 Markdown files |

## 3. Unit Test Summary (`bun run test`)

- **Tracked unit test files (`git ls-files` matching runner scope):** `121`
  - `1` package test file: `packages/design-dna/src/correctness-regression.test.ts`
  - `120` root test files: `tests/*.test.ts`
- **No unexpected stderr warnings or errors** matched in the full test log.
- **Verbatim totals:**
```text
ℹ tests 877
ℹ suites 0
ℹ pass 877
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 18099.215
```

## 4. Production Build Summary (`bun run build`)

- **Bundler:** `vite v8.3.5`
- **Modules transformed:** `1782`
- **Build duration:** `201ms`
- **Verbatim warnings:**
```text
[plugin rolldown:vite-resolve] Module "node:crypto" has been externalized for browser compatibility, imported by "<LAB_WORKTREES>/integration-wave3/packages/issue-planner/src/script-typography-checks.ts". See https://vite.dev/guide/troubleshooting.html#module-externalized-for-browser-compatibility for more details.
[plugin rolldown:vite-resolve] Module "node:crypto" has been externalized for browser compatibility, imported by "<LAB_WORKTREES>/integration-wave3/packages/issue-planner/src/layout-constraint-contract.ts". See https://vite.dev/guide/troubleshooting.html#module-externalized-for-browser-compatibility for more details.
```
- **Verbatim emitted assets:**
```text
dist/index.html                                     1.67 kB │ gzip:  0.77 kB
dist/assets/index-CnWtYx_C.css                     31.49 kB │ gzip:  7.02 kB
dist/assets/search-DcJiPgF8.js                      0.16 kB │ gzip:  0.16 kB
dist/assets/sparkles-D-mj13yU.js                    0.48 kB │ gzip:  0.27 kB
dist/assets/rolldown-runtime-WkwZ5CU-.js            0.59 kB │ gzip:  0.36 kB
dist/assets/src-RPXikkaU.js                         4.78 kB │ gzip:  2.38 kB
dist/assets/ManuscriptLibraryView-CSfTeyCz.js      13.35 kB │ gzip:  3.91 kB
dist/assets/IdmlInspectorView-CRN1em0T.js          27.05 kB │ gzip:  6.80 kB
dist/assets/IssuePlannerView-KffZWq7L.js           29.49 kB │ gzip:  8.02 kB
dist/assets/DesignDnaAndQualityViews-DnVab12v.js   33.00 kB │ gzip:  9.00 kB
dist/assets/LayoutWorkspaceView-zzNQ3l7C.js        68.95 kB │ gzip: 19.26 kB
dist/assets/src-Cgm8VOEX.js                       160.28 kB │ gzip: 43.87 kB
dist/assets/index-DnAwyDfU.js                     272.91 kB │ gzip: 84.70 kB
```

## 5. `git diff --check` Failure Details

Command: `git diff --check 6a9768ad55a704577ee29106b97cbd15728cfe33..HEAD` (exit code `2`)

Verbatim output:
```text
docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-3.4.1/CALIBRATION-AND-HOLDOUT-PREFLIGHT.md:3: trailing whitespace.
+**Milestone:** Milestone D Wave 3 (`FW-3.4.1`, `FW-3.4.2`, `FW-3.5.1`, `FW-3.6.1`)
docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-3.4.1/CALIBRATION-AND-HOLDOUT-PREFLIGHT.md:4: trailing whitespace.
+**Work Item References:** `FW-03-002` (Drift-Threshold Sensitivity), `FW-03-003` (Structural-vs-Native Geometry Tolerance Manifest)
docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-3.4.1/CALIBRATION-AND-HOLDOUT-PREFLIGHT.md:5: trailing whitespace.
+**Upstream Contract Edges:** `C:FW-0.4.2>FW-3.1.1`, `C:FW-0.4.2>FW-3.3.1`
docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-5.4.1/PRINT-VISUAL-PREFLIGHT.md:3: trailing whitespace.
+**Run ID:** `FW-H0-RUN-20261223-01`
docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-5.4.1/PRINT-VISUAL-PREFLIGHT.md:4: trailing whitespace.
+**Work Items:** `FW-5.4.1`, `FW-5.4.2` (`FW-05-003`, `FW-05-004`, `FW-05-005`, `FW-08-003`)
```
