# FW-2.3.1 & FW-2.3.2 — Academic Rich Objects Preflight (`FW-05-006`)

## Scope
This preflight documents deterministic offline structural inventory, fail-closed loss-accounting, and IDML AST composer guards for academic rich objects:
- **Tables & nested tables** (`table-preparation.ts`, `rich-objects.ts`)
- **Figures & media captions** (`media-preparation.ts`, `rich-objects.ts`)
- **Equations (OMML `m:oMath`, `m:oMathPara`)** (`rich-objects.ts`)
- **Hyperlinks & field references** (`reference-preparation.ts`, `rich-objects.ts`)
- **Nested / unsupported constructs** (`rich-objects.ts`, `packages/idml-core/src/composer/index.ts`)

## Non-Negotiable Guarantees
1. **Zero silent drops (`silentDrops: 0`):** Every detected rich object produces an explicit `RichObjectInventoryEntry` with `disposition` (`supported-text`, `review-required`, or `unsupported`), `nativePlacement`, `reasonCode`, and `sourcePath`.
2. **Zero silent prose rewrites (`proseRewrites: 0`):** Cached display text, table cell strings, caption candidates, and Turkish diacritics/Unicode are preserved verbatim.
3. **Immutable source hashing:** When raw `sourceDocxBytes` are supplied, SHA-256 is verified against `ledger.source.sha256` before scanning; mismatches fail closed.
4. **Archive & XML safety:** ZIP limits, compression ratio bounds, and `assertXmlSafeNoEntities` (`<!DOCTYPE` / `<!ENTITY` refusal) protect equation scanning.
5. **Native placement honesty (`FW-05-006`):** Tables, nested tables, equations, footnotes, notes, hyperlinks, anchored objects, text variables, XML elements, hidden text, and change-tracking markup remain `blocked-goal-a` / `unsupported` for offline IDML Story composition.

## IDML AST Composer Guards (`FW-05-006`)
`packages/idml-core/src/composer/index.ts` exposes:
- `ComposerGuardReasonCode` (`FW-05-006:UNSUPPORTED_TABLE`, `FW-05-006:UNSUPPORTED_FOOTNOTE`, `FW-05-006:UNSUPPORTED_HYPERLINK`, `FW-05-006:UNSUPPORTED_ANCHORED_OBJECT`, `FW-05-006:UNSUPPORTED_CHANGE_TRACKING`, etc.)
- `ComposerRichObjectGuardError` (thrown by `rewriteStoryXml` with `contractId: 'FW-05-006'`, `reasonCode`, `elementName`, and structured `lossAccounting`)
- `inspectStoryRichObjectGuards(sourceXml)` (non-mutating full-AST scan reporting all unsupported rich constructs with `silentDrops: 0`)

## Existing Modules Reused (No Duplication)
- `packages/docx-core/src/table-preparation.ts` — `prepareDocxTablePlacement`
- `packages/docx-core/src/media-preparation.ts` — `buildDocxMediaLibrary`, `assertDocxMediaPreparationReady`
- `packages/docx-core/src/reference-preparation.ts` — `prepareDocxFieldReference`
- `packages/docx-core/src/preservation.ts` — `evaluateLogicalManuscriptPreservation`, `verifyLogicalManuscriptPreservation`
- `packages/idml-core/src/composer/index.ts` — `rewriteStoryXml`, `composeIdmlStory`, `composeIdmlStories`

## Verification Status
- Structural preparation & fail-closed offline guards: implemented & tested in `tests/fw-academic-rich-fidelity.test.ts`.
- Native Adobe InDesign placement & visual rendering: **not performed** (`blocked-goal-a`).
