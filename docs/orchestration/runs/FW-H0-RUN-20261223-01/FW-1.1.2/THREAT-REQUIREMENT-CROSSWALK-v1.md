# FW-1.1.2 Threat Requirement Crosswalk v1

Authority: EXCHANGE-0030 / RUL-159–164. Source baseline: `ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f`. This is a qualification crosswalk, not production enforcement evidence.

The existing `TN01`–`TN12` labels in the historical fixture file are preserved in its original commit. They are not silently reassigned here. The successor fixture names identify component behavior by what each assertion actually does. The Co-Owner's original threat requirements retain their original names below.

| Original threat requirement | Existing production-component evidence | Design-model evidence | Remaining production qualification |
|---|---|---|---|
| Wrong actor | Existing TN05 actor mismatch | Binding model rejects altered actor | End-to-end actor/session provenance |
| Wrong session | Existing TN03 unknown and TN04 expired session | Not modeled as a composed session-to-approval flow | Session binding across API, job and host |
| Wrong document or Story | None directly; TN12 only rejects a plain object capability | Exact document and Story mismatch rejected | Trusted resolver and dispatch target binding |
| Stale version or fingerprint | None directly | Stale target version rejected | Current-target re-resolution and fingerprint comparison |
| Expired approval | Existing TN07 | Not separately modeled | Cross-process clock and recovery behavior |
| Revoked approval | Existing TN08 | Not separately modeled | Revocation race at job admission/dispatch |
| Operation-scope mismatch | Existing TN06 operation digest mismatch | Altered operation binding rejected | Canonical operation and target resolution at dispatch |
| Sequential approval replay | Existing TN09 | Completed claim rejects replay | Atomic persistent consumption across processes |
| Concurrent duplicate claim | None | A serialized in-memory model admits the first request and requires reconciliation for a subsequent duplicate | Cross-process atomicity and durable uniqueness |
| Crash after claim | None | Claimed/reconciling state blocks a second admission | Actual crash durability and restart recovery |
| Unknown outcome followed by retry | None | Unknown/reconciling state blocks blind retry | Independent outcome reconciliation |
| Altered authority or target binding | Existing TN12 partially covers trusted-capability authenticity | Actor, approval, operation, document, Story and source binding mutations rejected | Authenticated host and complete runtime binding verification |

The current production-component suite and the design-model suite are separately reported. The model is synthetic and establishes only internal consistency; it does not prove production persistence, atomicity, crash durability, native dispatch, or host outcome verification. The configured invalid-length pairing-secret case is now a separate assertion. The valid configured-secret positive control remains unchanged.
