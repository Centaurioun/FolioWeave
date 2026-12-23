# Problem Register

## P-001 — Projectless thread default directory

- **Symptom:** initial Builder A and verifier turns ran in generated Codex output folders rather than their assigned Git worktrees.
- **Evidence:** initial `git rev-parse` failed before any write; both threads returned a no-write stop.
- **Affected scope:** first turn of each thread only.
- **Root cause:** projectless `create_thread` selected an output directory as its execution cwd; prompt did not require an explicit `cd` before identity checks.
- **Repair:** sent direct follow-up messages instructing explicit `cd`, exact worktree/branch/commit/tree checks, and fail-closed behavior.
- **Recovery evidence:** both subsequent worktree checks succeeded; Builder A then wrote only its own receipt; verifier continued read-only.
- **Disposition:** recovered. Keep explicit `cd` in future projectless thread prompts.

## P-002 — First execution intervals did not overlap

- **Symptom:** the first Builder B and Builder A 12-second intervals were sequential.
- **Evidence:** B ended 11:40:14.575 UTC; A started 11:40:23.108 UTC.
- **Repair:** both Builders received simultaneous second-round requests for one 30-second interval and append-only updates to their existing unique receipts.
- **Disposition:** Q05 evidence now shows 29.241 seconds of observed overlap, pending verifier confirmation.

## P-003 — Controlled interruption capability absent

- **Symptom:** current app tool inventory exposes create, send, read, wait, handoff, and worktree operations but no dedicated native thread cancel/interrupt operation.
- **Impact:** controlled interruption and recovery cannot be safely exercised with the supported discovered surface.
- **Disposition:** Q09 unqualified; do not use a handoff or unrelated operation as a substitute.

## P-004 — Proposal commit is separate from product baseline

- **Symptom:** PR #73 proposal commit is not present in the original canonical local object store.
- **Repair:** pinned proposal blobs were retrieved through the authorized GitHub API and each of the nine named files was inspected; exact commit/tree verified.
- **Disposition:** proposal remains a read-only architecture reference; product baseline remains remote main at the separate exact pin.
