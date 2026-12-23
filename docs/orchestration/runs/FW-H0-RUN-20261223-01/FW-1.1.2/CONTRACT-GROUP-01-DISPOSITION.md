# Contract Group 01 Disposition — `C:FW-0.4.2>FW-1.1.2`

- **Workgroup:** `FW-NATIVE-AUTHORITY-CONTRACT-GROUP-01`
- **Catalog Edge:** `C:FW-0.4.2>FW-1.1.2` (`CONTRACT`)
- **Producer Task:** `FW-0.4.2` (*Freeze producer-consumer contracts*)
- **Consumer Task:** `FW-1.1.2` (*Native approval threat model*)
- **Contract Version:** `1`
- **Product Baseline Pin:** `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f` (tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`)
- **R3 Qualification Baseline:** `b460a89d030603cd4be4d4ee1ec6c9439912e229` (tree `483d09378fde950d5731c40f94b9c5b4`)
- **Evidence Mode:** Design-only contract specification + executable synthetic parity & fail-closed verification (`0` production source edits, `0` native host dispatches)

---

## 1. Exact Computed Cryptographic Identities

- **Canonicalization Algorithm:** `folioweave-canonical-json-utf8-nfc-v1` (UTF-8 without BOM, NFC-enforced strings/keys, recursive UTF-16 code-unit key sorting, preserved array order, strict rejection of `undefined`, non-finite numbers, `-0`, lone surrogates, prototype keys, `Proxy`, duplicate raw JSON keys, and unknown fields).
- **Digest Algorithm:** `sha256`
- **Stable `schemaFingerprint`:** `86a1c8372beee339ff99e92e84245b12f0d9ccc1949ae2e1342078ceb85811bf`
- **`PC-01` `operationDigest`:** `5050b2c3ea508a2e6060e866d43bacc29442c574276265b0f8cf8d06bcf45506`
- **`PC-01` `resolvedTargetDigest`:** `29a262bd1a788f7efcb0deeb5718a0ce07baeabc2950042196779a60af88752d`
- **`PC-01` Immutable `bindingDigest`:** `ae055b73aef32ffc8717470becc90b7e39bbf9e132e469005bba603987764926`

Both the independent Producer verifier (`FW-0.4.2`) and independent Consumer verifier (`FW-1.1.2`) in `tests/fw-native-authority-contract-group.test.ts` compute byte-identical `schemaCanonicalJson`, `schemaFingerprint`, `operationDigest`, `resolvedTargetDigest`, and `bindingDigest` values matching `PRODUCER-RECEIPT-FW-0.4.2-v1.json` and `CONSUMER-RECEIPT-FW-1.1.2-v1.json`.

---

## 2. Deliverable Inventory & SHA-256 Checksums

| Artifact | Role | SHA-256 |
|---|---|---|
| `C-FW-0.4.2-FW-1.1.2-v1.json` | Versioned machine-readable schema descriptor & semantic contract | `d522c5d038478ba272dc79da2b59cc102bba24fa3b097ac0453b79c0dc843ac2` |
| `CANONICALIZATION-SPEC-v1.md` | Normative UTF-8 NFC canonicalization & acyclic digest DAG (`AC-NATIVE-01..03`) | `d839789f91f190e8e487321234cb80cbc8133ea8fdc3916c5e58ffeffc0bbb54` |
| `AC-NATIVE-DISPOSITIONS-v1.md` | Complete semantic closure for `AC-NATIVE-01..05` & `NC01–NC10` matrix | `d09a3dc9fcfd307ede53984b6d009e4eda525d5ac0da79be2163a6dd31037ace` |
| `TEST-VECTORS-NC01-NC10-v1.json` | 20 canonical vectors (`PC-01` + `NC01a`–`NC10b`) with exact canonical JSON & digests | `166bcb8ad4ff9d9af09790e56e9c017d2c78a4dfd49833e1707dfe83a3580965` |
| `PRODUCER-RECEIPT-FW-0.4.2-v1.json` | Independent `FW-0.4.2` producer receipt | `bcbf0b9210b110493216a292a98cad9348228d7e5cf024b48ca335226cdfd487` |
| `CONSUMER-RECEIPT-FW-1.1.2-v1.json` | Independent `FW-1.1.2` consumer receipt | `a5431bed3359cd922c5290ce5400a62d96d787dbe0013c19d1b2e7a49acf5a5f` |
| `tests/fw-native-authority-contract-group.test.ts` | Executable parity, `AC-NATIVE-01..05`, `NC01–NC10`, and component alignment test suite | `5940b06044be10b4ec96283d768ec69da0faf7072d0f68f8c6e2fbcaa90a4333` |

*(Historical R3 records `AUTHORITY-LIFECYCLE-THREAT-DESIGN.md`, `THREAT-REQUIREMENT-CROSSWALK-v1.md`, `EXECUTION-RECEIPT-v1.md`, `EXECUTION-RECEIPT-v2.md`, and `CONTRACT-RECEIPT-v1.md` remain untouched.)*

---

## 3. Verification Summary

- **`AC-NATIVE-01..05` (`RUL-175`):** All 5 semantic findings resolved and verified by executable tests (`PC-01` lifecycle receipt chain preserves `bindingDigest` unchanged across `approved -> consumed -> job-bound -> outcome-reconciled`; acyclic digest DAG; strict separation of `staticIntent` vs. live `resolvedTargetBinding`; digest equality alone rejected without live `LocalPairing` session, active approval lifecycle, and authenticated host verification).
- **`NC01–NC10` Predicates:** 20/20 canonical vectors (`PC-01` + 19 negative sub-cases covering `NC01`–`NC10`) verified with deterministic fail-closed error codes.
- **Production Component Alignment:** Verified against `LocalPairing`, `LocalApprovalStore`, `NativeJobStore`, `validateStoryTarget`, `resolveNativeTarget`, and `inspectResolvedNativeTarget` without modifying `packages/*` or `src/*`.
- **Distinctness from `C:FW-0.4.2>FW-5.3.1`:** Preserved; artifact-audit/manifest parity (`FW-5.3.1`) never substitutes for authority/session/target/job/host admission (`C:FW-0.4.2>FW-1.1.2`).

---

## 4. Scoped Edge-Acceptance Disposition Recommendation

**Recommendation:** **ACCEPT `C:FW-0.4.2>FW-1.1.2` at Design & Contract-Group Compatibility Scope** (pending independent Critic verification), discharging `AC-NATIVE-01..05` (`RUL-175`) and `NC01–NC10` design-contract obligations for `FW-1.1.2` (`FW-NATIVE-AUTHORITY-CONTRACT-GROUP-01`).

### Explicit Scope Boundaries (What This Disposition Does NOT Authorize)
1. **No Production Enforcement Claim:** `origin/main` does not yet persist `sourceArtifactId` or `resolvedTargetDigest` inside `ApprovalScope`, does not invoke `LocalApprovalStore.consume()` atomically with `NativeJobStore.create()` in `server.ts`, and `local-inspector.ts` still rejects `host-observed` claims due to the absence of an authenticated worker verifier.
2. **Downstream Gates Remain Active:**
   - `FW-1.2.1` still requires `C:FW-1.1.2>FW-1.2.1` and `C:FW-0.4.2>FW-1.2.1` before execution.
   - `FW-1.3.2` still requires `FW-1.3.1` (`C:FW-0.4.2>FW-1.3.1` + crash-window recovery table + Options A/B/C selection) and `C:FW-0.4.2>FW-1.3.2` before production approval-to-job atomicity implementation.
   - `FW-1.5.1` and `FW-1.6.1` remain blocked until runner, recovery, and separate Owner native-pilot authorizations are satisfied.
3. **Zero Native Host Operations:** No Adobe InDesign process was contacted or mutated.
