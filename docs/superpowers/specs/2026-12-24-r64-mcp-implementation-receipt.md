# R64 read-only MCP implementation receipt

Authority: R64 / Exchange 0149. Product baseline `f5d34b735930c52d8029fc00b73be3f6f3867a91`. Reviewed code and tests: `2ffb5fe02246d4b6860ad46276a2162ac812d459`, tree `084a55589b0f702748b0ebacb72e426c162e6835`. The subsequent receipt commit adds documentation only. This is a Draft review candidate, not production registration or acceptance.

## Scope and trust model

The four tools are `system_status`, `list_projects`, `get_project_overview`, and `get_job_status`. The shared query service checks the host binding, capabilities, project/job scope and job ownership. It rechecks the session after awaiting the source. Tool arguments cannot provide identity. Strict schemas reject unknown fields and bound IDs and result sizes. Missing job authority returns unavailable; unknown dispatch remains unknown. Oversized output is refused without truncation.

The host factory accepts a supplied transport and opaque, revocable in-memory credential; issuance stays with the trusted host. The repository projection reads only requested metadata from an already initialized repository, without opening storage or starting an owner. Job reads require a supplied trusted reader. Projection digests identify the returned view, not an atomic snapshot across sources. The existing stdio launcher is unchanged and does not gain these guarantees. No production transport, registration, persistent authentication, live authority or native execution is qualified here.

Threats considered: forged tool identity, cross-project or cross-actor disclosure, revoked sessions during an awaited read, unexpected fields, oversized UTF-8 responses, uninitialized storage writes, disconnects and retries. The SDK cancellation signal reaches the source and optional job reader; cancellation is cooperative and cannot stop a source that ignores it. The 32,768-byte limit covers the serialized tool result including compatibility text, not the JSON-RPC envelope or caller-supplied request ID.

## Sequential review record

All reviewers used GPT-6 Luna Medium. The lead integrated changes; the implementation workers owned separate service, adapter and test paths in isolated worktrees. Reviewers did not implement the candidates they reviewed. No live stores or native hosts were used.

| Cycle | Candidate | Independent findings and disposition |
|---|---|---|
| 1 | `40792257040fa9fbacb2c90efde32e7996672fb7` | Full editorial snapshot read and mixed-time claim. Restricted reads to requested metadata; removed atomicity implication. Result `0a07371ed6b2c2ecc6ae5553db2c0f78f41fc3fe`. |
| 2 | `0a07371ed6b2c2ecc6ae5553db2c0f78f41fc3fe` | Revocation race and test double did not establish host authentication. Added in-memory host sessions and post-read authorization check. Result `544c52d092f8bd38156faa7872dc98c42530b7cd`. |
| 3 | `544c52d092f8bd38156faa7872dc98c42530b7cd` | Compatibility text duplicated bytes and domain errors lacked the MCP error flag. Bounded the full tool result, added typed output and error flag, tested UTF-8. Result `6ea9e579f832984e2563b28780fa4aba47c7b4c0`. |
| 4 | `6ea9e579f832984e2563b28780fa4aba47c7b4c0` | SDK negotiation and lifecycle lacked direct evidence. Added raw version/fallback and disconnect/reconnect tests. Result `86b6c80965c4bdd57fe571e088a31b1735c4f531`. |
| 5 | `86b6c80965c4bdd57fe571e088a31b1735c4f531` | Distinct concurrent sessions and cancellation propagation unproven. Added explicit host factory, cooperative abort and two-client revocation/nonmutation tests. Result `2ffb5fe02246d4b6860ad46276a2162ac812d459`. Legacy startup and RPC envelope remain outside scope. |
| 6 | `2ffb5fe02246d4b6860ad46276a2162ac812d459` | Independent source review found no blocking defect within the synthetic host scope; scoped PASS recommended subject to execution evidence. Cooperative cancellation and transport limits remain. |

Cycles 1–4: `/root/r64_mcp_critic`; cycles 5–6: `/root/r64_adversarial_critic`. All reviewed commits remain in this branch's history. The separate final verification and hosted CI disposition are reported with the Draft PR.

## Executed evidence

`./node_modules/.bin/tsx --test tests/r64-*.test.ts`: 15/15 passed, including real SDK negotiation, strict projection, session revocation, concurrent clients, disconnect signal and filesystem nonmutation. `./node_modules/.bin/tsc --noEmit`: passed. These are synthetic tests, not production or native qualification.

`./node_modules/.bin/tsx scripts/bench-r64-readonly-mcp.ts` produced the adjacent synthetic benchmark JSON. Ten cold samples and 400 warm calls per path; discovery 24,793 bytes, warm direct p50/p95 about 0.013/0.021 ms and MCP 0.030/0.053 ms. Peak RSS 161,776 KiB in this run. No tokenizer available; no token count or production performance conclusion. Results vary by host.
