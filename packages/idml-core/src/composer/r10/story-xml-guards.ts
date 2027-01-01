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

interface TaggedOrderedNode {
  node: OrderedXmlNode;
  tagName: string;
}

const NAMED_XML_ENTITIES: Record<string, string> = {
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  amp: '&',
};

const NON_ELEMENT_KEYS = new Set([':@', '#text', '__cdata', '__comment']);
const STORY_STRUCTURE_LOCAL_TAGS = new Set(['ParagraphStyleRange', 'CharacterStyleRange', 'Content']);

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function isValidUnicodeScalar(cp: number): boolean {
  return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff);
}

function decodeNumericEntity(digits: string, radix: number, fallback: string): string {
  const cp = Number.parseInt(digits, radix);
  return isValidUnicodeScalar(cp) ? String.fromCodePoint(cp) : fallback;
}

export function decodeXmlEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|quot|apos|amp);/g,
    (match, entity: string) => {
      const named = NAMED_XML_ENTITIES[entity];
      if (named !== undefined) return named;
      if (entity.startsWith('#x')) return decodeNumericEntity(entity.slice(2), 16, match);
      if (entity.startsWith('#')) return decodeNumericEntity(entity.slice(1), 10, match);
      return match;
    },
  );
}

const RAW_UNESCAPED_XML_ATTR_CHAR = /[<"]|&(?!#x[0-9a-fA-F]+;|#[0-9]+;|(?:lt|gt|quot|apos|amp);)/;

export function canonicalizeIdmlStyleId(styleId: string): string {
  if (RAW_UNESCAPED_XML_ATTR_CHAR.test(styleId)) {
    return styleId;
  }
  return decodeXmlEntities(styleId);
}

export function resolveCanonicalIdmlStyleId(
  styleId: string,
  knownStyleIds: ReadonlySet<string>,
): string | null {
  if (knownStyleIds.has(styleId)) {
    return styleId;
  }
  const canonical = canonicalizeIdmlStyleId(styleId);
  return knownStyleIds.has(canonical) ? canonical : null;
}

export function normalizeStyleIdForXmlAttribute(styleId: string, canonical = false): string {
  // XML attribute normalization changes literal tabs and line endings to spaces.
  return escapeXml(canonical ? styleId : canonicalizeIdmlStyleId(styleId))
    .replace(/\t/g, '&#x9;')
    .replace(/\n/g, '&#xA;')
    .replace(/\r/g, '&#xD;');
}

export function toIdmlText(value: string): string {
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
    if (!NON_ELEMENT_KEYS.has(key)) {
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
  if (isWhitespaceTextNode(node) || '__comment' in node) return true;
  const tagName = getOrderedTagName(node);
  return tagName !== null && tagName.startsWith('?');
}

function isScalarOrCommentNode(node: OrderedXmlNode): boolean {
  if ('#text' in node || '__cdata' in node) return true;
  return '__comment' in node;
}

export function getElementTagIfNotScalar(node: OrderedXmlNode): string | null {
  if (isScalarOrCommentNode(node)) return null;
  const tagName = getOrderedTagName(node);
  if (!tagName || tagName.startsWith('?')) return null;
  return tagName;
}

export function assertNoUnsupportedRichDescendants(
  nodes: OrderedXmlNode[],
  disallowStoryStructure = true,
): void {
  for (const node of nodes) {
    const tagName = getElementTagIfNotScalar(node);
    if (!tagName) continue;
    const localName = getLocalName(tagName);
    const forbidden =
      UNSUPPORTED_STORY_LOCAL_TAGS.has(localName) ||
      (disallowStoryStructure && STORY_STRUCTURE_LOCAL_TAGS.has(localName));
    if (forbidden) {
      throw new ComposerRichObjectGuardError(tagName, localName);
    }
    assertNoUnsupportedRichDescendants(getOrderedChildren(node, tagName), disallowStoryStructure);
  }
}

function validateBrNode(entry: TaggedOrderedNode): void {
  for (const child of getOrderedChildren(entry.node, entry.tagName)) {
    if (!isTriviaNode(child)) {
      throw new Error('Target Story Br element contains unsupported child content.');
    }
  }
}

function validateContentNode(entry: TaggedOrderedNode): void {
  for (const child of getOrderedChildren(entry.node, entry.tagName)) {
    if (isScalarOrCommentNode(child)) continue;
    const childTag = getOrderedTagName(child);
    if (childTag) {
      throw new Error(`Target Story character range contains unsupported content (${childTag}).`);
    }
  }
}

function validateCharacterRangeElement(entry: TaggedOrderedNode): boolean {
  const localName = getLocalName(entry.tagName);
  if (UNSUPPORTED_STORY_LOCAL_TAGS.has(localName)) {
    throw new ComposerRichObjectGuardError(entry.tagName, localName);
  }
  if (localName === 'Content') {
    validateContentNode(entry);
    return true;
  }
  if (localName === 'Br') {
    validateBrNode(entry);
    return true;
  }
  if (localName === 'Properties') {
    assertNoUnsupportedRichDescendants(getOrderedChildren(entry.node, entry.tagName), true);
    return false;
  }
  throw new Error(`Target Story character range contains unsupported content (${entry.tagName}).`);
}

function validateCharacterRangeChild(child: OrderedXmlNode): boolean {
  if ('#text' in child || '__cdata' in child) {
    throw new Error('Target Story character range contains uncontained text outside Content.');
  }
  const childTag = getOrderedTagName(child);
  if (!childTag) throw new Error('Target Story character range is malformed.');
  return validateCharacterRangeElement({ node: child, tagName: childTag });
}

function validateCharacterStyleRangeNode(entry: TaggedOrderedNode): void {
  let hasContentOrBr = false;
  for (const child of getOrderedChildren(entry.node, entry.tagName)) {
    if (isTriviaNode(child)) continue;
    if (validateCharacterRangeChild(child)) hasContentOrBr = true;
  }
  if (!hasContentOrBr) {
    throw new Error('Target Story character range contains no Content or Br nodes.');
  }
}

function validateParagraphRangeElement(entry: TaggedOrderedNode): 'char' | 'br' | 'props' {
  const localName = getLocalName(entry.tagName);
  if (UNSUPPORTED_STORY_LOCAL_TAGS.has(localName)) {
    throw new ComposerRichObjectGuardError(entry.tagName, localName);
  }
  if (localName === 'CharacterStyleRange') {
    validateCharacterStyleRangeNode(entry);
    return 'char';
  }
  if (localName === 'Properties') {
    assertNoUnsupportedRichDescendants(getOrderedChildren(entry.node, entry.tagName), true);
    return 'props';
  }
  if (localName === 'Br') {
    validateBrNode(entry);
    return 'br';
  }
  throw new Error(`Target Story paragraph has unsupported child markup (${entry.tagName}).`);
}

function validateParagraphRangeChild(child: OrderedXmlNode): 'char' | 'br' | 'props' {
  if ('#text' in child || '__cdata' in child) {
    throw new Error('Target Story paragraph has unsupported direct text.');
  }
  const childTag = getOrderedTagName(child);
  if (!childTag) throw new Error('Target Story paragraph structure is unsupported.');
  return validateParagraphRangeElement({ node: child, tagName: childTag });
}

export function validateParagraphStyleRangeNode(node: OrderedXmlNode, tagName: string): void {
  let hasRunsOrBreaks = false;
  for (const child of getOrderedChildren(node, tagName)) {
    if (isTriviaNode(child)) continue;
    const kind = validateParagraphRangeChild(child);
    if (kind === 'char' || kind === 'br') hasRunsOrBreaks = true;
  }
  if (!hasRunsOrBreaks) {
    throw new Error('Target Story paragraph has no character runs.');
  }
}

function resolveRequiredElementNode(
  node: OrderedXmlNode,
  requiredTag?: string,
): TaggedOrderedNode {
  if ('#text' in node || '__cdata' in node) {
    throw new Error('Target Story XML boundaries are ambiguous.');
  }
  const tagName = getOrderedTagName(node);
  if (!tagName) {
    throw new Error('Target Story XML boundaries are ambiguous.');
  }
  if (requiredTag && tagName !== requiredTag) {
    throw new Error('Target Story XML boundaries are ambiguous.');
  }
  return { node, tagName };
}

function extractSingleElement(
  nodes: OrderedXmlNode[],
  requiredTag?: string,
): TaggedOrderedNode {
  const elements: TaggedOrderedNode[] = [];
  for (const node of nodes) {
    if (isTriviaNode(node)) continue;
    elements.push(resolveRequiredElementNode(node, requiredTag));
  }
  if (elements.length !== 1) {
    throw new Error('Target Story XML boundaries are ambiguous.');
  }
  return elements[0]!;
}

export function locateSingleStoryNode(ast: OrderedXmlNode[]): {
  storyNode: OrderedXmlNode;
  storyTagName: string;
} {
  const root = extractSingleElement(ast);
  if (root.tagName === 'idPkg:Story') {
    const story = extractSingleElement(getOrderedChildren(root.node, root.tagName), 'Story');
    return { storyNode: story.node, storyTagName: story.tagName };
  }
  if (root.tagName === 'Story') {
    return { storyNode: root.node, storyTagName: root.tagName };
  }
  throw new Error('Target Story XML boundaries are ambiguous.');
}

function scanUnsupportedRichNodes(
  nodes: OrderedXmlNode[],
  unsupportedEntries: IdmlRichObjectGuardEntry[],
): void {
  for (const node of nodes) {
    const tagName = getElementTagIfNotScalar(node);
    if (!tagName) continue;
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
    scanUnsupportedRichNodes(getOrderedChildren(node, tagName), unsupportedEntries);
  }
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
  scanUnsupportedRichNodes(getOrderedChildren(storyNode, storyTagName), unsupportedEntries);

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
