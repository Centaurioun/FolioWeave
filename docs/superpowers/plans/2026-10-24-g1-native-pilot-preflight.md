# G1 Native Pilot Preflight Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prepare a strictly synthetic, read-only preflight and evidence boundary for a future owner-authorized InDesign pilot without enabling a host invocation or native proof.

**Architecture:** Reuse existing G1.1/G1.2 target and inspection contracts, the G1 readiness materializer/catalog/worker as byte-provenance inputs, and the existing job/artifact stores. Add an opt-in read-only local bundle inventory, strict pilot request/report schemas, a pure no-dispatch evaluator, a static least-permission UXP command candidate, and an approval packet. A UXP host report remains unauthenticated and cannot be promoted to native inspection success.

**Tech Stack:** TypeScript, Zod 4, Node/Bun filesystem APIs, Bun 1.4.0, static UXP manifest/JavaScript candidate; existing pinned dependencies only.

**Spec:** `docs/superpowers/specs/2026-10-24-g1-native-pilot-preflight-design.md`; it builds on `docs/superpowers/specs/2026-10-24-g1-native-host-readiness-design.md` and the active G1-NATIVE-PILOT-PREFLIGHT objective.

## Global Constraints

- Baseline: `18a2f72c8a7a11c6cd45e841780bcff7eb9fa3b9`; topic branch `feat/g1-native-pilot-preflight`.
- Never launch, control, query, or execute code inside InDesign; do not run UXP, ExtendScript, AppleScript, JSX, or an MCP server.
- Do not install scripts/plugins or change Adobe preferences/directories.
- Do not open private documents; use only generated/synthetic records and fixtures.
- Keep native invocation, native proof promotion, and mutation unavailable.
- The synthetic protocol evaluator is not a native executor and always returns `nativeDispatchAllowed: false` and `nativeProofAllowed: false`.
- Do not add dependencies or duplicate artifact/job stores; keep local inventory output and agent notes in ignored `.local/`.
- Use no frontmost, active, first-document, basename, or path fallback; any missing, duplicate, stale, or mismatched identity fails closed.

## Architecture decision

| Option | Decision | Reason |
|---|---|---|
| Owner-invoked `.idjs` script | Rejected for the candidate | Adobe documents `.idjs` from InDesign 18.0, but script permissions are fixed/broad in Adobe's manifest guidance and Scripts-panel `script.setResult()` is ignored. It does not create a FolioWeave IPC boundary. |
| Minimal UXP command plugin | Selected as a **static host API probe candidate only** | Adobe documents plugins from 18.5, a one-command entrypoint, a host-version floor, and explicit permissions defaulting to none. Candidate requests no file, network, launch, clipboard, or IPC permissions. It may enumerate and report only open-document identity/state fields. It is not connected to FolioWeave. |
| OS automation / external IPC | Rejected | Reviewed Adobe sources document plugin-to-plugin IPC within one host, not an authenticated FolioWeave-to-InDesign protocol. Apple Events or shell automation would expand authority and are not needed for static/synthetic preflight. |

The candidate can report a host's assertions but cannot prove which bytes InDesign loaded, authenticate a human/host session to FolioWeave, establish a race-free lock on an open document, or establish that a worker exit stopped a GUI operation. The live pilot gate remains blocked until those guarantees are independently designed and observed.

## Review Focus

- A malformed, expired, replayed, or cross-session report never becomes candidate evidence; tests assert refusal and no native dispatch.
- Duplicate documents, duplicate IDs, same basenames, active/frontmost mismatches, closed/unsaved/modified documents, and source-vs-derivative swaps refuse.
- Paths are opaque data; normalization never grants authority and hash/path checks do not claim host-open byte identity.
- A supported-looking bundle version is not treated as proof of runtime UXP/API compatibility; unknown stays unknown.
- Valid host-reported JSON remains unauthenticated; all results prohibit native proof and native dispatch.

## File map and ownership

- Lead: `packages/native-bridge/src/pilot-protocol.ts`, `tests/native-pilot-protocol.test.ts`, `package.json`, plan, approval packet, integration, six-cycle record, PR.
- Host inventory agent: `packages/native-bridge/src/pilot-preflight.ts`, `tests/native-pilot-preflight.test.ts`.
- Static probe agent: `tools/native-inspector/pilot/manifest.json`, `tools/native-inspector/pilot/main.js`, `tests/native-pilot-probe-static.test.ts`.
- Separate read-only research files: `.local/artifacts/agent-runs/g1-pilot/agent-{a,b,c,d,e}-*.md`.
- Independent reviewer: read-only exact final diff and the runbook/candidate only.

No concurrent task may edit `packages/contracts/src/index.ts`, `package.json`, or another owner's files. The lead owns all shared integration and test-command registration.

## Tasks

### Task 1 — Read-only local host inventory

**Files:** `packages/native-bridge/src/pilot-preflight.ts`, `tests/native-pilot-preflight.test.ts`.

- [ ] Define an injected `LocalHostInventorySource` that exposes platform/architecture, bounded app-bundle candidates, and read-only bundle metadata.
- [ ] Return strict statuses for installed/absent/unknown/unsupported platform; report InDesign version only when read from bundle metadata; keep runtime UXP version, running host identity, and host compatibility unknown until a separately authorized runtime observation.
- [ ] Implement the macOS adapter using bounded `readdir`/`Info.plist` reads only. Do not spawn processes, query app processes, send Apple Events, or inspect documents.
- [ ] Add tests with mocked source for absent app, supported-documented minimum (18.5+), unsupported version, malformed metadata, inaccessible folders, and non-macOS unknown.
- [ ] Confirm test is in the standard `bun run test` command after lead integration.

### Task 2 — Strict pilot protocol and synthetic evaluator (Lead)

**Files:** `packages/native-bridge/src/pilot-protocol.ts`, `tests/native-pilot-protocol.test.ts`.

- [ ] Define bounded strict schemas for a data-only request and host-reported observation binding project/source/derivative/materialization/job/request/session/nonce/deadline/probe version+digest and the closed read-only capability list.
- [ ] Define host inventory and document records with opaque IDs, reported path, saved/modified state, and explicit supported/unknown fields; no content, page, Story, font, write, open, save, export, shell, or script-source input fields.
- [ ] Implement one-use challenge consumption in the synthetic evaluator only. Verify freshness, expiry, session, nonce, probe digest, exact target and unique document match; reject missing/duplicate/ambiguous/stale/mismatched or partial reports.
- [ ] Make successful evaluation produce only `matched-untrusted-host-report`; it must always set `nativeDispatchAllowed:false` and `nativeProofAllowed:false`.
- [ ] Test malformed/oversized payload, forged session, nonce replay, expiry, wrong capability, wrong script digest, wrong path/hash/source/derivative, same-basename ambiguity, wrong/frontmost/closed/unsaved/modified/duplicate doc, partial fields, timeout/cancel/crash/unknown, and source-integrity drift. Assert no native call/dispatch seam is present or invoked.
- [ ] Register tests in the explicit test command and prove native provenance cannot be promoted.

### Task 3 — Fixed static UXP probe candidate

**Files:** `tools/native-inspector/pilot/manifest.json`, `tools/native-inspector/pilot/main.js`, `tests/native-pilot-probe-static.test.ts`.

- [ ] Create an InDesign-only command plugin manifest with minimum host version 18.5.0 and no declared permissions (therefore no file, network, clipboard, process-launch, or IPC permission).
- [ ] Implement a one-shot, fixed `require('indesign')` read-only report of bounded host/version plus the limited open-document identity fields `id`, `fullName`, `filePath`, `saved`, and `modified`; never use `activeDocument`, open/close/select/save/export/mutate APIs or caller-supplied code/path.
- [ ] Emit only a bounded `host-reported-untrusted` report to UXP developer console; do not expose a server, filesystem handoff, automatic host connection, or native success status.
- [ ] Add static tests for manifest permissions/version/host, closed code/capabilities, and absence of dangerous execution/mutation/network/file APIs. Run syntax/static validation with non-Adobe tools only; do not load or execute it in UXP.
- [ ] Record candidate SHA-256 in the owner packet after final edits.

### Task 4 — Owner approval packet and operational plan

**Files:** `docs/superpowers/plans/2026-10-24-g1-native-pilot-approval-packet.md`.

- [ ] Summarize documented host/API minimums and explicitly leave actual machine, installed host, UXP runtime, and pilot artifact identities `NOT-MEASURED` until verified.
- [ ] Define exact future manual steps, each host API call, input/output, permission, side effects, compatibility limitation, and stop condition.
- [ ] Include generated synthetic artifact IDs/hashes only when actually materialized; otherwise explicitly mark unavailable and provide no invented example digest as evidence.
- [ ] Define PASS/FAIL/UNSUPPORTED/NOT-MEASURED/BLOCKED/RECONCILIATION-REQUIRED and quarantine/reconciliation rules.
- [ ] End with a precise owner authorization request naming candidate path/hash, host/machine fields to fill, exact read-only action set, and boundaries. Do not presume authorization.

### Task 5 — Integrate, refine, review and deliver

**Files:** add all new tests to `package.json`; update docs and ignored evidence only.

- [ ] Integrate isolated task worktrees only after reviewing their commits/diffs and RED/GREEN evidence.
- [ ] Run focused tests, G0/G1 regressions, all `bun run test`, `bun run lint`, `bun run build`, static probe validation, and `git diff --check` under Bun 1.4.0.
- [ ] Complete six evidence-based refinement cycles and record findings in ignored `.local/artifacts/agent-runs/g1-pilot/six-cycle-refinement.md`.
- [ ] Dispatch an independent security reviewer against the exact final diff and approval packet. Resolve Critical/High and blocking in-scope Medium findings.
- [ ] Confirm `.local/` is ignored/untracked-free, no private artifacts are staged, and all native invocation/proof/mutation settings remain disabled.
- [ ] Open one PR against `main`, verify GitHub checks on final head, and stop without merging or beginning G1.3.

## Dependency order

```text
Research A–E (complete) ─> freeze this plan and interfaces
                                  ├─ Task 1 host inventory ─┐
                                  ├─ Task 3 UXP candidate ─┼─> Task 5 integration/review
                                  └─ Task 2 protocol ───────┤
                                      Task 4 packet ────────┘
```

## Evidence decision

Adobe documentation supports a limited manually invoked InDesign UXP probe candidate (18.5+ for plugins and the documented open-document properties). It does not establish a secure external FolioWeave transport, stable document ID lifetime, canonical path semantics, or byte continuity from filesystem to GUI-opened document. Therefore the deliverable may be complete as **PREFLIGHT BLOCKED — NATIVE HOST NOT VERIFIED** while providing a reviewed candidate and owner-approval packet for a later, separately authorized pilot. Native inspection and mutation stay **NO-GO**.
