# Goal G editorial UX, visual review, and accessibility

## Scope and outcome

Goal G improves the existing FolioWeave workspace while keeping its data and renderer claims bounded. The comparison UI uses uploaded PDFs as `source-proof-pdf` and IDML geometry as `approximate-structural-idml`. It reports that page correspondence is unavailable when no verified mapping is present. Comparison panes scroll independently when their content exceeds the available pane height. Structural evidence layers can be toggled reversibly; ambiguous raw-object coordinates remain in the inspector rather than being drawn in invented spread coordinates. Cross-view navigation is shown only for targets that resolve to an existing report object and spread. Unsafe Stories can be inspected but do not become semantic validation targets.

The desktop layout gives comparison mode nine of twelve columns at wide sizes, while the layout workspace stays stacked below `xl`. At compact widths, section navigation becomes a horizontally scrollable strip. Long identities wrap, layer and preview controls report state, and keyboard focus has a visible outline.

## Eight refinement cycles

| Cycle | Evidence and issue | Adjustment | Verification |
| --- | --- | --- | --- |
| 1 | Synthetic project at 1440px showed that source proof and structural preview needed a real comparison surface with clear provenance. | Added comparison mode with source PDF and structural panes, explicit proof classifications, and unavailable correspondence text. | Browser screenshot and accessibility tree showed the two source panes and the unmatched-page message. |
| 2 | At 1024px the former three-column workspace compressed its heading and comparison area because the global sidebar consumed space. | Delayed the workspace grid until `xl`; below that point its panels stack. Wide comparison uses the center nine columns and moves the review column below. | Browser screenshot at 1024px showed the page tree taking a full row before the proof workspace; final width checks showed no document overflow. |
| 3 | At 768px the nine-item sidebar navigation pushed the workspace below the initial viewport. | Replaced the compact-width vertical navigation stack with a horizontally scrollable row and hid duplicate top navigation until 2xl. | Browser screenshot at 768px showed compact section navigation in one row and reduced top-of-page height. |
| 4 | At 375px, stacked navigation and the sample banner consumed most of the initial viewport. | Kept navigation and environment status compact, allowed the sample banner and workspace title to wrap, and let preview buttons wrap. | Browser screenshot at 375px showed the comparison controls and workspace heading without stacked navigation. |
| 5 | At 1440px, a multi-PDF source needed to be selectable in comparison; geometry-layer controls needed to affect the actual SVG, not just the inspector text. | Added the PDF selector and shared layer state between inspector and SVG. | Browser UI showed the selected synthetic PDF filename and SHA-256; pointer and Space toggled text objects in the SVG/AX tree. |
| 6 | Review found that unsafe Story selections and stale or orphan Story/frame/spread references could show dead navigation or make an unsafe Story appear actionable. | Kept unsafe frames inspectable while disabling semantic validation. Finding and issue-plan routes now require resolvable current report targets. | Synthetic regressions cover orphan, unsafe Story, missing-spread, and stale issue-plan routes; scoped review was repeated after each fix. |
| 7 | At 375/768/1024/1440px, layout behavior and keyboard controls needed a second pass after responsive changes; review also found repeated navigation had no keyboard bypass. | Added active/pressed state, ARIA descriptions and controls for geometry layers, long-label wrapping, visible keyboard focus, responsive comparison sizing, and a first-focus skip link to the main workspace. | Manual browser inspection at all four widths; Tab moved focus to the next preview control; Space toggled the geometry layer; the visible focus outline was present. A focused SSR regression verifies the skip link points to a `tabIndex=-1` main target. |
| 8 | A 375px measurement found a four-pixel horizontal overflow caused by the long AI suggestion button label. | Changed that control to wrap within its available width. | Re-measured `documentElement.scrollWidth` against `clientWidth`: 375/375, 768/768, 1024/1024, and 1440/1440. Full tests, lint, build, and diff check passed. |

## Verification

- Focused accessibility UI tests: `./node_modules/.bin/tsx --test tests/editorial-accessibility-ui.test.ts` — **4 passed**, including the skip-link target regression.
- Complete repository suite: `npm test` — **338 passed, 0 failed** (includes the final skip-link regression).
- TypeScript: `npm run lint` — passed.
- Production bundle: `npm run build` — passed. Vite emitted the existing warning that the minified JavaScript chunk exceeds 500 kB; it produced the bundle successfully.
- Whitespace and conflict-marker hygiene: `git diff --check` — passed.
- Browser: manual CUA checks on the local synthetic sample project at **375, 768, 1024, and 1440 CSS pixels**. Compared structural and PDF provenance; exercised the selected PDF control with synthetic proofs; verified geometry-layer toggling with pointer and keyboard; checked tab focus movement; and measured document width at each viewport.

## Evidence and limitations

- The repository does not include an installed Playwright, Cypress, or other dedicated E2E runner. The browser results above are manual local-browser observations, not automated E2E results.
- The available synthetic PDF fits inside its pane at the tested size, so the PDF pane did not need to scroll in this browser run. A structural pane scroll changed its own `scrollTop` while the PDF pane remained at zero. The DOM and SSR checks confirm both panes own bounded independent scroll containers when needed.
- Empty imported-file states are covered by server-rendered UI tests; browser inspection used the existing populated synthetic sample. The actual file-upload picker was not used.
- No real manuscript, private magazine material, or native InDesign session was used. Native rendering was not tested.
- No PDF-to-IDML page correspondence is present in the current frontend evidence, so synchronized navigation remains unavailable and visibly labeled.
- No screenshot image was saved into the repository. Screenshots were inspected live in the browser during the viewport pass.
- Designer approval is not persisted by this work; no approval control or claim was added.

## Goal F integration boundary

Goal G consumes current parsed IDML reports and source-proof file records. It does not change API or shared renderer contracts. Goal F may later add versioned geometry/proof evidence or verified page correspondence; a follow-up integration should consume those fields explicitly, keep source proof separate from rendered output, and enable synchronization only when the mapping is verified. Goal G does not wait on native Adobe verification.
