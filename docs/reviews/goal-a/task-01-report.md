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

## A-01R source-level follow-up (2026-10-26)

**Disposition: PARTIAL — two generated fixture reference defects corrected offline; the corrected fixture also fails to open in InDesign.** The corrected result is recorded separately below; neither failure is generalized to other IDML packages.

### Root-cause findings

The original `minimal-valid` archive had a compliant ZIP envelope: offline inspection of the generated bytes confirmed the first local file header names `mimetype`, its compression method is STORE, and its contents are exactly `application/vnd.adobe.indesign-idml-package`. `META-INF/container.xml` points to a root `designmap.xml`, and the archive entries are at the package root. Therefore the observed issue was not an incorrectly compressed or misplaced mimetype entry.

Two concrete unresolved ID references were found in the original synthetic fixture:

1. Each page in `Spreads/Spread_u101.xml` named `AppliedMaster="u_master_A"`, but the original `designmap.xml` had no `idPkg:MasterSpread` part reference and the ZIP had no matching master-spread file.
2. `Stories/Story_u201.xml` applied `CharacterStyle/$ID/[No character style]`, but that `Self` ID was absent from the referenced `Resources/Styles.xml` part.

These are demonstrable fixture defects: a page's master and a character range's applied style must resolve to definitions in the package. They explain why the original sample was not a self-consistent synthetic InDesign document. InDesign's earlier generic dialog did not identify which defect triggered its rejection, so this report does not claim either defect was the sole host-side cause.

The synthetic generator now packages a one-page `u_master_A` master and references it from `designmap.xml`. Its shared styles resource now defines the built-in no-character-style ID already used by the fixture story. No archive-security/import validation was weakened. These repairs did not suffice to make this sample open in InDesign, so other package/schema defects or unsupported assumptions remain possible.

### Regression and source verification

- Added `tests/idml-minimal-valid-package.test.ts` for the mimetype local-header order/method/value, the container rootfile, designmap part resolution, applied master resolution, and applied character-style resolution.
- TDD evidence: before the generator edits, the new master-reference regression failed with `designmap should reference the master-spread part`; after adding the master part, the added character-style test failed with `AppliedCharacterStyle must resolve: CharacterStyle/$ID/[No character style]`. Both now pass after their corresponding generator changes.
- Focused command: `./node_modules/.bin/tsx --test tests/idml-minimal-valid-package.test.ts tests/core.test.ts` — **16 passed, 0 failed**.
- The exact pre-fix InDesign source and derivative SHA-256 remain as recorded above: `2c2560c12ef97383d5704fcf06834ffdf00604ac386380ed39835bcf8f02ce53`.

### Corrected fixture host attempt

- Host: Adobe InDesign 2026, installed build `21.6.0.57` (same installed app recorded above).
- Generated a fresh corrected source from `buildSyntheticIdmlBuffer('minimal-valid')` at `.local/artifacts/goal-a/task-01/a01r-corrected-source.idml`, then byte-copied it to the distinct `.local/artifacts/goal-a/task-01/a01r-corrected-derivative.idml` path before opening.
- Before host use, source SHA-256 and derivative SHA-256 both equaled `fc8d910e16c11e6044224760a89157347e5197b00b1c6c270e25bc77f9cf5fa5`; both were 7,543 bytes with separate inodes `190800811` and `190800812`. `cmp` confirmed identical bytes. The derivative was ignored by `.gitignore:22:/.local/`; `git ls-files .local` returned no tracked files.
- The InDesign Window menu exposed `Book 1.indb`; it was not selected, activated, closed, or otherwise interacted with. The Open dialog was used directly and showed the exact generated derivative path. Only `a01r-corrected-derivative.idml` was selected and opened; the source path was not selected.
- Result: **not opened**. InDesign displayed: “Cannot open the file ‘a01r-corrected-derivative.idml’. Adobe InDesign may not support the file format, a plug-in that supports the file format may be missing, or the file may be open in another application.” No repair or conversion prompt appeared.
- No repair, save, export, or document mutation was performed. After dismissing the error, source and derivative hashes remained `fc8d910e16c11e6044224760a89157347e5197b00b1c6c270e25bc77f9cf5fa5`; sizes and inodes were unchanged and `cmp` still succeeded.
- Thus the old and corrected generated fixtures both failed the installed-host open attempt, with different bytes and separate recorded hashes. The two offline reference defects were real and are fixed, but the generic host diagnostic does not establish that they were the only cause of failure.

### Host safety gate

No new Adobe host action was attempted in this follow-up. The Goal A orchestrator observed an unexpected `Book 1.indb` entry in InDesign's Window menu before any synthetic fixture creation and explicitly required stopping without selecting or interacting with it. The current work therefore cannot safely establish that the corrected generated fixture is the only available document context. No document was opened, selected, modified, saved, or exported during A-01R; the earlier failed-open result is unchanged.

### Six refinement cycles

1. Re-read the original report and confirmed the failed-open evidence is bound to the old generated bytes and must remain a failure.
2. Inspected ZIP local-header bytes and confirmed the `mimetype` rule was already satisfied; did not “fix” a conforming envelope.
3. Added a failing package-reference regression for `AppliedMaster` before changing the generator.
4. Added the missing master-spread file and `designmap.xml` reference; the master regression passed.
5. Added a failing applied-character-style reference regression, then defined the referenced built-in style; both regressions passed.
6. Re-ran focused fixture/core tests; then performed the bounded direct-open test on the new derivative without acting on `Book 1.indb`, recorded the same generic failure, and re-hashed the immutable source and derivative.

### Remaining acceptance and limitations

| Check | Result |
|---|---|
| Original open outcome, warnings, and immutable pre-fix hashes recorded | **PASS — failed open accurately recorded** |
| ZIP mimetype order, storage method, and value | **PASS — source inspection and regression test** |
| Container/root designmap and named part paths | **PASS — offline regression test** |
| Applied master and character-style targets resolve | **PASS — offline regressions** |
| Corrected generated derivative opened in InDesign | **ATTEMPTED; FAIL — generic “Cannot open the file” dialog** |
| Corrected source/derivative SHA-256 and immutability | **PASS — matching hashes before and after; distinct inodes; `cmp` identical** |
| General compatibility or production-IDML support | **NOT ESTABLISHED** |

Adobe's IDML Cookbook describes `mimetype` as the first uncompressed archive entry and the designmap's file-part relationships; it is Adobe's CS6-era guide and should be read as an older format reference. Adobe currently lists IDML among InDesign's supported open formats. See [the Adobe IDML Cookbook discussion and linked Adobe guide](https://community.adobe.com/questions-671/idml-cook-book-839828) and [Adobe's current supported-file-formats page](https://helpx.adobe.com/indesign/desktop/get-started/system-and-product-info/supported-file-formats.html). These references do not substitute for opening the corrected synthetic derivative in the installed host.
