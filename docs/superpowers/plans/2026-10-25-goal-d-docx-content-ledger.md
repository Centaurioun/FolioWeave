# Goal D DOCX Content Ledger Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Add a deterministic, loss-aware DOCX Content Ledger while preserving existing `StructuredArticle` and Composer behavior.

**Architecture:** Keep the legacy parser and contracts compatible. Add a raw-package ledger extractor in `packages/docx-core/` that records UTF-16 and code-point spans, source-order identities, relationships, notes, media provenance, and explicit review/unsupported declarations. The raw DOCX SHA, text fingerprint, and representation fingerprint remain distinct.

**Tech Stack:** TypeScript, `fast-xml-parser` preserve-order mode, existing JSZip security validator, Node test runner, synthetic DOCX fixtures.

**Spec:** `docs/superpowers/specs/2026-10-25-multi-article-issue-composition-design.md`; G4-CONTENT in `docs/superpowers/plans/2026-10-23-native-ground-truth-safe-publishing-implementation.md`.

## Global Constraints

- Never rewrite editorial text or source DOCX bytes.
- Preserve Composer compatibility and keep complex text out of its paragraph-only path.
- Do not edit shared contracts without an exclusive ownership grant.
- No native placement, INDD output, or complex IDML Story rewriting.
- Use synthetic DOCX fixtures only; keep all archive/XML defenses.
- Unsupported semantics must be visible and review-required or unsupported.

## Review Focus

- Turkish and supplementary Unicode offsets: pin UTF-16 and code-point conventions in one fixture.
- Hyperlink display text and external target: resolve relationships without losing visible text.
- Tables and nested content: retain row/cell/source order rather than flattening placement evidence.
- Revisions and footnotes: preserve reference/provenance and state interpretation policy.
- Images and captions: associate relationship, media digest and source block; never imply placement.
- Determinism: repeated parse yields stable IDs/fingerprints; archive SHA is not text identity.

## Iterative Refinement Record

1. Start from the existing parser and `StructuredArticle`; no replacement or Composer behavior change.
2. Existing aggregate style booleans cannot establish run boundaries; extract ordered raw XML runs.
3. Use source XML part plus structural ordinal and content digest for stable block/run IDs.
4. Preserve exact decoded text and whitespace; declare no Unicode normalization and LF/CR conventions explicitly.
5. Store both UTF-16 and Unicode code-point offsets to serve JS consumers and native comparison adapters.
6. Preserve source order for table rows/cells and link note references bidirectionally; classify native placement as unavailable.
7. Resolve hyperlinks and media through relationships; keep displayed text and target/resource provenance separate.
8. Separate raw-byte, source-text, and representation fingerprints; unsupported constructs never become placement-ready.

## Implementation Tasks

### Task 1: Synthetic fidelity DOCX and failing ledger tests

**Files:** `packages/fixtures/src/index.ts`, `tests/docx-fidelity.test.ts`.

- [x] Add one fully synthetic DOCX containing Turkish/emoji text, split mixed-style runs, hyperlink, exact whitespace/tab/break, table, footnote, tracked revisions, embedded image plus caption, empty paragraph, and unsupported content.
- [x] Assert ledger entry order, exact strings, run spans and dual offsets, references, media hash/relationship, unsupported status, and deterministic identity.
- [x] Assert raw file digest differs conceptually from parsed text digest and formatting-only DOCX changes preserve text identity.
- [x] Run focused test and record expected RED before implementation.

### Task 2: Implement package ledger extractor

**Files:** `packages/docx-core/src/content-ledger.ts`.

- [x] Define versioned internal interfaces and explicit policies.
- [x] Reuse ZIP/XML safety validation; resolve package relationships safely and deterministically.
- [x] Traverse document body in source order and preserve exact visible strings plus revision evidence.
- [x] Extract runs and spans, cells/rows, footnote/endnote refs, hyperlinks, image provenance/captions, and unsupported constructs.
- [x] Calculate stable identities and separate SHA-256 fingerprints.
- [x] Run focused RED/GREEN tests.

### Task 3: Integrate public exports without contract mutation

**Files:** `packages/docx-core/src/index.ts`, `packages/docx-core/src/content-ledger.ts`.

- [x] Re-export the ledger builder and types from package entry.
- [x] Leave the existing `parseDocxBuffer` result and Composer API behavior unchanged.
- [x] Compare ledger source block order with the legacy projection where representable; declare ordering differences for sidecar note blocks.

### Task 4: Document decisions, eight cycles, and Goal A adapter boundary

**Files:** `docs/superpowers/specs/2026-10-25-goal-d-docx-content-ledger.md`, `docs/reviews/2026-10-25-goal-d-docx-fidelity-eight-cycles.md`.

- [x] Document source hashes versus text/representation identity, normalization and offsets, supported/review-required/unsupported constructs, integration contract, and limitations.
- [x] Record eight refinement cycles with code/test evidence and remaining native-dependent work.

### Task 5: Verify, review, commit and publish

- [x] Run focused tests, existing Composer tests, typecheck and build.
- [x] Review diff for contract, source-byte, XML security, and false native-fidelity claims.
- [x] Commit scoped files on `goal/d-docx-fidelity-2026-10-25`, push and open a PR targeting `main`; do not merge.
