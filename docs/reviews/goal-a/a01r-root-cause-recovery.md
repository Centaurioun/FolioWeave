# Goal A continuation: IDML root-cause evidence and acceptance gates

**Review point:** 2026-10-26
**Branch:** `goal/a-native-sequential-2026-10-26`
**Starting HEAD:** `55a3cd29bc0fdebb98a56a71548c5051fb7f6a86` (clean at review start)
**PR:** [#38](https://github.com/Centaurioun/FolioWeave/pull/38)
**Disposition:** A #01 **PARTIAL / host compatibility NO-GO**; A #02 **PARTIAL / NOT VERIFIED**. No new InDesign operation was performed in this continuation.

## Scope and evidence boundary

This continuation rechecked the existing Goal A reports, fixture-generator and test history, recorded package outcomes, and the Goal I-59 proposal. Offline ZIP/XML findings describe structural consistency under the checks performed; they do not establish that Adobe InDesign imports a package. The three recorded InDesign refusals remain failed outcomes for their specific byte-identical source/derivative pairs. They do not prove that all FolioWeave IDML output, or any production IDML, is incompatible.

No known-valid, redistributable IDML golden reference was available in the tracked repository (`git ls-files '*.idml' '*.zip'` returned no matching files). No private document or upstream archive was acquired. The three generated snapshots are not golden references.

## Recorded fixture revisions

| Fixture revision | Pair size | Source SHA-256 | Derivative SHA-256 | Recorded InDesign result |
|---|---:|---|---|---|
| Original `minimal-valid` | 6,757 bytes | `2c2560c12ef97383d5704fcf06834ffdf00604ac386380ed39835bcf8f02ce53` | same | Generic “Cannot open the file” |
| First corrected fixture | 7,543 bytes | `fc8d910e16c11e6044224760a89157347e5197b00b1c6c270e25bc77f9cf5fa5` | same | Generic “Cannot open the file” |
| Builder revision `2810f5c` | 8,841 bytes | `e3cbbccae2417de6a728cabbc05d429ca7794695a8d0d930a3e81e46bd2b8eae` | same | Generic “Cannot open the file” |

Each source/derivative pair was verified byte-identical at the time of its recorded attempt; each hash binds only that revision. All three attempts failed. They were historical, bounded disposable-derivative opens. They are not new tests in this report, and the generic error did not identify a package field or host condition.

### Recorded byte-level revisions

- The original package's `designmap.xml` did not reference the page's `u_master_A`, and the package had no corresponding master spread. `Stories/Story_u201.xml` applied `$ID/[No character style]`, absent from the styles resource. The first correction added the master-spread reference and part, and the built-in no-character-style definition. These were proven dangling-reference defects in the original fixture. The corrected fixture still failed to open, so neither defect is proven to be the sole cause of the host refusal.
- The later builder revision added `Font` face records under the existing `FontFamily` entries, changed the image `LinkResourceURI` from relative-looking `file:Links/...` to `file:/FolioWeaveSynthetic/Links/...`, and added a `Layer` to `designmap.xml` plus `ItemLayer` references on spread items. The external image remains intentionally outside the IDML package as a missing external link. `ItemLayer` is optional in the cited schema; its addition makes the fixture relationship explicit but does not prove a prior hard defect or explain the refusal.
- Adobe IDML specification Table 120 describes `Font.FontFamily` as the parent `FontFamily`'s `Self`, while Example 61 shows the family display name. The current fixture follows Table 120; the document's inconsistency and actual importer behavior remain unresolved. The specification and Cookbook references are useful format context, not diagnosis: [Adobe IDML specification](https://community.adobe.com/havfw69955/attachments/havfw69955/indesign/632652/1/idml-specification.pdf), [Adobe IDML Cookbook discussion](https://community.adobe.com/questions-671/idml-cook-book-839828).

## Offline package audit

The source-level generator inventory emits nine named package parts: `mimetype`, `META-INF/container.xml`, `Resources/Graphic.xml`, `Resources/Fonts.xml`, `Resources/Styles.xml`, `designmap.xml`, one master spread, one spread, and one story. The 14 total ZIP records are these nine file parts plus five nested-directory records created by JSZip; the importer skips directory records. The generator omits `META-INF/metadata.xml` and the `<?aid?>` processing instruction in `designmap.xml`. All seven IDML XML part roots have `DOMVersion="19.0"`; `META-INF/container.xml` has no `DOMVersion`. Existing focused package tests do not assert metadata.xml presence, the `aid` processing instruction, or DOMVersion consistency.

The existing offline audit and regression evidence records:

- `mimetype` is the first ZIP member, stored without compression, and contains `application/vnd.adobe.indesign-idml-package`.
- `META-INF/container.xml` points to a root `designmap.xml`; package parts are at ZIP root and all `designmap.xml` part `src` paths resolve.
- XML parts parse as well-formed; `Self` values were unique in each inspected snapshot. In the latest snapshot, the audited Story, TextFrame, page/master, style, font-family, and layer references resolve.
- The latest package has 14 entries and contains container, designmap, Graphic/Fonts/Styles resources, a master spread, a document spread, and a story. `Preferences.xml`, `XML/Tags.xml`, and `XML/BackingStory.xml` are absent and unreferenced. The reviewed Cookbook says import permits omitted defaults; the evidence does not establish these absent parts as required for this minimal fixture.
- The Adobe specification search index labels “Metadata – META-INF/metadata.xml” Optional (p. 403); the direct PDF fetch returned 404, so this is indexed text only. A Cookbook excerpt describes IDML using `container.xml` and `metadata.xml`, with metadata carrying XMP and Bridge behavior; it does not demonstrate that metadata.xml is mandatory for opening. Specification and Cookbook examples include an `<?aid?>` processing instruction, but no mandatory requirement was found. The indexed and Cookbook claims do not prove either omission caused the refusal.
- An offline in-memory importer probe that added both metadata.xml and the `aid` processing instruction was accepted with 10 non-directory file entries and 0 findings; the `<?aid?>` processing instruction does not add a ZIP entry. This demonstrates FolioWeave importer tolerance only, not Adobe compatibility. No package edits are proposed from this probe.
- These checks do not establish complete conformance to every IDML constraint or Adobe importer compatibility. The local FolioWeave IDML parser is not an Adobe validator.

## Root-cause hypotheses

| Observed evidence | Hypothesis | Minimal discriminating test or falsifier | Smallest change if proven | Remaining uncertainty |
|---|---|---|---|---|
| Original page master and applied no-character-style references had no definitions; later revisions added them, but all three recorded opens failed. | These dangling references caused the initial rejection but are not sufficient to explain later failures. | Offline reference-graph check on each exact revision confirms the original missing targets and the corrected targets; existing report records this. Only a separately authorized open of a new exact disposable derivative can test host acceptance. | Retain the already-added definitions and references; do not add further package parts absent a specific validator finding. | Whether either defect alone triggered the original generic error cannot be recovered from that error. |
| All three snapshots have valid recorded ZIP envelope facts; latest audited paths and IDs resolve. | An unexamined package relationship, namespace, or required schema field may still violate an importer constraint. | Validate the exact generated bytes against a known-valid, redistributable IDML structure or an authoritative schema/import diagnostic; isolate one concrete failed constraint. | Correct only the demonstrated missing/invalid field and add a regression that fails on the pre-fix bytes. | No known-valid golden or host diagnostic is available. XML well-formedness and reference closure are incomplete conformance tests. |
| The generator omits `META-INF/metadata.xml`; the Adobe specification search index labels it Optional (p. 403), while a Cookbook excerpt describes metadata and XMP/Bridge use. Direct PDF fetch returned 404. | The missing metadata part could be an importer-specific requirement, but current evidence does not demonstrate that it is mandatory for opening. | First obtain authoritative mandatory evidence; only if that exists, compare otherwise identical generated packages differing solely by metadata.xml, with a controlled importer diagnostic or separately authorized synthetic host test. | Add only the specified metadata.xml part and focused assertion if a requirement is demonstrated. | Indexed Optional label and Cookbook’s description do not settle importer requirements; do not add by guess. |
| The generator omits `<?aid?>`; Adobe examples contain it, but no mandatory rule was found. An in-memory importer probe adding it (along with metadata.xml) passed with 10 non-directory file entries/0 findings; the `<?aid?>` processing instruction does not add a ZIP entry. | The importer may rely on the processing instruction in some versions, but its omission is not a proven defect. | Establish that the PI is mandatory, then compare one-variable packages differing only by the PI; do not infer from a combined probe or an Adobe example. | Add only the documented `aid` PI and a regression if requiredness is demonstrated. | Combined in-memory probe changes two fields and says nothing about Adobe behavior; PI requirement remains unproven. |
| `Font.FontFamily` is represented inconsistently between Table 120 and Example 61; latest follows Table 120. | The importer may expect the display-name form shown in the example rather than the table's parent `Self` reference. | Obtain a clarified primary-source rule or compare otherwise identical packages differing only in that field against an authorized synthetic host run. | Change only the one reference representation and pin it with a focused test once verified. | Neither the spec discrepancy nor a host result currently selects the correct form. |
| Latest snapshot adds explicit `Layer` and `ItemLayer`; the schema marks `ItemLayer` optional. | Layer membership omission could have affected earlier fixture semantics or importer handling. | One-variable comparison with a validator or authorized host, using packages identical except for the layer membership. | Keep explicit layer membership only if the discriminating test proves it is required for the intended fixture. | Current evidence cannot connect this addition to any generic host refusal. |
| The linked image is deliberately external and missing; its URI was changed to an absolute file URI. | A URI syntax or missing-link handling detail could affect import. | Validate URI syntax against an authoritative example or compare a one-variable package with a valid synthetic external URI; a bundled asset is not assumed necessary. | Correct the URI only if a specific format rule or diagnostic demonstrates the defect. | Adobe documents missing links as a supported condition; no host warning/diagnostic identified this field. |
| Several full-export metadata/resource parts are absent and unreferenced. | The minimal fixture may omit a part that the importer requires despite examples of flexible import. | Compare the exact package with a known-valid minimal reference or authoritative required-part rule. | Add only the identified mandatory part and test its relationship. | No evidence currently demonstrates that Preferences, XML tags/backing story, or other omitted parts are mandatory here. |
| Each recorded host attempt returned the same generic message; no repair prompt or package diagnostic was recorded. | Host installation, plug-in state, file selection, or importer environment could contribute independently of fixture bytes. | An authorized run records exact selected path, host/build, result and any importer diagnostics without opening existing documents. | No fixture edit follows from an environmental cause; correct the identified host setup only under its own authorization. | Existing evidence cannot isolate package and host environment causes. No retry is authorized by this report. |

No random IDML fields or dependencies were added in this continuation. A new native test, if later authorized, must use a newly identified disposable derivative and record its SHA-256, exact host outcome, diagnostic, and source immutability before it can change this status.

## A #02 offline review and native acceptance

The independent static review found no actionable security or code-quality issue in the existing A4 inspector, synthetic fixture creator, or strict report normalizer. The candidate refuses unless exactly one document matches the supplied native ID, full path, saved state, and unmodified state; it has no frontmost-document fallback. Its report omits story text, document-controlled display names and link paths, applies bounded collection traversal and output size, and normalizes strict input against the shared schema while labeling host claims untrusted. See [Task #02 report](task-02-report.md).

A #02 remains **PARTIAL / NOT VERIFIED**. No saved synthetic INDD, actual host metadata JSON, native source/derivative hash receipt, or schema validation of actual host output exists. Mocked tests and static review do not establish UXP runtime behavior. A later host run requires an explicit operator authorization scoped to a synthetic disposable document, verifiable host state, exact target identity, and source protection. No document was accessed in this continuation.

## Goal I #59 contract response

The Goal A review **accepts the proposed lifecycle as a future #06 native-writer requirement only**. The Goal I report says #59 depends on Goal A #06 and #58; it reports no verified host identity at session issuance and no native write dispatch. It reports 45 focused tests on PR #35; those tests were not rerun in this continuation and do not prove Adobe-host exclusion.

For a future writer, derive the host-lock key only from verified host identity. Durably acquire one exclusive reservation before dispatch, bound to project, job, idempotency key, and request digest; persist and verify `reserved`, then persist `dispatched` before sending. After dispatch, timeout, crash, disconnect, malformed or mismatched response, or persistence uncertainty transitions to `unknown-outcome` and `reconciliation-required`; prohibit retry and retain the reservation. Do not release by age or process death. Release only on a verified terminal response matching host and operation identity, or evidence-backed operator reconciliation.

This is a design acknowledgment, not implementation or completion of Goal I #59. No host-lock code should be added before #06 provides a writer and verified host identity. Goal I #59's same-Adobe-host concurrency acceptance remains blocked pending those dependencies and authorized host evidence.

## Six-cycle continuation record

1. **Context and scope:** confirmed clean branch/HEAD and existing Task #01/#02 reports; preserved the three historic host failures and used the Goal I report at PR #35 head `e6108c4e7ba8ea77dc9e9927e66c39ebbfb2d361`.
2. **Root-cause investigation:** separated proven original dangling master/style references from hypotheses about remaining schema, font, layer, URI, omitted parts, and host environment. No hypothesis explains all three failures with current evidence.
3. **Architecture and security:** chose no generator change, no arbitrary package additions, no host retry, and no host-lock implementation. Native readiness stays NO-GO.
4. **TDD and implementation:** no new root cause was proven, so no new RED/GREEN change was justified. Earlier master/style/font/link/layer regression cycles remain historical evidence in Task #01; they are not newly run here. No code or generator was changed.
5. **Adversarial review:** offline audit covered ZIP order/value, package paths and reference resolution, duplicate `Self`, relevant parent/story/style/layer links, omitted metadata.xml and `aid` PI, and the unresolved FontFamily field form. The importer in-memory probe adding metadata.xml plus `aid` PI returned 10 non-directory file entries/0 findings; the `<?aid?>` processing instruction adds no ZIP entry. This is importer-only evidence. Adobe metadata optionality came from an indexed excerpt (p. 403) because the direct PDF fetch returned 404; Cookbook XMP/Bridge context and examples do not establish mandatory opening requirements. Missing golden evidence remains explicit.
6. **Independent review and verification:** the A #02 static reviewer found no actionable findings; separate IDML fixture and parser reviews informed the hypothesis ledger; Adobe specification claims were informed by search-index excerpts because the direct PDF fetch returned 404, so this was not a full direct specification review. On this working tree, focused tests passed (19/19), `npm test` passed (439/439), and `npm run build` passed. `npm run lint` was blocked by missing `@playwright/test` and `@axe-core/playwright`, followed by dependent implicit-`any` diagnostics; `npm run e2e` failed before tests because `node_modules/@playwright/test/cli.js` is missing. No dependencies were installed. These offline results do not establish InDesign compatibility; no host operation occurred.

## Status, blockers, and next evidence

| Goal A task | Status at this review | Gate still missing |
|---|---|---|
| #01 IDML derivative compatibility | **PARTIAL; host compatibility NO-GO** | A discriminating source/schema finding and, for compatibility acceptance, an authorized synthetic derivative opening successfully with exact hash and diagnostic evidence. |
| #02 native metadata inspection | **PARTIAL; NOT VERIFIED** | Saved disposable synthetic INDD, exact identity/hash receipt, captured host metadata JSON and validation against the shared strict schema under explicit host authorization. |
| #03–#09 | **NOT STARTED in this continuation** | Do not dispatch until #01 and #02 gates are accepted; later tasks also retain their roadmap/cross-goal dependencies. |

Offline verification performed from the repository root:

```sh
./node_modules/.bin/tsx --test tests/idml-minimal-valid-package.test.ts tests/core.test.ts
npm test
npm run lint
npm run build
npm run e2e
git diff --check
```

Results on the working tree: focused IDML/core tests **19 passed, 0 failed**; `npm test` **439 passed, 0 failed**; `npm run build` **passed**; `npm run lint` **failed/blocked** because `@playwright/test` and `@axe-core/playwright` are missing, with dependent implicit-`any` diagnostics; `npm run e2e` **failed before test execution** because `node_modules/@playwright/test/cli.js` is missing. No dependencies were installed. CI was not rerun for this uncommitted report; PR checks remain bound to the prior head. `git diff --no-index --check /dev/null docs/reviews/goal-a/a01r-root-cause-recovery.md` passed after whitespace cleanup. Existing Task #01/#02 reports contain historical host results and earlier environment blockers; these local checks do not change the native readiness decision. Reattempting a host open or collecting native metadata requires separate scoped operator authorization and a safe, verifiable host state.
