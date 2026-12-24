# R63 R54 forensic reconstruction

Authority: Exchange 0147, Track A. Disposition: `R63_HISTORICAL_EFFECT_UNRESOLVED`. The retained error and source strongly support a block before document dispatch, conditional on the recorded stderr originating from the pinned built-in CLI path. Exact invocation identity and external marker writer are not independently established. No attempt is refunded or reset.

## Evidence and provenance

R54 receipts in the isolated R53 qualification evidence identify run `fw-r13-multipage-002`, job `48dcd116-2812-45b7-9f47-5820530e219f` and claim `claim_fb72401f-0d78-49e8-bcbe-c1a82e57d5d0`. The started receipt is 19:51:11.181Z, the matching R42 journal job-created/queued event is .231Z, claim admission .239Z, the external intent marker .245Z, and CLI status 1 .316Z. The marker contains no invocation ID or authenticated writer; no tracked producer of that filename was found at the historical or current pinned source. These timestamps do not establish spawn ordering.

Actual retained stderr reads `Publishing pipeline execution failed: ERR_DURABLE_JOB_MISMATCH: durable native job 48dcd116-2812-45b7-9f47-5820530e219f does not exist`. SHA-256: `adb4e21d1efb55318ed10ee1e2501a7f3d15b955d1897abc17a53c902937effa`. Empty stdout SHA-256 `33780dfdb55b34cbbe4e576c6ccff3997d822d1c72cea4c945e970eb2fb6ba22`; result SHA-256 `e1f8e3e6447a523c52cf6745de1f7a9fddf27e7d9ca34842f0406cd297b79b97`. No raw argv or executable receipt was found. R54 describes a data-root versus server jobs-directory mismatch; this is consistent with source, not independently captured argv.

The scoped job journal shows only creation/queued for this job; the claim journal shows job_admitted. The admission response says nativeMutationEnabled=false and nativeCommandDispatches=0, but the latter is a hardcoded endpoint field, not a measurement of later CLI activity. Its SHA-256 is `1fe2b513dea353884caf51d5b440697f4c50ce73135bab075321138ab5788388`. A separate host preflight receipt reports documentOperations=false at .173Z; this was a read-only host observation, not proof of no host communication. The earlier recovery snapshot at 19:51:10.932Z predates the intent. R21's reconciled historical lock does not establish the state of this later attempt.

## Conditional source trace

Pinned source `08209301ba95c978c1864b69927285d1a81d6aa0`, tree `629ec458e36c2a25a6d4f179899194e4505f2a1f`. CLI blob `4d001599be54c56984898cb255ad56dc18a25f50`, engine `776d77cfd59b00faf1e155ff0bb1bd32ebebf452`, verifier `7cc142d0bfd785004316d53d88b5eaaab9c3b05f`.

- `tools/native-inspector/run-native-publishing-engine.ts:263–311` selects explicit store paths or data-root defaults, loads stores and constructs the verifier; :353–382 invokes the engine with hooks and runner. The R54 receipt describes server state-2/jobs versus CLI native-jobs-v1. CLI options and injected verifier/runner/hooks can change behavior.
- `packages/native-bridge/src/native-publishing-engine.ts:1205–1236` hashes inputs and verifies approval and binding before creating the output directory (:1272), claiming invocation (:1312), taking host lock (:1330), or calling preflight (:1367/:1404) and document runner (:1440 onward).
- `src/server/native-admission-verifier.ts:350–356` reloads the job and emits the exact missing-job error. :364–378 emits a different mismatch. The two built-in throw sites precede engine dispatch. The successful path may send host preflight AppleEvents before opening a document. The default runner invokes osascript; injected paths can have arbitrary effects.
- Store loading itself can create directories or repair torn journal tails (`native-job-store.ts:85–130`, `approval-claim-journal.ts:331–375`). Do not infer zero filesystem effects. CLI catch at :403–419 exits 1 for multiple errors.
- The newer coordinator's database dispatch-intent includes reservation, admission and host binding; it is distinct from the R54 marker and cannot be projected backwards.

## Decision boundary

Affirmative evidence tying exact executable/argv and stderr to the historical invocation is missing. The source and queued journal support a pre-document-dispatch explanation, but cannot prove the entire historical effect count. No live store, credential, native runner, or frozen input was touched. No synthetic reproduction was used to claim historical execution. Preserve the first FAIL and reserved designation; any further action requires a separate ruling. Independent forensic review confirmed the conditional trace and the hardcoded counter limitation.
