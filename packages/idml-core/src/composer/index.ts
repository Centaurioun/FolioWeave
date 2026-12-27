import crypto from 'node:crypto';
import JSZip from 'jszip';
import { XMLBuilder, XMLValidator } from 'fast-xml-parser';
import {
  assertXmlSafeNoEntities,
  createSafeXmlParser,
  decodeAndValidateXmlBuffer,
} from '../xml-security-gate.ts';
import {
  inspectIdmlArchiveSession,
  type ValidatedArchiveSession,
} from '../index.ts';

/** Supported offline operation: replace all text in one simple active Story with plain text. */
export interface ComposeIdmlCharacterRun {
  text: string;
  characterStyleId?: string;
}

export interface ComposeIdmlTableCell {
  text: string;
  colSpan?: number;
  rowSpan?: number;
}

export interface ComposeIdmlTableRow {
  cells: ComposeIdmlTableCell[];
}

export interface ComposeIdmlTable {
  rows: ComposeIdmlTableRow[];
  tableStyleId?: string;
  cellStyleId?: string;
}

export interface ComposeIdmlEndnote {
  endnoteId: string;
  markerText?: string;
}

export interface ComposeIdmlParagraph {
  text: string;
  paragraphStyleId: string;
  characterStyleId?: string;
  /** Optional ordered, plain-text character-style runs; inline objects remain unsupported. */
  characterRuns?: ComposeIdmlCharacterRun[];
  /** Optional compiled DOCX table structure emitted as valid IDML <Table> XML. */
  table?: ComposeIdmlTable;
  /** Optional compiled DOCX endnote metadata emitted as valid IDML Story XML. */
  endnote?: ComposeIdmlEndnote;
}

export interface ComposeIdmlStoryRequest {
  source: Buffer;
  storyId: string;
  /** Legacy single-paragraph form; use paragraphs to retain explicit boundaries. */
  text?: string;
  paragraphs?: Array<string | ComposeIdmlParagraph>;
  /** Default mapping used by `text` and `paragraphs: string[]`; mapped paragraph objects carry their own style. */
  paragraphStyleId?: string;
  characterStyleId?: string;
}

export interface ComposeIdmlStoryResult {
  buffer: Buffer;
  sourceSha256: string;
  outputSha256: string;
  changedStoryId: string;
  warnings: string[];
  overset: 'not-measured';
  nativeLayoutVerified: false;
  proofLabel: 'approximate-structural-idml';
}

export interface ComposeIdmlStoriesRequest {
  source: Buffer;
  replacements: Array<{ storyId: string; paragraphs: Array<string | ComposeIdmlParagraph>; paragraphStyleId?: string; characterStyleId?: string }>;
  /** Optional pre-validated archive session for `source`; SHA-256 is verified against `source`. */
  sourceSession?: ValidatedArchiveSession;
}

export interface ComposeIdmlStoriesResult extends Omit<ComposeIdmlStoryResult, 'changedStoryId'> {
  changedStoryIds: string[];
}

export interface ComposeIdmlStoriesWithSessionsResult {
  result: ComposeIdmlStoriesResult;
  sourceSession: ValidatedArchiveSession;
  outputSession: ValidatedArchiveSession;
}

// ZIP timestamps have a two-second DOS resolution. Pin every entry to a stable,
// ZIP-valid epoch so retries of the same approved composition produce identical
// package bytes even when they run in a later process.
const deterministicZipDate = new Date('2000-01-01T00:00:00.000Z');

function sha256(value: Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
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

function normalizeStyleIdForXmlAttribute(styleId: string): string {
  // If the caller already decoded the style ID and it contains raw unescaped XML
  // characters (`<`, `"`, or a bare `&`), escape directly without decoding
  // entity-like substrings so literal `&amp;` / `&lt;` sequences are not corrupted.
  if (RAW_UNESCAPED_XML_ATTR_CHAR.test(styleId)) {
    return escapeXml(styleId);
  }
  return escapeXml(decodeXmlEntities(styleId));
}

function toIdmlText(value: string): string {
  // OOXML forced line breaks are extracted as LF; IDML represents an in-paragraph
  // line break as U+2028 and a tab as U+0009 inside Content.
  return value.replace(/\r\n?|\n/g, '\u2028');
}

const storyXmlParser = createSafeXmlParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  preserveOrder: true,
  trimValues: false,
  parseTagValue: false,
  cdataPropName: '__cdata',
  commentPropName: '__comment',
  ignorePiTags: false,
});

const storyXmlBuilder = new XMLBuilder({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  preserveOrder: true,
  processEntities: false,
  cdataPropName: '__cdata',
  commentPropName: '__comment',
  suppressEmptyNode: true,
});

type OrderedXmlNode = Record<string, unknown> & { ':@'?: Record<string, string> };

const UNSUPPORTED_STORY_LOCAL_TAGS = new Set([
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

export type ComposerGuardReasonCode =
  | 'FW-05-006:UNSUPPORTED_TABLE'
  | 'FW-05-006:UNSUPPORTED_FOOTNOTE'
  | 'FW-05-006:UNSUPPORTED_NOTE'
  | 'FW-05-006:UNSUPPORTED_HYPERLINK'
  | 'FW-05-006:UNSUPPORTED_NESTED_FRAME'
  | 'FW-05-006:UNSUPPORTED_ANCHORED_OBJECT'
  | 'FW-05-006:UNSUPPORTED_TEXT_VARIABLE'
  | 'FW-05-006:UNSUPPORTED_XML_ELEMENT'
  | 'FW-05-006:UNSUPPORTED_HIDDEN_TEXT'
  | 'FW-05-006:UNSUPPORTED_CHANGE_TRACKING'
  | 'FW-05-006:UNSUPPORTED_NESTED_STORY'
  | 'FW-05-006:UNSUPPORTED_RICH_CONSTRUCT';

export interface IdmlRichObjectGuardEntry {
  elementName: string;
  localName: string;
  reasonCode: ComposerGuardReasonCode;
  disposition: 'unsupported';
  nativePlacement: 'blocked-goal-a';
}

export interface IdmlRichObjectGuardReport {
  contractId: 'FW-05-006';
  safeToCompose: boolean;
  unsupportedEntries: IdmlRichObjectGuardEntry[];
  lossAccounting: {
    unsupportedConstructCount: number;
    silentDrops: 0;
  };
}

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

function getOrderedTagName(node: OrderedXmlNode): string | null {
  for (const key of Object.keys(node)) {
    if (key !== ':@' && key !== '#text' && key !== '__cdata' && key !== '__comment') {
      return key;
    }
  }
  return null;
}

function getLocalName(tagName: string): string {
  const colonIdx = tagName.indexOf(':');
  return colonIdx >= 0 ? tagName.slice(colonIdx + 1) : tagName;
}

function getOrderedChildren(node: OrderedXmlNode, tagName: string): OrderedXmlNode[] {
  const value = node[tagName];
  return Array.isArray(value) ? (value as OrderedXmlNode[]) : [];
}

function isWhitespaceTextNode(node: OrderedXmlNode): boolean {
  return '#text' in node && typeof node['#text'] === 'string' && node['#text'].trim() === '';
}

function isTriviaNode(node: OrderedXmlNode): boolean {
  if (isWhitespaceTextNode(node)) return true;
  if ('__comment' in node) return true;
  const tagName = getOrderedTagName(node);
  return tagName !== null && tagName.startsWith('?');
}

function assertNoUnsupportedRichDescendants(nodes: OrderedXmlNode[], disallowStoryStructure = true): void {
  for (const node of nodes) {
    if ('#text' in node || '__cdata' in node || '__comment' in node) continue;
    const tagName = getOrderedTagName(node);
    if (!tagName || tagName.startsWith('?')) continue;
    const localName = getLocalName(tagName);
    if (
      UNSUPPORTED_STORY_LOCAL_TAGS.has(localName) ||
      (disallowStoryStructure && (localName === 'ParagraphStyleRange' || localName === 'CharacterStyleRange' || localName === 'Content'))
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

function validateParagraphStyleRangeNode(node: OrderedXmlNode, tagName: string): void {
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

/**
 * Replace an active simple Story's paragraphs using an order-preserving XML AST.
 * Preserves XML declarations, processing instructions, root/Story attributes,
 * and Story metadata siblings (Properties, StoryPreference, InCopyExportOption),
 * while strictly failing closed on DOCTYPE/ENTITY or unsupported rich markup.
 */
function normalizeParagraphs(request: Pick<ComposeIdmlStoryRequest, 'text' | 'paragraphs' | 'paragraphStyleId' | 'characterStyleId'>): ComposeIdmlParagraph[] {
  if (request.text !== undefined && request.paragraphs !== undefined) throw new Error('Provide either text or paragraphs, not both.');
  if (request.text === undefined && request.paragraphs === undefined) throw new Error('Missing required Story composition input.');
  const inputParagraphs = request.paragraphs ?? [request.text!];
  if (!Array.isArray(inputParagraphs) || inputParagraphs.length === 0) throw new Error('Paragraphs must be a non-empty ordered array.');
  const paragraphs = inputParagraphs.map((item): ComposeIdmlParagraph => {
    if (typeof item === 'string') {
      if (!request.paragraphStyleId) throw new Error('paragraphStyleId is required when paragraphs are strings.');
      return { text: item, paragraphStyleId: request.paragraphStyleId, characterStyleId: request.characterStyleId };
    }
    if (!item || typeof item !== 'object' || typeof item.text !== 'string' || !item.paragraphStyleId) throw new Error('Mapped paragraphs require text and paragraphStyleId.');
    if ('runs' in item && (item as { runs?: unknown }).runs !== undefined) {
      throw new Error('Partial multi-run formatting is not supported by the offline Story composer.');
    }
    const characterRuns = item.characterRuns?.map((run) => ({
      text: run.text,
      ...(run.characterStyleId !== undefined ? { characterStyleId: run.characterStyleId } : {}),
    }));
    if (characterRuns && (
      characterRuns.length === 0 || characterRuns.some((run) =>
        typeof run.text !== 'string' ||
        (run.characterStyleId !== undefined && (typeof run.characterStyleId !== 'string' || run.characterStyleId.trim().length === 0))
      ) ||
      characterRuns.map((run) => run.text).join('') !== item.text
    )) {
      throw new Error('Character-style runs must be a non-empty ordered partition of paragraph text.');
    }
    return {
      text: item.text,
      paragraphStyleId: item.paragraphStyleId,
      characterStyleId: item.characterStyleId ?? request.characterStyleId,
      ...(characterRuns ? { characterRuns } : {}),
      ...(item.table ? { table: item.table } : {}),
      ...(item.endnote ? { endnote: item.endnote } : {}),
    };
  });
  const invalidControlChar = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;
  if (
    paragraphs.some(
      ({ text, table }) =>
        invalidControlChar.test(text) ||
        Boolean(table?.rows.some((row) => row.cells.some((cell) => invalidControlChar.test(cell.text))))
    )
  ) {
    throw new Error('Text contains XML-invalid control characters.');
  }
  return paragraphs;
}

function locateSingleStoryNode(ast: OrderedXmlNode[]): { storyNode: OrderedXmlNode; storyTagName: string } {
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

export function rewriteStoryXml(sourceXml: string, paragraphs: ComposeIdmlParagraph[]): string {
  assertXmlSafeNoEntities(sourceXml, 'Story.xml');
  const validation = XMLValidator.validate(sourceXml, { allowBooleanAttributes: false });
  if (validation !== true) {
    throw new Error(`Target Story XML is malformed: ${validation.err.msg}`);
  }

  const ast = storyXmlParser.parse<OrderedXmlNode[]>(sourceXml, 'Story.xml');
  const { storyNode, storyTagName } = locateSingleStoryNode(ast);
  const storyChildren = getOrderedChildren(storyNode, storyTagName);

  let firstParagraphIdx = -1;
  let lastParagraphIdx = -1;
  let seenNonParagraphAfterParagraph = false;

  for (let i = 0; i < storyChildren.length; i++) {
    const child = storyChildren[i]!;
    if (isTriviaNode(child)) continue;
    if ('#text' in child || '__cdata' in child) {
      throw new Error('Target Story has non-paragraph direct text.');
    }
    const childTag = getOrderedTagName(child);
    if (!childTag) throw new Error('Target Story XML boundaries are ambiguous.');
    const localName = getLocalName(childTag);

    if (localName === 'ParagraphStyleRange') {
      if (seenNonParagraphAfterParagraph) {
        throw new Error('Target Story has interleaved non-paragraph elements between paragraphs.');
      }
      validateParagraphStyleRangeNode(child, childTag);
      if (firstParagraphIdx === -1) firstParagraphIdx = i;
      lastParagraphIdx = i;
    } else if (STORY_METADATA_LOCAL_TAGS.has(localName)) {
      if (firstParagraphIdx !== -1) {
        seenNonParagraphAfterParagraph = true;
      }
      assertNoUnsupportedRichDescendants(getOrderedChildren(child, childTag), true);
    } else if (UNSUPPORTED_STORY_LOCAL_TAGS.has(localName)) {
      throw new ComposerRichObjectGuardError(childTag, localName);
    } else {
      throw new Error(`Target Story has non-paragraph direct children (${childTag}).`);
    }
  }

  if (firstParagraphIdx === -1) {
    throw new Error('Target Story contains no supported paragraph runs.');
  }

  const replacementNodes: OrderedXmlNode[] = paragraphs.map((paragraph, index) => {
    const pStyleAttr = normalizeStyleIdForXmlAttribute(paragraph.paragraphStyleId);
    if (paragraph.table && paragraph.table.rows.length > 0) {
      const table = paragraph.table;
      const bodyRowCount = table.rows.length;
      const columnCount = Math.max(
        1,
        ...table.rows.map((row) =>
          row.cells.reduce((sum, cell) => sum + Math.max(1, cell.colSpan ?? 1), 0)
        )
      );
      const tableSelf = `fw_tbl_${index}`;
      const tableChildren: OrderedXmlNode[] = [];
      for (let r = 0; r < bodyRowCount; r++) {
        tableChildren.push({
          Row: [],
          ':@': { '@_Self': `${tableSelf}_r${r}`, '@_Name': String(r) },
        });
      }
      for (let c = 0; c < columnCount; c++) {
        tableChildren.push({
          Column: [],
          ':@': { '@_Self': `${tableSelf}_c${c}`, '@_Name': String(c) },
        });
      }
      for (let r = 0; r < bodyRowCount; r++) {
        const row = table.rows[r]!;
        let colIdx = 0;
        for (const cell of row.cells) {
          const colSpan = Math.max(1, cell.colSpan ?? 1);
          const rowSpan = Math.max(1, cell.rowSpan ?? 1);
          const cellAttrs: Record<string, string> = {
            '@_Self': `${tableSelf}_c${colIdx}_r${r}`,
            '@_Name': `${colIdx}:${r}`,
            '@_RowSpan': String(rowSpan),
            '@_ColumnSpan': String(colSpan),
          };
          if (table.cellStyleId) {
            cellAttrs['@_AppliedCellStyle'] = normalizeStyleIdForXmlAttribute(table.cellStyleId);
          }
          const cellCharAttrs: Record<string, string> = {};
          if (paragraph.characterStyleId) {
            cellCharAttrs['@_AppliedCharacterStyle'] = normalizeStyleIdForXmlAttribute(paragraph.characterStyleId);
          }
          tableChildren.push({
            Cell: [
              {
                ParagraphStyleRange: [
                  {
                    CharacterStyleRange: [{ Content: [{ '#text': escapeXml(toIdmlText(cell.text)) }] }],
                    ...(Object.keys(cellCharAttrs).length > 0 ? { ':@': cellCharAttrs } : {}),
                  },
                ],
                ':@': { '@_AppliedParagraphStyle': pStyleAttr },
              },
            ],
            ':@': cellAttrs,
          });
          colIdx += colSpan;
        }
      }
      const tableAttrs: Record<string, string> = {
        '@_Self': tableSelf,
        '@_HeaderRowCount': '0',
        '@_FooterRowCount': '0',
        '@_BodyRowCount': String(bodyRowCount),
        '@_ColumnCount': String(columnCount),
      };
      if (table.tableStyleId) {
        tableAttrs['@_AppliedTableStyle'] = normalizeStyleIdForXmlAttribute(table.tableStyleId);
      }
      const charChildren: OrderedXmlNode[] = [{ Table: tableChildren, ':@': tableAttrs }];
      if (index < paragraphs.length - 1) {
        charChildren.push({ Br: [] });
      }
      const charAttrs: Record<string, string> = {};
      if (paragraph.characterStyleId) {
        charAttrs['@_AppliedCharacterStyle'] = normalizeStyleIdForXmlAttribute(paragraph.characterStyleId);
      }
      return {
        ParagraphStyleRange: [
          {
            CharacterStyleRange: charChildren,
            ...(Object.keys(charAttrs).length > 0 ? { ':@': charAttrs } : {}),
          },
        ],
        ':@': { '@_AppliedParagraphStyle': pStyleAttr },
      };
    }

    const runs = paragraph.characterRuns?.length
      ? paragraph.characterRuns
      : [{ text: paragraph.text, characterStyleId: paragraph.characterStyleId }];
    const charNodes: OrderedXmlNode[] = runs.map((run) => {
      const charAttrs: Record<string, string> = {};
      const styleId = run.characterStyleId ?? paragraph.characterStyleId;
      if (styleId) charAttrs['@_AppliedCharacterStyle'] = normalizeStyleIdForXmlAttribute(styleId);
      return {
        CharacterStyleRange: [{ Content: [{ '#text': escapeXml(toIdmlText(run.text)) }] }],
        ...(Object.keys(charAttrs).length > 0 ? { ':@': charAttrs } : {}),
      };
    });
    const lastRun = charNodes[charNodes.length - 1]!;
    const lastRunTag = getOrderedTagName(lastRun)!;
    if (index < paragraphs.length - 1) {
      lastRun[lastRunTag] = [...getOrderedChildren(lastRun, lastRunTag), { Br: [] }];
    }
    return {
      ParagraphStyleRange: charNodes,
      ':@': {
        '@_AppliedParagraphStyle': pStyleAttr,
      },
    };
  });

  const updatedChildren: OrderedXmlNode[] = [
    ...storyChildren.slice(0, firstParagraphIdx),
    ...replacementNodes,
    ...storyChildren.slice(lastParagraphIdx + 1),
  ];
  storyNode[storyTagName] = updatedChildren;

  const built = storyXmlBuilder.build(ast);
  const builtValidation = XMLValidator.validate(built, { allowBooleanAttributes: false });
  if (builtValidation !== true) {
    throw new Error(`Composed Story XML failed validation: ${builtValidation.err.msg}`);
  }
  return built;
}

/**
 * Validate and compose a set of active Stories from the same immutable source archive,
 * returning both the composition result and the validated source/output archive sessions
 * so downstream structural QC can reuse them without re-decompressing either ZIP.
 */
export async function composeIdmlStoriesWithSessions(
  request: ComposeIdmlStoriesRequest
): Promise<ComposeIdmlStoriesWithSessionsResult> {
  if (!request || !Buffer.isBuffer(request.source) || !Array.isArray(request.replacements) || request.replacements.length === 0) throw new Error('At least one Story replacement is required.');
  const ids = request.replacements.map((item) => item?.storyId);
  if (ids.some((id) => typeof id !== 'string' || !id || id.includes('/') || id.includes('\\') || id.includes('\0')) || new Set(ids).size !== ids.length) throw new Error('Duplicate or unsafe Story target.');

  // Read and validate the source exactly once. All replacement XML is derived from
  // these original entry bytes; the archive is rebuilt only after every target passes.
  let sourceSession: ValidatedArchiveSession;
  if (request.sourceSession) {
    if (request.sourceSession.sha256 !== sha256(request.source)) {
      throw new Error('ARCHIVE_SESSION_SHA256_MISMATCH: Provided sourceSession does not match source buffer.');
    }
    sourceSession = request.sourceSession;
  } else {
    sourceSession = await inspectIdmlArchiveSession(request.source, { fileId: 'batch-source', fileName: 'source.idml' });
  }
  const sourceEntries = sourceSession.entries;
  const targetXml = new Map<string, Buffer>();
  for (const replacement of request.replacements) {
    const matches = sourceSession.storiesById.get(replacement.storyId) ?? [];
    if (matches.length !== 1) throw new Error(`Target Story is missing or ambiguous: ${replacement.storyId}`);
    const target = matches[0]!;
    if (!target.isActive || target.storyContext !== 'document-active' || target.editSafety !== 'safe-editable') {
      throw new Error(`Target Story is not an active editable document Story (${target.storyId}/${target.storyContext}/${target.editSafety}).`);
    }
    const paragraphs = normalizeParagraphs({ paragraphs: replacement.paragraphs, paragraphStyleId: replacement.paragraphStyleId, characterStyleId: replacement.characterStyleId });
    for (const paragraph of paragraphs) {
      if (!sourceSession.paragraphStyleIds.has(paragraph.paragraphStyleId)) throw new Error(`Paragraph style ID does not resolve to a document paragraph style: ${paragraph.paragraphStyleId}`);
      if (paragraph.characterStyleId && !sourceSession.characterStyleIds.has(paragraph.characterStyleId)) throw new Error(`Character style ID does not resolve to a document character style: ${paragraph.characterStyleId}`);
      for (const run of paragraph.characterRuns ?? []) {
        if (run.characterStyleId && !sourceSession.characterStyleIds.has(run.characterStyleId)) {
          throw new Error(`Character style ID does not resolve to a document character style: ${run.characterStyleId}`);
        }
      }
    }
    const entry = sourceEntries.get(target.filePath);
    if (!entry) throw new Error(`Target Story package entry is missing: ${replacement.storyId}`);
    if (targetXml.has(target.filePath)) throw new Error(`Multiple target identities resolve to one Story entry: ${target.filePath}`);
    targetXml.set(target.filePath, Buffer.from(rewriteStoryXml(decodeAndValidateXmlBuffer(entry.buffer, target.filePath), paragraphs), 'utf8'));
  }

  const zip = new JSZip();
  const ordered = [...sourceEntries.entries()].sort(([a], [b]) => a === 'mimetype' ? -1 : b === 'mimetype' ? 1 : a.localeCompare(b));
  if (ordered[0]?.[0] !== 'mimetype') throw new Error('IDML mimetype entry is missing.');
  for (const [path, entry] of ordered) zip.file(path, targetXml.get(path) ?? entry.buffer, {
    compression: path === 'mimetype' ? 'STORE' : 'DEFLATE',
    date: deterministicZipDate,
    // Directory entries are optional in ZIP/IDML. The hardened source loader
    // exposes file entries only; do not let JSZip synthesize timestamped folders.
    createFolders: false,
  });
  const output = await zip.generateAsync({ type: 'nodebuffer', mimeType: 'application/vnd.adobe.indesign-idml-package', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  const outputSession = await inspectIdmlArchiveSession(output, { fileId: 'batch-output', fileName: 'composed.idml' });
  for (const item of request.replacements) {
    const before = sourceSession.storiesById.get(item.storyId)![0]!;
    const after = outputSession.storiesById.get(item.storyId) ?? [];
    if (after.length !== 1 || !after[0]!.isActive || after[0]!.storyContext !== 'document-active' || after[0]!.editSafety !== 'safe-editable') throw new Error(`Output Story failed independent structural reinspection: ${item.storyId}`);
    if (JSON.stringify(after[0]!.referencedByFrameIds) !== JSON.stringify(before.referencedByFrameIds)) throw new Error(`Output Story frame identities changed: ${item.storyId}`);
    const zipPath = after[0]!.filePath;
    if (!targetXml.has(zipPath)) throw new Error(`Output Story path identity changed: ${item.storyId}`);
  }
  for (const [path, entry] of sourceEntries) {
    const result = outputSession.entries.get(path);
    if (!result) throw new Error(`Output package entry was removed: ${path}`);
    if (targetXml.has(path)) {
      if (!result.buffer.equals(targetXml.get(path)!)) throw new Error(`Output Story failed byte-level replacement verification: ${path}`);
    } else if (!result.buffer.equals(entry.buffer)) throw new Error(`Untouched IDML package entry changed: ${path}`);
  }
  for (const path of outputSession.entries.keys()) if (!sourceEntries.has(path)) throw new Error(`Output package entry was added: ${path}`);
  const result: ComposeIdmlStoriesResult = {
    buffer: output, sourceSha256: sourceSession.sha256, outputSha256: outputSession.sha256, changedStoryIds: [...ids],
    warnings: ['Structural validation only; native InDesign layout and overset were not measured.'],
    overset: 'not-measured', nativeLayoutVerified: false, proofLabel: 'approximate-structural-idml',
  };
  return { result, sourceSession, outputSession };
}

/** Validate and compose a set of active Stories from the same immutable source archive. */
export async function composeIdmlStories(request: ComposeIdmlStoriesRequest): Promise<ComposeIdmlStoriesResult> {
  const { result } = await composeIdmlStoriesWithSessions(request);
  return result;
}

export async function composeIdmlStory(request: ComposeIdmlStoryRequest): Promise<ComposeIdmlStoryResult> {
  if (request.text !== undefined && request.paragraphs !== undefined) throw new Error('Provide either text or paragraphs, not both.');
  if (request.text === undefined && request.paragraphs === undefined) throw new Error('Missing required Story composition input.');
  const result = await composeIdmlStories({ source: request.source, replacements: [{
    storyId: request.storyId, paragraphs: normalizeParagraphs(request),
  }] });
  return { ...result, changedStoryId: request.storyId };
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

export interface OrderedStoryAnalysis {
  storyId: string;
  storyTitle?: string;
  fullText: string;
  paragraphRangeCount: number;
  paragraphMarkCount: number;
  appliedParagraphStyles: string[];
  appliedCharacterStyles: string[];
  unsupportedConstructs: string[];
}

function extractCdataText(cdataValue: unknown): string {
  if (typeof cdataValue === 'string' || typeof cdataValue === 'number') {
    return String(cdataValue);
  }
  if (Array.isArray(cdataValue)) {
    return cdataValue
      .map((item) => {
        if (typeof item === 'string' || typeof item === 'number') return String(item);
        if (item && typeof item === 'object' && '#text' in item) {
          return String((item as Record<string, unknown>)['#text'] ?? '');
        }
        return '';
      })
      .join('');
  }
  return '';
}

/**
 * Read-only ordered Story XML analyzer shared with `inspectIdmlBuffer`.
 * Walks the `preserveOrder: true` AST with `processEntities: false`, detects all
 * unsupported rich constructs (matching composer guards), and extracts `<Content>`
 * and `<Br/>` text in exact document order with XML entity decoding.
 */
export function analyzeStoryXml(sourceXml: string, entryPath = 'Story.xml'): OrderedStoryAnalysis | null {
  assertXmlSafeNoEntities(sourceXml, entryPath);

  const ast = storyXmlParser.parse<OrderedXmlNode[]>(sourceXml, entryPath);
  const rootElements: Array<{ node: OrderedXmlNode; tagName: string }> = [];
  for (const node of ast) {
    if (isTriviaNode(node)) continue;
    const tagName = getOrderedTagName(node);
    if (tagName) rootElements.push({ node, tagName });
  }
  if (rootElements.length === 0) return null;

  let storyNode: OrderedXmlNode | null = null;
  let storyTagName: string | null = null;
  let ambiguousRoot = rootElements.length !== 1;

  const firstRoot = rootElements[0]!;
  if (firstRoot.tagName === 'idPkg:Story') {
    const storyElements: Array<{ node: OrderedXmlNode; tagName: string }> = [];
    for (const child of getOrderedChildren(firstRoot.node, firstRoot.tagName)) {
      if (isTriviaNode(child)) continue;
      const childTag = getOrderedTagName(child);
      if (childTag === 'Story') {
        storyElements.push({ node: child, tagName: childTag });
      } else if (childTag) {
        ambiguousRoot = true;
      }
    }
    if (storyElements.length === 0) return null;
    if (storyElements.length > 1) ambiguousRoot = true;
    storyNode = storyElements[0]!.node;
    storyTagName = storyElements[0]!.tagName;
  } else if (firstRoot.tagName === 'Story') {
    storyNode = firstRoot.node;
    storyTagName = firstRoot.tagName;
  } else {
    return null;
  }

  const storyAttrs = storyNode[':@'] ?? {};
  const storyId = String(storyAttrs['@_Self'] || '');
  if (!storyId) return null;
  const storyTitle = storyAttrs['@_StoryTitle'] ? String(storyAttrs['@_StoryTitle']) : undefined;

  const appliedPStyles = new Set<string>();
  const appliedCStyles = new Set<string>();
  const unsupportedSet = new Set<string>();
  const textChunks: string[] = [];
  let paragraphRangeCount = 0;
  let paragraphMarkCount = 0;

  if (ambiguousRoot) {
    unsupportedSet.add('Story');
  }

  const scanMetadataSubtree = (nodes: OrderedXmlNode[]): void => {
    for (const node of nodes) {
      if ('#text' in node || '__cdata' in node || '__comment' in node) continue;
      const tagName = getOrderedTagName(node);
      if (!tagName || tagName.startsWith('?')) continue;
      const localName = getLocalName(tagName);
      if (
        UNSUPPORTED_STORY_LOCAL_TAGS.has(localName) ||
        localName === 'ParagraphStyleRange' ||
        localName === 'CharacterStyleRange' ||
        localName === 'Content'
      ) {
        unsupportedSet.add(localName);
      }
      scanMetadataSubtree(getOrderedChildren(node, tagName));
    }
  };

  const inspectBrChildren = (node: OrderedXmlNode, tagName: string): void => {
    for (const child of getOrderedChildren(node, tagName)) {
      if (!isTriviaNode(child)) {
        unsupportedSet.add('Br');
        break;
      }
    }
  };

  const walkContent = (node: OrderedXmlNode, tagName: string): void => {
    for (const child of getOrderedChildren(node, tagName)) {
      if ('__comment' in child) continue;
      if ('#text' in child) {
        const raw = String(child['#text'] ?? '');
        if (raw) textChunks.push(decodeXmlEntities(raw));
        continue;
      }
      if ('__cdata' in child) {
        const raw = extractCdataText(child['__cdata']);
        if (raw) textChunks.push(raw);
        continue;
      }
      const childTag = getOrderedTagName(child);
      if (!childTag || childTag.startsWith('?')) continue;
      const localName = getLocalName(childTag);
      unsupportedSet.add(localName);
      walkUnsupportedContainer(getOrderedChildren(child, childTag));
    }
  };

  const walkCharacterStyleRange = (node: OrderedXmlNode, tagName: string): void => {
    const attrs = node[':@'];
    if (attrs?.['@_AppliedCharacterStyle']) {
      appliedCStyles.add(String(attrs['@_AppliedCharacterStyle']));
    }
    for (const child of getOrderedChildren(node, tagName)) {
      if (isTriviaNode(child)) continue;
      if ('#text' in child || '__cdata' in child) {
        unsupportedSet.add('UncontainedCharacterText');
        continue;
      }
      const childTag = getOrderedTagName(child);
      if (!childTag) continue;
      const localName = getLocalName(childTag);
      if (localName === 'Content') {
        walkContent(child, childTag);
      } else if (localName === 'Br') {
        inspectBrChildren(child, childTag);
        paragraphMarkCount++;
        textChunks.push('\n');
      } else if (localName === 'Properties') {
        scanMetadataSubtree(getOrderedChildren(child, childTag));
      } else {
        unsupportedSet.add(localName);
        walkUnsupportedContainer(getOrderedChildren(child, childTag));
      }
    }
  };

  const walkParagraphStyleRange = (node: OrderedXmlNode, tagName: string): void => {
    paragraphRangeCount++;
    const attrs = node[':@'];
    if (attrs?.['@_AppliedParagraphStyle']) {
      appliedPStyles.add(String(attrs['@_AppliedParagraphStyle']));
    }
    for (const child of getOrderedChildren(node, tagName)) {
      if (isTriviaNode(child)) continue;
      if ('#text' in child || '__cdata' in child) {
        unsupportedSet.add('DirectParagraphText');
        continue;
      }
      const childTag = getOrderedTagName(child);
      if (!childTag) continue;
      const localName = getLocalName(childTag);
      if (localName === 'CharacterStyleRange') {
        walkCharacterStyleRange(child, childTag);
      } else if (localName === 'Br') {
        inspectBrChildren(child, childTag);
        paragraphMarkCount++;
        textChunks.push('\n');
      } else if (localName === 'Properties') {
        scanMetadataSubtree(getOrderedChildren(child, childTag));
      } else {
        unsupportedSet.add(localName);
        walkUnsupportedContainer(getOrderedChildren(child, childTag));
      }
    }
  };

  const walkUnsupportedContainer = (nodes: OrderedXmlNode[]): void => {
    for (const node of nodes) {
      if (isTriviaNode(node) || '#text' in node || '__cdata' in node) continue;
      const tagName = getOrderedTagName(node);
      if (!tagName || tagName.startsWith('?')) continue;
      const localName = getLocalName(tagName);
      if (UNSUPPORTED_STORY_LOCAL_TAGS.has(localName)) {
        unsupportedSet.add(localName);
        walkUnsupportedContainer(getOrderedChildren(node, tagName));
      } else if (localName === 'ParagraphStyleRange') {
        walkParagraphStyleRange(node, tagName);
      } else if (localName === 'CharacterStyleRange') {
        walkCharacterStyleRange(node, tagName);
      } else if (localName === 'Content') {
        walkContent(node, tagName);
      } else if (localName === 'Br') {
        inspectBrChildren(node, tagName);
        paragraphMarkCount++;
        textChunks.push('\n');
      } else if (STORY_METADATA_LOCAL_TAGS.has(localName)) {
        scanMetadataSubtree(getOrderedChildren(node, tagName));
      } else {
        walkUnsupportedContainer(getOrderedChildren(node, tagName));
      }
    }
  };

  const storyChildren = getOrderedChildren(storyNode, storyTagName);
  let seenParagraph = false;
  let seenMetadataAfterParagraph = false;

  for (const child of storyChildren) {
    if (isTriviaNode(child)) continue;
    if ('#text' in child || '__cdata' in child) {
      unsupportedSet.add('DirectStoryText');
      continue;
    }
    const childTag = getOrderedTagName(child);
    if (!childTag) continue;
    const localName = getLocalName(childTag);

    if (localName === 'ParagraphStyleRange') {
      if (seenMetadataAfterParagraph) {
        unsupportedSet.add('InterleavedStoryMetadata');
      }
      seenParagraph = true;
      walkParagraphStyleRange(child, childTag);
    } else if (STORY_METADATA_LOCAL_TAGS.has(localName)) {
      if (seenParagraph) {
        seenMetadataAfterParagraph = true;
      }
      scanMetadataSubtree(getOrderedChildren(child, childTag));
    } else {
      unsupportedSet.add(localName);
      walkUnsupportedContainer(getOrderedChildren(child, childTag));
    }
  }

  return {
    storyId,
    storyTitle,
    fullText: textChunks.join(''),
    paragraphRangeCount,
    paragraphMarkCount,
    appliedParagraphStyles: Array.from(appliedPStyles),
    appliedCharacterStyles: Array.from(appliedCStyles),
    unsupportedConstructs: Array.from(unsupportedSet),
  };
}

export {
  allocateMultiFrameSlots,
  composeMultiFrameIdmlFromOverflowLayout,
  composeMultiFrameIdmlPackage,
  extractStoryParagraphsFromXml,
  validateOverflowLayoutBinding,
  type AllocateMultiFrameSlotsInput,
  type ComposeFromOverflowLayoutOptions,
  type ComposeMultiFrameFromOverflowLayoutResult,
  type ComposeMultiFrameIdmlRequest,
  type ComposeMultiFrameIdmlResult,
  type GeometricBoundsTuple,
  type MultiFrameSlotSpec,
  type OverflowLayoutExpectedBinding,
  type ReconstructedOverflowBlock,
} from './multi-frame.ts';
