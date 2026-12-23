# Owner Launch Checklist

The Owner controls Antigravity and is responsible for launch. Codex must not open, inspect, configure, operate, or launch it. Runtime isolation and session skill invocation are **UNVERIFIED — OWNER_CONTROLLED**.

Before the Owner starts any research session:

- [ ] Review the canonical [research protocol](RESEARCH-PROTOCOL.md), scope, boundaries, quality, reporting, and publication rules.
- [ ] Confirm the active project points only to the intended Audit Lab research workspace and designate `research-output/` under that root as the only allowed write location. Do not add the original working repository, private preservation folder, home directory, credentials, or personal files as workspace roots.
- [ ] Select the most restrictive supported runtime permissions and sandbox. Keep source and evidence read-only; allow writing only to a designated research output folder. Keep the trusted publisher clone, its `.git`, hooks, and credentials outside research-agent access.
- [ ] Use harmless synthetic canaries to verify allowed writes and denied source/evidence/private-path access. Treat UI options, prompts, read-only file bits, and local hooks as insufficient proof of isolation. If the application cannot enforce boundaries, do not start with sensitive data; use an Owner-approved stronger OS/VM boundary or accept and document procedural-only controls.
- [ ] Verify actual installed skill identifiers and invocation in this session. The protocol specifies required methods, but this Codex preparation did not operate Antigravity or invoke its session skills. Record unavailable methods without substitution claims.
- [ ] Allow the built-in Swarm Coordinator to choose agent count, roles, parallelism, and decomposition. Do not create a competing orchestration hierarchy.
- [ ] Preserve independent first-pass discovery. Stage historical/contextual evidence only when the Owner chooses; folder separation alone is not an access boundary.
- [ ] Confirm the campaign baseline is exact commit `843dcdb4798126bd9f04c006ac994943386138be`; do not let the agent silently switch baseline.
- [ ] Confirm all outputs remain new report artifacts. Research does not authorize tests, builds, prototypes, InDesign interaction, existing-file changes, implementation, publication, or merging.
- [ ] Name the human reviewer and define how reports will be staged for publication through the separate trusted publisher workflow.
- [ ] Review the Swarm Coordinator's provisional package inventory, domain coverage, dependencies, proposed sequence, and estimate of six Critic cycles plus a final gate per substantive package; confirm that available review capacity fits the scope or reduce/sequence it before launch.

If any check cannot be met, pause launch and ask the Owner/Co-Owner to decide whether to improve isolation or explicitly document the accepted limitation. No checklist completion is asserted by this document.
