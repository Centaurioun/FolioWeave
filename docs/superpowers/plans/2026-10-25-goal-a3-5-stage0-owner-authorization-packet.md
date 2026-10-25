# Goal A3.5 — Stage 0 Owner Authorization Packet

**Status:** Prepared for separate human review. No live action is authorized by this packet.

## Reviewed code identity

- Branch `goal/a3-5-stage0-host-discovery-2026-10-25` based on `36dab81def6894c444305d1ba6c6ccfa7773ab3b`.
- Protocol `folio-native-host-discovery-v1`, sole capability `discover-host-runtime`.
- Fixed endpoint `http://127.0.0.1:3000/api/native-discovery/report`.
- Candidate source SHA-256 values are recorded in `docs/reviews/2026-10-25-goal-a3-5-zero-document-host-discovery.md`.
- Source hashes do not establish which plugin code Adobe loaded. Loaded plugin identity is unavailable.

## Owner choices required before any live test

1. Review the exact final commit, candidate source, test record, CI and independent security findings.
2. On a separately selected local development instance only, explicitly opt in with `FOLIOWEAVE_ENABLE_NATIVE_DISCOVERY=1`, then authenticate with the already configured local pairing secret and confirm the activation request. The pairing secret must never be pasted into UXP or included in the report.
3. Select and verify the licensed InDesign host and UXP runtime version out of band. The candidate requires exact owner-approved version strings; neither the request nor report verifies Adobe identity.
4. Confirm exactly zero open documents before loading any candidate. The candidate checks only the claimed document collection length, refuses on getter failure/nonzero count, and reads no document properties.
5. Confirm the exact endpoint and candidate source hashes. The candidate uses only one deliberate click and one request. It does not retry. Any refusal, timeout, disconnect, server restart, uncertain outcome, version mismatch, or journal error ends the attempt and requires status/reconciliation.

## Expected evidence and limits

A successful response may establish only **transport observed** for this one-use synthetic request. It records a host version **CLAIMED**, native document inspection **NOT PERFORMED**, and native proof **NOT AVAILABLE**. It cannot promote editorial UI state, native inspection, mutation, or proof.

No live trial should proceed until owner separately approves the exact code revision, host/runtime tuple, local endpoint, one-click operation, stop conditions and outcome reconciliation. Approval for offline code development in Goal A3.5 does not grant that future approval.

**Current recommendation: LIVE INDESIGN NO-GO.** The exact runtime Origin/preflight behavior and loaded plugin identity remain unknown. No machine, host, version, or user signature is preapproved here.
