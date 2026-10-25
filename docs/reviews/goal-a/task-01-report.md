# Goal A — Task 01: Synthetic IDML open compatibility

**Verification disposition:** **PARTIAL.** The original derivative, the first corrected derivative, and the current builder revision (`2810f5c`) were each submitted through File > Open in Adobe InDesign 2026 and each was rejected with the same generic dialog. The tested synthetic fixture outcome for revision `2810f5c` is **FAIL**. The generic dialog does not identify a cause; this result applies only to the tested synthetic fixture and does not establish general or production IDML compatibility.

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

**Disposition: PARTIAL — four demonstrated reference/package issues corrected offline, plus explicit modeling of the fixture's layer relationship; the original, first corrected, and current builder revision all failed their synthetic InDesign open attempts.** The optional `ItemLayer` modeling is not classified as a proven hard defect, and no failure is generalized to other IDML packages.

### Root-cause findings

The original `minimal-valid` archive had a compliant ZIP envelope: offline inspection of the generated bytes confirmed the first local file header names `mimetype`, its compression method is STORE, and its contents are exactly `application/vnd.adobe.indesign-idml-package`. `META-INF/container.xml` points to a root `designmap.xml`, and the archive entries are at the package root. Therefore the observed issue was not an incorrectly compressed or misplaced mimetype entry.

Two concrete unresolved ID references were found in the original synthetic fixture:

1. Each page in `Spreads/Spread_u101.xml` named `AppliedMaster="u_master_A"`, but the original `designmap.xml` had no `idPkg:MasterSpread` part reference and the ZIP had no matching master-spread file.
2. `Stories/Story_u201.xml` applied `CharacterStyle/$ID/[No character style]`, but that `Self` ID was absent from the referenced `Resources/Styles.xml` part.

These are demonstrable fixture defects: a page's master and a character range's applied style must resolve to definitions in the package. They explain why the original sample was not a self-consistent synthetic InDesign document. InDesign's earlier generic dialog did not identify which defect triggered its rejection, so this report does not claim either defect was the sole host-side cause.

The synthetic generator packages a one-page `u_master_A` master and references it from `designmap.xml`. Its shared styles resource defines the built-in no-character-style ID already used by the fixture story.

The broader reference audit found two further omissions in `minimal-valid`:

3. `Resources/Fonts.xml` declared only three empty `FontFamily` elements, even though `Resources/Styles.xml` applies each family. Adobe's IDML specification describes a `FontFamily` as grouping `Font` face records. Its Table 120 says `Font.FontFamily` references the containing `FontFamily` element's unique `Self` ID, but Example 61 shows the family display name (`Myriad Pro`) in that field. This is an internal inconsistency in the specification. The fixture and regression test follow Table 120/schema for now: each face references its parent's `Self` ID and includes the listed required attributes. Synthetic `Unknown` type/version/platform values and `Status="NotAvailable"` avoid claiming real installed font metadata or embedded font data; the choice of reference form and all font metadata remain unverified in InDesign.
4. `LinkResourceURI="file:Links/kent_hafizasi_portre.tif"` was relative-looking and had no corresponding ZIP entry. Adobe's IDML specification describes linked files as external to the IDML package and missing files as missing links, so the absence of a packaged `Links/` file is intentional and not treated as a package defect. The URI was changed to an absolute `file:/FolioWeaveSynthetic/Links/kent_hafizasi_portre.tif` path. The asset remains intentionally absent, so a missing-link condition is expected; this is not a host opening test.

The font and link fixes were made after the recorded corrected-derivative host attempt. They have only offline regression evidence. None of the four findings is established as the cause of InDesign's generic refusal. No archive-security/import validation was weakened. Missing full-export metadata/resource parts were also reviewed; Adobe's Cookbook says IDML import is flexible about omitted defaults, so no speculative parts were added.

The complete current fixture inventory contains the `mimetype`, container, designmap, one inline document layer, Graphic/Fonts/Styles resources, one master spread, one document spread, and one story. Every `designmap.xml` `src` path resolves to a packaged part; all `Self` values are unique in this fixture; the single `ParentStory`, page `AppliedMaster`, applied paragraph/character/object styles, font-family face declarations, and page-item layer references resolve offline. `Preferences.xml`, `XML/Tags.xml`, and `XML/BackingStory.xml` are absent and are not referenced by the designmap. No evidence from the Adobe Cookbook establishes those omitted parts as required for this minimal import fixture.

The layer audit found that the earlier `minimal-valid` fixture had neither a document `<Layer>` in `designmap.xml` nor `ItemLayer` on its `TextFrame` and `Rectangle`. Adobe's IDML specification places document `Layer` definitions in `designmap.xml`; its spread/item example assigns a layer to the `TextFrame`. The spec's page-item attribute table marks `ItemLayer` optional, so its omission alone is not established as a hard package-invalidity. The current synthetic fixture now declares one visible layer and references its `Self` from each page item, making the intended layer-membership invariant explicit. The importer currently treats missing/unknown item-layer information as visible by default and does not reject it; no parser behavior was changed. This layer correction, like the font/link corrections, occurred after the recorded host attempt and is not evidence about the generic host refusal.

### Regression and source verification

- Added `tests/idml-minimal-valid-package.test.ts` for the mimetype local-header order/method/value, container rootfile, designmap part resolution, applied master, character style, font face, ParentStory, paragraph style, object style, external-link URI, and page-item layer references.
- TDD evidence: the original master and character-style regressions failed before their respective fixes. The added font-face regression failed before the `Font` declarations were added. The added link-URI regression failed with the former `file:Links/...` URI before it was changed to an absolute URI. These failures and subsequent passes were observed separately.
- Reviewer correction: the test initially passed with `Font.FontFamily` set to the family display name, then failed after adding the explicit parent-`Self` assertion (`'Fraunces' !== 'di39'`). Generator records were corrected to use the family `Self` IDs and include every field Table 120 marks required. Table 120/schema and Example 61 conflict about the `FontFamily` value; the implementation/test follow the table/schema provisionally, pending host acceptance or clearer specification evidence.
- Layer audit TDD: the new page-item layer regression failed before the generator change because `designmap.xml` had no `Layer`; after adding `u_layer_main` and `ItemLayer="u_layer_main"` to the fixture's `TextFrame` and `Rectangle`, it passed.
- Focused command before this broader audit: `./node_modules/.bin/tsx --test tests/idml-minimal-valid-package.test.ts tests/core.test.ts` — **16 passed, 0 failed**. Broader focused/full verification after the latest audit is recorded below.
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

The authorized host action was limited to using File > Open to select only generated disposable derivatives. InDesign's Window menu previously exposed `Book 1.indb`; it was not selected, activated, closed, or otherwise interacted with. No repair, save, export, or document mutation was performed. The exact current-generator attempt is recorded below.

### Six refinement cycles

1. Preserved the original failed-open report and identified the master/style corrections already present in the branch.
2. Verified the first corrected derivative's identity and recorded the bounded InDesign direct-open failure; did not interact with `Book 1.indb`.
3. Audited designmap parts and page/story/style references, then added a font-face regression and observed its expected failure before editing the generator.
4. Added the three missing `Font` face records with unavailable status and confirmed the font regression passed.
5. Audited the image link URI and confirmed it had no ZIP target; based on the Adobe format reference, retained the missing external asset but added a regression requiring an absolute file URI. The test failed against the old URI.
6. Corrected the URI, ran the focused regression successfully, reviewed the report's host chronology and scope, and kept the later fixture revision explicitly unverified in InDesign. No additional host operation was performed.

After the six-cycle pass and commit, a code review caught the font family's ID-reference and required-attribute gaps. The strengthened test failed first on `FontFamily` (`Fraunces` versus `di39`); the generator and report were then corrected. This reviewer correction occurred offline; the host result above still refers to the earlier package bytes.

In a later offline package audit, the layer-reference test failed on the missing designmap layer; the synthetic fixture was updated to declare and reference one visible layer. This expresses the sample's intended page-item-layer invariant, while the Adobe page-item property table marks `ItemLayer` optional. The bounded current-revision host attempt and its outcome are documented below; no cause is inferred from it.

### Remaining acceptance and limitations

| Check | Result |
|---|---|
| Original open outcome, warnings, and immutable pre-fix hashes recorded | **PASS — failed open accurately recorded** |
| ZIP mimetype order, storage method, and value | **PASS — source inspection and regression test** |
| Container/root designmap and named part paths | **PASS — offline regression test** |
| Applied master and character-style targets resolve | **PASS — offline regressions** |
| Font face references point to parent family `Self` IDs and contain fields Table 120 marks required | **PASS — offline regression; Table 120/schema conflicts with Example 61 on the reference value; InDesign behavior unverified** |
| Designmap layer and page-item `ItemLayer` references resolve | **PASS — offline regression; `ItemLayer` is optional in the spec schema, and the fixture now explicitly models the relationship** |
| Image link URI is absolute | **PASS — offline regression after the host attempt** |
| External linked image is embedded in the IDML ZIP | **NO — intentionally external; missing-link condition remains** |
| First corrected derivative opened in InDesign | **ATTEMPTED; FAIL — generic “Cannot open the file” dialog** |
| Latest offline-corrected fixture opened in InDesign | **ATTEMPTED; FAIL — current generator revision `2810f5c` returned the generic “Cannot open” error; see final attempt evidence below** |
| First corrected source/derivative SHA-256 and immutability | **PASS — matching hashes before and after; distinct inodes; `cmp` identical** |
| General compatibility or production-IDML support | **NOT ESTABLISHED** |

### Verification after broader offline audit

- `./node_modules/.bin/tsx --test tests/idml-minimal-valid-package.test.ts tests/core.test.ts` — **19 passed, 0 failed**.
- `npm test` — **438 passed, 0 failed**.
- `npm run build` — **passed**.
- `npm run lint` — **blocked by the existing dependency tree**: `@playwright/test` and `@axe-core/playwright` are missing; TypeScript then reports dependent implicit-any errors in E2E files. No dependency was installed.
- `npm run e2e` — **blocked** because `node_modules/@playwright/test/cli.js` is missing.
- Font schema evidence and uncertainty: Adobe IDML File Format specification Table 120 lists `FontFamily`, `FontStyleName`, `FontStyleNameNative`, `FontType`, `FullName`, `FullNameNative`, `Name`, `PlatformName`, `PostScriptName`, `Status`, `Version`, and `WritingScript` as required; the `Font` element's `Self` is also required. Table 120 defines `Font.FontFamily` as a reference to the containing `FontFamily`'s unique `Self`, while Example 61 uses the display name (`Myriad Pro`). The fixture/test follow Table 120/schema for now. The direct PDF fetch returned 404 during this review; the search index exposed the Table 120 and Example 61 text. Host acceptance is still unverified.
- Layer evidence: the Adobe IDML specification places `Layer` elements in `designmap.xml` and its designmap/spread example includes a document layer plus `ItemLayer` on a `TextFrame`; the page-item property table marks `ItemLayer` optional. The IDML parser also treats absent layer information as visible rather than rejecting the file. The fixture test verifies the chosen explicit relationship (one designmap layer, all page items reference it) without treating omission as a proven cause of the host refusal.
- `git diff --check` — **passed**.
- Privacy/artifact check: `git ls-files .local` returned no tracked files; the corrected derivative remains ignored by `.gitignore:22:/.local/`. A targeted diff scan for secret-like labels returned no matches (the command's exit 1 means no matching lines).

### Final current-revision host attempt (2026-10-26)

- Generator revision: `2810f5cfd28265c51f7d6a20676c5dfcb12d9ecc`; generated a fresh source from `buildSyntheticIdmlBuffer('minimal-valid')` without code changes after generation.
- Source: `.local/artifacts/goal-a/task-01/a01r-2810f5c-source.idml`.
- Derivative: `.local/artifacts/goal-a/task-01/a01r-2810f5c-derivative.idml`, created as a byte-for-byte copy using an exclusive create so neither file was overwritten.
- Before opening, both files had SHA-256 `e3cbbccae2417de6a728cabbc05d429ca7794695a8d0d930a3e81e46bd2b8eae`, size 8,841 bytes, and distinct inodes `190846290` (source) and `190846291` (derivative); `cmp` succeeded. The derivative was ignored by `.gitignore:22:/.local/`, and `git ls-files .local` returned no tracked artifacts.
- Host version read from installed app bundle metadata: Adobe InDesign 2026, `CFBundleShortVersionString=21.6.0.57`, `CFBundleVersion=21600`.
- The InDesign window showed an empty workspace and no open document. File > Open was used; only the exact generated derivative path above was selected. The source file was not selected. No other document was opened or acted on.
- Result: **not opened**. InDesign displayed: “Cannot open the file ‘a01r-2810f5c-derivative.idml’. Adobe InDesign may not support the file format, a plug-in that supports the file format may be missing, or the file may be open in another application.” No repair/conversion prompt or additional warning was observed.
- The attempt to dismiss the error dialog timed out in the CUA interface (`timeoutReached`); no alternate UI automation or further InDesign action was attempted. `Book 1.indb` was not selected, activated, closed, or otherwise interacted with.
- After the attempt, both files retained the same SHA-256, sizes, and inodes; `cmp` still succeeded. No save, repair, export, or document mutation occurred.
- This outcome binds only to the bytes generated at revision `2810f5c`. The generic dialog does not diagnose which package detail or host condition caused refusal. It is not evidence that any individual layer, font, URI, or other audited issue caused this failure, and it does not establish compatibility or incompatibility of other IDML files.
- Post-attempt verification: `./node_modules/.bin/tsx --test tests/idml-minimal-valid-package.test.ts tests/core.test.ts` — **19 passed, 0 failed**; `git diff --check` — **passed**; derivative ignore and no-tracked-`.local` checks remained as above.

Adobe's IDML File Format specification is linked [here](https://community.adobe.com/havfw69955/attachments/havfw69955/indesign/632652/1/idml-specification.pdf); its Table 120 and Example 61 disagree on the value format for `Font.FontFamily`, and a direct PDF fetch returned 404 while the search index exposed those passages. Adobe's Cookbook describes the package structure and notes that IDML import accepts omitted defaults; the older guide is linked from [Adobe's IDML Cookbook discussion](https://community.adobe.com/questions-671/idml-cook-book-839828). Adobe currently lists IDML among InDesign's supported open formats on [its supported-file-formats page](https://helpx.adobe.com/indesign/desktop/get-started/system-and-product-info/supported-file-formats.html). These references do not substitute for opening the latest corrected synthetic derivative in the installed host.
