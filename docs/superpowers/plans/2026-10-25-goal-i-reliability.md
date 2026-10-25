# Goal I — Reliability and Hardening Implementation Plan

> **Spec:** `docs/superpowers/specs/2026-10-25-goal-i-reliability-design.md`
> **Base:** `ab1cde5c8a04a6f3031b06d4a31882d434ed946a`

## Ownership and boundaries

- Modify `tests/issue-composition-recovery.test.ts` and, only when a failing test proves behavior is wrong, `src/server/issue-composition-service.ts`.
- Reuse the existing storage security tests; add tests only for unproven or reproducible gaps in `tests/artifact-store.test.ts`, `tests/request-origin.test.ts`, or the narrowly related server tests.
- Update `README.md`; add `docs/reviews/2026-10-25-goal-i-reliability-review.md` with the eight evidence-backed refinement cycles.
- Change `vite.config.ts` only if the warning reproduces and the correction is low risk. Do not edit `packages/contracts/src/index.ts`, `packages/idml-core/`, `packages/docx-core/`, `packages/renderer-contracts/`, root dependency manifests, or CI without a concrete defect and integrator coordination.

## Tasks

### 1. Establish current reproducible baseline

- Install exactly from `bun.lock` with `bun install --frozen-lockfile` in the isolated worktree.
- Run the current full suite, typecheck, and production build before implementation; record actual failures and warnings.
- Review exact current-head CI/toolchain behavior after the branch is pushed.

### 2. Map recovery transitions and current evidence

- Map request acceptance, source artifact, job creation/running, running composition record, derivative publication, QC publication, artifacts-published record, succeeded job, completed record, restart reconciliation, same-key replay, and conflicting-key replay to service/store hooks and tests.
- Mark each case covered, partially covered, or missing. Reuse existing store-local tests for atomic writes, symlinks, traversal, hash-on-read, approvals, and same-origin policy.

### 3. Add missing composition fault-injection regressions first

- Keep the existing in-memory service-double fault table as unit-level transition evidence; it does not prove durable restart behavior.
- Add real-store, restart-based fault cases for QC publication, pending-record persistence, succeeded-job transitions, completed-record persistence, and artifact-store publication that returns an ambiguous error after manifest publication.
- Assert the composition-level behavior when an artifact blob is published before its manifest: preserve/audit the orphan, refuse unsafe duplicate publication while state is ambiguous, and document when recovery requires owner/operator reconciliation.
- For each case assert authoritative reopened job/record/artifact state, no false completion, at most one derivative and QC publication, stable derivative hash on retry where retry is permitted, and immutable source IDML/DOCX bytes.
- Assert missing/invalid QC can never be represented as complete; assert matching idempotency keys converge and conflicting content fails closed.
- Run focused tests and confirm each new regression fails before any production-code fix.

### 4. Fix only proven recovery defects

- Trace each failing case to the exact persistence boundary and add the smallest repair in `issue-composition-service.ts`.
- Re-run the injected case after each fix, then the complete focused recovery/security test set.

### 5. Security and technical-debt evidence pass

- Reconcile each requested security surface with tests and source: atomic persistence; artifact IDs/paths; symlink/hardlink behavior; digest validation on read; loopback/same-origin mutation gate; approval scope/replay; diagnostic privacy; restart state.
- Re-run pinned build tooling and determine whether Vite's `__dirname` warning and bundle-size warning reproduce. Correct only a narrow, measurable issue; coordinate shared dependency or CI changes with the integrator.

### 6. Documentation and eight-cycle review

- Correct README Composer capabilities, bounded DOCX fidelity, structural QC/provenance, deterministic recovery/idempotency, native compatibility status, and native export availability.
- Record eight successive review cycles. Each cycle must cite actual source/test/build/privacy/CI evidence and state decisions or remaining gaps; do not present rereading as an independent runtime trial.

### 7. Final verification and delivery

- Run focused recovery/security tests, full `npm test`, `npm run lint`, `npm run build`, and `git diff --check`.
- Inspect complete diff and staged paths for private data; verify no changes to source originals (synthetic inputs only).
- Commit and push the requested branch, open a scoped PR to `main`, and read exact hosted CI for the pushed SHA. Do not merge.
- Finish with branch/commit/PR, tested fault cases, confirmed fixes, CI, remaining risks, and separate owner-approval needs.
