# Goal I — Reliability and Hardening Design

## Intent

Make the merged multi-article Composer more reliable during interrupted cross-store operations, keep artifact and approval claims verifiable, remove obsolete README statements, and correct only build issues reproduced on the current Goal I base. Use synthetic fixtures only; preserve concurrent goal work by changing only Goal I-owned paths.

## Goals and boundaries

- Exercise each important durable transition from the recovery matrix, including restart, same-key replay, and conflicting-key rejection. Assert no false completion, duplicate derivative, missing QC success, hash drift, source mutation, or unreconcilable partial state.
- Review existing local persistence, artifact path/symlink/hash checks, loopback/same-origin controls, approval semantics, diagnostics, and restart behavior. Add regressions and fixes only for reproducible defects.
- Update README claims to describe editable multi-article IDML derivatives, the supported DOCX subset, structural QC/provenance, deterministic recovery/idempotency, untested InDesign compatibility, and unavailable native PDF/INDD export.
- Re-run install, tests, typecheck, and build using the repository-pinned toolchain. Fix Vite/bundle warnings only if a narrow correction is demonstrated safe.
- Do not modify IDML core, DOCX core, renderer contracts, shared contracts, broad dependency versions, or CI without a concrete issue and integrator coordination.

## Approaches

1. **Recovery-first hardening (chosen):** add missing transition-level fault coverage, repair only behavior shown wrong by those tests, audit existing security controls and document confirmed limits. This directly closes the review’s stated recovery gap while minimizing overlap with Goals A/B/D.
2. **Broad persistence redesign:** replace or unify job, repository, and artifact storage. Rejected because current stores already expose recovery mechanisms and the objective explicitly rules out speculative redesign.
3. **Documentation-only update:** correct product claims but leave the known recovery coverage gap. Rejected because the review and implementation plan identify untested durability boundaries.

## Implementation outline

- First map current service and store fault points to the recovery matrix and existing tests; distinguish already-covered store-local atomicity tests from missing end-to-end composition transitions.
- Add focused regression tests before any implementation fix. Keep each injected outcome tied to an expected job state, record lifecycle, published artifact count, hash, and retry result.
- Inspect the existing security test evidence before adding or changing controls; do not access user data or loosen protections.
- Update README and add a Goal I review record with actual test, build, CI, and privacy evidence.
- Use only Goal I-owned paths. If root dependency or CI changes become necessary, stop that edit and coordinate with the central integrator.

## Verification and delivery

Run focused recovery/security tests, full `npm test` (or the exact pinned CI equivalent), typecheck, production build, diff/privacy inspection, and hosted checks on the pushed commit. Commit and push `goal/i-reliability-2026-10-25`, open a scoped PR against `main`, and do not merge. Report unverified native behavior and any residual risk explicitly.
