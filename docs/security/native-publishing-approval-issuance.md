# Native publishing approval issuance

## Status

Proposed remediation for `FW-R29-NATIVE-AUTHORITY-CLOSURE-01`, based on product baseline `0c5624b855f2c866f77471b10d7b5906c4a083d7`. This document describes the candidate integration. It does not authorize a live key, server, pairing, approval, admission, or native dispatch.

## Confirmed gap

The native publishing engine verifies `NativePublishingApproval` with `FOLIOWEAVE_APPROVAL_HMAC_KEY`. The CLI accepts a pre-existing signed JSON file. The local application separately records an authenticated `LocalApprovalStore` approval and atomically consumes it into a durable admission claim and queued job. No production path currently turns that consumed owner approval into the signed native approval. The historical R16 journal proves local approval consumption and admission, but does not preserve the native signature or its issuer. The historical signing provenance is unrecoverable from the retained evidence.

The current admission record also does not preserve the DOCX and composed IDML digests as distinct facts. The native verifier's composed-IDML check compares the composed hash to the admission source hash. That cannot represent a composition whose base IDML and derivative IDML have different bytes.

Ruling 30 accepts the missing issuer and split authority objects as defects and authorizes their integrated repair in the same Draft PR. It also requests a loopback listener regression test. Inspection of the exact pinned `server.ts` at `0c5624b855f2c866f77471b10d7b5906c4a083d7` shows `app.listen(port, '127.0.0.1', ...)` already binds loopback; the reported `0.0.0.0` premise is not present at this baseline. Preserve this existing behavior and test the actual listener path rather than introducing an unnecessary bind setting.

## Proposed authority path

1. A paired local operator session uses the existing same-origin loopback mechanism. Pairing proves possession of the configured local pairing secret; it does not independently prove a person's OS identity.
2. The authenticated approval request explicitly asks for both the existing exact edit operation and `native-publish`. It includes the completed composition ID, selected article/story, a new admission idempotency key (also the native run ID), and an allowlisted PDF preset. The server fixes the output root to `<server-workspace>/.local/artifacts/publishing`; the operator cannot choose a different root. This explicit native scope is stored in `LocalApprovalStore` with the edit operation scope.
3. The server resolves the composition record, selected article, source DOCX, source IDML and derivative artifact from repository-owned state. It computes or reads digests from those records and bytes. The caller does not provide hashes for signing.
4. Admission requires the same idempotency key and operation. It keeps the existing lock order, single-use approval consumption, job creation, and journal transitions. It persists a digest of the complete native publishing scope in the claim.
5. The server signs a native publishing approval only for the exact consumed approval and `job_admitted` claim. It derives `jobId`, actor, operation, story, plan versions, output root/run ID and expiry from validated records. It derives the DOCX, source IDML and composed IDML hashes from the completed composition and integrity-verified artifact store.
6. Admission retries for the same idempotency key can reproduce the same signed approval from the same consumed approval and claim. `approvedAt` and `expiresAt` come from the persisted approval record. The server revalidates that the same claim/job, operation, composition and key are current. A conflicting operation or composition fails closed. No new approval is consumed during a retry.
7. The CLI verifies the HMAC and durable claim independently before dispatch. It checks the DOCX and composed IDML bytes directly; the signed base source-IDML hash must match the durable claim and semantic context.

The issuer accepts identifiers and the approved operation, not an approval payload or key. It must compare the operation digest to the admitted claim, the source article and target story to the current plan and completed composition, the DOCX identity to the composition record, and the derivative IDML identity to the integrity-verified artifact. It must refuse missing, stale, incomplete, ambiguous, or mismatched state. An edit-only approval cannot issue a native publishing approval.

## Signing key

Keep `FOLIOWEAVE_APPROVAL_HMAC_KEY` as the existing trust root. Add an explicit, no-overwrite initializer that generates 32 random bytes in the private FolioWeave data root under a mode-0600 file in a mode-0700 directory. Server startup may load the configured key file into process memory; it must reject symlinks, non-regular files, permissive modes, and conflicting environment/file keys. Missing or invalid key configuration disables native approval issuance and fails closed. The initializer must never print key material or replace an existing file. Pairing and signing keys remain separate.

## Failure and replay behavior

The signing key is validated before admission can consume an approval. Approval issuance after the durable admission is deterministic from the consumed approval and claim. If the HTTP acknowledgement is lost, the same idempotent admission request returns the same admitted job and can reconstruct the same approval. The existing claim journal and job journal remain authoritative; no recovery state is manually edited or bypassed.

## Network boundary

The production listener must bind to `127.0.0.1`, matching the same-origin pairing and admission assumptions. It must not listen on all interfaces. Browser requests continue to require the existing loopback host, same-origin and session checks.

## Threats and controls

| Threat | Control |
| --- | --- |
| Unauthenticated signing oracle | Require the existing paired local operator session, same-origin loopback request, explicit native-publish scope, consumed single-use approval, and matching admitted claim. |
| Client chooses arbitrary signed scope | Resolve hashes, actor, target, versions, composition and job from trusted repositories, stores and journals; fix the output root; validate the run ID and preset; accept no raw approval payload. |
| Replay or concurrent reuse | Keep existing admission writer locks and one-use approval; bind a single job and claim; permit only idempotent reconstruction for the same admitted request. |
| Artifact replacement | Verify source and derivative artifact metadata and bytes against their recorded digests before signing; the CLI rehashes all files before dispatch. |
| Key substitution or downgrade | Preserve the existing environment key trust root; reject environment/file disagreement; initialize with exclusive creation and no overwrite. |
| Remote access to local authorization | Bind HTTP listener to IPv4 loopback and keep same-origin/session checks. |
| Partial failure after admission | Validate key and scope before consumption; persist claim/job before returning approval; idempotent retry reconstructs approval from durable records. |
| Synthetic proof mistaken for production proof | Continue to report structural composition as unverified layout; this change authorizes only the existing native engine path and does not assert native success. |

## Acceptance evidence

The implementation is acceptable only after exact-main-independent source verification, focused security tests plus the full canonical test, typecheck, build and Chromium suites, hosted CI on the exact candidate, six recorded Builder–Critic cycles, and a separate final review. Automated tests use isolated synthetic stores and keys and never start InDesign.
