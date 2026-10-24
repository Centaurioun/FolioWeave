# G1.1 Native Inspection Schema and Deterministic Mock Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add strict, bounded, versioned native inspection contracts and an Adobe-free deterministic, strictly read-only synthetic inspector for G1.1.

**Architecture:** Extend the existing shared Zod contracts in `packages/contracts/src/index.ts` without changing existing job, artifact, renderer or IDML schemas. Add a small `packages/native-bridge` module that exposes only static capabilities and a typed inspection operation over synthetic in-memory fixture data. Validate identity and cross-record consistency at the contract boundary; keep all absent or unsupported measurements explicit. There is no native host, server route, filesystem access, network access or durable artifact write.

**Tech Stack:** TypeScript, Zod 4, Bun 1.4.0, Node test runner through `tsx`.

**Spec:** `docs/superpowers/specs/2026-10-23-native-ground-truth-safe-publishing-design.md`, Phase G1 Task G1.1; `docs/superpowers/plans/2026-10-23-native-ground-truth-safe-publishing-implementation.md`, Task G1.1; user-authorized G1-SCHEMA objective dated 2026-10-24.

## Design decisions

- Reuse current `NativeJobRecord`, `NativeArtifactMetadata`, `IdmlInspectionReport`, `Idml*Record`, `RenderStatus` and proof-label semantics; do not recreate job, artifact or Story contracts.
- Use `SCHEMA_VERSION` as the G1.1 inspection envelope version. Inspection records remain a distinct contract from stored job/artifact records.
- Bind every mock request and response to the exact project, source artifact ID/SHA-256, derivative artifact ID/SHA-256, issue-plan version, and explicit target/request identifier. A mock target identifier is synthetic and is not evidence of a real InDesign document ID.
- Keep native host/application/version metadata explicitly `not-measured` for mock output. A schema parse is shape validation, never native attestation.
- Model geometry as raw bounds/transform plus explicit units and coordinate frame; unresolved or unsupported transforms cannot become exact world geometry.
- Validate all record IDs and references within an envelope. Represent per-field availability and collection completeness/counts/cursor so partial data cannot claim full coverage.
- Mock code is pure and in-memory, exposes only a closed inspect capability allowlist, and cannot execute scripts, access files/network, mutate documents, write artifacts or create proof.
- Keep work in the dedicated worktree/branch `feat/g1-native-inspection-schema-mock`. One owner writes the shared contracts. Mock and fixture tasks start only after the contract interface is reviewed and frozen.

## Global Constraints

- Preserve immutable source bytes and SHA-256 identity.
- Preserve active-vs-orphan/master-only Story distinctions.
- Keep synthetic/mock output distinct from `native-app-verified` proof.
- Reject unknown schema versions and unknown fields in the new public inspection records.
- Bound IDs, strings, collection counts and serialized envelope size; reject oversize data rather than silently truncate.
- No InDesign, JSX, UXP, ExtendScript, MCP, shell execution, local transport, server route, source mutation or later milestone.
- Keep owner worktrees, private documents and `.local/` artifacts out of Git.

## Review Focus

- Whether identity fields can be caller-echoed to make a foreign target appear valid.
- Whether incomplete arrays can appear complete through contradictory counts/cursors.
- Whether unknown/unsupported values or absent references silently become exact.
- Whether nested Zod schemas reject unknown keys and non-finite coordinates.
- Whether a mock result can claim native host provenance or proof.
- Whether test fixture parsing or ordering depends on filesystem order, current time, randomness or locale.

## File ownership and execution order

| Task | Owner | Exclusive files | Depends on |
|---|---|---|---|
| Contract model + focused TDD | Contract implementation agent | `packages/contracts/src/index.ts`, `tests/native-inspection-contract.test.ts` | Initial investigations |
| Synthetic fixture + fixture checks | Fixture implementation agent | `tests/fixtures/native-inspection-synthetic.json`, `tests/native-inspection-fixture.test.ts` | Contract interface frozen |
| Read-only mock + focused TDD | Mock implementation agent | `packages/native-bridge/src/mock-readonly.ts`, `tests/native-inspection-mock.test.ts`; may add only `packages/native-bridge/src/contracts.ts` if strictly needed | Contract interface frozen |
| Test registration and integration | Lead Orchestrator | `package.json`, shared integration | All focused tasks reviewed |
| Independent security review | Security reviewer | Local report under `.local/artifacts/agent-runs/g1-schema/` only | Integrated diff |

No agent may edit another owner's listed files. All subagents use GPT-6 Luna Medium per repository policy. The lead handles shared integration and may request correction rounds with the original owner.

## Tasks

### Task 1 — Versioned identity and record contracts

- [x] Add failing contract tests for valid synthetic target/envelope, required identity, unsupported schema version, strict unknown fields, invalid hashes, non-finite/invalid geometry, contradictory counts/completeness, duplicate IDs, dangling page/spread/story/style/thread refs, unsupported vs measured fields, and aggregate payload bound.
- [x] Run only `bun test tests/native-inspection-contract.test.ts`; confirm expected behavioral RED (not import/type errors).
- [x] Add bounded strict schemas/types for target, provenance, coordinate context, spread, page, object/frame, story/thread, style, field availability, collection completeness, structured errors, and inspection envelope. Add one exported safe parser/validator for aggregate serialized size.
- [x] Re-run focused contract tests, then `bun run lint` and targeted existing contract tests.
- [x] Review schema additions against existing `NativeJobRecord`, `NativeArtifactMetadata`, `IdmlInspectionReport`, and Story context types; keep compatibility additive.

### Task 2 — Synthetic fixture

- [x] Create a small tracked JSON fixture with exactly two synthetic pages, one Story linked through two visible frames, consistent reciprocal thread references, stable IDs/order, explicit point units/origin, one unresolved/unsupported measurement, complete collection counts, and mock provenance.
- [x] Add fixture test parsing the fixture with the public envelope contract and asserting identities/references/uncertainty remain explicit.
- [x] Run focused fixture test and check the fixture contains no real names, document paths, editorial copy or licensed assets.

### Task 3 — Deterministic read-only mock

- [x] Add failing tests for static inspect-only capabilities, valid fixture-backed inspection, exact request/response target identity, wrong project/source/derivative/plan/target rejection, unknown or mutation capability rejection, malformed/oversized request rejection, structured error categories, stable ordering, injected time, and mock/native proof distinction.
- [x] Verify RED before implementation.
- [x] Implement a tiny typed mock API with no filesystem, network, process, dynamic module, native host, approval, job mutation or artifact-store imports. It should accept an injected fixture and clock and return deterministic normalized output or a bounded typed error.
- [x] Sort identity collections by stable IDs while preserving explicit semantic order for pages/spreads; canonical digest must exclude injected observation time.
- [x] Verify GREEN and inspect imports for prohibited side effects.

### Task 4 — Integration and full verification

- [x] Register every G1.1 test file in the explicitly enumerated `package.json` test command.
- [x] Run focused inspection contract, fixture and mock tests plus existing G0-policy/G0-state test files.
- [x] Run `bun run test`, `bun run lint`, `bun run build`, `git diff --check`.
- [x] Confirm no private/unapproved files are staged and every new test is present in the standard command.
- [x] Obtain independent security review; fix blocking findings and rerun affected checks.
- [x] Complete Six Cycle refinement in `.local/artifacts/agent-runs/g1-schema/six-cycle-refinement.md`.

### Task 5 — PR and stop gate

- [ ] Commit only reviewed G1.1 source, synthetic fixture, tests, package registration and this implementation plan.
- [ ] Push the dedicated branch and open a PR targeting `main` with title `feat(native-inspection): add versioned read-only contracts and deterministic mock`.
- [ ] Verify hosted CI for the exact head SHA, PR open state, branch/tree status and final diff.
- [ ] Report `G1.1 SCHEMA/MOCK VERIFIED` only if every exit criterion has direct evidence. Otherwise report incomplete/blocked items without claiming native inspection verification.
- [ ] Stop after PR creation and review; do not merge or begin G1.2.
