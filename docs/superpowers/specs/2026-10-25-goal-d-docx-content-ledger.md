# Goal D — DOCX Content Ledger

## Purpose

Provide a deterministic, loss-aware view of DOCX source text and the structures surrounding it so future native tooling can compare source material with extracted InDesign Story text. Preserve the existing `parseDocxBuffer` and `StructuredArticle` projection used by the planner and Composer.

## Identity and normalization

The ledger reports three distinct SHA-256 identities:

1. `sourceBytesSha256` hashes the complete original DOCX ZIP buffer. It proves byte identity only.
2. `sourceTextSha256` hashes ordered extracted block text and linked note prose, with block/note boundaries encoded as JSON. It uses Unicode exactly as decoded, without NFC/NFD normalization. `w:tab` becomes a tab, `w:br`/`w:cr` become LF, and paragraph boundaries remain block boundaries. Deletion revision prose is retained in revision evidence but excluded from this text identity; inserted prose is included. Text recovered from unsupported objects remains represented in blocks when safely extractable.
3. `representationSha256` hashes the deterministic ledger representation, including structure, spans, formatting evidence, revision metadata, media digests and unsupported declarations.

Each block and run has an identity derived from its source location/order and current text. Formatting-only changes preserve text identity and block/run identities; prose edits change the identities at affected locations. These are content addresses within a source layout, not cross-document semantic matching guarantees.

Offsets include both JavaScript UTF-16 code units and Unicode code points. End offsets are exclusive. Grapheme clusters are not counted; a combining sequence can contain more than one code point. No offset is a native InDesign index until an adapter proves its own indexing convention and comparison policy.

## Captured representation

- Body paragraphs and tables in XML order; empty paragraphs remain explicit entries.
- Optional article/file identity metadata alongside the raw source digest. Text found in unmodeled Word XML parts (such as headers, footers or comments) is surfaced in explicit unsupported blocks with source-part provenance.
- Paragraph style identifier, run text, bold/italic/underline/character-style evidence, hyperlinks with displayed text and relationship target, tabs and explicit line breaks.
- Table rows, cells, cell paragraphs, nested tables and source order, including the original interleaving of paragraphs and nested tables inside cells. Descendant metadata is included in table block accounting.
- Footnote/endnote references and note text with reverse `referencedBy` links, including unlinked notes.
- Tracked insertion/deletion metadata under an explicit accepted-view policy: insertions appear in block text and revision records; deletions appear in revision records and not accepted text.
- Embedded image relationship ID, resolved package path, byte count, SHA-256, extension-derived media type and a caption candidate when a caption style or conventional caption prefix is detected. Hyperlink and image relationship IDs are accepted only when their OOXML relationship types match; ambiguous, mismatched or escaping targets are review-required. No crop, substitution, or placement is inferred.
- Unsupported or review-required constructs, including unknown paragraph/run properties, fields, content controls, alternate content, equations, embedded objects, unresolved relationship targets and complex table layout.

The raw source buffer is read-only. The same archive/XML safety checks used by the existing parser remain in force.

## Construct status

| Status | Constructs and behavior |
|---|---|
| `supported-text` | Paragraph text and basic run bold/italic/underline/character-style identifiers; exact tabs, explicit line breaks, spaces, Unicode text, and empty paragraphs. This status describes extraction support only. |
| `review-required` | Tables (including nested rows/cells), hyperlinks, footnotes/endnotes, tracked revisions, images/caption candidates, symbol-font-dependent glyphs, unlinked notes, unknown formatting properties, unmodeled Word XML parts, and unresolved/mismatched relationships. Text and available provenance remain recorded. |
| `unsupported` | Embedded objects, equations, content controls/field results with ambiguous semantics, alternate content, merged/spanned table cells, unknown body structures, and invalid symbol encodings. Extractable text is retained where safe; alternative text branches remain evidence rather than selected prose. |

No status enables native placement. The Composer currently accepts only its existing supported simple-paragraph projection; complex constructs remain review-only or unsupported for placement.

## Composer and adapter boundary

The legacy Composer continues to consume `StructuredArticle`; this ledger does not promote rich content into that simple paragraph-only interface. A future native adapter may consume the ledger through `buildDocxContentLedger(buffer)` and must:

1. Validate `format`, `version`, source hash and representation fingerprint.
2. Compare native-extracted ordered text against block text using an explicitly declared native extraction normalization and index convention.
3. Preserve block/run order, paragraph boundaries, note references and media provenance in its comparison report.
4. Refuse placement when a block is `unsupported`, and require human review when a block is `review-required`.
5. Report native text comparison separately from raw file SHA and parsed source-text identity.

This ledger does not implement native placement, INDD output, or complex IDML Story rewriting. `supported-text` means the parser captured text and its supported basic run evidence; it does not mean the content is ready for native placement or verified against a renderer.

## Shared contract proposal

No shared Zod contract was changed because no exclusive `packages/contracts/src/index.ts` ownership grant was available while Goals A and B were active. Proposed additive contract fields: ledger format/version; source byte/text/representation digests; normalization and offset profile; ordered block identity/text/style/classification; run spans with dual offsets; ordered table rows/cells; linked notes; revisions and revision policy; media relationship/path/digest/caption candidate; unsupported construct records. Integrate only after shared contract ownership is serialized and with a migration test for current Composer requests.
