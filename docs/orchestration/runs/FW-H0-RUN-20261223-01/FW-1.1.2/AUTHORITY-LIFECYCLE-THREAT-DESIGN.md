# FW-1.1.2 — Native Approval Authority Lifecycle Threat Design

**Classification:** synthetic design and store-level threat qualification; not product acceptance

**Source baseline:** `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f` / tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`

**Governance reference:** proposed Throughput-First Orchestration v2 catalog at `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f`; task FW-1.1.2 exit: “identity/approval/job/target binding design and threat-negative fixtures”

**Evidence type:** static source review plus synthetic local test data only

## Authority lifecycle proposed for design review

The authorization chain should be modeled as one exact, versioned tuple:

`paired actor/session → approval record → canonical operation and resolved target → durable idempotent job → authenticated host admission → terminal outcome/reconciliation`

Each edge needs an explicit proof. The actor must come from a currently authenticated session, never a request field. An approval must bind actor, project, document, source hash and document fingerprint, plan ID/version, canonical operation digest, capability, and any required IDML-to-INDD lineage digest. At admission, the current source/plan/target must be re-resolved and compared to that approval. Approval consumption and durable job creation need a documented atomicity/recovery rule; where a cross-store transaction is unavailable, a durable state machine must make partial commits recoverable and prevent replay. The host must authenticate the authorized job and exact target itself. A timeout after dispatch is `unknown-outcome` until reconciled; it must never be treated as permission to blindly retry a mutation.

This is a design target, not an assertion that those guarantees are currently integrated. Existing store APIs cannot alone establish the full chain.

## Current production components observed at the pinned baseline

- **Pairing:** `src/server/local-pairing.ts` checks a configured local secret, derives a stable local actor identifier from it, issues a random expiring session token, and authenticates server-held session state. `server.ts` routes pairing through same-origin loopback checks and an HttpOnly, SameSite=Strict cookie. This is local shared-secret session control, not independently verified human identity or physical-presence attestation.
- **Approval API:** `server.ts` creates approval scope after checking IDML source/report hash, project/plan ownership and version, confirmed story binding where relevant, operation capability, and semantic target validation. It exposes create, revoke and read-only verify routes; those responses explicitly declare native mutation disabled. The verify route is not native execution.
- **Approval store:** `src/server/approval-store.ts` persists actor-scoped approvals and exact scope; `verify` checks actor, scope, expiry, revocation and consumption. `consume` enforces those checks and records one-time consumption. Static call-site search found no `consume()` invocation in `server.ts`; therefore route verification is not evidence of atomic consume-plus-job admission.
- **Job store:** `src/server/native-job-store.ts` persists jobs with immutable request/source/plan/operation/approval identity and project-scoped idempotency behavior. Same key plus same request digest returns the existing job; same key plus different digest raises `IdempotencyConflictError`. It can validate consumed approval lineage when supplied an approval store. These are store capabilities; this task does not claim that every native dispatch path composes them correctly.
- **Target/host boundary:** `packages/native-bridge/src/target-resolver.ts` uses a trusted resolved-target capability. `packages/native-bridge/src/local-inspector.ts` rejects a schema-valid claimed `host-observed` response because the repository has no authenticated worker/pairing verifier. No host transport or native operation was used here.

## Threat fixture package and evidence interpretation

`tests/fw-native-authority-threat-qualification.test.ts` is the executable synthetic fixture package. It uses temporary directories, synthetic identifiers/digests and the existing `LocalPairing`, `LocalApprovalStore`, `NativeJobStore`, and trusted-target capability consumer. It does not add a second authorization implementation or alter production files. It verifies the component behavior named in each fixture only. It does not prove that API routing, approval consumption, job creation, target resolution and native host admission are integrated as one transaction.

**Execution status:** On EXCHANGE-0026/RUL-135–136 authorization, the assigned worktree was reverified at baseline `3674595a6eb3896736ccd8d3dcea865c553f37a4` / tree `a6222e90f3fe0b677965b8a538068ed0f6446d45`; lock SHA-256 remained `652c7df732a1ae9874eaaa39ddebbddff4ebca86744150f700b505a546b85dc`, and available disk was 37 GiB. The authorized command `/Users/yusuf/.bun/bin/bun install --frozen-lockfile --ignore-scripts` completed with Bun 1.4.0, installing 263 packages and leaving the lockfile unchanged. First focused run of `/Users/yusuf/.bun/bin/bun test tests/fw-native-authority-threat-qualification.test.ts` returned **14 pass / 1 fail**: TN11 expected `INVALID_APPROVAL_SOURCE_SHA256`, while the existing production store actually throws `INVALID_APPROVAL_SOURCESHA256`. Only the task-local expectation was corrected to match that observed production error. The exact focused command was rerun and returned **15 pass / 0 fail across 1 file** (TN01–TN12 and three positive controls). The first failure was an assertion-text mismatch, not a production behavior failure. No production file or shared contract changed.

All 15 passing cases exercise existing production components directly: TN01–TN04 `LocalPairing`, TN05–TN09 `LocalApprovalStore`, TN10 `NativeJobStore` idempotency, TN11 `LocalApprovalStore` scope validation, TN12 the native target capability consumer, and the three controls those same components. None exercises the composed API-to-job-to-authenticated-host path; none is an end-to-end native guarantee or a test of the proposed lifecycle design itself.

The acceptance cases “invalid metadata,” “unsupported versions,” “manifest digest mismatch,” “deterministic enumeration,” and “manifest immutability” remain distinct artifact-manifest contract cases associated with the FW-0.4.2 → FW-5.3.1 contract edge. This FW-1.1.2 package does not renumber, redefine, duplicate, or claim those cases. TN11’s malformed approval scope is its own FW-1.1.2 negative case and is not a substitute for artifact-manifest metadata validation.

The current FW-0.4.2 consumed-contract predicate also remains open: an unreferenced report ID is omitted from `audit().orphanFileIds`, and full restore-consumer compatibility has not been executed. This is a separate blocked edge predicate; the FW-1.1.2 authority fixtures do not satisfy or replace it.

| ID | Threat / case | Component-level expected outcome | Integration guarantee still unproven |
|---|---|---|---|
| TN01 | Pairing disabled or unusable secret | Pair operation yields no session | Deployment config and route fail-closed behavior |
| TN02 | Incorrect pairing secret | No session issued | Rate limiting through live HTTP route and durable abuse behavior |
| TN03 | Forged/unknown session token | Authentication returns null | Cookie/session binding across API calls and browser lifecycle |
| TN04 | Expired pairing session | Authentication returns null | Revocation and expiry observed by all process/host boundaries |
| TN05 | Approval used by another actor | Store verification fails | Actor identity provenance through admission and host execution |
| TN06 | Changed operation digest | Store verification fails on scope mismatch | Canonical operation/target re-resolution at native dispatch |
| TN07 | Expired approval | Verify fails; consume rejects | Clock/recovery consistency across independent processes |
| TN08 | Revoked approval | Verify fails; consume rejects | No job can race between route verification and revocation |
| TN09 | Replayed consumed approval | Second consume rejects | Atomic consume plus job admission and host-side exactly-once behavior |
| TN10 | Same job key, different request digest | Job store raises idempotency conflict | Caller maps conflict safely and never dispatches conflicting payload |
| TN11 | Malformed source fingerprint in approval scope | Production store rejects invalid scope | API/contract validation and source freshness in the final host boundary |
| TN12 | Forged plain target object | Trusted-target capability consumer returns false | Host authenticity, target persistence, and transport channel security |
| PC01 | Correct configured pairing secret | Session authenticates before expiry | Human identity or physical confirmation (not covered) |
| PC02 | Exact-scope approval | Verify succeeds and first consume records consumption | Atomic job/host composition (not covered) |
| PC03 | Same job key and same request digest | Existing job identity is returned | Native exactly-once mutation (not covered) |

## Negative cases for later integration qualification

The synthetic store cases do not cover stale plan/source races between verification and dispatch, a request-supplied actor override, target changes after approval, concurrent approval revoke and job admission, crash between approval consumption and job persistence, journal recovery with an ambiguous host outcome, fabricated host provenance, cross-process approval-store writers, or host lease exclusivity. These remain explicit later integration/native qualification items. They must be tested on isolated synthetic data first and must fail closed without upgrading synthetic evidence to native evidence.

## Scope and authority boundary

Only this design document and task-specific synthetic test are in scope. No production approval/API/native code, shared contract, UI, migration, original source artifact, or real user data is changed. No InDesign or Antigravity was launched. No native job was dispatched. Passing these fixtures would be component-level synthetic evidence only, not native compatibility, integration acceptance, or authorization to operate a host. Publication is not authorized by this task; hold the candidate locally for Critic review.
