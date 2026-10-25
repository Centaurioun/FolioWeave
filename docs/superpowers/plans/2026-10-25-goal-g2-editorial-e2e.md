# Goal G2 — Automated Editorial E2E Verification Plan

> Execute this plan on `goal/g2-editorial-e2e-2026-10-25`, based on `9fc3fc266c8a96629f0bbb06a961a86377a901de`. Keep all browser test data synthetic and disposable.

**Design:** `docs/superpowers/specs/2026-10-25-goal-g2-editorial-e2e-design.md`

## 1. Runner and fixture isolation

- [x] Pin Playwright Test and axe Playwright adapter in dev dependencies; update the existing lock reproducibly.
- [x] Add a run wrapper using a fresh OS temp data root and ephemeral loopback port; clean it in all exit paths.
- [x] Configure Chromium-only, serial, bounded tests and explicit test directory outside unit-test discovery.
- [x] Run a smoke browser assertion against the real app and confirm the temp data root is removed.

## 2. Critical workflows

- [x] Cover app launch, clean project creation/selection, and synthetic fixture provisioning.
- [x] Cover IDML structural inspection, PDF selection/comparison, missing PDF, and unmatched page correspondence.
- [x] Cover geometry layers, frame selection/Story details, unresolved geometry, legacy geometry labels, and QC finding navigation.
- [x] Cover issue-plan navigation, orphan Story rejection, Composer output status/reopening, and absent native-adapter messaging.
- [x] Assert proof/measurement/safety claims via state and disabled actions, not button text alone.

## 3. Responsive and accessibility checks

- [x] At 375, 768, 1024, and 1440 CSS px, assert no document overflow, visible filenames, usable panes/actions, and stable keyboard focus.
- [x] Assert skip-link target, accessible names, keyboard toggles, ARIA pressed state, status/error announcements, and safe disabled controls.
- [x] Run axe in representative empty, comparison, and planning states; document its coverage limits.

## 4. Performance and CI

- [x] Capture baseline build chunk output and identify the actual >500 kB source.
- [x] Apply route splitting only if supported by measured improvement; otherwise document measured causes.
- [x] Add a deterministic bounded E2E step to existing CI, using the existing dependency lock install and pinned Chromium.
- [x] Ensure private artifacts, traces, and screenshots are not retained or committed by default.

## 5. Six evidence-driven refinement cycles

- [x] Cycle 1: bootstrap, fixture isolation, app launch/empty workspace.
- [x] Cycle 2: import/provision IDML and PDF; compare proof classification and correspondence state.
- [x] Cycle 3: inspect geometry and Story context; test unresolved geometry and orphan rejection.
- [x] Cycle 4: QC, issue-plan navigation, and native adapter unavailable state.
- [x] Cycle 5: Composer status and reopening; fix one cycle's observed regressions, then rerun the affected suite.
- [x] Cycle 6: viewport, keyboard, axe, and bundle verification; resolve actionable failures and rerun the complete acceptance suite.
- [x] Record observed issue, correction, and command/evidence for each cycle in the review report.

## 6. Independent review and verification

- [x] Request one independent read-only review after implementation and resolve actionable findings.
- [x] Run focused browser E2E, full `npm test`, `npm run lint`, `npm run build`, and `git diff --check`.
- [x] Record browser engine/version, scenario and assertion counts, axe coverage, performance measurements, CI status, and untested behaviors.
- [x] Review staged changes and Git privacy checks; commit, push, and open one PR against `main` without merging.
