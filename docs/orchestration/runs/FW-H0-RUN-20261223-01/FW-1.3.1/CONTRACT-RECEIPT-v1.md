# Contract Receipt v1 — `C:FW-0.4.2>FW-1.3.1` (`FW-APPROVAL-CONSUMPTION-CONTRACT-01`)

- **Status:** DESIGN_VERIFIED / PROPOSED FOR CRITIC & CO-OWNER ACCEPTANCE (zero production code modified)
- **Contract Edge:** `C:FW-0.4.2>FW-1.3.1` (`contractVersion: "1.0.0"`)
- **Product Source Baseline:** `main` `9888ea27c6b87924d98a30f2cc9e477c3ed92a1d` (tree `0f3e3c01ca41a998467c8d9aba058f918b30ad0d`)
- **Preflight Reference (Untouched):** `docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-1.3.1-APPROVAL-CONSUMPTION-PREFLIGHT-01.md`

---

## 1. Contract Identity & Fingerprint Separation

| Field | Value |
|---|---|
| `contractId` | `C:FW-0.4.2>FW-1.3.1` |
| `contractVersion` | `1.0.0` |
| `canonicalization` | `FW-CANON-JSON-v1` (recursive UTF-16 key sort, compact UTF-8 JSON, finite numbers, strict unknown-field rejection) |
| `digestAlgorithm` | `SHA-256` (lowercase 64-hex) |
| `schemaFingerprint` | `14a6c9c95401cfab49a559f94ad9152db946202f41eb3b96218e244c37d63303` |
| `C-FW-0.4.2-FW-1.3.1-v1.json` SHA-256 | `bfe876ee1a6d48be1f9b9572151380a98c355b5d7a4b3eeb9ae29b1d9c16a164` (`5180` bytes) |
| `TEST-VECTORS-v1.json` SHA-256 | `5cd524f74047ec1e10886a9446b9b8e84412baea6dc57944649a915341b98588` (`8817` bytes) |
| `V-POS-01` `bindingDigest` | `24af734cc16e14852d20ac4cafa6a2c7e94084a3689f5c6bfa4eb697022ccfac` |
| `V-POS-01` `requestDigest` | `c372d954f6fe15f52c8e717ef1b5c3b095115263d8968b9467f24d60e27ce14e` |
| Selected Architecture for `FW-1.3.2` | **Option B — Recoverable Claim Journal (Two-Phase Intent/Commit Saga with Inter-Process Lock Fencing)** |

**Strict Isolation Notice:** This contract edge (`C:FW-0.4.2>FW-1.3.1`), its `schemaFingerprint`, `bindingDigest` input schema, and paired receipts are strictly independent of `C:FW-0.4.2>FW-1.1.2` and `C:FW-0.4.2>FW-5.3.1` (`646d4994...`). Neither edge can discharge the other.

---

## 2. Artifact Inventory (`FW-1.3.1`)

1. `docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-1.3.1/OPTIONS-ABC-EVALUATION.md` — Comparative evaluation of Options A, B, and C across 8 criteria; selects **Option B** for `FW-1.3.2`.
2. `docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-1.3.1/CRASH-WINDOW-RECOVERY-TABLE.md` — Exhaustive recovery matrix covering `CW-01` through `CW-12` and invariants `INV-R1` through `INV-R7`.
3. `docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-1.3.1/C-FW-0.4.2-FW-1.3.1-v1.json` — Versioned machine-readable contract descriptor.
4. `docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-1.3.1/CANONICALIZATION-SPEC-v1.md` — `FW-CANON-JSON-v1` rules and acyclic digest DAG (`schemaFingerprint`, `operationDigest`, `resolvedTargetDigest`, `requestDigest`, `bindingDigest`).
5. `docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-1.3.1/TEST-VECTORS-v1.json` — 14 canonical vectors (`V-POS-01..02`, `V-NEG-01..12` covering `AC-CONSUME-01..12`).
6. `docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-1.3.1/PRODUCER-RECEIPT-FW-0.4.2-v1.json` — Producer (`FW-0.4.2`) receipt.
7. `docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-1.3.1/CONSUMER-RECEIPT-FW-1.3.1-v1.json` — Consumer (`FW-1.3.1`) receipt.
8. `tests/fw-approval-consumption-contract.test.ts` — Executable verification of descriptor, independent producer/consumer fingerprint checks, canonical vectors, and synthetic Option B crash-window state-machine transitions (`CW-01..CW-12`).

---

## 3. Production Boundary & Downstream Gating

- **Zero Production Edits:** `src/server/*`, `packages/*`, and `server.ts` were inspected read-only and remain unmodified at `9888ea27c6b87924d98a30f2cc9e477c3ed92a1d`.
- **Gate to `FW-1.3.2`:** Production implementation of Option B in `FW-1.3.2` remains blocked until:
  1. Independent Critic verification accepts this `C:FW-0.4.2>FW-1.3.1` contract package, AND
  2. `FW-1.1.2` (`hard` predecessor) and `C:FW-0.4.2>FW-1.3.1` (`contract` edge) are accepted.
- **Native Mutation Posture:** `nativeMutationEnabled: false` remains unchanged.
