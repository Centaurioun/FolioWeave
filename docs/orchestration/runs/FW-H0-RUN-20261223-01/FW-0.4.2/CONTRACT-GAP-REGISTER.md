# Contract Gap Register

Baseline: `843dcdb4798126bd9f04c006ac994943386138be`. These findings are evidence/disposition items, not approval to change product code.

| ID | Surface | Observed gap | Disposition for qualification | Owner/follow-up boundary |
|---|---|---|---|---|
| GAP-01 | Artifact metadata/store | `NativeArtifactMetadataSchema` admits `kind: proof`; `LocalArtifactStore` writes only source, derivative and report. | Mark proof-kind persistence unsupported by this store. Do not infer it from the schema enum. | FW-5.3.1 design owner; any implementation needs separate source authorization. |
| GAP-02 | Structural QC report | `IssueCompositionService.buildQc` emits versioned JSON and stores report bytes, but no shared runtime QC payload schema/consumer validator was located. | Shape validation is unproven. Artifact byte integrity is distinct from semantic validation. | FW-5.1.1/FW-5.3.1 owners. |
| GAP-03 | Native audit report | Runtime schema/evaluator and proof consumer exist; first-party persisted report producer was not located. | Schema validity does not establish a production producer or persistence round trip. | FW-5.3.1 owner; map external/native producer if one exists. |
| GAP-04 | Approval wiring | `ApprovalScope` and `ApprovalRecord` are TS interfaces backed by hand-written runtime checks; actor authentication is explicitly external. No `src` caller of `LocalApprovalStore.create/consume` was located. | Keep authentication and end-to-end approval workflow unresolved; do not claim type declarations are runtime validation. | FW-1.1.1/FW-1.1.2 owner. |
| GAP-05 | Migrations | Strict v1/v1.0.0 versions and legacy optional fields exist; no migration mechanism found for artifact, approval, job, lineage, audit or proof persistence. | Unsupported versions are rejected where validators enforce literals; migration policy remains unspecified. | Contract owner for each persisted format. |
| GAP-06 | Product integration | Native bridge and store tests establish local contract behavior, but no native host was exercised in this qualification. | Limit results to repository-local source/test evidence. | Separate host/integration authorization and qualification. |

## Non-gaps established by source

- Artifact metadata, job/event, IDML/INDD lineage, audit and proof schemas include runtime Zod validators at the paths listed in `CONTRACT-MATRIX.json`.
- Approval scope/record checks are executable hand-written validation in `src/server/approval-store.ts`; they are not merely compile-time types.
- Artifact and job stores implement persistence and fail-closed paths with existing tests. This does not close the distinct QC semantic-schema or native-host gaps above.
