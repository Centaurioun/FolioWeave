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

## Schema optimization

Keep this separately reviewable. Specialize each tool's advertised success output by kind plus the existing strict common failure schema. Preserve input schemas, titles/descriptions, runtime global validation, requested ID checks, structured and compatibility text, failure codes and size bounds. Compare actual SDK discovery and calls, malformed/unknown fields, errors and selection clarity; measure UTF-8 bytes without claiming tokenizer savings.
