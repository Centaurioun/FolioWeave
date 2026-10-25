# FolioWeave — Consolidated Native Integration Milestone

**Baseline:** `cccdfe5a0a33abebcc3d82f0aaf78021f21bccd4`
**Candidate revision:** the current head of the attached pull request
**Pull request:** one focused, unmerged PR; use the attached artifact for its URL
**Disposition:** Offline engineering complete. Live Adobe/UXP actions remain **NO-GO** pending the separate owner authorization boundary.

## Outcome

Completed the offline-testable remainder of Stage 0 transport readiness, Stage 1 document identity compatibility, and the A4 read-only metadata contract foundation. The shared checkout's uncommitted issue-composition work was not touched. Existing A3.2 evidence and private content were not opened or changed.

No Adobe application or UXP panel was launched, no live ticket was activated, and no private editorial document was accessed. No import, save, export, mutation or proof promotion occurred.

## Change inventory

- `src/server/native-discovery-session.ts`: session status is serialized with other transitions; an expired active ticket is durably marked expired when status is read, and a failed persist changes the in-memory outcome to `reconciliation-required` and blocks the store.
- `server.ts`: discovery owner status now enforces the same exact Host/Origin/`Sec-Fetch-Site` policy as other discovery requests. Activation rejects malformed version strings without echoing them and returns bounded refusal reasons. Queue/store failures on status and revocation return a fixed 503 classification. CORS policy was not widened.
- `packages/contracts/src/index.ts`: added capped inspection request record, payload and deadline budgets, with additive bounded request schema.
- `packages/renderer-contracts/src/native-inspection.ts`: added an A4 synthetic-only foundation and a request-bound response validator that checks response bytes, total record count, elapsed deadline, request identity and requested capabilities. Adapter state is constrained to `disabled` or `not-configured`.
- Synthetic tests cover status expiry, Stage 0 same-origin owner status, activation version diagnostics, Stage 1 strict identity and path handling, and A4 request/response limits, cross-record references, untrusted provenance, fonts, links, master overrides, geometry, threading and overset contracts.
- The Stage 1 candidate source did not require a behavior change; tests confirm it refuses ambiguous IDML/File/Promise/path/state values before dispatch and keeps any successful report untrusted.
- Added the milestone plan and this integrated report, plus the complete Stage 0 owner authorization packet at [the operator packet](../superpowers/plans/2026-10-25-consolidated-native-integration-operator-authorization-packet.md).

## Six refinement cycles across the full milestone

1. **Authority and boundaries:** reconciled the merged A3, A3.4 and A3.5 reports, Native Ground Truth design, A4 extension and parallel execution protocol. Kept the live NO-GO, proof classifications, private-data rules and single native-host operator boundary.
2. **Stage 0 lifecycle:** reviewed activation, expiry, revocation, restart, concurrency and persistence. Added a red/green expiry-status regression and made status updates serialized and durable; a failed state write now blocks further acceptance.
3. **Stage 1 identity:** compared client observations with exact server target checks. Added synthetic refusal cases for IDML `Untitled`/unsaved/modified states, exact-path aliases, throwing getters and read-once properties. The candidate sends no report for ambiguous values and preserves the untrusted classification.
4. **A4 contracts:** reused existing strict Page/Spread/geometry/Story/TextFrame/threading/overset contracts and added bounded request limits plus synthetic font, link and master-override coverage. Independent review found request bounds were not applied to responses; added a request-bound parser and red/green tests for bytes, records, deadline, identity and capability binding.
5. **Integrated HTTP and recovery:** aligned status reads with the strict request metadata gate, added non-echoing input diagnostics and bounded queue/store failure responses, and verified no wildcard CORS or capability promotion.
6. **Independent review and release checks:** a read-only code reviewer reported no remaining actionable findings after the A4 fix. Codex Security reviewed the four changed production paths and recorded zero findings. Full unit/contract tests, Chromium E2E, typecheck, build, whitespace and privacy checks were run on the integrated candidate.

## Verification

Dependencies were installed only inside the isolated worktree from the frozen `bun.lock` using Bun `1.4.0` with lifecycle scripts disabled; no manifest or lockfile changed.

| Check | Result |
|---|---|
| `npm test` | **393 passed, 0 failed, 0 skipped** |
| `npm run e2e` | **10 Chromium tests passed** |
| `npm run lint` | **passed** (`tsc --noEmit`) |
| `npm run build` | **passed** |
| `git diff --check` | **passed** |
| Focused Stage 0/Stage 1/A4 set | **59 passed, 0 failed** before final integrated run; later full run includes all additions |
| Independent code review | **No remaining actionable findings** after the A4 response-bound correction |
| Codex Security diff scan | **0 reportable findings** across `packages/contracts/src/index.ts`, `packages/renderer-contracts/src/native-inspection.ts`, `server.ts`, `src/server/native-discovery-session.ts`; tests/docs and runtime behavior were outside this scanner's source inventory |
| Hosted CI and GitGuardian | Both Actions runs and GitGuardian passed on code head `1091ec3395e954b2d56947e493d8199667266c17`; GitGuardian reported no secrets. The current PR head is authoritative after any follow-up commit. |
| Adobe InDesign/UXP runtime, live Origin/Fetch Metadata/CORS, native measurements | **Not run / NOT MEASURED** |

Git privacy checks matched `.local/`, `.venv/`, `/venv/`, `/env/`, `node_modules/` and `dist/` to ignore rules; `git ls-files .local` returned no tracked files. No private manuscripts, native documents, licensed fonts, credentials, tickets or private evidence are included in the change set.

## Current source hashes

These are candidate source-file hashes, not signatures or proof of code loaded by Adobe. Recompute before any separately approved runtime session.

| File | SHA-256 |
|---|---|
| `tools/native-inspector/discovery-candidate/manifest.json` | `a7114aa1aa64229e214883555d9b110370d4666527524728f63730371852abf7` |
| `tools/native-inspector/discovery-candidate/index.html` | `6bca57f677183bf40dfef52b0b9cdf96b156c3847af4862ef0ec706b5129e19a` |
| `tools/native-inspector/discovery-candidate/main.js` | `c0c74e95a2877b009a04e3645749cc0805d417fa78d5382aa82986698ea7330d` |
| `tools/native-inspector/channel-candidate/manifest.json` | `bc25e69135df1ceabd57d19db7220721f9b57d9975cd98b506e60a52078fd8f6` |
| `tools/native-inspector/channel-candidate/index.html` | `768cd7b0ef96a9f15b30ac832550f5d05e7d97649dabad71f7238d9dc3fb3dce` |
| `tools/native-inspector/channel-candidate/main.js` | `cc6289550b4e2a2bb6461ec9e1bac68aa368918c380b41ae8eb860959ad3a57b` |
| `packages/renderer-contracts/src/native-inspection.ts` | `5defb4460705bdda2c12588c35afa59601210868bafb939f94f49c2c7a736819` |
| `packages/contracts/src/index.ts` | `64febdee6e48c64ad0802e8608ff0a237ddc59d6c3bdee0b71eeaef65bc7afdf` |

The hashes above were computed after implementation and before the final test run. Recompute the two package hashes and the complete file list from the final PR head before any authorization.

## Stage GO/NO-GO matrix

| Stage | Offline result | Live result | Gate still needed |
|---|---|---|---|
| **Stage 0 — zero-document transport** | **GO for offline review**: separated protocol, one-use credential, durable lifecycle, strict request checks, explicit refusal state and owner packet | **NO-GO** | Owner-approved machine/OS/host/UXP tuple; exact source hash review; one zero-document click; actual Origin/`Sec-Fetch-Site`/CORS and permission behavior measured without widening policy; owner signature |
| **Stage 1 — document identity** | **GO for offline synthetic compatibility**: strict exact-path/state tests and no File/Promise coercion | **NO-GO** | An approved durable lineage design binding immutable source IDML bytes to a new saved `.indd` derivative, then separate owner approval for import/save and a read-only ticket bound to that exact output |
| **A4 — native metadata oracle** | **GO for synthetic contract foundation**: strict bounded read-only request/response contracts and mock provenance | **NO-GO** | A reviewed read-only host adapter, exact target lineage, actual capability measurements and separate owner authorization; synthetic values can never be labeled native verified |

## Remaining real Adobe actions, grouped into one controlled session

Only after a separate owner signature: verify the approved runtime tuple and candidate hashes; start the loopback app with discovery explicitly enabled; pair locally without exposing the secret; verify zero open documents; load the reviewed Stage 0 candidate once; issue one maximum-60-second ticket; click **Send one discovery report** once; query and reconcile its durable status; unload and stop the app. No document is opened in Stage 0.

The one-session packet deliberately excludes Stage 1 import/save and A4 inspection because the offline lineage and native adapter gates are not implemented or authorized. Do not import IDML, save an INDD, inspect document content, export, mutate, retry, or promote proof under this Stage 0 packet. Any timeout, refusal, restart, preflight response, missing metadata, or unknown state ends the attempt and requires manual reconciliation.

## Genuine remaining blockers

- Actual UXP `Origin`, `Sec-Fetch-Site`, CORS/preflight, numeric-loopback permission and fetch behavior are **NOT MEASURED**. A runtime that requires preflight may be incompatible with the unchanged no-CORS server policy.
- Running licensed InDesign and UXP versions, loaded package identity and a separately approved host are **NOT MEASURED / NOT PROVIDED**.
- The current Stage 1 channel cannot attest source-IDML-to-saved-INDD lineage; no import/save/export was implemented or performed.
- The A4 adapter remains `not-configured`/`disabled`; native geometry, threading, fonts, links, overset, proof and publishing coverage remain unmeasured.
- GitHub final-head checks and GitGuardian results are pending the PR; no merge is authorized or performed.

## Revision and publication

The current PR head is the candidate revision. Local checks in this report are separate from hosted checks. Recheck the attached PR's latest Actions and GitGuardian statuses after any follow-up commit; no automatic merge is authorized or performed.
