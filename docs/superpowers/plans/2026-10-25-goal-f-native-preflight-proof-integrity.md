# Goal F Native Preflight and Proof Integrity Implementation Plan

> **For agentic workers:** This is a single-owner integration plan. Audit/proof source and their paired tests are owned by the lead. Read-only explorers and independent reviewers may report findings but may not edit implementation files.

**Goal:** Implement deterministic, strict audit and proof contracts that cannot turn missing or synthetic evidence into press-ready status.

**Architecture:** Add standalone Zod schemas and evaluators under `packages/renderer-contracts/src/`; bind audit and proof to immutable artifact/document identities; require explicit trusted callbacks to elevate proof. Keep existing shared contracts and UI untouched.

**Tech Stack:** TypeScript, Zod 4, Node test runner, existing `tsx` scripts.

**Spec:** `docs/superpowers/specs/2026-10-25-goal-f-native-preflight-proof-integrity-design.md`

## Global Constraints

- Work from baseline `3aba9c8879aad912f2b52ed92e3cf72fe3dd6d15` on `goal/f-native-preflight-2026-10-25`.
- Do not change `packages/contracts/src/index.ts`, UI, server/repository/CI, IDML, or DOCX code.
- Use synthetic JSON fixtures only; no Adobe app, private documents, licensed fonts, or native export.
- Preserve legacy status and artifact metadata semantics.
- Every unavailable check has an explicit reason and is never treated as pass.

## Review Focus

- Empty, duplicate, or omitted required checks must not yield press-ready status — audit schema/evaluator tests.
- Counts and observed/expected coverage must reconcile with occurrence rows — audit tests.
- Synthetic/structural or host-reported-untrusted data must never attest native verification — audit and proof tests.
- Source/derivative/document/output identity mismatch must prevent readiness/promotion — audit and proof tests.
- Host timeout, incomplete preflight, or unapproved human review must prevent promotion — proof tests.

---

### Task 1: Audit contract and deterministic evaluator

**Files:** Create `packages/renderer-contracts/src/native-audit.ts`; create `tests/native-audit-contract.test.ts`.

- [x] Write required positive, mixed-status, and false-clean regression cases.
- [x] Run the focused test and record expected RED evidence.
- [x] Implement strict schemas, cross-field invariants, and `evaluateNativeAuditReport`.
- [x] Run focused tests; refine based on observed failures.

### Task 2: Proof attestation and trusted promotion gate

**Files:** Create `packages/renderer-contracts/src/proof-attestation.ts`; create `tests/native-proof-attestation.test.ts`.

- [x] Write positive, blocked, tampering, and legacy-compatibility cases.
- [x] Run the focused test and record expected RED evidence.
- [x] Implement strict attestation schema plus evaluator with default-deny trust callbacks.
- [x] Run focused tests; refine based on observed failures.

### Task 3: Eight refinement cycles, review, integration verification

**Files:** Update this plan with dated cycle evidence; create a Goal F technical report under `docs/superpowers/reviews/`.

- [x] Record each actual cycle's evidence, correction, and retest result; no planned cycle counts as complete.
- [x] Request independent code review of the isolated diff; resolve blockers and re-review fixes.
- [x] Run focused tests, full tests, typecheck, build, diff checks, and privacy/ownership checks.
- [ ] Commit and push the scoped branch; open one PR against main; never merge.

## Evidence-driven refinement cycles

1. **Red boundary:** the first focused audit run returned `ERR_MODULE_NOT_FOUND` for the intentionally not-yet-created module (exit 1). Implemented the first schema/evaluator against the written tests; no false pass was counted from a missing test runner.
2. **Identity and measurement fixture correction:** the first audit run reported 3 failed tests of 7 because the fixture omitted derivative project identity and reused a generic boolean that implied overset. Made fixture identities complete and measurements category-specific; focused tests then passed 7/7.
3. **Cross-test mutation and units:** combined focused tests exposed shared mutable test identities and showed that `pt` was accepted for DPI. Cloned identities per report and constrained category units; focused tests reached 12/12.
4. **Proof shape classification:** source-proof fixture exposed that nullable host/renderer fields must be represented explicitly as `null`; structural output was then covered independently. Source and structural proof cases pass schema and classification tests.
5. **Document identity binding:** a proof negative case with the wrong native document was initially accepted. Added `nativeDocumentId` to audit identity and required exact equality in proof; the tampering/timeout/incomplete-coverage test passes.
6. **Authenticated evidence boundary:** independent review found audit JSON could self-assert native observations and yield a readiness result. Added default-deny `verifyNativeEvidence`, `verifyAuditEvidence`, and proof trust callbacks. No callback means no trusted readiness; unit stubs are documented as interface tests only.
7. **False-clean measurement semantics:** independent review found booleans/strings could masquerade as DPI/counts and missing thresholds could pass. Added category-specific value, unit, threshold and capability rules; added rejected-value and thrown-verifier tests. Focused suite passed 17/17.
8. **Proof-only verification label and review authentication:** review found standalone audit could claim press-ready without output-bound authenticated review. Replaced the audit result with `preflight-clear`; made proof evaluation the only layer returning `native-app-verified`; added default-deny `verifyHumanReview` for both review records. Independent follow-up found no remaining blocker/important issue. Focused tests passed 18/18; final repository regression passed 333/333, typecheck/build/diff/privacy checks passed, with the build's existing large-chunk warning recorded in the review report.
