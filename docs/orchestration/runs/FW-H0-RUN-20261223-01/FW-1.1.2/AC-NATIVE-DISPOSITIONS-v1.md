# FW-1.1.2 Semantic Dispositions (`AC-NATIVE-01..05` & `NC01–NC10`)

- **Contract ID:** `C:FW-0.4.2>FW-1.1.2` (`contractVersion = 1`)
- **Authority Reference:** `RUL-175` (`SPEC.md` §3.1 & §4.1 item 1)
- **Product Baseline Pin:** `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f`
- **Status:** Design-only semantic closure; zero production code or schema edits.

---

## 1. Resolution of `AC-NATIVE-01` through `AC-NATIVE-05`

### `AC-NATIVE-01` — Deterministic Canonicalization & Strict Schema Rejection
- **Open Issue:** Prior `CONTRACT-RECEIPT-v1.md` referenced recursive key sorting without formalizing UTF-8/NFC normalization, whitespace preservation, `undefined` / non-finite number handling, `-0`, duplicate keys, or unknown-field rejection.
- **Disposition (`RESOLVED` in `CANONICALIZATION-SPEC-v1.md` & `C-FW-0.4.2-FW-1.1.2-v1.json`):**
  1. Canonical algorithm pinned to `folioweave-canonical-json-utf8-nfc-v1`: UTF-8 without BOM, recursive lexicographical (UTF-16 code-unit) object key sorting, preserved array order with duplicate prohibition on set-like lists (`capabilities`, `preserve`), and verbatim string whitespace preservation.
  2. Strict fail-closed rejection on: `undefined` (including object properties set to `undefined`), `NaN`, `±Infinity`, `-0`, `bigint`, non-NFC Unicode strings (`s !== s.normalize('NFC')`), lone surrogates, NUL bytes, non-plain objects / `Proxy`, prototype-pollution keys (`__proto__`, `constructor`, `prototype`), duplicate raw JSON keys, missing required fields, and unrecognized extra fields (`unknownFieldPolicy: "reject"`).
- **Verified By:** `TEST-VECTORS-NC01-NC10-v1.json` (`NC03`, `NC04a`, `NC04b`) & `tests/fw-native-authority-contract-group.test.ts`.

### `AC-NATIVE-02` — Immutable Binding vs. Mutable Lifecycle State Separation
- **Open Issue:** `CONTRACT-RECEIPT-v1.md` placed `revokedAt` and `consumedAt` inside the runtime envelope hashed into `bindingDigest` and then suggested emitting a new `bindingDigest` on lifecycle updates, conflating immutable authorization identity with mutable lifecycle state.
- **Disposition (`RESOLVED`):**
  1. `bindingEnvelope` (hashed into `bindingDigest`) contains **only** immutable grant and target/job binding fields (`schemaReference`, `approvalAuthority` without `revokedAt`/`consumedAt`, `approvalScope`, `staticIntent`, `resolvedTargetBinding`, `sourceArtifactIdentity`, `durableJobIdentity`, `hostAuthorityPolicy`).
  2. Mutable lifecycle state (`revokedAt`, `consumedAt`, `jobId`, `outcome`, `state`, `stateTransition`, `recordedAt`, `previousReceiptDigest`) lives strictly in separate `lifecycleReceipt` records hashed into `lifecycleReceiptDigest`.
  3. Across every lifecycle event (`approved` -> `consumed` -> `job-bound` -> `outcome-reconciled` or `approved` -> `revoked`), **`bindingDigest` never changes**.
- **Verified By:** `PC-01` lifecycle chain invariant in `tests/fw-native-authority-contract-group.test.ts`.

### `AC-NATIVE-03` — Strictly Acyclic Digest Input DAG
- **Open Issue:** Risk of circular digest dependencies between `operationDigest`, `resolvedTargetDigest`, `bindingDigest`, and receipt metadata (`validatedAt`), or volatile timestamp leakage into authorization digests.
- **Disposition (`RESOLVED`):**
  1. Enforced 4-level strict DAG:
     - Level 0: `schemaDescriptor` -> `schemaFingerprint`
     - Level 1a: `staticIntent.operationPayload` -> `operationDigest`
     - Level 1b: `resolvedTargetBinding.projection` (includes `operationDigest`, never `bindingDigest`) -> `resolvedTargetDigest`
     - Level 2: `bindingEnvelope` (includes `schemaFingerprint`, `operationDigest`, `resolvedTargetDigest`) -> `bindingDigest`
     - Level 3: `lifecycleReceipt` (references `schemaFingerprint` and `bindingDigest`) -> `lifecycleReceiptDigest`
  2. `validatedAt`, `receiptId`, and transport-only metadata sit outside all cryptographic digests (Level 4).
  3. Consumer verification explicitly asserts `operationDigest` matches recomputed `staticIntent.operationPayload` and `resolvedTargetDigest` matches recomputed `resolvedTargetBinding.projection` before checking `bindingDigest`.
- **Verified By:** `CANONICALIZATION-SPEC-v1.md` §3, `NC04a`, and acyclic DAG parity tests in `tests/fw-native-authority-contract-group.test.ts`.

### `AC-NATIVE-04` — Static User Intent vs. Fresh Current Target Resolution Predicates
- **Open Issue:** `server.ts#buildApprovalScope` hashes `EditOperation` into `operationDigest` without storing `sourceArtifactId` or a distinct `resolvedTargetDigest`, blurring static approved intent with fresh admission-time state.
- **Disposition (`RESOLVED`):**
  1. **`staticIntent`** captures the exact approved `EditOperation` (`operationId`, `documentFingerprint`, `operation`, `target`, `sourceArticleId`, `bindingState`, `preconditions`, `preserve`, `requiresApproval`) and its `operationDigest`.
  2. **`resolvedTargetBinding`** captures the fresh admission-time projection (`projectId`, `documentId`, `documentFingerprint`, `planId`, `planVersion`, `operationDigest`, `sourceArtifactId`, `sourceSha256`, `confirmedStoryBinding`, `storySnapshot` [`isActive`, `storyContext`, `editSafety`], `frameSnapshot` [`frameId`, `isVisible`, `spreadType`, `parentStoryId`], `validateStoryTargetStatus`) and its `resolvedTargetDigest`.
  3. At admission, the consumer MUST re-read current repository/artifact/plan/IDML state, run `validateStoryTarget` semantics + confirmed article-to-story binding checks, recompute `resolvedTargetDigest` from **live current state**, and reject any mismatch against the approved `bindingEnvelope` (`NC06`, `NC07`).
  4. **Explicit Production Gap Preserved:** Current `ApprovalScope` (`src/server/approval-store.ts`) and `buildApprovalScope` (`server.ts`) on `origin/main` do **not** yet store `sourceArtifactId` or `resolvedTargetDigest`. Those fields are explicitly marked `proposed-addition-not-on-main` in `C-FW-0.4.2-FW-1.1.2-v1.json` for `FW-1.3.2` / future implementation.
- **Verified By:** `NC06`, `NC07`, and `validateStoryTarget` alignment tests in `tests/fw-native-authority-contract-group.test.ts`.

### `AC-NATIVE-05` — Digest Equality Necessary, Never Sufficient for Authentication
- **Open Issue:** Risk of treating matching `bindingDigest` or persisted `actorId` as proof of live authentication or native host execution.
- **Disposition (`RESOLVED`):**
  1. **Session Authority:** `actorId` MUST come from server-owned `LocalPairing.authenticate(sessionToken)` at request/admission time; caller-supplied `actorId` fields are ignored/rejected (`NC05`). Matching `bindingDigest` with a missing, expired, or different-actor session fails closed.
  2. **Lifecycle & Replay Authority:** Matching `bindingDigest` with an expired (`now >= expiresAt`), revoked (`revokedAt !== null`), or consumed (`consumedAt !== null`) lifecycle state fails closed (`NC08`), as does an idempotency conflict (`NC09`).
  3. **Host Authority:** Matching `bindingDigest` and schema-valid `host-observed` JSON are **untrusted claims** (`local-inspector.ts`). Promotion to host-verified execution requires an authenticated worker/channel verifier; any `unknown-outcome` state requires explicit reconciliation and forbids blind retry (`NC10`).
- **Verified By:** `NC05`, `NC08a`–`NC08c`, `NC09`, `NC10a`–`NC10b`, plus production-component parity checks against `LocalPairing`, `LocalApprovalStore`, `NativeJobStore`, and `inspectResolvedNativeTarget`.

---

## 2. Negative Predicate Matrix (`NC01–NC10`)

| Predicate | Sub-cases | Condition Tested | Expected Error Code | Fail-Closed Behavior |
|---|---|---|---|---|
| `NC01` | `NC01a`, `NC01b` | Unknown `contractId` or unsupported `contractVersion` | `ERR_CONTRACT_IDENTITY_UNSUPPORTED` | Rejected before envelope inspection |
| `NC02` | `NC02` | Producer vs. consumer `schemaFingerprint` mismatch | `ERR_SCHEMA_FINGERPRINT_MISMATCH` | Rejected before digest verification |
| `NC03` | `NC03a`, `NC03b` | Extra unrecognized authority field or missing required field | `ERR_SCHEMA_FIELD_VIOLATION` | Strict closed-key check fails closed |
| `NC04` | `NC04a`, `NC04b` | Tampered payload / `bindingDigest` mismatch or canonicalization violation (`NaN`, `undefined`, non-NFC, `-0`) | `ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED` | Rejected on canonicalizer or SHA-256 mismatch |
| `NC05` | `NC05a`, `NC05b` | Caller-supplied `actorId` override or unauthenticated/expired `LocalPairing` session | `ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE` | Never trusts caller `actorId`; requires live session |
| `NC06` | `NC06a`, `NC06b` | `sourceSha256`/`sourceArtifactId`/`documentFingerprint` drift or stale `planVersion` | `ERR_STALE_SOURCE_OR_PLAN_IDENTITY` | Current-state check fails closed |
| `NC07` | `NC07a`, `NC07b` | Unconfirmed article-to-story binding or orphan/master/hidden/mismatched `frameId`/`storyId` | `ERR_TARGET_BINDING_OR_RESOLUTION_FAILED` | Live `validateStoryTarget` / `resolvedTargetDigest` fails closed |
| `NC08` | `NC08a`, `NC08b`, `NC08c` | Expired, revoked, or already-consumed approval at admission | `ERR_APPROVAL_NOT_ACTIVE` | Lifecycle check fails closed even if `bindingDigest` matches |
| `NC09` | `NC09` | Same job `(projectId, idempotencyKey)` with different `requestDigest` | `ERR_IDEMPOTENCY_CONFLICT` | Raises conflict; never creates or dispatches conflicting job |
| `NC10` | `NC10a`, `NC10b` | Unauthenticated/synthetic `host-observed` claim or ambiguous `unknown-outcome` blind retry | `ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED` | Blocks promotion and forces `reconciliation-required` |
