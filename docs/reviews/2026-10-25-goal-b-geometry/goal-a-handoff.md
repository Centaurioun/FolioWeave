# Goal A → Goal B Geometry Handoff

**Purpose:** define the minimum native observation input needed to validate IDML geometry and the additive contract changes needed to expose resolved geometry safely. This is a coordinator request, not an edit to `packages/contracts/src/index.ts` and not evidence that Goal A has supplied observations.

## Required Goal A observation interface

Map the existing `NativeInspectionEnvelope` to the geometry comparison adapter in `packages/idml-core/src/geometry/comparison.ts` only after the envelope has passed its existing Zod validation. For each comparison set, provide:

- One source fingerprint and exact source-to-IDML lineage for the same immutable archive; do not compare unrelated or reconstructed documents.
- A stable `frameId` for the specific spread/page coordinate frame, plus measured units, origin, X/Y direction and the source of each measurement. Do not synthesize missing metadata.
- Stable object IDs that can be mapped to IDML `Self` IDs without using display names or array positions.
- A page-ID crosswalk from native page IDs to canonical IDML page IDs whenever the namespaces differ. Without the crosswalk, page attribution is `unresolved`, not a mismatch or a match.
- The complete page-ID rosters for both the compared IDML spread and native observation so the comparator can reject an observed ID absent from its source roster or a crosswalk pointing to a nonexistent IDML page.
- Per-object geometry status (`measured`, `unknown`, or `unsupported`), raw bounds, transform, group ancestry and page IDs. Preserve partial collection and field-availability states.
- A polygon only when Goal A has enough measured data to construct one in a declared common frame. Otherwise pass `polygon: null` and retain the unknown/unsupported status.
- Provenance for host/app version and the authorized derivative/reference document identity. Keep native data private and ignored unless separately approved for publication.

The comparator currently accepts normalized polygons in a common coordinate frame, converts pt/mm/in to points, matches unique object IDs, reports page assignment equality only when IDs share a namespace or an explicit page-ID crosswalk is supplied, and reports raw envelope deltas. It always labels its verification status `not-tested`. It does not choose a tolerance, certify accuracy, infer a transform, or provide fallback geometry. The coordinator must explicitly approve the native observation mapping and numeric comparison policy.

## Synthetic counterexamples available

The synthetic suite covers equal geometry expressed in pt and mm, mismatched spread frame IDs, duplicate object IDs, unsupported/missing geometry, changed facing-page attribution, a gutter-crossing object, nested inner/outer transforms, and a missing ItemTransform. These cases prove deterministic behavior and fail-closed handling only; they are not native observations and cannot set a production tolerance.

## Additive contract proposal

Request a separately reviewed, additive `schemaVersion` update (or a new optional v2 geometry subrecord) with:

- `coordinateFrame`: coordinate-space kind (`spread`/`page`), stable frame/page ID, units, origin and axis directions.
- `rawBounds`: existing IDML-native parsed bounds, retained unchanged for legacy consumers.
- `worldBounds` and optional `worldPolygon`: resolved spread-space envelope/polygon, omitted when transform evidence is incomplete.
- `geometryResolution`: a strict status (`resolved`, `ambiguous`, `unsupported`), bounded reason code, ordered transform-chain source IDs, and sorted candidate page IDs.
- `pageAssignment`: explicit resolved page ID or unresolved candidates/reason; never infer from the first page.
- An explicit confidence/provenance field separating measured native observations from approximate IDML reconstruction and synthetic data.

### Backwards-compatibility requirements

1. Existing v1 reports and stored JSON must continue to parse unchanged.
2. Additive fields must be optional when reading v1; writers should populate them only when supported.
3. Preserve the existing `bounds`, `geometricBounds`, `pageId`, and confidence fields for a documented transition window. Do not silently repurpose `bounds` from raw to world coordinates without either a version bump or an explicit migration contract.
4. Readers must prefer `worldBounds` only when `geometryResolution.status === 'resolved'`; otherwise retain unknown/ambiguous behavior and never fall back to page zero.
5. Page candidate lists and reason codes must remain inspectable even when no unique page can be assigned.
6. Keep Story/thread/master and source-byte invariants independent from geometry status. A resolved page never promotes an orphan or master-only Story.

## Current branch boundary

The Goal B branch intentionally does not modify the shared contract file. The inspector uses the existing record shape to report transformed bounds and page assignment, so consumers must treat this as a proposed behavior pending the contract migration above. Native-vs-IDML equivalence remains **NOT TESTED** until Goal A provides authorized observations and a separate review accepts the comparator's tolerance and provenance policy.
