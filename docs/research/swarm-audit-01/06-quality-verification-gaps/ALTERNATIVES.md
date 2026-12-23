# Alternatives Analysis — Domain 06 (SWARM-AUDIT-01)

## Explicit No-Change Baseline
Retain the current `Centaurioun/FolioWeave` (`843dcdb4798126bd9f04c006ac994943386138be`) local, single-user, offline-only architecture with honest proof labelling and operator-verified OS volume encryption. Under this baseline:
- `FW-06-001` leaves orphaned `report` blobs undetected by `audit()`.
- `FW-06-002` keeps global rate limiting and unpruned expired pairing sessions.
- `FW-06-003`–`FW-06-006` remain documented operational boundaries rather than application-enforced guarantees. **Residual risk (`FW-06-003`):** If a backup archive is copied off an encrypted OS volume (e.g., to unencrypted USB/cloud/network storage), all manuscript/project metadata and payloads are exposed in plaintext, and any party able to modify both manifest and payload can forge a self-consistent SHA-256 bundle.

## Option A — Targeted Hygiene Fixes (Recommended Near-Term)
- Fix `FW-06-001` by adding `'report'` to `LocalArtifactStore.audit()` with a regression test.
- Fix `FW-06-002` by adding a string type guard and sweeping expired sessions inside `LocalPairing.pair()`.
- Keep `FW-06-003`–`FW-06-006` explicitly gated and documented until product scope expands.

## Option B — Full Cryptographic & Multi-Process Hardening
- Add authenticated application-layer backup encryption (e.g., OS Keychain / passphrase-derived AEAD) and signed manifests (`FW-06-003`).
- Replace single-process JSON/journal stores with a transactional local database (`FW-06-005`).
- Complete Goal A `#06` native InDesign host identity and acceptance matrix (`FW-06-004`).
- Bind AI consent grants to authenticated local pairing sessions (`FW-06-006`).
- **Trade-off:** Significantly higher implementation, migration, and key-recovery complexity than needed for the current single-user loopback workbench.
