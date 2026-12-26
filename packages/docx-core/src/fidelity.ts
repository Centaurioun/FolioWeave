import type { StructuredArticle } from '../../contracts/src/index.ts';

/**
 * Evidence-limited accounting over the current StructuredArticle projection.
 * This is not a reconstruction of DOCX runs: the parser currently exposes only
 * aggregate formatting flags and flattened paragraph text.
 */
export type DocxFidelityClass = 'preserved-text' | 'review-required' | 'unsupported';

export interface DocxFidelityEntry {
  sourceBlockId: string;
  orderIndex: number;
  role: StructuredArticle['segments'][number]['role'];
  classification: DocxFidelityClass;
  /** Flattened text exactly as represented by StructuredArticle (UTF-16 string). */
  text: string;
  /** Unicode code point count; supplementary characters count once. */
  codePointCount: number;
  /** Per-run text and run boundaries are not present in StructuredArticle. */
  runEvidence: 'unavailable';
  unsupportedConstructs: string[];
}

export interface DocxFidelityLedger {
  sourceSha256: string;
  entries: DocxFidelityEntry[];
  accounting: {
    sourceBlocks: number;
    preservedTextBlocks: number;
    reviewRequiredBlocks: number;
    unsupportedBlocks: number;
    runBoundariesAvailable: false;
  };
}

/** Build a deterministic fidelity ledger without inferring run structure. */
export function buildDocxFidelityLedger(article: StructuredArticle): DocxFidelityLedger {
  const entries = article.segments.map((segment): DocxFidelityEntry => {
    const unsupportedConstructs = [...segment.unsupportedFormattingFlags];
    if (segment.role === 'table') unsupportedConstructs.push('table-structure-flattened');
    if (segment.role === 'unsupported') unsupportedConstructs.push('unsupported-source-block');
    if (segment.inlineFormatting.hasLinks) unsupportedConstructs.push('hyperlink-boundaries-unavailable');
    if (segment.inlineFormatting.hasFootnoteRefs) unsupportedConstructs.push('footnote-reference-position-unavailable');
    if (segment.inlineFormatting.hasEndnoteRefs) unsupportedConstructs.push('endnote-reference-position-unavailable');
    if (segment.inlineFormatting.isPartialRunFormatting) unsupportedConstructs.push('partial-inline-formatting-boundaries-unavailable');
    if ((segment.revisions ?? []).length > 0) unsupportedConstructs.push('tracked-revision-policy-required');
    if ((segment.referencedFootnoteIds ?? []).length > 0 || segment.footnoteId) unsupportedConstructs.push('footnote-content-not-placed');
    if ((segment.referencedEndnoteIds ?? []).length > 0 || segment.endnoteId) unsupportedConstructs.push('endnote-content-not-placed');

    const classification: DocxFidelityClass = segment.preservationStatus === 'unsupported' || segment.role === 'unsupported'
      ? 'unsupported'
      : segment.preservationStatus === 'review-required' || unsupportedConstructs.length > 0
        ? 'review-required'
        : 'preserved-text';

    return {
      sourceBlockId: segment.sourceBlockId,
      orderIndex: segment.orderIndex,
      role: segment.role,
      classification,
      text: segment.text,
      codePointCount: Array.from(segment.text).length,
      runEvidence: 'unavailable',
      unsupportedConstructs: [...new Set(unsupportedConstructs)],
    };
  });

  return {
    sourceSha256: article.sourceSha256,
    entries,
    accounting: {
      sourceBlocks: entries.length,
      preservedTextBlocks: entries.filter((entry) => entry.classification === 'preserved-text').length,
      reviewRequiredBlocks: entries.filter((entry) => entry.classification === 'review-required').length,
      unsupportedBlocks: entries.filter((entry) => entry.classification === 'unsupported').length,
      runBoundariesAvailable: false,
    },
  };
}
