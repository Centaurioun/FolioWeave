# Editable Issue Composer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Deliver a UI-driven flow that generates, downloads, and durably records a real editable IDML derivative with confirmed supported DOCX text placed into active source Stories.

**Architecture:** Add a versioned composition contract and fidelity ledger; a fail-closed, byte-preserving Story editor and deterministic archive writer; composition service/API using existing repository/artifact infrastructure; and an integrated composer panel in the current nine-section app. Reinspect output independently and keep structural and native proof labels separate.

**Tech stack:** Bun 1.4, TypeScript, React, Express, Zod, JSZip, fast-xml-parser, current FolioWeave stores and synthetic fixture builders.

## Planned ownership and file map

- Lead: `packages/contracts/src/index.ts`, `server.ts`, `src/App.tsx`, `src/lib/api.ts`, test command registration, end-to-end integration, docs and final review.
- IDML engine worker: `packages/idml-core/src/composer/**`, `tests/idml-composer.test.ts`.
- DOCX fidelity worker: `packages/docx-core/src/fidelity.ts`, `tests/docx-fidelity.test.ts`.
- Geometry/QC worker: `packages/idml-core/src/geometry.ts`, `tests/idml-geometry.test.ts`.
- UI worker: `src/components/EditableIssueComposerPanel.tsx` only; lead mounts it in the existing workspace.
- Persistence/service worker: `src/server/issue-composition-service.ts`, `tests/issue-composition-service.test.ts`; lead integrates routes and repairs repository transaction semantics.
- Independent reviewer: read-only adversarial review of final diff; no silent edits.

## Tasks

### 1. Freeze contracts and add failing contract tests

- [x] Define additive schemas for composition request, role/style mapping, block accounting, QC classification and durable composition record. Bind project ID, source artifact/hash, issue-plan ID/version, target Story, selected styles, request digest, confirmation and native verification false.
- [x] Add schema tests for missing confirmation, duplicate Story/block use, malformed hashes, unsupported/unknown statuses and cross-project identity.
- [x] Run focused contract tests and record RED before implementation.

### 2. DOCX fidelity ledger

- [x] Preserve ordered paragraph text, code point counts, source hashes, and an explicit unavailable-run-evidence classification; refuse ambiguous runs and unsupported features rather than inferring spans.
- [x] Mark every source block `placed`, `preserved-as-sidecar`, `blocked-unsupported`, or `explicitly-excluded-by-user`; do not infer exact spans from aggregate formatting flags.
- [x] Add synthetic fidelity and unsupported-feature tests; exact run-level source offsets remain unavailable in the current parser and are refused.

### 3. Fail-closed IDML Story writer

- [x] Add tests for target resolution and active/visible document Story requirements, style identity, paragraph boundaries and unsafe/unsupported Story constructs.
- [x] Implement a narrowly scoped ordered lexical XML edit that preserves unmodified markup and rejects uncertain structures; validate source hash and approved target identity.
- [x] Rebuild ZIP with `mimetype` first/uncompressed, safe paths, bounded entries and stable ordering. Reparse output and compare every untouched decompressed entry byte-for-byte.
- [x] Verify Story text and style references and report `overset: not-measured` and `nativeLayoutVerified: false`.

### 4. Geometry and structural QC

- [x] Add pure affine geometry and containment tests; nested IDML ItemTransform chain resolution remains approximate/unimplemented.
- [x] Correct spread/page attribution only where input evidence supports it; return ambiguous certainty rather than selecting a default page.
- [x] Validate Story/frame/thread references and preserve structural approximation labels.

### 5. Composition service and persistence

- [x] Compose only after project ownership, source hash, issue-plan version, active editable Story, style IDs, block accounting and explicit confirmation checks.
- [x] Persist derivative and QC through the existing artifact store; add idempotency/request digest and reopen/download record.
- [x] Make repository mutations durable-before-visible with rollback/fail-stop behavior and injected persistence failure coverage.
- [x] Add API/service tests for success, repeat request, stale/wrong project/hash, unsupported content, missing artifact and interrupted writes.

### 6. UI integration

- [x] Build the composer panel with article/source-block sequence, eligible Stories, style maps, source/proposed text, unsupported-content warnings and explicit confirmation.
- [x] Add pending, refusal, error, success, derivative download and QC download states with accessible keyboard controls and Turkish copy.
- [x] Mount within existing Mizanpaj workspace; do not replace the nine-section app or mislabel the handoff ZIP.

### 7. Integrated verification and review

- [x] Add a synthetic end-to-end scenario: import/layout + DOCX, confirm one target, compose, inspect exact modified Story XML and unchanged other entries, download, restart repository and reopen artifact.
- [x] Run full existing `npm test`, `npm run lint`, `npm run build`, and `git diff --check`; Bun was unavailable in the environment.
- [x] Run secret/private-file scan and inspect all staged paths. Do not run InDesign.
- [x] Dispatch Luna Medium independent read-only review, verify its findings against the diff/tests and fix blocking/important findings.
- [ ] Commit the integrated feature and create one unmerged PR targeting `main`; report branch, commit, PR URL, test evidence, unsupported cases and native status.
