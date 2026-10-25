# Goal G2 — Automated Editorial E2E Verification

## Intent

Turn the editorial workbench's previously manual browser QA into repeatable browser regression coverage for user-visible workflows, responsive layouts, keyboard access, and false-proof boundaries.

## Goals

- Exercise meaningful UI outcomes through a real browser against the existing Express/Vite application.
- Create an isolated, disposable test data root per run and seed only redistributable synthetic fixtures.
- Cover empty and populated projects, structural inspection, source PDF comparison, geometry, Story safety, QC/planning navigation, Composer reopening, and native-adapter messaging.
- Assert responsive document width, usable pane layout, accessible names, focus behavior, toggle state, error/status announcements, and disabled unsafe actions.
- Run bounded E2E and automated axe checks in the existing CI workflow.
- Measure production chunk sizes and introduce route splitting only if it makes a material difference without changing behavior.
- Record six evidence-driven refinement cycles and independent review.

## Non-goals and anti-goals

- No private content, licensed fonts, real magazine files, Adobe InDesign access, native bridge changes, or shared renderer-contract changes.
- No fabricated proof, designer approval, measured geometry, or safe editing claim for an orphan Story.
- No app/server architecture rewrite or routine dependency upgrades.
- No claim of full screen-reader certification.

## Approaches considered

1. **Manual CUA-only browser runs.** Rejected for regression coverage because they are not reproducible in CI and cannot assert outcomes reliably.
2. **Playwright Test with pinned Chromium plus axe-core.** Selected because the repository has no CI-capable browser test runner, it provides isolated browser contexts and real interaction assertions, and its CI setup is bounded to one worker and one browser engine. The dev dependencies are pinned exactly (`@playwright/test` 1.64.1, Apache-2.0; `@axe-core/playwright` 4.14.0, MPL-2.0). CI downloads only the matching Chromium build.
3. **Puppeteer or an unpinned system browser.** Rejected because it either duplicates runner setup or makes browser versions drift between local and CI.

## Design decisions

- A run wrapper creates a fresh OS temporary directory, starts the existing app with that directory as `FOLIOWEAVE_DATA_DIR`, runs Playwright against a selected ephemeral loopback port, and removes the directory on exit.
- Tests seed via the app's existing synthetic fixture endpoint and use browser-visible project selection/actions for the workflows under test.
- Chromium is the only configured engine for CI. Tests run serially with bounded test/global timeouts, no retries, no external network dependencies, and no retained traces/screenshots by default.
- axe scans representative empty, comparison, and issue-planning states; findings are reported with scope, and manual keyboard/focus assertions cover behaviors axe cannot certify.
- E2E files live outside the Node test runner's discovered unit-test set and have a dedicated `npm run e2e` command.
- Package scripts, dependency lock, and CI have one owner: Goal G2. No Goal A3 work is included.
- Chunk splitting will be applied only if baseline build output identifies a large route-owned module and a before/after build shows a meaningful reduction.

## User-facing objective acceptance

Automated tests must prove state changes and relationships, not just text presence. Approximate IDML previews, source PDFs, unresolved geometry, and absent native inspection must remain visibly distinct from verified/native results. The work stops before merge.
