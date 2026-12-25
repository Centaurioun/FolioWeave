# R66 stage-aware Codex qualification design

## Approaches

1. Retain generic failures: smallest change, cannot diagnose the R65 failure.
2. Log raw protocol/stderr: useful locally but unsafe to publish and unbounded.
3. Use a closed diagnostic DTO and bounded state machine: selected. It preserves the existing isolation and permits fault-specific evidence without raw data.

## Contract

Use a closed stage enum: preflight, process_start, initialize, config, thread, discovery, status, projects, overview, job, denial, shutdown. Record a generated run ID, last completed stage, failed stage, closed error code, local numeric request ID, elapsed milliseconds, response-received boolean, coarse response shape, optional exit code/signal, and cleanup disposition. Codes distinguish invalid fixture, preflight, start, timeout, EOF, malformed/oversized frame, invalid envelope, mismatched ID, RPC error, unexpected server request/notification, configuration, protocol version, result contract and uncertain cleanup. No arbitrary strings from the peer. Keep primary failure and cleanup disposition independently.

One outstanding request at a time, a global deadline plus bounded stage deadlines, strict UTF-8 and frame limits, bounded notification count, and explicit handling of server requests. Validate actual protocol version where the installed schema exposes it; do not infer one if unavailable. Error messages, config bodies, paths, credentials, raw stderr and domain identifiers never enter the public DTO. Preserve the R65 sandbox, executable and bridge pins, source/grant bounds, and ownership-aware shutdown. A shutdown hold never sends terminating signals to a possibly reused PID.

## Verification and authority

Synthetic faults independently cover every stage, invalid/oversized frames, IDs, notifications/server requests, version, configuration, discovery, result/denial, timeout/EOF, cancellation/late responses, shutdown and secret canaries. Preserve original R65 artifacts and unknown failure stage. Only after independent review and synthetic qualification may one isolated real probe run; a second requires a specific evidence-supported correction and targeted independent rereview. No model turn, ordinary profile, external network, native access or live credentials.

The serialized diagnostic is a strict allowlist, including fixed stage, method, error, shape, sandbox and cleanup enums. Request identifiers are locally generated bounded integers; never copy peer identifiers. Generate the run ID locally. Bound elapsed time, exit codes, frame size, notification count and per-stage and overall deadlines. Reject unexpected server requests without echoing their contents. A response arriving after cancellation cannot satisfy a later request. Treat unknown notifications as protocol errors rather than accepting arbitrary peer methods.

Map setup, preflight, spawn, timeout and shutdown exceptions to closed categories before emitting CLI or serialized output. Never emit raw Error message, cause or stack, stderr, paths, configuration, peer methods or identifiers. Preserve the primary failure separately from cleanup; an uncertain cleanup prevents a successful qualification even if all requests succeeded. Test both primary failure plus uncertain cleanup and success plus uncertain cleanup. Inject secret canaries into frames, RPC errors, stderr, identifiers, paths and cleanup errors and assert absence in every public output.

The implementation contract uses a locally generated UUID, request IDs 1–9 or null, elapsed milliseconds 0–60000, and exit code 0–255 or null. Shape is object/array/null/scalar/unread; signals are SIGKILL/SIGTERM/SIGINT/other/null. Sandbox is not_run/passed/failed/not_quiescent and cleanup is pending/closed/not_quiescent/unobserved. The method allowlist is initialize, config/read, thread/start, mcpServerStatus/list and mcpServer/tool/call, constrained by stage. The frame cap is 1 MiB, the notification budget is eight per request, the stage deadline is 15 seconds, the overall deadline 45 seconds and shutdown observation two seconds. The only expected notification is thread/started during thread startup. The strict DTO rejects additional keys and stage/method mismatches.

The receipt also records the last completed stage and whether the matching response arrived. A private, owner-only journal outside the sandbox root records launch intent and the detached process identity before a pinned shell gate releases the target. On persistence failure the gate closes without launching the target. The journal is local only; process snapshots are advisory and never authorize signalling. A successful protocol requires a clean zero exit and an observed closed group. Local cancellation stops the probe without claiming a wire cancellation.

## Schema optimization

Keep this separately reviewable. Specialize each tool's advertised success output by kind plus the existing strict common failure schema. Preserve input schemas, titles/descriptions, runtime global validation, requested ID checks, structured and compatibility text, failure codes and size bounds. Compare actual SDK discovery and calls, malformed/unknown fields, errors and selection clarity; measure UTF-8 bytes without claiming tokenizer savings.
