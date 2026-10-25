# G1 Read-Only Native Oracle — Eight-Cycle Closeout

**Outcome:** synthetic inspection extension implemented; native oracle remains **BLOCKED — NATIVE AUTHORIZATION REQUIRED**.

**Base:** `ab1cde5c8a04a6f3031b06d4a31882d434ed946a`.

**Scope:** Goal A's independently executable G1 contract/harness only. No InDesign, UXP, JSX, ExtendScript, MCP bridge, private archive, manuscript, or licensed font was accessed.

## Starting evidence

After fetching `origin/main`, the branch base was exactly the requested PR #15 merge commit. The mainline already included strict shared inspection contracts, the native bridge's synthetic mock, exact target resolution, and synthetic preflight/channel scaffolding. Those merged changes were reused; they were not reimplemented. A source audit found that explicit font availability, linked-resource state, and master-item override relationships were absent from the current envelope. The task's ownership boundary reserved `packages/contracts/src/index.ts` for coordinator integration, so the missing records were implemented as a renderer-contract extension and an exact additive proposal was written in [the G1 extension spec](../superpowers/specs/2026-10-25-g1-native-inspection-extension.md).

## Eight refinement cycles

1. **Baseline-to-scope audit.** Confirmed the requested base and mapped existing envelope coverage against the required metadata list. **Change:** reused existing identity, geometry, story, style, coordinate and uncertainty contracts; narrowed new code to font/link/master-override gaps.
2. **Field-state model.** Reviewed missing values and invalid defaults. **Change:** added a strict observation type where only `measured` may carry a value; unknown, unsupported and not-measured remain valueless. Tests cover fabricated values attached to an unavailable status.
3. **Relationship integrity.** Reviewed whether extension rows could name unrelated frames or objects, or omit availability data. **Change:** added font-to-frame, link-to-object and override-to-object/master-page checks, duplicate checks, and per-field availability rows whose states must match the records.
4. **Provenance boundary.** Reviewed mock/native ambiguity. **Change:** represented the extension source as `synthetic` or `host-reported-untrusted`; synthetic requires mock provenance and no native document ID. Native-shaped input is never elevated to trust.
5. **Capability closure.** Reviewed inspection versus mutation authority and records returned without a requested capability. **Change:** added a frozen six-capability allowlist plus extension capability-coverage counts; unrequested or unavailable capabilities cannot carry records, and mutation names fail schema validation. No execution capability is exposed.
6. **Exact target and determinism.** Reviewed how the extension joins the existing target. **Change:** the harness delegates base identity checks to `inspectMockReadOnly`, binds the complete request and fingerprint to its response, sorts added records by stable IDs, and hashes normalized content without capture time.
7. **Adversarial input boundary.** Reviewed accessor-backed objects, cycles, non-finite values, depth and size. **Change:** added bounded plain-JSON normalization before schema access; accessor-backed and malformed values fail without invoking getters. Tests also cover wrong derivative SHA and unrecognized native target identity.
8. **Evidence and next-gate review.** Reviewed claimed capability versus available proof. **Change:** added an additive shared-contract proposal, field-by-field capability inventory, and a six-step real-host test plan with one host operator/lock and exact-target/refusal cases. Backend selection stays open until comparable native measurements exist.

The independent code review caught the missing field-availability/capability coverage relationship during this pass. The extension schema, fixture, and tests were updated to enforce both; reviewer recheck confirmed the finding resolved with no related actionable issue.

## Verification record

- Focused synthetic tests: `tests/native-readonly-inspection.test.ts` — **3 passed, 0 failed** using the existing local dependency tree through a worktree-local `node_modules` symlink; no dependencies were installed or changed.
- Full `npm test`: **284 passed, 0 failed**.
- `npm run lint` (`tsc --noEmit`): **passed**.
- `npm run build`: **passed**. Vite reported its existing `__dirname`/native-config warning and a bundle-size warning; neither stopped the build.
- `git diff --check`: **passed**.
- Native InDesign tests and native compatibility claims: **not run / not established**.
- Nutria/Zach/custom comparison: source-level only in [the comparison report](2026-10-25-native-adapter-comparison.md); no native winner selected.
- Source originals, private corpora and licensed fonts: **not accessed**.

## Current gate disposition

The G1 synthetic contract and harness are ready for review. The first remaining native dependency is an explicitly authorized, controlled InDesign session on a generated derivative, with exact target and before/after source-hash evidence. Until that separate authorization and compatible host channel exist, Goal A must stop at **BLOCKED — NATIVE AUTHORIZATION REQUIRED**. The synthetic deliverable is not a native G1 pass.
