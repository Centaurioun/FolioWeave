# Goal A3.5 — Zero-Document Host Transport Discovery

**Disposition:** Implemented for offline synthetic review; **READY FOR SEPARATE OWNER REVIEW** after the independent security scan is reconciled. Live InDesign remains **NO-GO**.

**Baseline:** `36dab81def6894c444305d1ba6c6ccfa7773ab3b` (`origin/main`).
**Branch:** `goal/a3-5-stage0-host-discovery-2026-10-25`.
**Scope:** Separate, disabled-by-default Stage 0 discovery channel. Synthetic clients only. No InDesign launch, UXP install/load, Adobe request, document open/read/write, pilot preparation, activation on a real server, save/export or native proof.

## Contract and boundary

- Protocol: `folio-native-host-discovery-v1`.
- Sole capability: `discover-host-runtime`.
- Classification: `uxp-transport-discovery-untrusted-v1`.
- Fixed report endpoint: `http://127.0.0.1:3000/api/native-discovery/report`.
- Fixed candidate manifest network permission: `http://127.0.0.1:3000`.
- Candidate source hashes (source files only):

| Item | SHA-256 |
|---|---|
| `manifest.json` | `a7114aa1aa64229e214883555d9b110370d4666527524728f63730371852abf7` |
| `index.html` | `6bca57f677183bf40dfef52b0b9cdf96b156c3847af4862ef0ec706b5129e19a` |
| `main.js` | `c0c74e95a2877b009a04e3645749cc0805d417fa78d5382aa82986698ea7330d` |

These hashes describe the reviewed source files; they do not identify code loaded by Adobe. The report schema excludes plugin hashes and identity assertions. Unknown plugin identity fields are rejected.

Stage 0 shares no ticket schema, session manager, target identifiers, project/file/artifact/plan fields, or evidence class with Stage 1. Its allowed report contains only correlation IDs, expected/claimed host and UXP versions, claimed open-document count zero, capture time, request-sent outcome, and fixed limitations. Strict schemas reject any other key. The server acceptance remains an untrusted transport observation and always returns false for native inspection, mutation and proof availability.

## Authorization, persistence, and HTTP controls

- Disabled by default. A local owner must set `FOLIOWEAVE_ENABLE_NATIVE_DISCOVERY=1`, authenticate through configured local pairing, and explicitly confirm zero-document discovery at the separate activation endpoint.
- The service creates a cryptographically random 256-bit bearer credential, accepts it once, enforces a maximum 60-second lifetime, compares a stored SHA-256 digest in constant time, supports owner revocation, and rate-limits activation and report attempts.
- Durable state is kept outside the repository in the app data root with private file/directory permissions, atomic replacement, fsync, bounded journal size, and fixed lifecycle fields only. No credential or report body is journaled. Corrupt state, failed persistence, or restart with an active/dispatched session fails closed and requires reconciliation.
- Report body limit is 8 KiB; parsing rejects duplicate keys and excess depth/nodes. A bounded work queue rejects excess concurrency. Authenticated malformed or oversized-within-parser-limit input consumes the one-use ticket.
- Host must be exactly `127.0.0.1:3000`; Origin must be exactly `http://127.0.0.1:3000`; `Sec-Fetch-Site` must be `same-origin`. Missing or other values refuse. No CORS headers are emitted. OPTIONS returns 405 and no CORS negotiation.
- Candidate performs one deliberate click, checks only `app.documents.length`, requires exactly zero, refuses count-access errors, reads only bounded host/runtime version values, sends at most one POST and never retries. It reads no document properties.

## Evidence-driven refinement cycles

1. **Protocol separation:** Existing Stage 1 contracts include project, artifact, plan, materialization, plugin digest and document identity. The initial design was split into an independent schema and session store; cross-ticket tests now prove each manager refuses the other's bearer.
2. **Evidence provenance:** A client cannot know that the server received a request before it sends the report. The report value was changed to `request-sent`; only server-side acceptance labels transport `observed`. Host/runtime remain `CLAIMED` and inspection/proof are explicit `NOT PERFORMED`/`NOT AVAILABLE`.
3. **Minimum data:** The first contract review identified temptation to reuse candidate/plugin digests. They were removed from the protocol; the report structurally has no plugin/document/source/hash fields, and tests reject injected plugin identity and proof fields.
4. **One-use under hostile input:** Oversized input initially returned before credential consumption. Consumption was moved ahead of report parsing for bounded authenticated attempts; duplicate/concurrent and conflicting replays now refuse without changing terminal state.
5. **Restart and storage uncertainty:** Volatile state would make a dispatched report ambiguous after restart. The independent journal now durably records dispatch before validation, stores only credential digests, refuses symlink/hardlink/loose-permission files and duplicate/unknown JSON fields, uses atomic private persistence, and marks active/dispatched records reconciliation-required after restart. Fault injection verifies a failed journal write does not return success. Old terminal records are retained beyond expiry for a bounded replay window; unresolved records are never pruned.
6. **Origin, preflight and resource bounds:** Stage 1's broader same-loopback helper was not strict enough for this fixed endpoint. Stage 0 now requires exact numeric-loopback Host/Origin and affirmative same-origin Fetch Metadata, rejects missing/mismatched values, does not enable CORS, refuses OPTIONS, rate-limits attempts and bounds both parser work and the pending request queue. An HTTP-level test caught and closed the case where a missing content type could otherwise be refused before the bearer was burned.

## Synthetic negative matrix

| Case | Evidence |
|---|---|
| Valid one-use report | HTTP test accepts one and keeps all native flags false. |
| Missing/expired/replayed credentials | Session expiry/replay tests; request auth is required. |
| Stage 0 token used against Stage 1 | Stage 1 credential manager returns unknown/refused. |
| Stage 1 token used against Stage 0 | A token issued by `NativeChannelSessionManager` is refused by the independent Stage 0 store. |
| Zero/one/multiple document counts | Zero accepted; one and two refused; report schema is literal zero. |
| Document-count getter failure | Candidate mock confirms no request. |
| Wrong host/runtime claim | Host protocol test and runtime HTTP negative. |
| Malformed/oversized request | Duplicate/malformed JSON, oversized HTTP body and wrong content type consume valid bearer and refuse; no success. |
| Duplicate JSON keys | HTTP test refuses. |
| Wrong/missing Origin and Host | HTTP tests refuse. |
| `Origin: null` | HTTP test refuses. |
| Missing or unexpected `Sec-Fetch-Site` | Request refuses. |
| OPTIONS/preflight | 405; no `Access-Control-Allow-Origin`. |
| Conflicting duplicate requests | After a terminal result, conflicting replay refuses and status is unchanged; concurrent identical requests yield at most one success. |
| Network disconnect/timeout | Mock fetch rejection shows one send and no retry. Actual UXP network timeout behavior is not measured. |
| Restart during uncertain completion | Injected failed durable dispatch write returns refusal; restart marks the session reconciliation-required. Actual process kill timing was not exercised. |
| Journal corruption/failure | Corrupt, duplicate-key and symlink journals disable activation; injected write failure blocks acceptance. |
| Plugin identity unavailable/mismatch | No plugin identity is accepted; source hashes are external inventory only, and unknown identity fields fail strict parsing. Loaded code identity remains unknown. |
| Secret leakage into logs/Git | Session test confirms bearer and report fields are absent from durable journal; source emits no report/token logs. Git/privacy inspection remains part of final verification. |
| Native-proof promotion attempt | Injected proof flag is rejected; all success paths hard-code proof false. |

## Runtime limitations and owner packet

The exact UXP `Origin`, numeric-loopback permission matching, CORS/preflight behavior, `fetch` compatibility, installed host/runtime pair, and loaded plugin identity remain unmeasured. Because this design rejects preflight without CORS, a runtime that requires CORS preflight will refuse transport. This is an explicit compatibility blocker, not a reason to broaden permissions. See the accompanying Stage 0 operator authorization packet; it is a future owner-review artifact and does not authorize execution.

No Adobe runtime or document was accessed. The result is not a native inspection, host identity verification, document proof, source proof, or `native-app-verified` artifact.

## Final verification record

- Full `npm test`: **385 passed, 0 failed**.
- Focused Stage 0 synthetic protocol/session/candidate/server tests: **20 passed, 0 failed**.
- Existing Stage 1 channel session/server/HTTP/candidate regression tests: **27 passed, 0 failed**.
- `npm run build`: **passed**.
- Codex Security diff review: **complete; 0 reportable findings across six changed implementation/candidate files**. Its scan is recorded in `docs/superpowers/reviews/2026-10-25-goal-a3-5-security-review.md`; live runtime coverage remains explicitly unknown.
- `npm run e2e`: **BLOCKED** because the shared pre-existing `node_modules` lacks `@playwright/test` (`node_modules/@playwright/test/cli.js` not found).
- `npm run lint`: **BLOCKED** because the shared pre-existing `node_modules` lacks `@playwright/test` and `@axe-core/playwright`; no Stage 0 or server type errors were reported once those unresolved E2E imports are excluded.
- `git diff --check`: **passed**. `.local/` ignore rules verified; `git ls-files .local` is empty. The ignored `.venv/` remains unmodified. No dependency installation or manifest/lockfile change was made.
- Scoped TypeScript check of `host-discovery-protocol.ts`, `native-discovery-session.ts`, and `server.ts`: **passed**. The repository-wide `npm run lint` remains blocked only by absent Playwright E2E packages in the shared dependency tree.
- Live Adobe/UXP and native document access: **NOT RUN**.
