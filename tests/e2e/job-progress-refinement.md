# G-50 UI refinement review

1. **Scope fit:** Keep one job history in Export; project scoping prevents mixing another publication's jobs.
2. **Privacy:** Return only identifiers, state/version/timestamps, failure code and artifact IDs; omit worker/host session details. The recovery test seeds worker lifecycle data and asserts the response's exact public shape.
3. **Crash behavior:** On application startup, the durable store maps interrupted running jobs to `reconciliation-required`; history reads the post-recovery state after a reload.
4. **Recovery safety:** History is read-only. No cancel, retry or operator state-transition action exists; the current renderer route cannot confirm termination or safely resolve a possibly dispatched operation.
5. **Feedback and accessibility:** Refresh and empty/error states are explicit. Terminal states use live status; failure and uncertain outcomes use alerts; unknown states preserve their server-provided value.
6. **Proof and outputs:** Native verified proof remains unavailable. Artifact links use only IDs included in the job projection; no output ID means no download action.

Fresh checks for this revision: `tests/native-job-server.test.ts` (4/4), `tests/e2e/job-progress.spec.ts` (3/3), `npm run lint`, `npm run build`, and the full unit suite (418/418) passed.
