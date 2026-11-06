# Reliability, privacy and editorial recovery integration

Base: `ab938f999c0799dce09c4cb075d7f835bc53569e`. Original #35: `e6108c4e7ba8ea77dc9e9927e66c39ebbfb2d361`; original #36: `316d681c5c7af9c9c91151504ca75426fbaa4c75`.

## Six bounded review cycles

1. Requirements/main: merged #35 and #36 onto the current native publishing/recovery baseline, preserving already durable ProjectRepository/source storage rather than redeveloping it. Both merges were conflict-free; source semantics were independently reviewed.
2. Architecture: backup covers the existing projects, artifacts and authoritative NativeJobStore roots under the same cold data-root lease; no second native job authority introduced. Native bridge core from #47 remains unchanged; app/native lifecycle adapter acceptance is not claimed.
3. Security/privacy: restore uses a new location, validates digests/lineage, excludes approvals and installs a persistent fresh-approval-store marker, invalidating external old approval paths. Uncertain jobs are recovered only for reconciliation; queued restored jobs fail requiring a new operation. AI grants require explicit disclosure/version, bind source digest, expire, revoke and consume once; minimized structural counts/ordinal options exclude prose, IDs and arbitrary user slot strings.
4. Negative/fault tests: existing fault/lease/tamper/restart/restore/consent coverage retained. Independent review found empty/all-invalid AI choices were replaced with the first archetype and dangling result artifact IDs passed backup validation. Reproduced both with failing regressions, then changed them to explicit AI_NO_MATCH refusal and missing/foreign result lineage refusal. Twelve combined focused tests passed. No native crash injection performed.
5. Integrated verification: Bun 1.4.0 frozen unchanged lock / Node 22.23.3; **527 tests passed / 0 failed / 0 skipped**, lint, production build and **22 Chromium E2E passed**. Browser checks cover authoritative recovered history and read-only unknown/reconciliation states. No native host/private corpus executed.
6. Independent review: nonimplementing GPT-6 Luna Medium reviewer re-reviewed both focused fixes; no remaining P0/P1 found. Reviewer did not execute tests. Hosted checks/GitGuardian require exact published head verification before owner merge review.

## Bounded P2 backlog

- Fresh UI UUID per submit can duplicate structural reports/packages after a lost response. These endpoints have no native dispatch; this is not uncertain native replay. Retain intent keys across ambiguous failures and refresh history before resubmission in a later focused UX change.
- Unused AI grants can be revoked by API; UI immediately consumes consent after confirmation. No in-flight request cancellation promise.
- AI_NO_MATCH is refused and redacted by the API's generic provider failure response; a later UX refinement can expose a bounded no-match message without leaking provider exceptions.

The imported October roadmap is explicitly historical. Application/native Goal I #59 remains **BLOCKED-NOT-TESTED** under open Issue #46; synthetic backup/recovery success cannot satisfy host acceptance. No production native writing is enabled and the owner controls merges.
