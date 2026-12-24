# R60 Trail conflict evidence

Base commit `d085d81869e9202599455e378edbb90a79253c75`. The default `trail check` reports two conflicts at `server.ts:1441`. Both are lexical matches on the native execution descriptor's `planId` field. The field is required by the strict descriptor at lines 1438–1446. Its consumer, `resolveExecutionDescriptor` at lines 1447–1501, resolves native publishing scope and checks source and plan identity. It does not handle structural plan confirmation.

## Structural planning and native approval

The active learning `.trail/learnings/2026-11-06-structural-planning-does-not-grant-native-centaurioun.md` records that applying a paired-session gate to every structural confirmation broke the Composer workflow. The structural PATCH route at `server.ts:1112–1145` validates and saves a versioned plan. The separate operation validation route at `server.ts:1758–1791` requires approval for a mutating operation and reports native mutation disabled when approval is missing.

The focused test `tests/r60-trail-authority-regression.test.ts` confirms a structural binding using the unpaired PATCH route, then verifies that the corresponding mutation request receives 422 with `approval-required` and `nativeMutationEnabled: false`. The native descriptor does not impose a pairing gate on the structural route.

## Section membership

The active learning `.trail/learnings/2026-11-07-story-flow-budget-alternatives-must-retain-centaurioun.md` requires stable section IDs in alternatives and rejects orphaned constraints. The schema at `packages/contracts/src/index.ts:681–701` emits `SECTION_ID_REQUIRED_FOR_CONSTRAINED_LABEL` and `SECTION_WITHOUT_MEMBERS` for a missing constrained membership. The focused test accepts a matching section ID and asserts both errors when that ID is omitted. The descriptor's required plan ID does not change this validation.

## Verification scope

The focused test uses synthetic repository data and a temporary local HTTP server. It exercises structural confirmation, missing approval refusal and schema validation. It does not exercise a native host or prove native layout. The default Trail conflicts refer to the inherited descriptor line. No historical learning was suppressed or changed. Compare against the assigned base with `trail check --base d085d81869e9202599455e378edbb90a79253c75` to distinguish this change from the inherited branch diff.
