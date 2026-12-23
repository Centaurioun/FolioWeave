# Canonicalization & Digest Specification v1 (`C:FW-0.4.2>FW-1.3.1`)

- **Contract ID:** `C:FW-0.4.2>FW-1.3.1`
- **Contract Version:** `1.0.0`
- **Canonicalization Identifier:** `FW-CANON-JSON-v1`
- **Digest Algorithm:** `SHA-256` (lowercase 64-character hexadecimal)
- **Product Source Baseline:** `main` `9888ea27c6b87924d98a30f2cc9e477c3ed92a1d` (tree `0f3e3c01ca41a998467c8d9aba058f918b30ad0d`)

---

## 1. Strict Separation from `FW-1.1.2` and `FW-5.3.1`

This specification governs **only** the `C:FW-0.4.2>FW-1.3.1` approval-consumption and idempotent job-admission contract edge:
- `C:FW-0.4.2>FW-5.3.1` covers artifact audit/manifest integrity (`report` orphan detection).
- `C:FW-0.4.2>FW-1.1.2` covers native authority threat modeling (`AC-NATIVE-01..05`, `NC01..NC10`).
- `C:FW-0.4.2>FW-1.3.1` covers **atomic single-use approval consumption, claim-journal saga admission, idempotent job creation (`same key + same digest` vs `same key + different digest`), revocation/concurrency races, crash-window recovery, and unknown-outcome halt**.

Its `contractId` (`"C:FW-0.4.2>FW-1.3.1"`), `schemaDescriptor`, `schemaFingerprint`, `bindingDigest` input schema, and paired producer/consumer receipts MUST NOT reuse or substitute for `FW-1.1.2` or `FW-5.3.1` fingerprints.

---

## 2. Canonical JSON Rules (`FW-CANON-JSON-v1`)

`FW-CANON-JSON-v1` matches the deterministic canonicalizer already used in `packages/contracts/src/index.ts` (`canonicalizeIssueCompositionProposal`) and `src/server/native-job-store.ts` (`canonicalJson`), hardened with fail-closed validation:

1. **Encoding & Whitespace:**
   - Compact UTF-8 JSON with **zero** whitespace between tokens, no BOM, and exact `:` / `,` separators.
2. **Object Key Ordering:**
   - Every JSON object's own enumerable keys are sorted recursively in ascending UTF-16 code-unit order (`Array.prototype.sort()`, i.e., `a < b ? -1 : a > b ? 1 : 0`).
   - Only plain objects (`Object.getPrototypeOf(v) === Object.prototype`) are permitted; symbol keys and prototype-pollution keys (`__proto__`, `constructor`, `prototype`) are rejected.
3. **Array Ordering:**
   - Array element order is preserved verbatim; elements are normalized recursively.
   - `capabilities` arrays in `ApprovalScope` MUST be non-empty, duplicate-free, and compared/hashed in canonical sorted order (`[...capabilities].sort()`) when constructing `bindingDigest` to prevent permutation ambiguity, while preserving declared schema validation rules.
4. **Primitives & Fail-Closed Rejections:**
   - `number`: MUST satisfy `Number.isFinite(v)`. `NaN`, `Infinity`, and `-Infinity` fail closed (`TypeError`). `-0` normalizes to `0`.
   - `string`: Preserved byte-for-byte in Unicode scalar sequence (never silently rewritten); lone UTF-16 surrogates (`0xD800..0xDFFF` unpaired) fail closed. Hex SHA-256 fields MUST be normalized/validated as lowercase `/^[a-f0-9]{64}$/`.
   - `undefined`, `function`, `symbol`, `bigint`, cyclic graphs: MUST fail closed (`TypeError`).
5. **Strict Unknown-Field Policy:**
   - Every contract object (`schemaDescriptor`, `admissionEnvelope`, `claimRecord`, `producerReceipt`, `consumerReceipt`) MUST be validated with strict exact-key / Zod `.strict()` checks before canonicalization. Unrecognized authority fields MUST fail closed.

---

## 3. Acyclic Digest Input Graph

All digests are lowercase SHA-256 over UTF-8 bytes of `FW-CANON-JSON-v1(...)` with strictly acyclic dependencies (no circular self-references and no mutable lifecycle timestamps inside immutable binding digests):

```
schemaDescriptor ──────────────────────────────────▶ schemaFingerprint
effectiveOperation ────────────────────────────────▶ operationDigest
(project/doc/source/plan/operationDigest/targetFacts) ─▶ resolvedTargetDigest
(contractId, projectId, mode, doc, source, plan, op, resolvedTarget, approvalId) ─▶ requestDigest
(contractId, contractVersion, schemaFingerprint, approvalId, actorId, scope,
 sourceArtifactId, resolvedTargetDigest, idempotencyKey, requestDigest, expiresAt) ─▶ bindingDigest
```

### 3.1 `schemaFingerprint`
```
schemaFingerprint = SHA-256(FW-CANON-JSON-v1(descriptor.schemaDescriptor))
```
`schemaDescriptor` contains:
- `contractId`: `"C:FW-0.4.2>FW-1.3.1"`
- `contractVersion`: `"1.0.0"`
- `edgeKind`: `"contract"`
- `canonicalization`: `"FW-CANON-JSON-v1"`
- `digestAlgorithm`: `"SHA-256"`
- `architectureSelection`: `"OPTION_B_RECOVERABLE_CLAIM_JOURNAL"`
- `envelopeFields`: ordered list of strict top-level and nested field descriptors (`contractRef`, `approvalBinding`, `admissionTarget`, `jobAdmission`, `claimLifecyclePolicy`)
- `bindingDigestInputOrder`: exact ordered field list included in `bindingDigest`
- `requestDigestInputOrder`: exact ordered field list included in `requestDigest`
- `claimStates`: `["claim_pending", "approval_consumed", "job_admitted", "dispatched", "unknown_outcome", "reconciliation_required", "reconciled_completed", "reconciled_aborted", "rejected_before_consume"]`
- `jobStates`: `["queued", "running", "succeeded", "failed", "unknown-outcome", "reconciliation-required"]`
- `negativeCaseIds`: `["AC-CONSUME-01", ..., "AC-CONSUME-12"]`

### 3.2 `operationDigest`
```
operationDigest = SHA-256(FW-CANON-JSON-v1(effectiveOperation))
```
Where `effectiveOperation` is the validated `EditOperation` with `requiresApproval: true` (matching `digestOperation()` in `server.ts`).

### 3.3 `resolvedTargetDigest`
```
resolvedTargetDigest = SHA-256(FW-CANON-JSON-v1({
  projectId,
  documentId,
  documentFingerprint,
  sourceArtifactId,
  sourceSha256,
  planId,
  planVersion,
  operationDigest,
  operation,
  target,
  sourceArticleId,
  bindingState,
  targetSafetyFacts
}))
```
Where `targetSafetyFacts` is computed strictly by server-side inspection (`storyActive`, `storyContext`, `editSafety`, `frameKnown`, `frameParentStoryId`, `articleBindingStatus`), never supplied by client payloads.

### 3.4 `requestDigest` (Job Idempotency Commitment)
```
requestDigest = SHA-256(FW-CANON-JSON-v1({
  contractId: "C:FW-0.4.2>FW-1.3.1",
  projectId,
  mode,
  documentId,
  sourceArtifactId,
  sourceSha256,
  issuePlanId,
  issuePlanVersion,
  operationDigest,
  resolvedTargetDigest,
  approvalId
}))
```
Keyed in both `ApprovalClaimJournal` and `NativeJobStore` by `(projectId, idempotencyKey)`.
- Same `(projectId, idempotencyKey)` + identical `requestDigest` (and identical `bindingDigest`) -> deterministic idempotent replay (returns existing `jobId` or reconciled terminal outcome).
- Same `(projectId, idempotencyKey)` + differing `requestDigest` (or differing `bindingDigest`) -> `IdempotencyConflictError` (`409 Conflict`).

### 3.5 `bindingDigest` (Per-Instance Approval-Consumption-to-Job Binding)
```
bindingDigest = SHA-256(FW-CANON-JSON-v1({
  contractId: "C:FW-0.4.2>FW-1.3.1",
  contractVersion: "1.0.0",
  schemaFingerprint,
  approvalId,
  actorId,
  projectId,
  documentId,
  sourceArtifactId,
  sourceSha256,
  documentFingerprint,
  planId,
  planVersion,
  capabilities: [...capabilities].sort(),
  operationDigest,
  resolvedTargetDigest,
  idempotencyKey,
  requestDigest,
  expiresAt
}))
```
Mutable lifecycle fields (`revokedAt`, `consumedAt`, `claimedAt`, `jobId`, `validatedAt`, `reconciledAt`) are **excluded** from `bindingDigest` so the immutable authorization binding remains invariant across Claim Journal state transitions (`claim_pending` -> `approval_consumed` -> `job_admitted` -> `reconciled_*`).

---

## 4. Producer and Consumer Verification Rule

1. Producer (`FW-0.4.2`) emits `C-FW-0.4.2-FW-1.3.1-v1.json` and `PRODUCER-RECEIPT-FW-0.4.2-v1.json`.
2. Consumer (`FW-1.3.1`) independently parses the contract descriptor, canonicalizes `schemaDescriptor` via `FW-CANON-JSON-v1`, recomputes `schemaFingerprint`, verifies all test vectors and crash-window invariants, and emits `CONSUMER-RECEIPT-FW-1.3.1-v1.json`.
3. Compatibility holds if and only if:
   - `producer.contractId === consumer.contractId === "C:FW-0.4.2>FW-1.3.1"`
   - `producer.contractVersion === consumer.contractVersion === "1.0.0"`
   - `producer.schemaFingerprint === consumer.schemaFingerprint === recomputedSchemaFingerprint`
   - `producer.schemaFingerprint !== FW_1_1_2_FINGERPRINT` and `producer.schemaFingerprint !== FW_5_3_1_SHA256`
   - For every vector/instance, producer and consumer independently compute identical `bindingDigest` and `requestDigest`.
