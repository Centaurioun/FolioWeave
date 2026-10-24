# G1 Read-Only Native Inspection Extension

**Status:** Synthetic contract and harness implemented; shared-contract integration proposed; native host execution not authorized.

**Baseline:** `ab1cde5c8a04a6f3031b06d4a31882d434ed946a` (`origin/main` after fetch on 2026-10-25).

**Scope:** additive renderer-contract extension for typography, links, and master overrides. This is not evidence that a host adapter can measure those fields.

## Existing baseline reused

The baseline already contains a strict `NativeInspectionEnvelopeSchema`, `NativeTarget` and request types in `packages/contracts/src/index.ts`; deterministic synthetic transport in `packages/native-bridge/src/mock-readonly.ts`; exact derivative/document resolution in `target-resolver.ts`; and a synthetic-only worker/channel preflight. The existing envelope covers source and derivative SHA-256, request/plan identity, native document ID when required, version/provenance states, spread/page/object/frame/story/style records, coordinate units/origin, collection completeness, field availability, and explicit unknown/unsupported/not-measured values. The local target resolver rejects missing or ambiguous targets and does not select the frontmost document.

The audited gap was narrower: there was no first-class field for font availability, linked-resource state, or an actual master-item override relationship. These fields are therefore added in `packages/renderer-contracts/src/native-inspection.ts`; shared contracts remain unchanged pending coordinator review.

## Additive proposal for `packages/contracts/src/index.ts`

Integrate the following records into `NativeInspectionEnvelopeSchema` after contract-owner review. Preserve `SCHEMA_VERSION` compatibility through an additive optional `nativeDetails` member, or deliberately version/migrate if the owning coordinator requires mandatory coverage. Do not copy path strings, document text, or font binaries into these records.

```ts
type NativeInspectionObservation<T extends string | boolean> =
  | { status: 'measured'; value: T }
  | { status: 'unknown' | 'unsupported' | 'not-measured' };

interface NativeFontUsage {
  id: string;
  frameId: string;
  family: NativeInspectionObservation<string>;
  postScriptName: NativeInspectionObservation<string>;
  availability: 'available' | 'missing' | 'substituted' |
    'unknown' | 'unsupported' | 'not-measured';
}

interface NativeLinkedAsset {
  id: string;
  objectId: string;
  resourceKind: 'placed-image' | 'placed-document' | 'other';
  state: 'linked' | 'embedded' | 'missing' | 'out-of-date' |
    'unknown' | 'unsupported' | 'not-measured';
}

interface NativeMasterOverride {
  objectId: string;
  masterItemId: NativeInspectionObservation<string>;
  masterPageId: NativeInspectionObservation<string>;
  state: 'override' | 'inherited' | 'master-only' |
    'unknown' | 'unsupported' | 'not-measured';
}

interface NativeDetails {
  fonts: NativeFontUsage[];
  links: NativeLinkedAsset[];
  masterOverrides: NativeMasterOverride[];
  capabilityCoverage: Array<{
    capability: 'inspect-fonts' | 'inspect-links' | 'inspect-master-overrides';
    status: 'complete' | 'partial' | 'unknown' | 'unsupported' | 'not-measured';
    observedCount: number;
    totalCount: number | null;
    reason?: string;
  }>;
  fieldAvailability: Array<{
    fieldId: 'font.family' | 'font.postScriptName' | 'font.availability' |
      'link.state' | 'masterOverride.masterItemId' |
      'masterOverride.masterPageId' | 'masterOverride.state';
    recordId: string;
    status: 'measured' | 'unknown' | 'unsupported' | 'not-measured';
    reason?: string;
  }>;
}
```

Required validator rules for integration:

1. Reuse the shared bounded ID/string schemas; reject unknown keys, oversize arrays, duplicate record IDs, non-finite geometry, and values attached to non-`measured` states.
2. Require `font.frameId` to resolve to an inspected frame; `link.objectId` and `masterOverride.objectId` to resolve to inspected objects. If a measured master ID/page ID is reported, it must resolve to the corresponding object/page collection.
3. Add these field availability identifiers: `font.family`, `font.postScriptName`, `font.availability`, `link.state`, `masterOverride.masterItemId`, `masterOverride.masterPageId`, and `masterOverride.state`. Statuses must agree with each corresponding record and be present even when unsupported.
4. Add one `capabilityCoverage` row for each extension capability. Its observed count must equal its record count. An unrequested, unsupported, unknown or not-measured capability cannot carry records; an omitted capability must report `not-measured` with a reason. Complete coverage requires equal observed/total counts; partial coverage requires an unknown or larger total and a reason.
5. A synthetic envelope must keep `provenance.kind: 'mock'`, omit `nativeDocumentId`, and keep host/version `not-measured`. A schema-valid `host-observed` record remains an untrusted claim until a separately approved host channel binds it to exact target bytes and session evidence.
6. Keep group ancestry in the existing `NativeObjectRecord.groupIds`. The new override record links a document object to its master object/page; it does not infer an override from shared names or visual similarity.

The scoped implementation in `packages/renderer-contracts/src/native-inspection.ts` follows this proposal locally. Its `host-reported-untrusted` provenance literal is a shape label only, not an attestation. The public synthetic entrypoint rejects it and uses only the existing mock provenance path.

## Capability inventory

| Capability | Synthetic contract | Native status | Evidence boundary |
|---|---|---|---|
| Exact project/source/derivative/plan/request target | Implemented by existing shared target contract, target resolver and mock; extension test checks derivative fingerprint mismatch | Not verified against InDesign | Catalog evidence and a host-reported ID/path are not proof of bytes opened by the host |
| InDesign/UXP version | Explicit shared provenance field; synthetic reports `not-measured` | Not measured | Offline bundle metadata or API documentation cannot establish running host/runtime version |
| Spread/page IDs and actual bounds | Shared schema supports bounded records and units/origin | Not measured | Must capture the same native target and record coordinate basis |
| TextFrame bounds, ParentStory and thread links | Shared object/frame/story records and reference validation | Not measured | Verify actual native frame bounds and reciprocal linked-thread identity |
| Group and master context | Shared group IDs and master context; extension adds master item/page override relation | Not measured | Distinguish inherited master items, overrides, and master-only content |
| Paragraph/character styles | Shared style records; extension associates font family/PostScript name with frame | Not measured | Compare host style identity and applied style graph |
| Font state | Extension supports available/missing/substituted/unknown/unsupported/not-measured | Not measured | Do not enumerate, copy, or upload licensed font data |
| Link state | Extension supports linked/embedded/missing/out-of-date/unknown/unsupported/not-measured | Not measured | Keep paths out of public records; test state only on authorized derivatives |
| Overset | Shared Story record carries measured boolean or explicit uncertainty | Not measured | Verify actual host's overset property and distinguish unsupported from false |
| Read-only boundary | Static allowlist contains geometry, stories, styles, fonts, links, and master overrides only; unknown mutation names reject | No host capability activated | Never expose generic `script_run`, JSX, or arbitrary command execution |

## Real InDesign test plan (not executed)

Execution requires a separate explicit authorization. When authorized, one operator must hold the single native-host lock and use a generated derivative only. Keep original documents, private corpus, and licensed font files outside this repository and all hosted contexts.

1. **Freeze and identify:** record the app build and UXP runtime version, plugin/package digest, host session ID, source artifact SHA-256, derivative artifact SHA-256, generated derivative path, and issue-plan version. Verify the original source SHA before and after the pilot.
2. **Establish exact target:** open only the generated derivative in a controlled InDesign session; enumerate open documents by bounded document IDs and canonical paths. Test two open documents, same basename/different path, duplicate IDs/paths, missing/closed target, unsaved target, and a frontmost unrelated document. Every ambiguous or unknown target must refuse before inspection dispatch.
3. **Measure geometry and ownership:** inspect spread/page IDs, page and frame bounds, page origin, coordinate units and axes, frame `ParentStory`, previous/next text-frame links, nested group ancestry, master item/page IDs and override status. Include a rotated/grouped frame, one/two-page spread, gutter-crossing object, master-only frame, and a real override.
4. **Measure styles and resources:** inspect paragraph and character style IDs/names, applied styles, font family/PostScript name and missing/substituted state, placed-link state, and overset only where the installed API exposes a verified value. For every unsupported or absent field, emit `unsupported`, `unknown`, or `not-measured`; never substitute `false`, `0`, an empty ID, or a “healthy” state.
5. **Exercise failure and immutability:** disconnect the host, return malformed/partial/oversize JSON, alter an identity or fingerprint, expire the request, and change document modified state. Confirm fail-closed refusal, no automatic retry, no save/mutation, source hash unchanged, and no false native proof.
6. **Reconcile comparable measurements:** save a local-only redacted evidence bundle containing IDs, hashes, versions, statuses, numeric geometry, and test outcomes. Do not include manuscript text, private archive bytes, full local font/link paths, or font data. Compare the same derivative and host version across candidate adapters only after each passes exact-target and read-only checks.

**Current outcome:** not run. Adobe InDesign, UXP, native documents, and the private corpus were not accessed. Synthetic tests do not satisfy any native-measurement row above.

## Backend comparison gate

Compare Nutria InDesign MCP, Zach Adobe MCP, and a minimal FolioWeave-owned native adapter using the same authorized derivative, host build, exact-target protocol, and capability checklist. Record command count, field coverage, measurement accuracy against manually checked native values, failure behavior, permission surface, and evidence quality. No winner is selected from code reading or synthetic results alone. Until comparable native measurements exist, all remain candidates; unrestricted script execution is excluded from every candidate's product surface.
