# Stage 0 Discovery Operator Console

## Scope

Add a permanent same-origin local operator console at `/native-discovery` using the existing local pairing cookie and Stage 0 activation/report/session protocol. It may issue one owner-approved bounded ticket after explicit human action, show only non-secret lifecycle metadata, and support authenticated reconciliation and revocation. The browser never dispatches the UXP report.

## Security model

- Service is expected to be bound to numeric loopback `127.0.0.1:3000`; all browser calls are relative same-origin fetches with `credentials: same-origin` and `cache: no-store`.
- Existing exact Host, Origin, Fetch Metadata and owner-cookie checks remain authoritative. No CORS or header override is introduced.
- A server-owned preflight endpoint exposes only safe readiness booleans and exact fixed protocol metadata; it never reports host state as observed. An existing activation lock fails closed and is never automatically removed; operator recovery must first establish that its owner is gone.
- Owner session listing exposes bounded session IDs, states and expirations only. It never returns credentials, digests, report data or host claims.
- The journal store allows at most one active or unresolved discovery session. `request-dispatched` and `reconciliation-required` are unresolved and block issuance. A private exclusive activation lock serializes different store instances; a pre-existing lock always fails closed and is not automatically reclaimed. An active ticket can be explicitly revoked. Expired tickets are terminal only if no dispatch began.
- UI ticket bearer lives only in transient component memory, is never rendered or persisted, and can be transferred only by a deliberate clipboard action with a warning. The operator manually transfers it to UXP and clicks the UXP report action.
- Browser copy, activation, reconciliation and revoke are user initiated; no ticket generation, dispatch, retry or reactivation occurs in mount effects.
- Zero-document state is an operator attestation, not browser proof. Host/UXP values displayed as expected values are operator/runtime claims. Native inspection, mutation and proof remain unavailable.

## User workflow

1. Inspect safe server readiness, discovery-enabled state and local pairing status.
2. If unpaired, use `/local-pairing`; never show a secret in this surface.
3. Reconcile the owner session list before activation. Any active/unresolved state blocks a new ticket; active tickets can be revoked explicitly.
4. Require exact approved host and raw UXP values and explicit zero-document acknowledgement.
5. On one deliberate activation click, receive a max-60-second ticket in memory. Show expiry and an explicit copy button with sensitive-clipboard warning. Never submit the report from this page.
6. An explicit status refresh updates durable state. Terminal reconciliation clears the in-memory ticket. A lost response or page reload is recovered from safe owner session listing and never causes automatic retry.

## API additions

- `GET /api/local-identity/status`: no-store, exact same-origin status read, returns paired boolean and session expiry only.
- `GET /api/native-discovery/operator-status`: no-store, safe server readiness, discovery enabled, fixed endpoint, expected-version protocol values, candidate identity/revision/inventory metadata and native capability false values; no host-runtime observation.
- `GET /api/native-discovery/sessions`: exact same-origin + paired owner, no-store, bounded non-secret sessions.
- Existing activation/status/revoke endpoints remain the source of truth and retain their security requirements.

## Test strategy

TDD store and server tests first: single unresolved activation, list redaction, dispatch uncertainty survival, pairing/readiness/list auth and exact no-store metadata. Then browser E2E against isolated synthetic-only service: genuine same-origin pairing and Fetch Metadata, console safeguards, no auto-activation, one activation, transient ticket handling, lost-state reload reconciliation, revoke, narrow responsive layout and axe checks. Run all existing unit tests, typecheck, production build and Chromium E2E. Security review includes negative origin/auth cases, journal redaction, no browser storage, and no secret scan findings.

## Explicit non-goals

No live Adobe/UXP action in development tests, no Stage 1 import/save/export, no A4, no native mutation/proof, no CORS or proxy changes, no pairing secret management or persistence changes, and no automatic merge if required security/CI gates fail.
