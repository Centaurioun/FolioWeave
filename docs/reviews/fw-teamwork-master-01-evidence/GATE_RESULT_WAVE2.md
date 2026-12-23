# Gate 1 Verification Report — Wave 2 Integration

- **Worktree:** `<LAB_WORKTREES>/integration-wave2`
- **Branch:** `fw/tw/integration-wave2`
- **HEAD Commit:** `6a9768ad55a704577ee29106b97cbd15728cfe33` (matches expected)
- **Tree SHA:** `ae7aa6735ae3f26fa8883bbb7f457cffafaa3461` (matches expected)
- **Base Commit:** `964a9b24479edaa4e6445785437426578e0e3c22`
- **Working Tree Status:** Clean (`git status --short` returned empty before and after verification)
- **Disk Free (`/System/Volumes/Data`):** `38Gi` available (926Gi total, 851Gi used, 96% capacity)
- **Dependencies:** `node_modules` was absent; installed via `bun install --frozen-lockfile` (`bun install v1.4.0`, 263 packages installed in `343.00ms`, exit code `0`).
- **Source Edits / Commits:** None (read-only verification).

## Overall Verdict: **PASS** (with non-blocking `git diff --check` finding — exit code `2` on Markdown two-space line breaks in one doc file)

---

## Step Results

| Check | Command | Exit Code | Summary |
| :--- | :--- | :---: | :--- |
| Dependency Install | `bun install --frozen-lockfile` | `0` | 263 packages installed in `343.00ms` |
| Typecheck / Lint | `bun run lint` (`tsc --noEmit`) | `0` | Zero errors |
| Unit Test Suite | `bun run test` (`tsx scripts/run-unit-tests.ts`) | `0` | 836 tests / 836 pass / 0 fail / 0 skipped / 0 cancelled / 0 todo (`18086.351458ms`) |
| Production Build | `bun run build` (`vite build`) | `0` | 1779 modules transformed, built in `230ms` |
| Whitespace / Diff Check | `git diff --check 964a9b24479edaa4e6445785437426578e0e3c22..HEAD` | `2` | 2 trailing-whitespace warnings (Markdown two-space hard line breaks in docs) |

---

## Detailed Evidence

### 1. Disk Check (`df -h /System/Volumes/Data`)
```text
Filesystem      Size    Used   Avail Capacity iused ifree %iused  Mounted on
/dev/disk3s5   926Gi   851Gi    38Gi    96%     15M  400M    4%   /System/Volumes/Data
```

### 2. Git Verification & Integrated Commits
```text
BRANCH: fw/tw/integration-wave2
HEAD: 6a9768ad55a704577ee29106b97cbd15728cfe33
TREE: ae7aa6735ae3f26fa8883bbb7f457cffafaa3461
STATUS: (empty / clean)
```
Tracked test files (`git ls-files '*.test.ts' '*.test.tsx' '*.test.js' '*.test.mjs' | wc -l`): **`115`**

### 3. `bun run lint`
- Exit code: `0`
- Output:
```text
$ tsc --noEmit
```

### 4. `bun run test`
- Exit code: `0`
- Exact totals:
```text
ℹ tests 836
ℹ suites 0
ℹ pass 836
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 18086.351458
```
- Full raw log: `<USER_HOME>/.gemini/antigravity/brain/bf8e9da6-1398-48ca-9d1c-d8604534d19f/.system_generated/steps/8/output.txt`

### 5. `bun run build`
- Exit code: `0`
- Duration: `230ms` (`vite v8.3.5`, `1779 modules transformed`)
- Asset summary:
```text
dist/index.html                                     1.59 kB │ gzip:  0.74 kB
dist/assets/index-CnWtYx_C.css                     31.49 kB │ gzip:  7.02 kB
dist/assets/search-IaUmakgW.js                      0.16 kB │ gzip:  0.16 kB
dist/assets/sparkles-CEWs9oAm.js                    0.48 kB │ gzip:  0.27 kB
dist/assets/src-BET4LPNI.js                         2.50 kB │ gzip:  1.38 kB
dist/assets/ManuscriptLibraryView-BugkVzgu.js      13.31 kB │ gzip:  3.89 kB
dist/assets/IdmlInspectorView-CLgk1Ebx.js          27.01 kB │ gzip:  6.78 kB
dist/assets/IssuePlannerView-BUo0Xemb.js           29.44 kB │ gzip:  8.00 kB
dist/assets/DesignDnaAndQualityViews-CTMBQlln.js   32.95 kB │ gzip:  8.99 kB
dist/assets/LayoutWorkspaceView-DOoZPqLu.js        68.91 kB │ gzip: 19.25 kB
dist/assets/src-J8w6C6Yj.js                       160.20 kB │ gzip: 43.81 kB
dist/assets/index-D5rtRMMB.js                     273.37 kB │ gzip: 84.92 kB
```

### 6. `git diff --check 964a9b24479edaa4e6445785437426578e0e3c22..HEAD`
- Exit code: `2`
- Verbatim output:
```text
docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-6.1.1/CORPUS-AND-EVALUATION-PROTOCOL.md:3: trailing whitespace.
+**Milestone:** Milestone G (`FW-6.1.1` — Production corpus and protocol)
docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-6.1.1/CORPUS-AND-EVALUATION-PROTOCOL.md:4: trailing whitespace.
+**Contract Edge:** `C:FW-0.4.2>FW-6.1.1` (`QUALIFIED_CONTRACT_FROZEN`, `schemaFingerprint: 5cd7f0eb1adde5654d9272cc7241c69c70f15513deb75df44912cbb9137febc7`)
```
Note: These appear to be intentional two-space Markdown hard line breaks in documentation, not code/test whitespace errors.
