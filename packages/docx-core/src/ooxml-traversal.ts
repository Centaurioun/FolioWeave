import { assertXmlTraversalDepth, DEFAULT_MAX_XML_DEPTH } from '../../idml-core/src/xml-security-gate.ts';
import { parseSafeDocxXml } from './safe-xml-parser.ts';

export {
  traverseTableNode,
  type TraversedTable,
  type TraversedTableCell,
  type TraverseTableCallbacks,
} from './ooxml-table-traversal.ts';

export interface OrderedXmlNode {
  [tagName: string]: OrderedXmlNode[] | Record<string, string> | string | undefined;
  ':@'?: Record<string, string>;
}

export type ArchiveEntries = Map<string, { buffer: Buffer }>;

export interface RelationshipEntry {
  target: string;
  external: boolean;
  type: string | null;
  ambiguous?: boolean;
}

export type RelationshipMap = Map<string, RelationshipEntry>;

export const HYPERLINK_RELATIONSHIP_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink';
export const IMAGE_RELATIONSHIP_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image';

export function getTagName(node: OrderedXmlNode): string | null {
  for (const key of Object.keys(node)) {
    if (key !== ':@' && key !== '#text') return key;
  }
  return null;
}

export function getChildren(node: OrderedXmlNode): OrderedXmlNode[] {
  const tag = getTagName(node);
  if (!tag) return [];
  const val = node[tag];
  return Array.isArray(val) ? val : [];
}

export function getAttr(node: OrderedXmlNode, attrName: string): string | null {
  const attrs = node[':@'];
  if (!attrs) return null;
  if (attrs[`@_${attrName}`] !== undefined) {
    return String(attrs[`@_${attrName}`]);
  }
  for (const [k, v] of Object.entries(attrs)) {
    if (k.endsWith(`:${attrName}`) || k === `@_${attrName}`) {
      return String(v);
    }
  }
  return null;
}

export function matchesTag(tag: string | null, localName: string): boolean {
  if (!tag) return false;
  return tag === localName || tag === `w:${localName}` || tag.endsWith(`:${localName}`);
}

export function isTag(node: OrderedXmlNode, localName: string): boolean {
  return matchesTag(getTagName(node), localName);
}

export function extractDirectText(nodes: OrderedXmlNode[]): string {
  let out = '';
  for (const n of nodes) {
    if ('#text' in n && n['#text'] !== undefined) {
      out += String(n['#text']);
    }
  }
  return out;
}

export function isTogglePropertyOn(node: OrderedXmlNode): boolean {
  const value = getAttr(node, 'val');
  return value !== '0' && value !== 'false' && value !== 'off' && value !== 'none';
}

// A tab stop in paragraph properties configures a position, not a text character.
function isConfigTabStop(node: OrderedXmlNode): boolean {
  return (
    getTagName(node) === 'w:tab' &&
    getChildren(node).length === 0 &&
    getAttr(node, 'w:pos') !== null &&
    getAttr(node, 'w:val') !== null
  );
}

function textChildren(node: OrderedXmlNode): OrderedXmlNode[] {
  const children = getChildren(node);
  if (getTagName(node) !== 'w:tabs') return children;
  return children.filter((child) => !isConfigTabStop(child));
}

function getTraversalControlChar(node: OrderedXmlNode): string | null {
  if (isTag(node, 'tab') || isTag(node, 'ptab')) return '\t';
  if (isTag(node, 'br') || isTag(node, 'cr')) return '\n';
  if (isTag(node, 'softHyphen')) return '\u00ad';
  if (isTag(node, 'noBreakHyphen')) return '\u2011';
  return null;
}

function isExcludedRevisionNode(node: OrderedXmlNode, includeDeleted: boolean): boolean {
  if (includeDeleted) return false;
  return isTag(node, 'del') || isTag(node, 'moveFrom') || isTag(node, 'delText');
}

function isCapturedTextTag(node: OrderedXmlNode, includeDeleted: boolean): boolean {
  return isTag(node, 't') || (includeDeleted && isTag(node, 'delText'));
}

function collectTextNodes(
  nodes: OrderedXmlNode[],
  includeDeleted: boolean,
  depth: number,
  maxDepth: number,
): string {
  const label = includeDeleted ? 'OOXML text traversal' : 'OOXML accepted text traversal';
  assertXmlTraversalDepth(depth, maxDepth, label);
  let text = '';
  for (const node of nodes) {
    if (isExcludedRevisionNode(node, includeDeleted)) continue;
    if (isCapturedTextTag(node, includeDeleted)) {
      text += extractDirectText(getChildren(node));
      continue;
    }
    const controlChar = getTraversalControlChar(node);
    text += controlChar ?? collectTextNodes(textChildren(node), includeDeleted, depth + 1, maxDepth);
  }
  return text;
}

export function collectAllText(
  nodes: OrderedXmlNode[],
  depth = 0,
  maxDepth = DEFAULT_MAX_XML_DEPTH
): string {
  return collectTextNodes(nodes, true, depth, maxDepth);
}

export function collectAcceptedText(
  nodes: OrderedXmlNode[],
  depth = 0,
  maxDepth = DEFAULT_MAX_XML_DEPTH
): string {
  return collectTextNodes(nodes, false, depth, maxDepth);
}

function recordRelationshipNodes(nodes: OrderedXmlNode[], output: RelationshipMap): void {
  for (const root of nodes) {
    for (const relationship of getChildren(root)) {
      if (!isTag(relationship, 'Relationship')) continue;
      const id = getAttr(relationship, 'Id');
      const target = getAttr(relationship, 'Target');
      if (!id || !target) continue;
      const previous = output.get(id);
      const targetMode = getAttr(relationship, 'TargetMode');
      output.set(id, {
        target,
        external: targetMode?.toLowerCase() === 'external',
        type: getAttr(relationship, 'Type'),
        ...(previous ? { ambiguous: true } : {}),
      });
    }
  }
}

export function parseRelationships(
  entries: ArchiveEntries,
  partPath: string,
  maxNestingDepth?: number
): RelationshipMap {
  const slash = partPath.lastIndexOf('/');
  const relPath =
    slash >= 0
      ? `${partPath.slice(0, slash)}/_rels/${partPath.slice(slash + 1)}.rels`
      : `_rels/${partPath}.rels`;
  const targetLower = relPath.toLowerCase();

  const matchedEntries = [...entries.entries()]
    .filter(([entryPath]) => entryPath.toLowerCase() === targetLower)
    .sort(([a], [b]) => (a === relPath ? -1 : b === relPath ? 1 : a.localeCompare(b)));

  if (matchedEntries.length === 0) return new Map();
  const output: RelationshipMap = new Map();
  for (const [matchedPath, entry] of matchedEntries) {
    recordRelationshipNodes(
      parseSafeDocxXml<OrderedXmlNode[]>(
        entry.buffer,
        matchedPath,
        maxNestingDepth !== undefined ? { maxDepth: maxNestingDepth } : undefined
      ),
      output
    );
  }
  return output;
}

export function resolvePartTarget(sourcePart: string, target: string): string | null {
  if (target.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(target)) return null;
  const parts = `${sourcePart.slice(0, sourcePart.lastIndexOf('/') + 1)}${target}`.split('/');
  const result: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (result.length === 0) return null;
      result.pop();
    } else {
      result.push(part);
    }
  }
  return result.join('/');
}

export interface SpecialInlineTokenResult {
  text: string;
  flag: string | null;
  disposition: 'review-required' | 'unsupported' | null;
}

function isValidSymbolCodePoint(codePoint: number): boolean {
  return (
    Number.isInteger(codePoint) &&
    codePoint > 0 &&
    codePoint <= 0x10ffff &&
    !(codePoint >= 0xd800 && codePoint <= 0xdfff)
  );
}

const SIMPLE_INLINE_CHAR_MAP: Readonly<Record<string, string>> = {
  tab: '\t',
  cr: '\n',
  softHyphen: '\u00ad',
  noBreakHyphen: '\u2011',
};

function resolveSymbolToken(node: OrderedXmlNode): SpecialInlineTokenResult {
  const rawChar = getAttr(node, 'char');
  const codePoint = rawChar ? Number.parseInt(rawChar, 16) : NaN;
  if (isValidSymbolCodePoint(codePoint)) {
    return {
      text: String.fromCodePoint(codePoint),
      flag: 'symbol-font-dependent-character',
      disposition: 'review-required',
    };
  }
  return {
    text: '',
    flag: 'symbol-character-invalid',
    disposition: 'unsupported',
  };
}

/**
 * Shared OOXML inline character token extractor used by both `parseDocxBuffer`
 * and `buildDocxContentLedger`. Preserves `w:tab`, `w:br`/`w:cr`, `w:softHyphen`,
 * `w:noBreakHyphen`, `w:sym` (with Unicode scalar validation), and `w:ptab`.
 */
export function extractSpecialInlineToken(node: OrderedXmlNode): SpecialInlineTokenResult | null {
  const tag = getTagName(node);
  if (!tag) return null;
  if (matchesTag(tag, 'br')) {
    const breakType = getAttr(node, 'type');
    const isLayoutBreak = breakType === 'page' || breakType === 'column';
    return {
      text: '\n',
      flag: isLayoutBreak ? `layout-break:${breakType}` : null,
      disposition: isLayoutBreak ? 'review-required' : null,
    };
  }
  for (const [local, char] of Object.entries(SIMPLE_INLINE_CHAR_MAP)) {
    if (matchesTag(tag, local)) return { text: char, flag: null, disposition: null };
  }
  if (matchesTag(tag, 'ptab')) {
    return { text: '\t', flag: 'positional-tab-layout', disposition: 'review-required' };
  }
  if (matchesTag(tag, 'sym')) return resolveSymbolToken(node);
  return null;
}

export interface DrawingObjectMetadata {
  altText: string | null;
  objectTitle: string | null;
  objectName: string | null;
}

function mergeDrawingMetadata(target: DrawingObjectMetadata, incoming: DrawingObjectMetadata): void {
  target.altText ??= incoming.altText;
  target.objectTitle ??= incoming.objectTitle;
  target.objectName ??= incoming.objectName;
}

/**
 * Extracts bounded alt-text / object-label metadata from `wp:docPr` or `pic:cNvPr`
 * inside a `w:drawing` or `w:pict` container without mutating or mixing into prose.
 */
export function extractDrawingObjectMetadata(
  nodes: OrderedXmlNode[],
  depth = 0,
  maxDepth = DEFAULT_MAX_XML_DEPTH,
): DrawingObjectMetadata {
  assertXmlTraversalDepth(depth, maxDepth, 'OOXML drawing object metadata traversal');
  const found: DrawingObjectMetadata = { altText: null, objectTitle: null, objectName: null };
  for (const node of nodes) {
    if ('#text' in node) continue;
    if (isTag(node, 'docPr') || isTag(node, 'cNvPr')) {
      mergeDrawingMetadata(found, {
        altText: getAttr(node, 'descr')?.trim() || null,
        objectTitle: getAttr(node, 'title')?.trim() || null,
        objectName: getAttr(node, 'name')?.trim() || null,
      });
    }
    mergeDrawingMetadata(found, extractDrawingObjectMetadata(getChildren(node), depth + 1, maxDepth));
  }
  return found;
}

export interface AlternateContentSelection {
  branch: 'fallback' | 'choice' | 'none';
  children: OrderedXmlNode[];
  hasBothBranches: boolean;
}

/**
 * Deterministic single-branch selection for `mc:AlternateContent`: prefers
 * `mc:Fallback` when present, otherwise selects `mc:Choice`, never both.
 */
export function selectAlternateContentBranch(
  altContentChildren: OrderedXmlNode[]
): AlternateContentSelection {
  let fallback: OrderedXmlNode | null = null;
  let choice: OrderedXmlNode | null = null;
  for (const child of altContentChildren) {
    if ('#text' in child) continue;
    if (!fallback && isTag(child, 'Fallback')) fallback = child;
    else if (!choice && isTag(child, 'Choice')) choice = child;
  }
  if (fallback) {
    return { branch: 'fallback', children: getChildren(fallback), hasBothBranches: Boolean(choice) };
  }
  if (choice) {
    return { branch: 'choice', children: getChildren(choice), hasBothBranches: false };
  }
  return { branch: 'none', children: [], hasBothBranches: false };
}

export function isUnsupportedConstructFlag(flag: string): boolean {
  return (
    /(?:^|:)(object|oMath|oMathPara|sdt|AlternateContent|complex-field-instruction|simple-field-instruction-missing|symbol-character-invalid|text_box|txbxContent)$/.test(
      flag
    ) ||
    flag.startsWith('merged-or-spanned-table-cell:') ||
    flag.startsWith('table-cell-child-unsupported:')
  );
}

export interface RawNoteEntry {
  kind: 'footnote' | 'endnote';
  id: string;
  partPath: 'word/footnotes.xml' | 'word/endnotes.xml';
  paragraphs: OrderedXmlNode[];
  unmappedContent: boolean;
  rels: RelationshipMap;
}

// Only direct Word paragraphs are represented by the note ledger. In particular
// a table between two paragraphs must not silently disappear from the note.
export function hasUnmappedNoteContent(note: OrderedXmlNode): boolean {
  return getChildren(note).some(child => '#text' in child
    ? Boolean(String(child['#text']).trim())
    : getTagName(child) !== 'w:p');
}

function isSeparatorOrReservedNote(id: string | null, typeAttr: string | null): boolean {
  return (
    !id ||
    id === '0' ||
    id === '-1' ||
    typeAttr === 'separator' ||
    typeAttr === 'continuationSeparator' ||
    Boolean(typeAttr?.includes('Separator'))
  );
}

/**
 * Shared note loader for `word/footnotes.xml` and `word/endnotes.xml`.
 * Keeps footnotes and endnotes strictly separated and filters OOXML separator entries.
 */
export function extractRawNotes(
  entries: ArchiveEntries,
  partPath: 'word/footnotes.xml' | 'word/endnotes.xml',
  kind: 'footnote' | 'endnote',
  maxNestingDepth?: number
): RawNoteEntry[] {
  const entry = entries.get(partPath);
  if (!entry) return [];
  const rels = parseRelationships(entries, partPath, maxNestingDepth);
  const tree = parseSafeDocxXml<OrderedXmlNode[]>(
    entry.buffer,
    partPath,
    maxNestingDepth !== undefined ? { maxDepth: maxNestingDepth } : undefined
  );
  const output: RawNoteEntry[] = [];
  for (const root of tree) {
    for (const note of getChildren(root)) {
      if (!isTag(note, kind)) continue;
      const id = getAttr(note, 'id');
      const typeAttr = getAttr(note, 'type');
      if (isSeparatorOrReservedNote(id, typeAttr)) continue;
      const paragraphs = getChildren(note).filter((item) => isTag(item, 'p'));
      output.push({ kind, id: id!, partPath, paragraphs, unmappedContent: hasUnmappedNoteContent(note), rels });
    }
  }
  return output;
}
