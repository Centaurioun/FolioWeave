import { getAttr, getTagName, type OrderedXmlNode } from './ooxml-traversal.ts';

/**
 * Presentation-only `<w:pPr>` child local names that are superseded by IDML
 * paragraph styles during composition and therefore do not require review.
 */
export const BENIGN_PARAGRAPH_PROPERTY_LOCAL_NAMES = new Set<string>([
  'spacing',
  'ind',
  'keepNext',
  'keepLines',
  'widowControl',
  'pageBreakBefore',
  'contextualSpacing',
  'bidi',
  'tabs',
  'suppressAutoHyphens',
  'snapToGrid',
  'outlineLvl',
]);

/**
 * Presentation-only `<w:rPr>` child local names that are superseded by IDML
 * paragraph/character styles during composition and therefore do not require review.
 */
export const BENIGN_RUN_PROPERTY_LOCAL_NAMES = new Set<string>([
  'bCs',
  'iCs',
  'lang',
  'rFonts',
  'sz',
  'szCs',
  'color',
  'kern',
  'noProof',
  'rtl',
  'cs',
  'spacing',
  'w',
  'position',
  'snapToGrid',
]);

export type ParagraphPropertyDecision =
  | { kind: 'paragraph-style' }
  | { kind: 'alignment' }
  | { kind: 'default-run-properties' }
  | { kind: 'benign' }
  | {
      kind: 'review-required';
      ledgerConstruct: string;
      parserFlag: string;
      isTrackedChange: boolean;
    };

export type RunPropertyDecision =
  | { kind: 'bold' }
  | { kind: 'italic' }
  | { kind: 'underline' }
  | { kind: 'character-style' }
  | { kind: 'benign' }
  | {
      kind: 'review-required';
      ledgerConstruct: string;
      parserFlag: string;
      isTrackedChange: boolean;
    };

/**
 * Returns the local element name ONLY when the tag is unprefixed or uses the
 * WordprocessingML `w:` prefix. Elements from other namespaces (e.g. `w14:*`)
 * return `null` so they fail closed outside the explicit allowlist.
 */
function extractWordprocessingLocalName(rawTag: string | null): string | null {
  if (!rawTag) return null;
  if (rawTag.startsWith('w:')) return rawTag.slice(2);
  if (!rawTag.includes(':')) return rawTag;
  return null;
}

/**
 * Shared fail-closed classification for `<w:pPr>` child elements used by both
 * `parseDocxBuffer` and `buildDocxContentLedgerFromEntries`.
 */
export function classifyParagraphProperty(node: OrderedXmlNode): ParagraphPropertyDecision {
  const rawTag = getTagName(node);
  const localName = extractWordprocessingLocalName(rawTag);

  if (localName === 'pStyle') {
    return { kind: 'paragraph-style' };
  }
  if (localName === 'jc') {
    return { kind: 'alignment' };
  }
  if (localName === 'rPr') {
    return { kind: 'default-run-properties' };
  }
  if (localName !== null && BENIGN_PARAGRAPH_PROPERTY_LOCAL_NAMES.has(localName)) {
    return { kind: 'benign' };
  }

  const tagLabel = rawTag ?? 'unknown';
  const ledgerConstruct = `paragraph-property:${tagLabel}`;

  if (localName === 'pPrChange') {
    return {
      kind: 'review-required',
      ledgerConstruct,
      parserFlag: 'pPrChange',
      isTrackedChange: true,
    };
  }
  if (localName === 'numPr') {
    return {
      kind: 'review-required',
      ledgerConstruct,
      parserFlag: 'listNumbering(w:numPr)',
      isTrackedChange: false,
    };
  }
  if (localName === 'framePr') {
    return {
      kind: 'review-required',
      ledgerConstruct,
      parserFlag: 'textFrameProperties(w:framePr)',
      isTrackedChange: false,
    };
  }

  return {
    kind: 'review-required',
    ledgerConstruct,
    parserFlag: ledgerConstruct,
    isTrackedChange: false,
  };
}

/**
 * Shared fail-closed classification for `<w:rPr>` child elements (both run-level
 * `<w:r><w:rPr>` and paragraph-default `<w:pPr><w:rPr>`) used by both
 * `parseDocxBuffer` and `buildDocxContentLedgerFromEntries`.
 */
export function classifyRunProperty(
  node: OrderedXmlNode,
  context: 'run' | 'paragraph-default' = 'run',
): RunPropertyDecision {
  const rawTag = getTagName(node);
  const localName = extractWordprocessingLocalName(rawTag);

  if (localName === 'b') {
    return { kind: 'bold' };
  }
  if (localName === 'i') {
    return { kind: 'italic' };
  }
  if (localName === 'u') {
    return { kind: 'underline' };
  }
  if (localName === 'rStyle') {
    return { kind: 'character-style' };
  }
  if (localName !== null && BENIGN_RUN_PROPERTY_LOCAL_NAMES.has(localName)) {
    return { kind: 'benign' };
  }
  if (localName === 'vertAlign') {
    const val = getAttr(node, 'val');
    if (val === 'baseline') {
      return { kind: 'benign' };
    }
    const tagLabel = rawTag ?? 'unknown';
    return {
      kind: 'review-required',
      ledgerConstruct: `run-property:${tagLabel}`,
      parserFlag: `vertAlign:${val ?? 'unknown'}`,
      isTrackedChange: false,
    };
  }

  const tagLabel = rawTag ?? 'unknown';
  const ledgerConstruct = `run-property:${tagLabel}`;

  if (localName === 'rPrChange') {
    return {
      kind: 'review-required',
      ledgerConstruct,
      parserFlag: context === 'paragraph-default' ? 'pPr:rPrChange' : 'rPrChange',
      isTrackedChange: true,
    };
  }
  if (localName === 'strike' || localName === 'dstrike') {
    return {
      kind: 'review-required',
      ledgerConstruct,
      parserFlag: 'strikethrough',
      isTrackedChange: false,
    };
  }
  if (localName === 'highlight' || localName === 'shd') {
    return {
      kind: 'review-required',
      ledgerConstruct,
      parserFlag: 'runShadingOrHighlight',
      isTrackedChange: false,
    };
  }

  return {
    kind: 'review-required',
    ledgerConstruct,
    parserFlag: ledgerConstruct,
    isTrackedChange: false,
  };
}
