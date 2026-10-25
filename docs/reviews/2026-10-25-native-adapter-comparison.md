# Native Adapter Comparison — Source Review Before Native Measurements

**Purpose:** compare Nutria InDesign MCP, Zach Adobe MCP, and a minimal FolioWeave-owned adapter after the synthetic G1 contract work.

**Evidence base:** the pinned source-review dossiers in [the integration evaluation](2026-10-23-integration-evaluation/README.md), plus current FolioWeave G1 contract/transport code on `main@ab1cde5`.

**Status:** source-level comparison only. No upstream checkout was run or installed for this task, and no InDesign host measurements exist. This is not a backend selection.

## Comparative findings

| Dimension | Nutria InDesign MCP | Zach Adobe MCP InDesign module | Minimal FolioWeave-owned adapter |
|---|---|---|---|
| Evidence snapshot | Dossier pins `nutriandrea/adobe-indesign-mcp@26b01ad…` and records MIT | Dossier pins `zachshallbetter/adobe-mcp@44b5b50…` and records MIT | Current FolioWeave contracts, target resolver and transport seam are first-party; no native host driver is configured |
| Native feature surface | Broad MCP, recipe, preview, style, link/font and export handlers | Broad typed DOM tools across documents/pages/styles/tables/images/preflight/export; platform transports and optional UXP | Deliberately small typed inspect interface and metadata contract; native invocation remains unavailable |
| Targeting evidence | Dossier reports invalid target can normalize to `null`/front document | Dossier flags current-document assumptions and same-page Story cross-talk for adversarial tests | `target-resolver.ts` requires an exact trusted document/path binding and rejects absent, ambiguous, unsaved, or mismatched targets; exact bytes observed by a separate GUI host remain unresolved |
| Execution surface | Dossier reports generic `script_run`/`script_execute`, an HTTP `/execute` route whose token is optional, and a WebSocket script bridge | Module exposes `runScript`/`runStructured`; broad native scripting and automatic backend choice require a restricting wrapper | No raw script capability; fixed closed read-only capability vocabulary. No authenticated native transport is configured |
| Read-only extraction potential | Useful handlers and style-inventory concepts; host coverage/target behavior not measured here | Broad document/style/preflight surface; host coverage/target behavior not measured here | Explicit fields for identity, geometry, text threads, styles, fonts, links, overset, groups and overrides; all remain synthetic or untrusted until authenticated host observation |
| Deployment tradeoff | Ready-made feature breadth may reduce adapter work, but full MCP/bridge surface is too broad to expose directly | Embeddable module and cross-platform transports may simplify integration; `auto` backend can change behavior and expand review surface | Smallest authority surface and directly aligned with FolioWeave schemas; requires implementing and proving the actual host channel and measurements |
| Evidence missing | Matched native field accuracy, exact-target failure cases, effective auth/loopback config, response recovery, source immutability | Matched native field accuracy, exact-target failure cases, backend pinning, response recovery, source immutability | Actual InDesign host channel, runtime identity, opened-byte binding, target behavior and field measurements |

## Decision

**No winner is selected.** The current evidence separates product shape and known source risks, but it does not show which candidate measures the same InDesign document more accurately or fails more safely under comparable host conditions. Nutria's breadth and target fallback are source-level observations from its pinned dossier, not a run against FolioWeave. Zach's module/transport breadth and automatic backend risk are likewise dossier observations. FolioWeave's owned adapter has the narrowest declared capability boundary, but its native transport is not configured and therefore has no operational native proof.

All three remain candidates for a later authorized comparison. Any selected backend must sit behind FolioWeave's exact-target resolver and bounded allowlist. No candidate's generic scripting surface becomes a product capability.

## Comparable measurement protocol

Use one operator and one exclusive InDesign host lock. For each candidate, use the same disposable generated derivative, same InDesign/UXP versions, same open-document inventory, and the same read-only request. Do not use the private corpus until separately authorized.

1. Record candidate SHA/version, actual transport/backend, InDesign/UXP build, plugin digest, target request digest, source/derivative SHA and filesystem identity.
2. Open a derivative plus an unrelated second document. Submit a valid exact target, then nonexistent, same-basename/different-path, duplicate, closed, unsaved, and frontmost-only targets. Count host dispatches and require every invalid case to refuse before dispatch.
3. Collect identical fields: document/page/spread IDs; page and frame bounds with units/origin; `ParentStory` and reciprocal thread edges; group ancestry; master item/page override state; paragraph/character style IDs; font and placed-link state; overset only when directly measurable.
4. Compare each reported field with manually checked host values. Report measured/unknown/unsupported/not-measured coverage, false-value count, precision/difference where meaningful, and response truncation/errors. Never turn omitted data into a pass.
5. Exercise disconnect, cancellation, stale request, malformed/oversize response, host modified state and source hash check. Verify no save/mutation, no automatic retry, no foreign-document action, and no source hash change.
6. Compare capability count, round trips, setup/build failures, recovery behavior and operator effort only after all candidates meet the same safety gate. Preserve redacted evidence locally; do not include document text, private file paths or fonts in Git/PRs.

The comparison becomes evidence for selection only when all three candidates have measurements from the same host/session conditions. If an adapter cannot pass exact-target and source-immutability checks, stop that candidate without relaxing the harness.

## Evidence sources

- [Nutria candidate dossier](2026-10-23-integration-evaluation/candidates/01-nutria-indesign-mcp.md) — pinned repository snapshot, MIT license observation, relevant handlers and source-level risks.
- [Zach candidate dossier](2026-10-23-integration-evaluation/candidates/05-zachshallbetter-adobe-mcp.md) — canonical package correction, pinned snapshot, transport/module surface and source-level risks.
- [FolioWeave transport seam](../../packages/native-bridge/src/local-inspector.ts) — host-independent read-only transport type; default result remains unavailable without an authenticated worker.
- [G1 inspection extension](../superpowers/specs/2026-10-25-g1-native-inspection-extension.md) — synthetic field coverage and real-host acceptance plan.
