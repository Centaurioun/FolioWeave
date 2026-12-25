# R65 — MCP client qualification receipt

Controller: `FW-H0-RUN-20261223-01`. Authority: R65 / `FW-ORCH-EXCHANGE-0151`.
Disposition requested: `FW_MCP_CLIENT_01_PROTOCOL_ONLY_QUALIFIED`.
The real installed Codex experiment returned `NOT_QUALIFIED / PROBE_FAILED`.
This is a Draft candidate for review; no production registration or native qualification is implied.

## Baseline and scope

- Integrated base: `33a01f3cea80ff9f643946c33bebbc6ccdcf4b42`, tree `e3b65737023bdcefa2fb1bba1f72b1997e8529a7`. Remote merge parents: `f5d34b735930c52d8029fc00b73be3f6f3867a91`, `7db77909fddda8cb1c39e361a023e656ff0d304c`.
- Six-cycle code candidate: `9fc7809a173330062e7b8d31863313e9e6d52347`, tree `44c46b73d5bb439a7abe87192147e0497ecf2961`. Hosted CI exposed a portability defect; the focused correction is `578cc3af091fca90190bdcf71848e9d53eeb45c4`, tree `c0718c624ce5ddb8052cb35c3f991031f76decfe`. Subsequent commits contain documentation only.
- Scope: a synthetic read-only stdio MCP bridge to an authenticated Unix socket, using the existing R64 query core and repository projection. No new authoritative store, mutation tools, live credentials, ordinary client configuration, or production launcher registration.
- Comparison: direct stdio alone cannot authenticate the underlying host; loopback HTTP adds a listener and credential surface. The selected stdio + Unix IPC combination uses nonce/role-bound HMAC authentication and scoped session authority. Same-UID/admin compromise and trusted installed runtime libraries remain outside the boundary.

## Topology and threat controls

`MCP client → stdio bridge → private Unix socket → authenticated read host → R64 query service → supplied snapshot source`.
`read-ipc-contract.ts`, `read-ipc-frames.ts`, `read-ipc-auth.ts`, and `read-ipc-bridge.ts` define framing, authentication and forwarding. `read-service.ts` rechecks authority after source reads; `read-repository-projection.ts` reads existing initialized state without creating or repairing stores. The four tools are `system_status`, `list_projects`, `get_project_overview`, and `get_job_status`.

Frames are capped at 40,960 bytes, pending requests at 16 per direction, sockets at 8, retired IDs at 256, and unsettled source work at 16 globally. Grant arrays are bounded at 1,024 entries; result overflow remains an error. Cancellation does not free a source slot until the underlying work settles. Shutdown reports unresolved work after a bounded wait. Sources must cooperate with abort; escaped processes and external OS services cannot be proven absent by process-group observation.

The optional synthetic Codex probe requires explicit opt-in, pinned executable hashes, a staged bridge digest, a fresh private temporary root, and host-specific sandbox canaries. The profile denies AppleEvents and restricts file, execution, Mach and network access. It does not invoke a model turn. Runtime library contents are trusted by installation path, not individually attested. Uncertain process groups are reported for inspection without terminating potentially reused IDs.

## Six sequential refinement cycles

Independent nonimplementing reviewers `/root/r65_gate107` and `/root/r65_deployment_critic` reviewed each cycle. All candidate commits remain ancestors of the code candidate. IDs below are Git object prefixes; full identities are recoverable from its history.

| Cycle | Candidate(s), tree(s) | Findings and disposition |
|---|---|---|
| C1 transport | `fbd74c1` / `15c4146` → `7bf57ab` / `5815df2` | Unsettled session lookups survived timeouts; bound actual outstanding resolver work. Focused tests passed. |
| C2 identity | `7bf57ab` / `5815df2` | Both scoped reviews passed: authenticated session, binding and rechecks. Same-UID and blocking synchronous source limits retained. |
| C3 isolation | `fa0a15c` / `211ccc3` → `98457dd` / `a7b74fd` → `baf23ed` / `d160882` → `aba3c80` / `bbbfddf` | Tightened executable pins, sandbox, private root and preflight; replaced terminating process-group signals with bounded observation and explicit holds. Both reviewers passed the corrected scoped design. |
| C4 interoperability | `aba3c80` / `bbbfddf` → `3f33d51` / `b04dfa7` → `d6ded7e` / `0ee9525` | Added cancellation retirement, bounded IDs, late-response suppression, exact four-tool discovery and fail-closed handling for unsupported falsy cancellation IDs. Scoped reviews passed. |
| C5 resources | `94d25fc` / `d5aca75` → `32a8eb6` / `27e5728` → `9fc7809` / `44c46b7` | Bound source work through settlement and grant/projection work; corrected driver configuration and preserved sanitized hold evidence through cleanup failure. Scoped reviews passed. |
| C6 integrated | `9fc7809` / `44c46b7` | Both reviewers accepted the trusted-host synthetic scope; neither ran a real client or native operation. Separate final verifier independently inspected code/tests and confirmed the scoped verdict. |

The final verifier confirmed code identity and `git diff --check`, inspected focused tests, and used the supplied full-suite results without rerunning the full suite. No reviewer established actual Codex qualification. After the hosted failure, the same independent critics and final verifier reviewed the focused portability delta separately.

## Executed evidence

- Node `26.12.1`; installed Codex `0.180.0-alpha.5.1`; binary SHA-256 `f1216cc853fff4bb8a82febef6aa2b6f5569741df1d35fd69c778127b9e1e268`. macOS host, isolated synthetic configuration. The single opt-in probe returned `NOT_QUALIFIED / PROBE_FAILED`; a disposable Codex home was created. The generic failure does not identify the failing protocol step. No model turn or retry was issued. Private temporary evidence is retained locally.
- `npm test`: 1,137 passed, 0 failed/skipped at the corrected code candidate; log SHA-256 `64f559dbc16523b148037a63b1ccbe62454c00d29c206002f090404ae182ea52`.
- `npm run lint` (TypeScript no-emit) and `npm run build`: passed.
- `npm run e2e`: 24 Chromium tests passed at the corrected code candidate; log SHA-256 `cb7cb335c2baef2f8eb2df4dcac982b51a157879c6baa207909cf65317c16825`.
- Focused tests exercise actual synthetic MCP child processes, peer substitution, replay, revocation, expiry, restart, cancellation, malformed frames, bounded work and read-only repository projection. Protected storage observations are scoped to synthetic fixtures; no atomic cross-source snapshot is claimed.
- Benchmarks: `scripts/bench-r65-mcp-client.ts` and `scripts/bench-r65-discovery-schema.ts`. See adjacent JSON receipts. Three cold connections p50/p95 172.9/190.2 ms; 400 warm calls per path, direct 0.0195/0.0320 ms and MCP 0.1311/0.2403 ms. Discovery 24,793 bytes, 3 reconnects, 0 failures. Peak parent 116,288 KiB, child 81,808 KiB. The schema-only experiment reduced bytes to 10,174 (59.0%); production schemas were not changed. No tokenizer available, so no token savings claimed.

## Related integration and CI

- Initial exact-head push `51692250884` and PR `51692274640` failed in unit tests. Linux rejected two pure sandbox-string tests because the production wrapper pins the macOS Node path. A test-owned stubborn child was unreferenced before its cleanup wait, cancelling that test and the next. The fix separates pure formatting from the unchanged production runtime check and waits for child readiness/references the test-owned child. The original logs remain available in GitHub; local raw-log SHA-256: push `47a16d56e67af662004489f4d031af8c1f52bcaae93d415383c105a779cd852b`, PR `737ed07df3a5993563b48562f963048711a3be96f241ae12815bc839d8ae74e4`. Final exact-head CI is reported in the PR receipt after publication.
- PR #106 remains Draft at `0a919fac589f7eceed92d1d12a9f7ca8423f64a1`, tree `7bb7e6b98aca8a48c911606eb99779f6e8dee235`. Its targeted deployment Critic accepted the corrected protocol design only; no account, license or native host validation occurred. Hosted push `51686910804` passed 1,052/24; PR `51686916652` passed 1,067/24 on the synthetic merge.
- PR #107 merged by the authorized standard merge method. Post-merge CI `51686823275` passed 1,067/24, typecheck and build. Synthetic core integration is conditional and does not qualify production MCP.
- PR #104 readiness failure: run `51679548594`, attempt 1 job `159751352726`, `tests/local-data-lease-server.test.ts:54`, 5,513 ms, empty stderr; same-head attempt 2 job `159759184532` passed at 1,784 ms. Five isolated repeats passed at 757/560/558/564/610 ms on macOS Node 26.12.1; hosted Linux used Node 22.23.3. Raw log SHA-256 values `ebf96ff7b619241c45209a6c31b7567242340d8c012921cf244567810a4fae0f` and `3cc173ee0db8348233951555ff3db8a7c5e3e8d4cff01501288094f513d1c8cd`. Cause remains unresolved; no timeout, assertion or retry policy was weakened.
- R64 historical disposition remains `R64_HISTORICAL_PROVENANCE_EXHAUSTED_EFFECT_UNRESOLVED`. No refund, replay, retirement, new approval, native dispatch, lock mutation or frozen-input change is authorized.
