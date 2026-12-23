# FW-1.1.1 — Native Approval Threat Model Preflight

**Disposition:** preflight evidence only; no task acceptance or product authorization

**Task definition:** `FW-1.1.1`, pinned proposed catalog at `ed0cf3ece53c7fbc2cb22d6a50bf8d85ae69365f`

**Exact catalog exit:** “Pinned baseline evidence; existing-vs-missing disposition; proposed exact path/contract/negative cases and authorization for successor”

**Catalog scope:** `read-only`

## Candidate and source baseline

This receipt was prepared in the assigned worktree `/Users/yusuf/Repos/FolioWeave-Orchestration-Lab/FW-H0-RUN-20261223-01/fw-1.1.1-preflight`. At inspection, its top level was that path, common Git directory was `../repo/.git`, branch was `fw/v2/FW-H0-RUN-20261223-01/FW-1.1.1-preflight`, HEAD was `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f`, and tree was `22e5184b7b4050c44fa3399fd584ad46e877cb4e`. These are the delegated product-source baseline, not the separate proposed governance commit.

The task definition was read from the exact governance pin above. FW-1.1.1 is read-only; its successor FW-1.1.2 is titled “Native approval threat model” and has the proposed exit “identity/approval/job/target binding design and threat-negative fixtures.” The catalog does not itself confer product-write or native-operation authority.

## Existing evidence and authority boundary

The baseline has a local pairing flow. `src/server/local-pairing.ts` checks a configured secret, issues an expiring random session token, derives a local actor ID from that secret, and authenticates the server-held session token. `server.ts` requires same-origin loopback for pairing, writes an HttpOnly/SameSite=Strict cookie, and obtains the actor from that authenticated cookie session for approval creation and revocation. This establishes the application’s local paired-session mechanism; it is not evidence of a separately verified human identity, a physical confirmation ceremony, or a native host identity.

`server.ts` builds approval scope from the IDML file and report, source SHA-256, document fingerprint, operation digest, plan ID/version, capability, and (for story replacement or article assignment) a confirmed plan binding to the exact file/story target. Approval creation performs semantic `validateStoryTarget` preflight, records an expiring approval, and explicitly returns `nativeMutationEnabled: false`. The `/api/operations/validate` route can verify an approval against the authenticated actor and exact scope and reports `recorded-approval-verified`; its response still says `nativeMutationEnabled: false`. Revoke is actor-bound. These routes record/revoke/verify approval state; they do not execute a native edit.

`src/server/approval-store.ts` provides durable, serialized store methods for create, verify, revoke, and one-time consume, with actor, scope, expiry, revocation and consumption checks. A store method is not an end-to-end enforcement chain. In the inspected production route references, approval issuance, revocation, and read-only verification are wired; no approval `consume()` call was found in `server.ts`. Do not infer that a successfully verified approval is consumed atomically with a native job.

`src/server/native-job-store.ts` persists native job records and can verify consumed approval lineage when provided an approval store. This is adjacent enforcement support, not proof that the current application routes bind an authenticated actor, an approval consume, exact operation and target, durable job admission, and an authenticated native worker into one indivisible execution path. `packages/native-bridge/src/local-inspector.ts` explicitly rejects a schema-valid claimed `host-observed` payload as unauthenticated; no authenticated native host operation was performed for this receipt.

Relevant implementation and contract paths for a future design/review are:

- `src/server/local-pairing.ts` and `server.ts` — pairing/session authority and route binding.
- `src/server/approval-store.ts` — persisted approval lifecycle and scope checks.
- `src/server/native-job-store.ts` and `src/server/native-channel-service.ts` — job lifecycle, lineage and host-channel boundary.
- `packages/native-bridge/src/target-resolver.ts` and `packages/native-bridge/src/local-inspector.ts` — target resolution and host-evidence trust boundary.
- `packages/contracts/src/index.ts` — versioned request, operation and job contracts.
- Existing relevant test surfaces: `tests/local-pairing.test.ts`, `tests/server-approval.test.ts`, `tests/approval-gates.test.ts`, `tests/native-job-contracts.test.ts`, `tests/native-job-store.test.ts`, `tests/native-job-server.test.ts`, `tests/native-targeting.test.ts`, `tests/native-channel-server.test.ts`, `tests/native-channel-session.test.ts`, and `tests/native-channel-http-safety.test.ts`.

These paths are candidates for successor design and fixture review, not instructions to edit them under this preflight.

## Missing guarantees / unresolved questions

The inspected evidence does not establish a complete, end-to-end authorization invariant that a currently paired actor’s approval is bound to the exact current source, document, plan version, operation and resolved native target; is atomically consumed once when a durable job is admitted; survives retries without replay or ambiguous duplicate execution; and is independently authenticated by the native host before mutation. It also does not qualify user-presence/physical confirmation, session-secret custody, multi-process approval-store behavior, recovery from unknown native outcomes, or native-host locking. A local store’s serialized writes and a durable job journal do not by themselves settle those integration questions.

No native application was launched or manipulated. No InDesign document was opened, changed, saved, or rendered. No tests/build/install or runtime exercise was performed. All behavior above is source-level/static evidence at the stated baseline; no claim is made about current hosted CI or real-host behavior.

## Proposed successor cases

FW-1.1.2 should define the authoritative identity/approval/job/target binding and preserve explicit non-native boundaries. Candidate negative fixtures should cover: missing, forged, expired, revoked or replaced pairing session; actor mismatch; approval scope mismatch for project/document/source hash/fingerprint/operation digest/capability/plan version/target; unconfirmed or changed article-to-story binding; expired, revoked, consumed or replayed approval; concurrent duplicate job admission; request/idempotency digest mismatch; stale source or plan after approval; crash/unknown native outcome and retry; and a purported host observation without authenticated host provenance. Each case must specify the expected fail-closed state and evidence required before any later native qualification. These are proposed test/design cases only and were not run.

## Successor authorization

This receipt requests a separate, bounded FW-1.1.2 directive before any source change or dispatch. The catalog successor scope includes a binding design and threat-negative fixtures, but the catalog is a proposal and this receipt does not grant that authority. Until a distinct directive defines allowed files, execution mode, evidence and native-operation boundary, successor work remains unstarted. Any future native host operation requires separately explicit authorization and a globally exclusive host lease.

## Verification record

The worktree identity and source baseline were checked before writing. Only this receipt is intended as a tracked change. No product source, test, configuration, branch, PR, native document or application was changed. No tests, build, dependency install, InDesign, or Antigravity operation was run. Review this receipt against the exact candidate commit/tree and the pinned source baseline before deciding whether the catalog exit is met; this worker does not mark it accepted.
