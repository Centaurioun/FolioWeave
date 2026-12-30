import { XMLBuilder, XMLValidator } from 'fast-xml-parser';
import {
  assertXmlSafeNoEntities,
  createSafeXmlParser,
} from '../../xml-security-gate.ts';
import type {
  ComposerGuardReasonCode,
  IdmlRichObjectGuardEntry,
  IdmlRichObjectGuardReport,
  OrderedXmlNode,
} from './types.ts';

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function decodeXmlEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|quot|apos|amp);/g,
    (match, entity: string) => {
      if (entity === 'lt') return '<';
      if (entity === 'gt') return '>';
      if (entity === 'quot') return '"';
      if (entity === 'apos') return "'";
      if (entity === 'amp') return '&';
      if (entity.startsWith('#x')) {
        const cp = Number.parseInt(entity.slice(2), 16);
        if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) {
          return String.fromCodePoint(cp);
        }
        return match;
      }
      if (entity.startsWith('#')) {
        const cp = Number.parseInt(entity.slice(1), 10);
        if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) {
          return String.fromCodePoint(cp);
        }
        return match;
      }
      return match;
    },
  );
}

const RAW_UNESCAPED_XML_ATTR_CHAR = /[<"]|&(?!#x[0-9a-fA-F]+;|#[0-9]+;|(?:lt|gt|quot|apos|amp);)/;

export function normalizeStyleIdForXmlAttribute(styleId: string): string {
  // If the caller already decoded the style ID and it contains raw unescaped XML
  // characters (`<`, `"`, or a bare `&`), escape directly without decoding
  // entity-like substrings so literal `&amp;` / `&lt;` sequences are not corrupted.
  if (RAW_UNESCAPED_XML_ATTR_CHAR.test(styleId)) {
    return escapeXml(styleId);
  }
  return escapeXml(decodeXmlEntities(styleId));
}

export function toIdmlText(value: string): string {
  // OOXML forced line breaks are extracted as LF; IDML represents an in-paragraph
  // line break as U+2028 and a tab as U+0009 inside Content.
  return value.replace(/\r\n?|\n/g, '\u2028');
}

export const storyXmlParser = createSafeXmlParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  preserveOrder: true,
  trimValues: false,
  parseTagValue: false,
  cdataPropName: '__cdata',
  commentPropName: '__comment',
  ignorePiTags: false,
});

export const storyXmlBuilder = new XMLBuilder({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  preserveOrder: true,
  processEntities: false,
  cdataPropName: '__cdata',
  commentPropName: '__comment',
  suppressEmptyNode: true,
});

export const UNSUPPORTED_STORY_LOCAL_TAGS: ReadonlySet<string> = new Set([
  'Table',
  'Footnote',
  'Note',
  'HyperlinkTextSource',
  'CrossReferenceSource',
  'TextFrame',
  'Rectangle',
  'Oval',
  'Polygon',
  'GraphicLine',
  'Group',
  'AnchoredObjectSetting',
  'ContentType',
  'TextVariable',
  'TextVariableInstance',
  'XMLElement',
  'HiddenText',
  'Change',
  'Story',
]);

const UNSUPPORTED_TAG_REASON_MAP: Record<string, ComposerGuardReasonCode> = {
  Table: 'FW-05-006:UNSUPPORTED_TABLE',
  Footnote: 'FW-05-006:UNSUPPORTED_FOOTNOTE',
  Note: 'FW-05-006:UNSUPPORTED_NOTE',
  HyperlinkTextSource: 'FW-05-006:UNSUPPORTED_HYPERLINK',
  CrossReferenceSource: 'FW-05-006:UNSUPPORTED_HYPERLINK',
  TextFrame: 'FW-05-006:UNSUPPORTED_NESTED_FRAME',
  Rectangle: 'FW-05-006:UNSUPPORTED_ANCHORED_OBJECT',
  Oval: 'FW-05-006:UNSUPPORTED_ANCHORED_OBJECT',
  Polygon: 'FW-05-006:UNSUPPORTED_ANCHORED_OBJECT',
  GraphicLine: 'FW-05-006:UNSUPPORTED_ANCHORED_OBJECT',
  Group: 'FW-05-006:UNSUPPORTED_ANCHORED_OBJECT',
  AnchoredObjectSetting: 'FW-05-006:UNSUPPORTED_ANCHORED_OBJECT',
  TextVariable: 'FW-05-006:UNSUPPORTED_TEXT_VARIABLE',
  TextVariableInstance: 'FW-05-006:UNSUPPORTED_TEXT_VARIABLE',
  XMLElement: 'FW-05-006:UNSUPPORTED_XML_ELEMENT',
  HiddenText: 'FW-05-006:UNSUPPORTED_HIDDEN_TEXT',
  Change: 'FW-05-006:UNSUPPORTED_CHANGE_TRACKING',
  Story: 'FW-05-006:UNSUPPORTED_NESTED_STORY',
};

export function classifyUnsupportedStoryTag(localName: string): ComposerGuardReasonCode {
  return UNSUPPORTED_TAG_REASON_MAP[localName] ?? 'FW-05-006:UNSUPPORTED_RICH_CONSTRUCT';
}

export class ComposerRichObjectGuardError extends Error {
  public readonly contractId = 'FW-05-006' as const;
  public readonly reasonCode: ComposerGuardReasonCode;
  public readonly elementName: string;
  public readonly lossAccounting: IdmlRichObjectGuardEntry[];

  constructor(tagName: string, localName: string) {
    const reasonCode = classifyUnsupportedStoryTag(localName);
    super(`Target Story uses unsupported or ambiguous XML structure (${tagName}); no edit was made.`);
    this.name = 'ComposerRichObjectGuardError';
    this.reasonCode = reasonCode;
    this.elementName = tagName;
    this.lossAccounting = [
      {
        elementName: tagName,
        localName,
        reasonCode,
        disposition: 'unsupported',
        nativePlacement: 'blocked-goal-a',
      },
    ];
  }
}

export const STORY_METADATA_LOCAL_TAGS: ReadonlySet<string> = new Set([
  'Properties',
  'StoryPreference',
  'InCopyExportOption',
]);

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

function isWhitespaceTextNode(node: OrderedXmlNode): boolean {
  return '#text' in node && typeof node['#text'] === 'string' && node['#text'].trim() === '';
}

export function isTriviaNode(node: OrderedXmlNode): boolean {
  if (isWhitespaceTextNode(node)) return true;
  if ('__comment' in node) return true;
  const tagName = getOrderedTagName(node);
  return tagName !== null && tagName.startsWith('?');
}

export function assertNoUnsupportedRichDescendants(
  nodes: OrderedXmlNode[],
  disallowStoryStructure = true,
): void {
  for (const node of nodes) {
    if ('#text' in node || '__cdata' in node || '__comment' in node) continue;
    const tagName = getOrderedTagName(node);
    if (!tagName || tagName.startsWith('?')) continue;
    const localName = getLocalName(tagName);
    if (
      UNSUPPORTED_STORY_LOCAL_TAGS.has(localName) ||
      (disallowStoryStructure &&
        (localName === 'ParagraphStyleRange' ||
          localName === 'CharacterStyleRange' ||
          localName === 'Content'))
    ) {
      throw new ComposerRichObjectGuardError(tagName, localName);
    }
    assertNoUnsupportedRichDescendants(getOrderedChildren(node, tagName), disallowStoryStructure);
  }
}

function validateBrNode(node: OrderedXmlNode, tagName: string): void {
  const children = getOrderedChildren(node, tagName);
  for (const child of children) {
    if (!isTriviaNode(child)) {
      throw new Error('Target Story Br element contains unsupported child content.');
    }
  }
}

function validateContentNode(node: OrderedXmlNode, tagName: string): void {
  const children = getOrderedChildren(node, tagName);
  for (const child of children) {
    if ('#text' in child || '__cdata' in child || '__comment' in child) continue;
    const childTag = getOrderedTagName(child);
    if (childTag) {
      throw new Error(`Target Story character range contains unsupported content (${childTag}).`);
    }
  }
}

function validateCharacterStyleRangeNode(node: OrderedXmlNode, tagName: string): void {
  const children = getOrderedChildren(node, tagName);
  let hasContentOrBr = false;
  for (const child of children) {
    if (isTriviaNode(child)) continue;
    if ('#text' in child || '__cdata' in child) {
      throw new Error('Target Story character range contains uncontained text outside Content.');
    }
    const childTag = getOrderedTagName(child);
    if (!childTag) throw new Error('Target Story character range is malformed.');
    const localName = getLocalName(childTag);
    if (UNSUPPORTED_STORY_LOCAL_TAGS.has(localName)) {
      throw new ComposerRichObjectGuardError(childTag, localName);
    }
    if (localName === 'Content') {
      validateContentNode(child, childTag);
      hasContentOrBr = true;
    } else if (localName === 'Br') {
      validateBrNode(child, childTag);
      hasContentOrBr = true;
    } else if (localName === 'Properties') {
      assertNoUnsupportedRichDescendants(getOrderedChildren(child, childTag), true);
    } else {
      throw new Error(`Target Story character range contains unsupported content (${childTag}).`);
    }
  }
  if (!hasContentOrBr) {
    throw new Error('Target Story character range contains no Content or Br nodes.');
  }
}

export function validateParagraphStyleRangeNode(node: OrderedXmlNode, tagName: string): void {
  const children = getOrderedChildren(node, tagName);
  let charRangeCount = 0;
  let brCount = 0;
  for (const child of children) {
    if (isTriviaNode(child)) continue;
    if ('#text' in child || '__cdata' in child) {
      throw new Error('Target Story paragraph has unsupported direct text.');
    }
    const childTag = getOrderedTagName(child);
    if (!childTag) throw new Error('Target Story paragraph structure is unsupported.');
    const localName = getLocalName(childTag);
    if (UNSUPPORTED_STORY_LOCAL_TAGS.has(localName)) {
      throw new ComposerRichObjectGuardError(childTag, localName);
    }
    if (localName === 'CharacterStyleRange') {
      validateCharacterStyleRangeNode(child, childTag);
      charRangeCount++;
    } else if (localName === 'Properties') {
      assertNoUnsupportedRichDescendants(getOrderedChildren(child, childTag), true);
    } else if (localName === 'Br') {
      validateBrNode(child, childTag);
      brCount++;
    } else {
      throw new Error(`Target Story paragraph has unsupported child markup (${childTag}).`);
    }
  }
  if (charRangeCount === 0 && brCount === 0) {
    throw new Error('Target Story paragraph has no character runs.');
  }
}

export function locateSingleStoryNode(ast: OrderedXmlNode[]): {
  storyNode: OrderedXmlNode;
  storyTagName: string;
} {
  const rootElements: Array<{ node: OrderedXmlNode; tagName: string }> = [];
  for (const node of ast) {
    if (isTriviaNode(node)) continue;
    if ('#text' in node || '__cdata' in node) {
      throw new Error('Target Story XML boundaries are ambiguous.');
    }
    const tagName = getOrderedTagName(node);
    if (!tagName) throw new Error('Target Story XML boundaries are ambiguous.');
    rootElements.push({ node, tagName });
  }
  if (rootElements.length !== 1) {
    throw new Error('Target Story XML boundaries are ambiguous.');
  }

  const root = rootElements[0]!;
  if (root.tagName === 'idPkg:Story') {
    const pkgChildren = getOrderedChildren(root.node, root.tagName);
    const storyElements: Array<{ node: OrderedXmlNode; tagName: string }> = [];
    for (const child of pkgChildren) {
      if (isTriviaNode(child)) continue;
      if ('#text' in child || '__cdata' in child) {
        throw new Error('Target Story XML boundaries are ambiguous.');
      }
      const childTag = getOrderedTagName(child);
      if (!childTag || childTag !== 'Story') {
        throw new Error('Target Story XML boundaries are ambiguous.');
      }
      storyElements.push({ node: child, tagName: childTag });
    }
    if (storyElements.length !== 1) {
      throw new Error('Target Story XML boundaries are ambiguous.');
    }
    return { storyNode: storyElements[0]!.node, storyTagName: storyElements[0]!.tagName };
  }

  if (root.tagName === 'Story') {
    return { storyNode: root.node, storyTagName: root.tagName };
  }

  throw new Error('Target Story XML boundaries are ambiguous.');
}

/**
 * Inspects an IDML Story XML document for unsupported rich-object constructs
 * (`FW-05-006`) without mutating the source XML. Always accounts for every
 * detected construct with a structured reason code and zero silent drops.
 */
export function inspectStoryRichObjectGuards(sourceXml: string): IdmlRichObjectGuardReport {
  assertXmlSafeNoEntities(sourceXml, 'Story.xml');
  const validation = XMLValidator.validate(sourceXml, { allowBooleanAttributes: false });
  if (validation !== true) {
    throw new Error(`Target Story XML is malformed: ${validation.err.msg}`);
  }

  const ast = storyXmlParser.parse<OrderedXmlNode[]>(sourceXml, 'Story.xml');
  const { storyNode, storyTagName } = locateSingleStoryNode(ast);
  const unsupportedEntries: IdmlRichObjectGuardEntry[] = [];

  const scan = (nodes: OrderedXmlNode[]): void => {
    for (const node of nodes) {
      if ('#text' in node || '__cdata' in node || '__comment' in node) continue;
      const tagName = getOrderedTagName(node);
      if (!tagName || tagName.startsWith('?')) continue;
      const localName = getLocalName(tagName);
      if (UNSUPPORTED_STORY_LOCAL_TAGS.has(localName)) {
        unsupportedEntries.push({
          elementName: tagName,
          localName,
          reasonCode: classifyUnsupportedStoryTag(localName),
          disposition: 'unsupported',
          nativePlacement: 'blocked-goal-a',
        });
      }
      scan(getOrderedChildren(node, tagName));
    }
  };

  scan(getOrderedChildren(storyNode, storyTagName));

  return {
    contractId: 'FW-05-006',
    safeToCompose: unsupportedEntries.length === 0,
    unsupportedEntries,
    lossAccounting: {
      unsupportedConstructCount: unsupportedEntries.length,
      silentDrops: 0,
    },
  };
}
