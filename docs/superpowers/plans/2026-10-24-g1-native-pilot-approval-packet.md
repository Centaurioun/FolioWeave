# G1 Native Pilot Owner Approval Packet

**Disposition:** `PREFLIGHT BLOCKED — NATIVE HOST NOT VERIFIED`
**Current authorization:** Synthetic worker and static/non-native checks only. Do not launch InDesign or UXP.
**Baseline:** `18a2f72c8a7a11c6cd45e841780bcff7eb9fa3b9`
**Prepared on:** 2026-10-24

## What this packet covers

This packet describes a future, separately authorized read-only host observation and records the synthetic boundary prepared in this branch. It does not authorize host use. The fixed child worker implemented in this milestone only reads a generated synthetic IDML derivative and exits; it has no InDesign transport, shell, general command interface, or network listener. The static UXP candidate is not installed, loaded, or run and has no IPC connection to FolioWeave.

## Observed and not measured

| Item | Evidence/status |
|---|---|
| Adobe plugin host minimum | Adobe documents UXP plugins for InDesign 18.5+; candidate `minVersion` is `18.5.0`. This is a documented floor, not a certification of later host releases. |
| UXP version floor | Adobe documentation associates the InDesign 18.5 generation with UXP 7.1; actual host/runtime API compatibility remains `NOT-MEASURED`. |
| Local application bundle | Prior read-only local bundle metadata inventory reported InDesign bundle version `21.6.0.57`. No Adobe process was queried or started. This is not evidence that the owner's pilot machine/runtime is compatible. |
| Owner machine, license, running host, installed UXP runtime, permissions | `NOT-MEASURED`. |
| Source and pilot derivative IDs / hashes / filesystem identity | `NOT-CREATED` for a durable owner pilot. Test suites used temporary synthetic bytes and cleaned their fixtures; there is no retained pilot artifact to identify. |
| UXP candidate | `tools/native-inspector/pilot/manifest.json`, SHA-256 `3878e57425b234302e30a7ae8e10e8e9a51d7f361615110406e60ce360ba681d`; `tools/native-inspector/pilot/main.js`, SHA-256 `05def75884ea2bf9b9f842c89336675796dab37e3114d273a3f8064d03073cf5`. Static source only, not installed or run. |
| Declared candidate permissions | None. Candidate does not declare filesystem, network, clipboard, process-launch, or inter-plugin communication permissions. |
| Native inspection / mutation / proof | `DISABLED`; no native transport configured and no proof promotion path exercised. |

## Two distinct UXP-related report formats

These are different formats with different trust meanings and must not be merged:

1. **Static UXP console report:** `PilotStaticUXPReportSchema` describes the actual candidate output. It is bounded and strict: classification `host-reported-unbound-untrusted`; one of `reported`, `blocked-document-count`, or the minimal `blocked-report-size` fallback; nullable host strings; a reported document count; and a bounded `documents` array with nullable ID/path/state fields. `reported` means exactly one document record; `blocked-document-count` has an empty array and a count other than one (or unknown). It contains no request ID, session, nonce, capture time, or probe attestation. It is only a host console claim.
2. **Synthetic request-correlated observation:** `PilotHostObservationSchema` describes a distinct test protocol envelope that carries request/session/nonce/probe correlation values. The static plugin does not produce this envelope and has no FolioWeave channel. The synthetic evaluator rejects a valid static console report as `unbound-static-uxp-report`; a correlated envelope remains an untrusted synthetic claim and cannot authorize dispatch or proof.

`PilotProbeRequestSchema` binds the server-owned authorized source/derivative hashes, sizes, device/inode identities, materialization, exact path, and issue-plan version/digest. Positive synthetic evaluation requires before-and-after integrity snapshots for both source and derivative, each matching those authorized identities. Missing snapshots remain `NOT-MEASURED`; incomplete or malformed snapshots are invalid; changed identity or bytes are drift. These caller-provided synthetic snapshots are never native attestation. Every evaluator outcome keeps `nativeDispatchAllowed: false` and `nativeProofAllowed: false`.

The bundle version observed on this development machine must not be copied into a future owner-machine approval as though it were the target host's version.

## Fixed synthetic child and private IPC

The parent starts only the fixed audited child in `packages/native-bridge/src/synthetic-readiness-worker.ts`: current Node executable, literal worker program, `shell: false`, empty environment, bounded stdin/stdout pipes, no network listener. It receives authority from existing server-resolved catalog/job/materializer state, not caller-supplied paths.

Every IPC exchange binds:

- `requestId` equal to the existing durable readiness `jobId`;
- cryptographically random session ID and one-use nonce;
- request digest and parent PID;
- the closed `inspect-idml-bytes` capability;
- project/document identity, source artifact and hash, derivative artifact and hash, issue-plan ID/version, catalog request digest, and materialization ID/path/hash/size/device/inode/link count.

The child response must echo the complete request binding. The parent rejects mismatched IDs, nonce, digest, parent PID, capability, or target. Existing idempotency and append-only job journal/snapshot state prevent a dispatched or uncertain job from being replayed after restart; nonce material is recorded only as a digest. A timeout, disconnect, crash, or uncertain response keeps the lock and requires reconciliation. No automatic retry is allowed.

In production, successful process termination is observed through the direct `ChildProcess` `close` event and its exit code/signal. Node documents `close` as occurring after the process ends and its stdio streams close ([Node.js child process documentation](https://nodejs.org/api/child_process.html#event-close)). This is evidence about the synthetic worker only; it does not prove InDesign or any GUI operation stopped. The test harness includes injected child doubles, so those tests validate refusal logic rather than operating-system termination.

The process pairing boundary authenticates only the child launched by this parent through its private pipes and challenge. It does not establish a trustworthy human identity or authenticated InDesign host. Therefore native dispatch remains disabled.

## Static UXP candidate boundary

The uninstalled command candidate uses only fixed imports from `indesign` and `uxp`. It reads host/version and, only when exactly one document is open, the limited reported fields `id`, `fullName`, `filePath`, `saved`, and `modified`. It does not read editorial content, pages, Stories, frames, geometry, fonts, or styles; it does not open/select/close/save/export/mutate; it accepts no caller code or path; and it writes no file or network message. Its output is the separate `host-reported-unbound-untrusted` static report described above, not a request-correlated `PilotHostObservationSchema` value.

Official API basis: [InDesign UXP plugins](https://developer.adobe.com/indesign/uxp/introduction/next-steps/script-and-plugin/), [documents collection](https://developer.adobe.com/indesign/uxp/dom/api/d/documents/), [Document fields](https://developer.adobe.com/indesign/uxp/dom/api/d/document/), [plugin manifest permissions](https://developer.adobe.com/indesign/uxp/plugins/concepts/manifest/), and [InDesign UXP host information recipe](https://developer.adobe.com/indesign/uxp/resources/recipes/host-info/). These sources describe API availability, not exact file-byte continuity, authenticated external IPC, document ID durability, or transaction guarantees.

## Future read-only procedure — not authorized or run here

Proceed only in a new explicit owner-approved goal after a trusted local identity and host transport have been reviewed. Use a freshly generated, disposable derivative from synthetic fixture bytes; never open an original source document.

1. Record machine/OS/architecture, exact InDesign app bundle and executable versions, license/operator, UXP runtime version, candidate hashes, and whether the installation is supported. Stop on unknown, ambiguous, mismatched, or unsupported values.
2. Have the owner create a new synthetic derivative through the existing artifact/materializer path. Record source and derivative artifact IDs, source and derivative SHA-256, byte sizes, device/inode/link count, materialization ID and exact path. No IDs or hashes may be copied from examples or inferred.
3. Start a dedicated InDesign session manually and open only the recorded derivative. Confirm exactly one expected document is open, saved, and unmodified before any probe. The current UXP candidate cannot authenticate this session to FolioWeave; do not accept its console output as authorization or native proof.
4. If a separately reviewed authenticated host channel exists, bind its single request to fresh request/session/nonce, exact target scope, issue-plan version, candidate digest, and deadline. Without that channel, mark `BLOCKED` and stop.
5. Enumerate the documented open-document collection and read only `id`, `fullName`, `filePath`, `saved`, and `modified`. Never use `activeDocument`, a first-document fallback, basename matching, document selection, or any write-capable API.
6. Compare exact reported path and identity to the approved derivative; capture pre/post filesystem hash and identity, host/runtime version, the exact bounded report, timestamps, and operator confirmation. A matching path and pre/post hash still do not independently prove which bytes the GUI parsed.
7. Stop on any duplicate/missing document, mismatch, unsaved/modified state, version gap, malformed/partial response, timeout, cancellation, crash, source/derivative drift, or uncertain outcome. Preserve evidence and locks; quarantine the derivative; require human reconciliation. Never retry automatically and never infer InDesign termination from worker termination.

## Result labels

| Label | Meaning |
|---|---|
| `PASS` | The explicitly authorized synthetic/local check completed with exact expected identity and complete evidence. Does not mean native verification. |
| `FAIL` | An observed requirement was violated. Stop and retain evidence. |
| `UNSUPPORTED` | The host/version/API/permission combination lacks documented or verified support. |
| `NOT-MEASURED` | No trustworthy observation was made. Never convert to pass. |
| `BLOCKED` | A prerequisite, identity, pairing, or evidence boundary is missing. |
| `RECONCILIATION-REQUIRED` | A request may have crossed dispatch but completion is unknown. Keep locks/artifacts and do not retry. |

## Owner decision required for a later goal

This packet requests no approval to run the pilot now. For a future goal, the owner must provide the approved machine and InDesign/UXP versions, licensed operator, synthetic artifact IDs/hashes after creation, exact read-only API and capability set, candidate hashes, trusted identity/pairing mechanism, evidence retention/quarantine rules, and explicit stop authority. Until that boundary is implemented and separately authorized, disposition remains **PREFLIGHT BLOCKED — NATIVE HOST NOT VERIFIED** and native inspection/mutation is **NO-GO**.
