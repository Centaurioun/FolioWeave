# Goal D — Eight Iterative Refinement Cycles

**Baseline:** `origin/main@ab1cde5c8a04a6f3031b06d4a31882d434ed946a` (PR #15).
**Scope:** Synthetic DOCX parsing and read-only ledger work. No private manuscripts or native InDesign execution.

## Cycle 1 — Preserve the existing parser boundary

**Initial idea:** replace the `StructuredArticle` parser result with a richer schema.
**Evidence:** existing Composer and planner consume `StructuredArticle`; compatibility design requires exact existing batch Composer behavior.
**Refinement:** add a sidecar ledger builder in `packages/docx-core/src/content-ledger.ts`, re-export it from the package entry, and leave `parseDocxBuffer` unchanged.
**Decision:** independent rich interface; no Composer coercion.

## Cycle 2 — Never invent run positions from aggregate flags

**Initial idea:** translate `inlineFormatting` booleans into synthetic run spans.
**Evidence:** existing `fidelity.ts` correctly says the legacy projection lacks run boundaries.
**Refinement:** parse ordered XML runs and preserve each run's text and style evidence before building spans.
**Decision:** actual offsets only; the older aggregate ledger continues to report unavailable boundaries.

## Cycle 3 — Make block identity deterministic and bounded

**Initial idea:** reuse `block-N` as a stable identity.
**Evidence:** it is an order label that shifts when blocks are inserted and identifies no source part.
**Refinement:** identify blocks by source XML part, structural path/order and text digest; identify runs from their block, run order and text digest. Formatting-only changes keep identities stable.
**Decision:** identity is deterministic within a source layout; it is not a semantic cross-document matcher.

## Cycle 4 — Name the offset and Unicode profile

**Initial idea:** store one string index convention.
**Evidence:** JavaScript indexing counts UTF-16 units, while native APIs and reviewers may reason in code points; Turkish case conversions and supplementary emoji expose mismatches.
**Refinement:** preserve decoded Unicode without normalization and provide exclusive UTF-16 and code-point offsets for every run. Tests pin Turkish letters, emoji, tabs, line breaks and leading/trailing whitespace.
**Decision:** no case-folding, trimming, or NFC/NFD rewriting. Known special characters are preserved; unhandled Word elements become explicit review records.

## Cycle 5 — Separate file identity from text identity

**Initial idea:** use the DOCX SHA as the content equality key.
**Evidence:** ZIP metadata or formatting changes alter bytes without changing prose.
**Refinement:** report source byte SHA, accepted parsed-text SHA, and full representation SHA independently.
**Decision:** text SHA covers ordered accepted block and note text; deleted revisions stay in representation evidence, not accepted text.

## Cycle 6 — Retain complex structure without pretending Composer supports it

**Initial idea:** flatten tables and notes to strings accepted by the existing paragraph-only composition API.
**Evidence:** composition design explicitly rejects tables, notes, links, revisions, images and ambiguous rich text for placement.
**Refinement:** retain row/cell/nested-table order, preserve paragraph/table interleaving within cells, aggregate descendant note references, hyperlink spans, revisions and media provenance, and account for text in unmodeled Word XML parts. Mark review/unsupported status.
**Decision:** the ledger accounts for complex content; the Composer remains unchanged and fails closed where placement is unavailable.

## Cycle 7 — Treat relationships and captions as evidence, not placement

**Initial idea:** record an image relationship ID as though it identified a usable resource.
**Evidence:** relationship IDs require package-part resolution, and an embedded resource needs its own immutable digest.
**Refinement:** resolve safe internal targets, record byte count and SHA, preserve the source block association, and detect caption candidates from explicit caption style or conventional figure prefix.
**Decision:** metadata only; no crop, substitution, or native frame binding.

## Cycle 8 — Serialize shared contract ownership and native comparison

**Initial idea:** extend the shared contracts in parallel with Goal D.
**Evidence:** Goal A/B are active and project coordination rules require one exclusive `contracts` writer; no lease was available to this worktree.
**Refinement:** keep typed interfaces package-local, document the additive contract proposal, and define a future adapter comparison against actual extracted native text with explicit normalization.
**Decision:** defer shared contract integration and all native-dependent verification until ownership and Goal A/B interfaces are available.

## Evidence and remaining work

- The eight cycles informed the implementation in `packages/docx-core/src/content-ledger.ts` and synthetic regression coverage in `tests/docx-fidelity.test.ts`.
- No contract file, Composer service, renderer, or IDML parser was edited.
- The ledger is parser evidence, not a claim of lossless DOCX reconstruction or native typography equivalence.
- Goal A should consume the package-local typed ledger or agree a shared Zod representation after contract ownership is assigned. Native text comparison, style mapping, placement, overset, editability, and proof verification remain native-dependent.
