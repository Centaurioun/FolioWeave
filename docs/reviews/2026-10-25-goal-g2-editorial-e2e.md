# Goal G2 — Automated Editorial E2E Verification

Date: 2026-10-25
Base: `main` at `9fc3fc266c8a96629f0bbb06a961a86377a901de`
Branch: `goal/g2-editorial-e2e-2026-10-25`

## Result

Added a disposable Chromium browser suite with ten end-to-end tests in `tests/e2e/editorial.spec.ts`. The app server creates isolated project, approval, and artifact roots below a fresh OS temporary directory. The runner selects an ephemeral loopback port. The corpus is built from synthetic IDML, DOCX, and PDF fixtures; shutdown removes the temporary root. Playwright traces, screenshots, videos, and reports are off by default, and the test output folders are ignored by Git.

The browser suite checks clean-project creation and project switching; structural IDML versus source-PDF proof labels; PDF selection and unmatched correspondence; missing PDF behavior; geometry layer/keyboard toggles; frame and Story inspection; orphan rejection; ambiguous and legacy geometry; QC and issue-plan navigation; composition status and reopening; missing native-adapter behavior; invalid upload announcements; responsive layout; skip-link focus; and axe scans.

## Six evidence-driven refinement cycles

| Cycle | Observed evidence | Refinement and rerun |
| --- | --- | --- |
| 1 — isolated launch | Initial runner launched a second app listener because `tests/e2e/server.ts` matched the production `server.ts` auto-start guard. | Renamed the test server to `isolated-app.ts`, disabled Vite HMR sockets, used a per-run temp root and port, and verified empty-project creation and selected synthetic project. |
| 2 — source proofs | The initial comparison assertion matched multiple identical filenames and status regions; missing-proof flow correctly retained the structural IDML view. | Scoped assertions to the selected PDF pane and exact correspondence status; checked both PDF choice and embedded URL, source-proof label, and no-PDF message. |
| 3 — geometry and a11y | The legacy fixture opened its master spread first; axe found weak muted-text contrast, geometry buttons whose ARIA label omitted visible text, and an unkeyboardable scroll region. | Selected the document spread explicitly, darkened muted text, removed redundant overriding ARIA labels, made mapping content keyboard-focusable, and asserted orphan rejection output. |
| 4 — navigation and responsive | QC had two findings (strict selector ambiguity); issue-plan target navigation was optional in the first draft; 1024 px comparison view overflowed. | Asserted each QC finding and mandatory issue-plan navigation, and added `min-w-0` to the flex main viewport. The 375/768/1024/1440 checks then passed. |
| 5 — composition | Composer correctly refused a proposal with `COMPOSITION_ARTICLE_OR_BINDING_IDENTITY_MISMATCH` because the issue-plan binding had not been explicitly assigned and confirmed. | The E2E flow now selects the active `u310` Story and confirms it in the plan before composition, then checks the structural-only status and reopened record. |
| 6 — full acceptance and bundle | Baseline build emitted a 521.02 kB entry and the >500 kB warning. Unit tests caught an outdated HTML assertion after the geometry control’s ARIA label was removed. | Updated the unit assertion to verify the control’s visible text name; lazy-loaded the workspace sections; reran the full E2E, unit, lint, build, and diff checks. The entry is now 255.72 kB and the largest route chunk is 55.26 kB. |

## Verification evidence

- Browser: Playwright Test 1.64.1 with its pinned Chromium build, Chrome for Testing 156.0.8078.4, headless on loopback.
- `npm run e2e`: 10 passed, 0 failed. One serial worker, zero retries, 30-second per-test timeout, eight-minute global timeout.
- axe-core Playwright 4.14.0: zero WCAG 2.0/2.1 A/AA violations in empty, comparison, and planner states. This is an automated DOM check, not a screen-reader or complete WCAG conformance certification.
- `npm test`: 359 passed, 0 failed.
- `npm run lint`: passed (`tsc --noEmit`).
- `npm run build`: passed. Entry chunk decreased 265.30 kB (51.0%) from 521.02 kB to 255.72 kB; gzip decreased from 146.30 kB to 79.36 kB. Route chunks: Manuscript 13.32 kB, Planner 17.60 kB, IDML inspector 27.02 kB, Design/Quality/Export/Settings 28.90 kB, Layout workspace 55.26 kB. No chunk exceeded 500 kB.
- `git diff --check`: passed.
- CI now installs Chromium through the version-pinned Playwright package and runs `bun run e2e` after frozen dependency installation.

## Boundaries and untested behavior

The suite uses synthetic fixtures and a headless Chromium engine only. It does not test Adobe InDesign, real private documents, native PDF/INDD rendering, screen readers, Firefox/WebKit, touch devices, or hosted CI results. Structural outputs remain explicitly approximate; source PDFs remain source proofs. No native render is claimed by the tests.

## Independent review

A read-only independent Code Reviewer checked E2E isolation, lazy loading, accessibility changes, viewport behavior, and CI. It identified a missing CI E2E step and a conditional plan-navigation assertion. Both were corrected: CI now installs the pinned browser and runs the suite, and the navigation test requires and exercises the route button.

Hosted GitHub Actions evidence on commit `e2d4e30bd63a11e7494ebbe6aadf20d0003903a5`: push run `40176319332` and pull-request run `40176326682` both passed, including pinned Chromium installation and the E2E step. GitGuardian check passed.
