# FolioWeave Native Authority Canonicalization & Digest Specification v1

- **Contract ID:** `C:FW-0.4.2>FW-1.1.2`
- **Contract Version:** `1`
- **Canonicalization Algorithm ID:** `folioweave-canonical-json-utf8-nfc-v1`
- **Digest Algorithm:** `sha256` (lowercase 64-character hexadecimal)
- **Product Baseline Pin:** `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f` (tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`)
- **R3 Reference Baseline:** `b460a89d030603cd4be4d4ee1ec6c9439912e229` (tree `483d09378fde950d5731c40f94b199db0bac0bb4`)
- **Status:** Design-only contract specification (`FW-NATIVE-AUTHORITY-CONTRACT-GROUP-01`); zero production implementation edits.

---

## 1. Purpose and Scope

This document defines the exact deterministic serialization, Unicode normalization, strict type validation, closed-schema enforcement, and acyclic digest graph for the `C:FW-0.4.2>FW-1.1.2` producer–consumer contract edge. It resolves `AC-NATIVE-01`, `AC-NATIVE-02`, and `AC-NATIVE-03` (`RUL-175`) and pairs with `AC-NATIVE-DISPOSITIONS-v1.md` (`AC-NATIVE-04`, `AC-NATIVE-05`).

---

## 2. Deterministic Canonical JSON (`folioweave-canonical-json-utf8-nfc-v1`)

Every cryptographic digest in `C:FW-0.4.2>FW-1.1.2` MUST be computed over the UTF-8 byte sequence produced by `canonicalize(value)` with **no UTF-8 BOM**, **no insignificant whitespace**, and **no trailing newline**.

### 2.1 Accepted Value Types and Strict Rejections

1. **Primitives:**
   - `null`: serialized as `null`.
   - `boolean`: serialized as `true` or `false`.
   - `number`: MUST satisfy `typeof v === 'number' && Number.isFinite(v)`.
     - **Forbidden:** `NaN`, `Infinity`, `-Infinity`, `bigint`.
     - **Negative Zero Rule:** `-0` (`Object.is(v, -0)`) MUST be rejected during strict input validation (`ERR_CANONICALIZATION_NEGATIVE_ZERO`) rather than silently coerced, preventing producer/consumer numeric ambiguity.
     - **Number Formatting:** Follows ECMAScript `Number::toString` / RFC 8785 §3.2.2.3 serialization (`JSON.stringify(v)`). Integer fields (`contractVersion`, `planVersion`, `sizeBytes`) MUST additionally satisfy `Number.isSafeInteger(v)`.
   - `string`: MUST be valid UTF-16/UTF-8 with **no lone surrogates** (`!String.prototype.isWellFormed || v.isWellFormed()`), **no NUL bytes (`\u0000`)**, and **MUST already be in Unicode Normalization Form C (`v === v.normalize('NFC')`)**.
     - **NFC Rule:** Unnormalized strings (`v !== v.normalize('NFC')`) MUST fail closed (`ERR_CANONICALIZATION_NON_NFC_STRING`) rather than being silently rewritten, preserving the core invariant against silent editorial or identifier mutation.
     - **Whitespace Rule:** Whitespace inside string values (spaces, tabs, newlines, Turkish diacritics/punctuation) is preserved verbatim with zero trimming or collapsing; identifiers and hashes MUST still satisfy their closed regex/non-empty checks.
     - **Escaping:** Serialized via RFC 8785 §3.2.2.2 (`JSON.stringify(v)` minimal escaping for control characters, `\"`, and `\\`).
2. **Forbidden Values:**
   - `undefined`, `function`, `symbol`, `bigint`, `Date` (must be pre-formatted ISO-8601 UTC strings), `RegExp`, `Map`, `Set`, `Buffer`/`Uint8Array`, class instances with custom prototypes, and ES `Proxy` objects MUST all be rejected fail-closed (`ERR_CANONICALIZATION_UNSUPPORTED_TYPE`).
   - Specifically, object properties with value `undefined` are **forbidden** inside canonicalized objects (optional fields such as `idmlInddLineageScopeDigest` or `frameId` MUST be omitted completely when absent, never serialized with `undefined` or silently coerced to `null`).
3. **Arrays:**
   - Order is **preserved verbatim** (`[e_0, e_1, ..., e_{n-1}]` joined by `,` with no spaces).
   - Sparse arrays / holes are forbidden.
   - Where set-like semantics are intended (`capabilities`, `preserve`), arrays MUST still carry deterministic ordering and MUST NOT contain duplicate elements; uniqueness is enforced by schema validation before canonicalization.
4. **Objects:**
   - MUST be plain objects (`Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null`).
   - Prototype-pollution keys (`__proto__`, `constructor`, `prototype`) MUST be rejected fail-closed (`ERR_CANONICALIZATION_FORBIDDEN_KEY`).
   - Object keys MUST satisfy the same string rules (well-formed, no NUL, exact `NFC`).
   - Keys MUST be sorted lexicographically by UTF-16 code unit order (RFC 8785 §3.2.3: `(a < b ? -1 : a > b ? 1 : 0)`, equivalent to default `Array.prototype.sort()` on string keys).
   - Serialized as `{<sortedKey_0>:<canonical(val_0)>,...}` with no whitespace around `:` or `,`.

### 2.2 Raw JSON Text Pre-Parsing Rules

When consuming serialized JSON envelopes or receipts from an untrusted/cross-boundary source:
1. Reject duplicate object keys in raw JSON text (`ERR_CANONICALIZATION_DUPLICATE_RAW_KEY`).
2. Reject unknown/unrecognized fields (`unknownFieldPolicy: "reject"`, `ERR_SCHEMA_FIELD_VIOLATION`) and missing required fields (`ERR_SCHEMA_FIELD_VIOLATION`).
3. Reject non-canonical negative zero (`-0`), lone surrogates, and non-NFC strings before digest recomputation.

---

## 3. Digest Computation & Strictly Acyclic Input DAG (`AC-NATIVE-03`)

All digests use lowercase SHA-256 over `Buffer.from(canonicalize(payload), 'utf8')`. The dependency graph between digests is a **strict DAG** with zero cycles and zero volatile metadata leakage:

```text
[Level 0 — Immutable Contract Schema]
  schemaDescriptor ──(canonicalize + sha256)──▶ schemaFingerprint

[Level 1 — Operation & Target Projections]
  staticIntent.operationPayload ──(canonicalize + sha256)──▶ operationDigest
        │
        ▼ (referenced inside projection; never circular)
  resolvedTargetBinding.projection ──(canonicalize + sha256)──▶ resolvedTargetDigest

  (optional lineage scope) ──▶ idmlInddLineageScopeDigest

[Level 2 — Immutable Authorization Binding]
  bindingEnvelope = {
    schemaReference: { contractId, contractVersion, schemaFingerprint },
    approvalAuthority: { approvalId, actorId, actorSource, createdAt, expiresAt },
    approvalScope: { projectId, documentId, sourceSha256, documentFingerprint, operationDigest, planId, planVersion, capabilities, [idmlInddLineageScopeDigest] },
    staticIntent: { operationDigest, operationPayload },
    resolvedTargetBinding: { resolvedTargetDigest, projection },
    sourceArtifactIdentity: { sourceArtifactId, artifactKind, sourceSha256, sizeBytes, origin },
    durableJobIdentity: { projectId, idempotencyKey, requestDigest, mode, documentId, sourceArtifactId, sourceSha256, issuePlanId, issuePlanVersion, operationDigest, approvalId },
    hostAuthorityPolicy: { hostObservationTrust, allowSyntheticHostClaimPromotion, allowBlindRetryOnUnknownOutcome }
  }
        │
        ▼ (canonicalize + sha256)
  bindingDigest

[Level 3 — Mutable Lifecycle State Receipts (Never Mutates bindingDigest)]
  lifecycleReceipt = {
    contractId, contractVersion, schemaFingerprint,
    bindingDigest, approvalId,
    state, revokedAt, consumedAt, jobId, outcome, stateTransition, recordedAt, previousReceiptDigest
  }
        │
        ▼ (canonicalize + sha256)
  lifecycleReceiptDigest

[Level 4 — Exchange / Verification Wrapper Metadata (Excluded from All Digests Above)]
  receiptMetadata = { receiptId, role, componentId, validatedAt }
```

### 3.1 Acyclicity & Volatility Invariants

1. **No Circular References:** `operationDigest` depends only on `operationPayload`. `resolvedTargetDigest` depends on `resolvedTargetProjection` (which embeds `operationDigest`, never `bindingDigest`). `bindingDigest` depends on `schemaFingerprint`, `operationDigest`, `resolvedTargetDigest`, and immutable scope/identity fields. Neither `operationDigest` nor `resolvedTargetDigest` nor `schemaFingerprint` may reference `bindingDigest` or `lifecycleReceipt`.
2. **Volatile Timestamp Exclusion (`validatedAt`):** `validatedAt`, `receiptId`, and transport timestamps are exchange metadata only; they MUST NEVER enter `schemaFingerprint`, `operationDigest`, `resolvedTargetDigest`, or `bindingDigest`.
3. **Immutable Binding vs. Mutable Lifecycle Separation (`AC-NATIVE-02`):**
   - `approvalAuthority` inside `bindingEnvelope` binds only the immutable grant facts (`approvalId`, `actorId`, `actorSource`, `createdAt`, `expiresAt`).
   - Mutable lifecycle facts (`revokedAt`, `consumedAt`, `jobId`, `outcome`, `stateTransition`, `recordedAt`) live exclusively in `lifecycleReceipt` records.
   - Transitioning an approval from `approved` -> `consumed` -> `job-bound` -> `outcome-reconciled` (or `approved` -> `revoked`) emits a new hash-chained `lifecycleReceipt` (`previousReceiptDigest` -> `lifecycleReceiptDigest`) while **`bindingDigest` remains byte-for-byte identical** across the entire lifecycle.

---

## 4. Producer (`FW-0.4.2`) vs. Consumer (`FW-1.1.2`) Parity Requirements

1. Producer and consumer MUST independently construct/load `schemaDescriptor`, compute `schemaFingerprint`, validate the `bindingEnvelope` against the closed schema, independently recompute `operationDigest`, `resolvedTargetDigest`, and `bindingDigest`, and emit separate receipts (`PRODUCER-RECEIPT-FW-0.4.2-v1.json` and `CONSUMER-RECEIPT-FW-1.1.2-v1.json`).
2. Byte-exact equality of `schemaFingerprint` and `bindingDigest` is **necessary** for compatibility, but **never sufficient** for operation admission (`AC-NATIVE-05`); see `AC-NATIVE-DISPOSITIONS-v1.md`.
