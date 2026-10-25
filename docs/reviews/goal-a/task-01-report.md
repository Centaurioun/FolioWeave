# Goal A — Task 01: Synthetic IDML open compatibility

**Verification disposition:** **COMPLETE.** Roadmap #01's evidence criterion—recording the open result, warnings, and source/derivative SHA-256—is satisfied by this report. **Fixture compatibility result:** **FAIL**; InDesign 2026 did not open this derivative. This single result does not establish general IDML incompatibility or say anything about production documents.

## Scope and provenance

- Goal A roadmap task: `#01`, verify whether a synthetic generated IDML derivative opens in the installed Adobe InDesign 2026 application.
- Checkout: `/Users/yusuf/Repos/FolioWeave-goal-a`.
- Branch: `goal/a-native-sequential-2026-10-26`.
- Base: `origin/main` at `1ab5b96abd8ce565210e3386410977fe9badfeae` (PR #32 merge).
- Root guidance and the existing fixture builder plus Goal A3/G1 native-test boundaries were read before the operation. Existing merged fixture and renderer work was reused; Stage 0 and UXP experiments were not repeated.
- Fixture source: `buildSyntheticIdmlBuffer('minimal-valid')` from `packages/fixtures/src/index.ts`, generated from the clean base above. No external repositories, private documents, licensed fonts, or network services were used.
- Derivative: byte-for-byte copy of that generated fixture at `.local/artifacts/goal-a/task-01/derivative-minimal-valid.idml`; it is outside tracked paths and ignored by the root `.gitignore` rule `/.local/`.
- Source SHA-256: `2c2560c12ef97383d5704fcf06834ffdf00604ac386380ed39835bcf8f02ce53`.
- Derivative SHA-256: `2c2560c12ef97383d5704fcf06834ffdf00604ac386380ed39835bcf8f02ce53`.
- `cmp` confirmed source and derivative were identical before opening. The generated files are 6,757 bytes each and have distinct filesystem inodes.

## Host operation and observed result

- Host shown by the running application: **Adobe InDesign 2026**. Installed bundle metadata: `CFBundleShortVersionString=21.6.0.57`, `CFBundleVersion=21600`. These values were read from the installed app bundle; the About dialog was not opened.
- Before opening, the InDesign UI showed its Home screen and no open document. The file chooser was navigated directly to the ignored task directory. The selected item was only `derivative-minimal-valid.idml`; the source fixture was not selected.
- Result: **not opened**. InDesign displayed: “Cannot open the file ‘derivative-minimal-valid.idml’. Adobe InDesign may not support the file format, a plug-in that supports the file format may be missing, or the file may be open in another application.”
- Repair or conversion prompt: **none observed**. No document opened. No save, export, script, UXP panel, or mutation was performed. The error was dismissed and the app returned to its Home screen.
- This was a GUI open attempt only. The generic error does not identify which IDML package structure or host condition caused the refusal.

## Acceptance criteria

| Criterion | Result |
|---|---|
| Use only a generated synthetic derivative | **PASS** |
| Record clean base, provenance and source/derivative SHA-256 | **PASS** |
| Open the disposable derivative in the installed InDesign 2026 host | **ATTEMPTED; FAIL** |
| Open result and any warnings are recorded | **PASS**; open failed with the generic error above; no repair prompt appeared |
| Preserve source bytes and avoid editing/saving | **PASS**; hashes remained equal after the attempt |
| Roadmap #01 evidence criterion: record open result, warnings and source/derivative SHA | **PASS**; verification deliverable complete |
| Fixture opened by InDesign | **NO**; fixture compatibility outcome failed |

## Six-cycle refinement notes

1. **Base and scope check:** confirmed the dedicated branch, clean `origin/main` base, task scope, and existing Goal A boundary. Reused the fixture builder instead of creating a new package generator.
2. **Host precondition:** inspected the running InDesign window before interaction; it was on Home with no open document. No other document was closed or acted on.
3. **Synthetic input selection:** generated the existing `minimal-valid` fixture and copied its bytes to a separate ignored derivative path.
4. **Identity check:** recorded source and derivative hashes, size, and distinct inodes; confirmed exact byte equality and `.local/` ignore status.
5. **Bounded compatibility attempt:** selected only the derivative in InDesign's Open dialog. The host returned the generic cannot-open error; no repair prompt was shown.
6. **Stop and classification:** dismissed the error, made no retry or repair, and classified this fixture's open test as failed. The result is not generalized to all IDML or production compatibility.

## Commands and verification actually performed

- Read-only repository inspection: `git status --short --branch`, `git rev-parse HEAD`, `git show -s`, targeted `sed` reads of fixture and prior Goal A reports, and targeted `rg` searches.
- Generated the source fixture with the existing `buildSyntheticIdmlBuffer('minimal-valid')` using the already available TypeScript runner in the primary checkout's existing dependency tree. No dependency installation or package manifest change occurred. A temporary local `node_modules` symlink used for module resolution was removed after generation.
- Copied the generated source to the derivative with Node `copyFile`.
- `shasum -a 256 .local/artifacts/goal-a/task-01/*.idml`: both hashes matched the values above.
- `stat -f '%N size=%z bytes inode=%i' ...`: both files were 6,757 bytes with distinct inodes.
- `cmp source-minimal-valid.idml derivative-minimal-valid.idml`: identical.
- `git check-ignore -v .local/artifacts/goal-a/task-01/derivative-minimal-valid.idml`: ignored by `.gitignore:22:/.local/`.
- `git ls-files .local`: no tracked local artifacts.
- InDesign GUI: opened only the derivative and observed the cannot-open result. No code tests were run; no source code was changed.

## Blockers and limits

The roadmap evidence criterion is met; the observed fixture open failed. InDesign's generic error is insufficient to distinguish malformed fixture structure from a host-side format/plugin issue. The task was limited to opening the generated IDML, so there was no repair, round trip, production-content check, native proof, editability check, or general compatibility claim. No roadmap file or completion status was changed.
