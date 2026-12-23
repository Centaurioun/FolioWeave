# Domain 02 — Alternatives Comparison

Shared qualitative criteria: **Safety**, **Maintainability**, **Operator Clarity**, **Change Cost**, **Regression Risk**.

## 1. `FW-02-001`: Monolithic `server.ts` & `App.tsx`

| Option | Safety | Maintainability | Operator Clarity | Change Cost | Regression Risk |
|---|---|---|---|---|---|
| **No-change baseline** | Unchanged | Low (1,626-line server, 48 routes) | Moderate (grep-friendly) | None | None |
| **Incremental Express Router extraction** (recommended) | Preserved if middleware order pinned | High | High | Moderate | Low–Medium |
| **Full framework rewrite** | Uncertain | High long-term | High | Very High | High |

## 2. `FW-02-002`: Stale `AGENTS.md`

| Option | Safety | Maintainability | Operator Clarity | Change Cost | Regression Risk |
|---|---|---|---|---|---|
| **No-change baseline** | Drift risk for agents | Low | Misleading | None | Low |
| **Targeted doc alignment PR** (recommended) | Improved | High | High | Very Low | Negligible |

## 3. `FW-02-003`: MCP STDIO `FOLIOWEAVE_DATA_DIR` Preflight

| Option | Safety | Maintainability | Operator Clarity | Change Cost | Regression Risk |
|---|---|---|---|---|---|
| **No-change baseline** | Risk of wrong workspace | Unchanged | Low | None | None |
| **Stderr diagnostic warning** (recommended) | Improved | High | High | Low | Negligible |
| **Hard-fail by default** | Highest | High | High | Low | Medium (breaks default fallback) |

## 4. `FW-02-004`: `acquireLocalDataLease` `EEXIST` Diagnostics

| Option | Safety | Maintainability | Operator Clarity | Change Cost | Regression Risk |
|---|---|---|---|---|---|
| **No-change baseline** | Safe (no auto-reclaim) | Unchanged | Low | None | None |
| **Bounded `O_NOFOLLOW` PID read + log** (recommended) | Safe | High | High | Low | Negligible |
| **Auto-reclaim stale lock** | Unsafe (race risk) | Medium | Medium | Moderate | High |

## 5. `FW-02-005`: Open PRs & Historical `O-01..O-16` Reconciliation

| Option | Safety | Maintainability | Operator Clarity | Change Cost | Regression Risk |
|---|---|---|---|---|---|
| **No-change baseline** | Drift continues | Low | Confusing roadmap | None | Medium |
| **New reconciliation ledger + triage** (recommended) | Preserves history | High | High | Low–Moderate | Low |
| **Rewrite 2026-10-23 docs in place** | Loses audit trail | Medium | Medium | Low | Low |
