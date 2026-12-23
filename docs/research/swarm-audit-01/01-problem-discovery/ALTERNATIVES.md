# SWARM-AUDIT-01 — Domain 01: Alternatives Analysis (v1)

Shared qualitative criteria: **Correctness & Safety**, **Engineering Cost**, **Invasiveness / Risk**, **Publishing Utility**.

## 1. Story Composer XML Rewriting (`FW-01-001`)

| Option | Correctness & Safety | Cost | Risk | Utility | Verdict |
|---|---|---|---|---|---|
| **No-change baseline** (regex subset) | High fail-closed safety, brittle parsing | None | Low | Narrow (plain paragraphs only) | Acceptable short-term |
| **Order-preserving XML AST (`fast-xml-parser`, already in `source/package.json` `^5.11.2`)** | High (structured node handling) | Medium | Medium (byte-order diffs vs. immutable-source byte verification expectations) | High (foundation for tables/notes/runs) | **Recommended** |
| **Native InDesign ExtendScript/UXP only** | High typography fidelity | High | High (host crashes/licensing) | High, but requires licensed host | Complementary, not replacement |

## 2. Test Discovery (`FW-01-002`)

| Option | Correctness & Safety | Cost | Risk | Utility | Verdict |
|---|---|---|---|---|---|
| **No-change baseline** (`tests/*.test.ts`) | Low (silently skips package tests) | None | Hidden regressions | Low | Not recommended |
| **Expand glob (`packages/**/*.test.ts`)** | High | Low | Low (may surface stale failures) | High | **Recommended** |

## 3. Native InDesign Integration (`FW-01-003`)

| Option | Correctness & Safety | Cost | Risk | Utility | Verdict |
|---|---|---|---|---|---|
| **No-change baseline** (offline structural only) | High honesty, no fake exports | None | Low | Medium (planning & QC) | Valid safe baseline |
| **Approved isolated Goal A pilot** | High if approval/SHA-gated | High | Medium | Very high (real INDD/PDF proofs) | **Recommended next milestone** |

## 4. Real-Magazine Golden Corpus (`FW-01-005`)

| Option | Correctness & Safety | Cost | Risk | Utility | Verdict |
|---|---|---|---|---|---|
| **No-change privacy boundary** (no real files in Git) | Very high | None | Low | Preserves IP/privacy | **Mandatory baseline** |
| **Authorized out-of-Git local corpus** | High | External | Low if strictly ignored | High (real calibration) | **Recommended** |

## 5. Open PRs & Branch Drift (`FW-01-006`)

| Option | Correctness & Safety | Cost | Risk | Utility | Verdict |
|---|---|---|---|---|---|
| **No-change baseline** (leave 7 PRs open) | Low (risk of dropped fixes) | None | Medium-High | Low | Not recommended |
| **Structured PR triage & semantic diff** | High | Low-Medium | Low | High | **Recommended** |
