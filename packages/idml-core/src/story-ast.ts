import { createSafeXmlParser, type SafeXmlParser } from './xml-security-gate.ts';

export type OrderedXmlNode = Record<string, unknown> & { ':@'?: Record<string, string> };

/**
 * Shared registry of IDML Story local element names that represent rich or
 * structural constructs unsupported for automated plain-text Story replacement.
 * Used by both `inspectIdmlBuffer` and the IDML Story AST composer.
 */
export const UNSUPPORTED_STORY_LOCAL_TAGS: ReadonlySet<string> = new Set([
  'Table',
  'Footnote',
  'Note',
  'HyperlinkTextSource',
  'TextFrame',
  'Rectangle',
  'AnchoredObjectSetting',
  'ContentType',
  'TextVariable',
  'TextVariableInstance',
  'XMLElement',
  'HiddenText',
  'Change',
  'Story',
  'Oval',
  'Polygon',
  'GraphicLine',
  'Group',
  'CrossReferenceSource',
]);

export function createOrderedStoryXmlParser(): SafeXmlParser {
  return createSafeXmlParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    preserveOrder: true,
    trimValues: false,
    parseTagValue: false,
    cdataPropName: '__cdata',
    commentPropName: '__comment',
    ignorePiTags: false,
  });
}

export function getOrderedTagName(node: OrderedXmlNode): string | null {
  for (const key of Object.keys(node)) {
    if (key !== ':@' && key !== '#text' && key !== '__cdata' && key !== '__comment') {
      return key;
    }
  }
  return null;
}

export function getLocalName(tagName: string): string {
  const colonIdx = tagName.indexOf(':');
  return colonIdx >= 0 ? tagName.slice(colonIdx + 1) : tagName;
}

export function getOrderedChildren(node: OrderedXmlNode, tagName: string): OrderedXmlNode[] {
  const value = node[tagName];
  return Array.isArray(value) ? (value as OrderedXmlNode[]) : [];
}
