# Domain 07 — Alternatives Analysis (`SWARM-AUDIT-01`)

## Explicit No-Change Baseline

Retaining the repository exactly as committed at `843dcdb4798126bd9f04c006ac994943386138be` keeps all existing behavior and tests intact with zero immediate refactor cost. However, `server.ts` (1,626 lines), mixed `packages/*` boundaries (2/10 manifests), oversized single-file modules (up to 2,842 lines), 5 parallel UXP plugin bundles, and 114 unindexed docs will continue increasing onboarding time, review friction, and drift risk.

## Option Comparison

| Option | Scope | Pros | Cons | Recommendation |
| :--- | :--- | :--- | :--- | :--- |
| **A. No-Change Baseline** | Zero code changes | Zero regression risk today | Tech debt compounds with every feature | Reject for `FW-07-001` / `FW-07-002`; acceptable temporarily for `FW-07-005` |
| **B. Incremental Simplification (Recommended)** | Extract Express routers from `server.ts`, standardize `package.json` across `packages/*`, classify UXP bundles, add `docs/` index, split god modules opportunistically | Low risk, high reversibility, immediate cognitive-load reduction | Does not magically eliminate legacy code in one PR | **Adopt** |
| **C. Aggressive Rewrite / Monorepo Overhaul** | Replace Express, adopt Turborepo/Nx, big-bang split all 35,889 lines | Theoretically uniform end state | High churn, high regression risk, novelty over value | Reject |
