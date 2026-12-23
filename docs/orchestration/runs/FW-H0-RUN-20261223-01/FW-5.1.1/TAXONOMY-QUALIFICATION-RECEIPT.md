# FW-5.1.1 — QC Rule Taxonomy Qualification Receipt

**Run:** `FW-H0-RUN-20261223-01`  
**Task:** `FW-5.1.1` — QC rule taxonomy  
**Governance:** FolioWeave Throughput-First Orchestration v2 proposal, catalog at `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f` (tree `e4646b76735e373e04616b8d93b577a0cd86c105`), task state `PROPOSED`; Co-Owner RUL-083 authorized bounded read-only qualification, with no schema or QC implementation.  
**Product baseline:** `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f` (tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`), merge commit for PR #77.  
**Catalog exit:** “structural/native/visual/print classifications and severity policy”.  
**Receipt status:** Static taxonomy deliverable accepted by Co-Owner under EXCHANGE-0022 / RUL-104; dependency-qualified H3 task acceptance remains pending under RUL-105.

## Scope and evidence class

This receipt records source-contract observations and a proposed interpretation for downstream QC policy. It contains no product source change and no runtime, test, build, visual, print, or native InDesign execution. Source locations refer to the product baseline above. Static source inspection is not evidence that a classification was empirically exercised or accepted.

## Existing contract observations

- `packages/renderer-contracts/src/native-audit.ts` defines ten required categories: text overset, font integrity, link integrity, effective image resolution, color/print compatibility, unsupported constructs, story-ledger consistency, source/derivative identity, PDF export provenance, and coverage completeness (lines 5–16).
- Native audit checks carry `state`, `capabilityState`, `severity`, `blocking`, finding counts, and coverage as distinct fields (lines 63–87). The current native severity vocabulary is `info | warning | major | critical`; this receipt does not add or rename values.
- A check can pass only with a measurement, zero findings, complete known coverage, enabled capability, all required capabilities present, and a conclusive category-specific clean value (lines 96–119). A report is preflight-clear only after all required checks pass with complete coverage and native-observation evidence, and a trusted verifier authenticates those observations (lines 246–265 and following).
- `packages/renderer-contracts/src/proof-attestation.ts` distinguishes `source-proof`, `structural-approximation`, `native-produced-unreviewed`, and `native-app-verified` (line 7). Structural approximation cannot claim a native host, job, audit, or export preset (lines 84–89). Native produced evidence must bind a successful job, renderer, host, native document, source, derivative, and audit; PDF output also needs a versioned export preset (lines 90–105). The exact output digest must be bound to any approval (lines 106–108 and later evaluation).
- `packages/contracts/src/index.ts` has separate severity vocabularies: IDML validation findings use `error | warning | info` (around line 275); constraint diagnostics use `error | warning` (around lines 2712–2718). They describe different contracts and must not be silently coerced into the native-audit severity set.
- The issue-composition service verifies artifact digest, size and stored bytes during publication and recovery (`src/server/issue-composition-service.ts`, approximately lines 361–375 and 436–498). A failed integrity comparison is materially different from an artifact merely being unreferenced in a listing or a recoverable transaction state. This source path is not itself a general QC severity taxonomy.
- The QC inline payload has no shared, persisted severity taxonomy schema identified in the bounded source inspection. Existing type-specific findings and artifact lifecycle states must therefore remain explicitly mapped at their owning boundary.

## Proposed classification and severity interpretation

The following is a qualification recommendation, not an implementation contract or acceptance ruling.

| Evidence or rule class | Evidence required to make the claim | Severity handling supported by current code |
| --- | --- | --- |
| Structural | Deterministic parser, identity, reference, or integrity observation tied to exact source/derivative artifact IDs and SHA-256 values. | Keep existing structural finding enums and severity vocabulary at their source contract. A confirmed integrity violation may block the affected operation; do not infer native or print correctness. |
| Native | Authenticated observation from the exact native document, inspection profile/version, source and derivative identities, with complete required-check coverage and trusted evidence verification. | Use existing native `info / warning / major / critical` and independent `blocking` field. Incomplete, skipped, timed-out, failed, unauthenticated, or non-native evidence cannot be promoted to clean native pass. |
| Visual | Human or tool observation tied to an identified output and digest, with reviewer/evidence provenance. | Treat as review evidence. It does not become a native-app verification claim unless the native evidence gates also hold. |
| Print | Explicit measurements and profile/preset evidence for print-relevant properties, tied to the exact output and expected values. | Use category-specific native checks (for example color/print compatibility, effective image resolution, PDF export provenance). Missing measurements or incomplete coverage remain unqualified/blocking for preflight clearance. |

Severity is a presentation and triage dimension; it does not replace `state`, `coverage`, `capabilityState`, evidence classification, trust verification, artifact identity, or the `blocking` flag. Existing evaluators can block on failed state, incomplete coverage, missing native evidence, and blocking findings. No general cross-schema mapping from `error` to `critical` or from structural findings to native severities is established by the inspected code.

## Policy distinctions and unresolved mapping

1. **Confirmed corruption or identity mismatch:** preserve as an integrity failure at the artifact-owning boundary; do not downgrade it to a warning solely because recovery code exists.
2. **Unreferenced inventory item:** record as an inventory/reconciliation condition unless a consumer contract proves it is required. Unreferenced does not alone prove corruption.
3. **Recoverable or uncertain transaction state:** preserve the explicit recovery/reconciliation state; it is not proof of success or proof of corruption. Re-read and verify persisted bytes and identities before recovery completion.
4. **Missing evidence or unavailable capability:** remain unknown, skipped, disabled, or not-measured with an explicit reason. Do not synthesize a clean result.
5. **Severity translation across schemas:** unresolved. The existing enums are domain-specific; a future consumer contract must define any mapping, preserve original severity, and test lossless round-tripping before normalization.

## Contract and acceptance boundary

The relevant proposal dependency edges identify FW-0.4.2 and FW-4.1.2 as contract inputs to FW-5.1.1, and FW-5.1.1 as a contract input to later QC/verification work. This receipt records the source evidence and points out where a consumer contract is absent. It does not assert exact contract fingerprints, behavioral compatibility, completeness of all consumers, or execution of negative cases. Those require the authorized FW-0.4.2 and FW-4.1.2 receipts/fixtures and later consumer verification.

## Qualification disposition requested

**Historical request (superseded by EXCHANGE-0022):** the initial request asked the Co-Owner to review whether this static evidence sufficiently qualified the taxonomy boundary and severity policy. Under RUL-104, the static taxonomy and severity-policy deliverable is accepted. Under RUL-105, full dependency-qualified H3 task acceptance remains gated on applicable contract inputs and consumer obligations. No product behavior or taxonomy implementation is authorized by this receipt.

## Limitations

- No tests, build, application, browser, print pipeline, or native InDesign host were run.
- No visual or print outcome was observed.
- No cross-schema severity conversion was found or proposed as an implementation.
- The receipt is based on static inspection of the cited baseline; Co-Owner acceptance applies only to the static design scope and is not runtime validation, product certification, or dependency-qualified H3 task acceptance.

## Independent Critic disposition

**Disposition: PASS for static qualification** by the independent `/root/fw042_critic` review agent on this receipt at product baseline `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f` / tree `22e5184b7b4050c44fa3399fd584ad46e877cb4e`. The Critic found no actionable discrepancy and confirmed the classifications, severity separation, evidence limits, unresolved cross-schema mapping, and dependency obligations were stated accurately. This disposition is not empirical policy validation or Co-Owner acceptance. The Critic ran no tests, build, native application, visual, or print checks.

## Co-Owner disposition

Under EXCHANGE-0022, the Co-Owner independently inspected candidate `06828f3cdbef32b210d4a8a8e83569f624640b3a` and accepted the taxonomy and severity-policy deliverable at its static architectural design scope (RUL-104). Full dependency-qualified H3 task acceptance remains pending reconciliation of applicable FW-0.4.2 and FW-4.1.2 CONTRACT inputs (RUL-105). No further broad taxonomy investigation is requested; close only the unresolved dependency predicates.
