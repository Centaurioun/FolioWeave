# R66 isolated client attempt ledger

Authority: Co-Owner Ruling R66 / Exchange 0153, D5. At most two attempts; the second requires an evidence-supported correction and targeted independent rereview. No automatic retries. The CLI opt-in is repeatable and does not itself enforce the attempt budget; the lead controls this ledger and invocation.

## Attempt 1 — reserved

Code candidate `ce66976f65d6d537e860f5dce82d31f3d9a95e43`, tree `f92a27ac23c7ae1d749778e7e0ac6b09bc676d65`. Six sequential review cycles completed, with targeted rereviews of corrections. Separate final verifier `r66_final_verify` confirmed pinned shell, Node and Codex hashes, isolation and gate design, and no matching live process or open file for the two retained R65 synthetic roots at the observed snapshot. This does not prove historical quiescence or exclude escaped descendants. No ordinary profiles were inspected.

The local synthetic suite passed 1,255 tests at this code candidate. The authorized attempt is one isolated app-server session using a fresh synthetic workspace and configuration, pinned executable identities, sandbox canaries and a private recovery journal. No model turn, external provider, native operation, live credential, ordinary profile or automatic retry. Stop on uncertain cleanup; never terminate a potentially reused PID. The result is recorded below after execution.

**Attempt 1 consumed conservatively.** The CLI returned `NOT_QUALIFIED`, `preflight_failed` at `preflight`, sandbox `not_run`, no completed stage or process group in the private journal. Run ID `4c9d4844-a11f-49e2-9377-3e3c58c4139f`. The synthetic root contained the staged bridge but no socket; the journal had no process intents. Read-only inspection identified a deterministic setup failure: the generated socket path was 116 UTF-8 bytes on this host, exceeding `privateDirectory`'s 100-byte limit in `read-ipc-auth.ts`, before socket binding or sandbox launch. No Codex app-server, model turn or native operation started. Retained synthetic evidence remains local. The second attempt is not authorized until a specific correction passes targeted independent rereview.

## Attempt 2 — reserved after targeted correction

The final verifier independently confirmed the 116-byte failure and approved code candidate `9cdf1ffa78a0cd5564147a3e77d5bed19f2776c6`, tree `2c19c9fa343bbf5187dc37f9fee2d8e734dbe291`. The correction uses the canonical root-owned sticky macOS temporary directory, exclusive user-owned mode-0700 UUID roots, and prevalidates both socket names against the 100-byte bound. The observed names measure 72 and 80 bytes. Five focused synthetic diagnostic tests passed. No sandbox or ownership constraint was relaxed. This is the second and final permitted invocation under R66 D5; no retry follows a failure or uncertain cleanup.
