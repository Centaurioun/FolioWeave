import { assertXmlTraversalDepth, DEFAULT_MAX_XML_DEPTH } from '../../idml-core/src/xml-security-gate.ts';
import { parseSafeDocxXml } from './safe-xml-parser.ts';

export interface OrderedXmlNode {
  [tagName: string]: any;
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
  return value !== '0' && value !== 'false' && value !== 'none';
}

export function collectAllText(
  nodes: OrderedXmlNode[],
  depth = 0,
  maxDepth = DEFAULT_MAX_XML_DEPTH
): string {
  assertXmlTraversalDepth(depth, maxDepth, 'OOXML text traversal');
  let text = '';
  for (const node of nodes) {
    if (isTag(node, 't') || isTag(node, 'delText')) {
      text += extractDirectText(getChildren(node));
    } else if (isTag(node, 'tab') || isTag(node, 'ptab')) {
      text += '\t';
    } else if (isTag(node, 'br') || isTag(node, 'cr')) {
      text += '\n';
    } else if (isTag(node, 'softHyphen')) {
      text += '\u00ad';
    } else if (isTag(node, 'noBreakHyphen')) {
      text += '\u2011';
    } else {
      text += collectAllText(getChildren(node), depth + 1, maxDepth);
    }
  }
  return text;
}

export function collectAcceptedText(
  nodes: OrderedXmlNode[],
  depth = 0,
  maxDepth = DEFAULT_MAX_XML_DEPTH
): string {
  assertXmlTraversalDepth(depth, maxDepth, 'OOXML accepted text traversal');
  let text = '';
  for (const node of nodes) {
    if (isTag(node, 'del') || isTag(node, 'moveFrom') || isTag(node, 'delText')) continue;
    if (isTag(node, 't')) {
      text += extractDirectText(getChildren(node));
    } else if (isTag(node, 'tab') || isTag(node, 'ptab')) {
      text += '\t';
    } else if (isTag(node, 'br') || isTag(node, 'cr')) {
      text += '\n';
    } else if (isTag(node, 'softHyphen')) {
      text += '\u00ad';
    } else if (isTag(node, 'noBreakHyphen')) {
      text += '\u2011';
    } else {
      text += collectAcceptedText(getChildren(node), depth + 1, maxDepth);
    }
  }
  return text;
}

export function parseRelationships(
  entries: ArchiveEntries,
  partPath: string,
  decodedXmlEntries?: ReadonlyMap<string, string>,
): RelationshipMap {
  const slash = partPath.lastIndexOf('/');
  const relPath =
    slash >= 0
      ? `${partPath.slice(0, slash)}/_rels/${partPath.slice(slash + 1)}.rels`
      : `_rels/${partPath}.rels`;
  const targetLower = relPath.toLowerCase();

  const matchedEntries: Array<[string, { buffer: Buffer }]> = [];
  for (const [entryPath, entry] of entries.entries()) {
    if (entryPath.toLowerCase() === targetLower) {
      matchedEntries.push([entryPath, entry]);
    }
  }
  if (matchedEntries.length === 0) return new Map();

  // Deterministic ordering: exact-case path first, then lexicographical
  matchedEntries.sort(([a], [b]) => (a === relPath ? -1 : b === relPath ? 1 : a.localeCompare(b)));

  const output: RelationshipMap = new Map();
  for (const [matchedPath, entry] of matchedEntries) {
    const prevalidatedXml = decodedXmlEntries?.get(matchedPath);
    const tree =
      prevalidatedXml !== undefined
        ? parseSafeDocxXml<OrderedXmlNode[]>(prevalidatedXml, matchedPath, { prevalidated: true })
        : parseSafeDocxXml<OrderedXmlNode[]>(entry.buffer, matchedPath);
    for (const root of tree) {
      for (const relationship of getChildren(root)) {
        if (!isTag(relationship, 'Relationship')) continue;
        const id = getAttr(relationship, 'Id');
        const target = getAttr(relationship, 'Target');
        if (id && target) {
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

/**
 * Shared OOXML inline character token extractor used by both `parseDocxBuffer`
 * and `buildDocxContentLedger`. Preserves `w:tab`, `w:br`/`w:cr`, `w:softHyphen`,
 * `w:noBreakHyphen`, `w:sym` (with Unicode scalar validation), and `w:ptab`.
 */
export function extractSpecialInlineToken(node: OrderedXmlNode): SpecialInlineTokenResult | null {
  const tag = getTagName(node);
  if (matchesTag(tag, 'tab')) {
    return { text: '\t', flag: null, disposition: null };
  }
  if (matchesTag(tag, 'br') || matchesTag(tag, 'cr')) {
    return { text: '\n', flag: null, disposition: null };
  }
  if (matchesTag(tag, 'softHyphen')) {
    return { text: '\u00ad', flag: null, disposition: null };
  }
  if (matchesTag(tag, 'noBreakHyphen')) {
    return { text: '\u2011', flag: null, disposition: null };
  }
  if (matchesTag(tag, 'ptab')) {
    return {
      text: '\t',
      flag: 'positional-tab-layout',
      disposition: 'review-required',
    };
  }
  if (matchesTag(tag, 'sym')) {
    const rawChar = getAttr(node, 'char');
    const codePoint = rawChar ? Number.parseInt(rawChar, 16) : NaN;
    if (
      Number.isInteger(codePoint) &&
      codePoint > 0 &&
      codePoint <= 0x10ffff &&
      !(codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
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
  return null;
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
    if (!fallback && isTag(child, 'Fallback')) {
      fallback = child;
    } else if (!choice && isTag(child, 'Choice')) {
      choice = child;
    }
  }
  if (fallback) {
    return {
      branch: 'fallback',
      children: getChildren(fallback),
      hasBothBranches: Boolean(choice),
    };
  }
  if (choice) {
    return {
      branch: 'choice',
      children: getChildren(choice),
      hasBothBranches: false,
    };
  }
  return {
    branch: 'none',
    children: [],
    hasBothBranches: false,
  };
}

export function isUnsupportedConstructFlag(flag: string): boolean {
  return (
    /(?:^|:)(object|oMath|oMathPara|sdt|AlternateContent|complex-field-instruction|simple-field-instruction-missing|symbol-character-invalid)$/.test(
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
  rels: RelationshipMap;
}

/**
 * Shared note loader for `word/footnotes.xml` and `word/endnotes.xml`.
 * Keeps footnotes and endnotes strictly separated and filters OOXML separator entries.
 */
export function extractRawNotes(
  entries: ArchiveEntries,
  partPath: 'word/footnotes.xml' | 'word/endnotes.xml',
  kind: 'footnote' | 'endnote',
  decodedXmlEntries?: ReadonlyMap<string, string>,
): RawNoteEntry[] {
  const entry = entries.get(partPath);
  if (!entry) return [];
  const rels = parseRelationships(entries, partPath, decodedXmlEntries);
  const prevalidatedXml = decodedXmlEntries?.get(partPath);
  const tree =
    prevalidatedXml !== undefined
      ? parseSafeDocxXml<OrderedXmlNode[]>(prevalidatedXml, partPath, { prevalidated: true })
      : parseSafeDocxXml<OrderedXmlNode[]>(entry.buffer, partPath);
  const output: RawNoteEntry[] = [];
  for (const root of tree) {
    for (const note of getChildren(root)) {
      if (!isTag(note, kind)) continue;
      const id = getAttr(note, 'id');
      const typeAttr = getAttr(note, 'type');
      if (
        !id ||
        id === '0' ||
        id === '-1' ||
        typeAttr === 'separator' ||
        typeAttr === 'continuationSeparator' ||
        typeAttr?.includes('Separator')
      ) {
        continue;
      }
      const paragraphs = getChildren(note).filter((item) => isTag(item, 'p'));
      output.push({ kind, id, partPath, paragraphs, rels });
    }
  }
  return output;
}

export interface TraversedTableCell<TParagraph> {
  sourceOrder: number;
  paragraphs: TParagraph[];
  nestedTables: TraversedTable<TParagraph>[];
  contents: Array<
    | { kind: 'paragraph'; sourceOrder: number; paragraph: TParagraph }
    | { kind: 'table'; sourceOrder: number; table: TraversedTable<TParagraph> }
  >;
}

export interface TraversedTable<TParagraph> {
  rows: Array<{ sourceOrder: number; cells: TraversedTableCell<TParagraph>[] }>;
  rowCount: number;
  maxCols: number;
  unsupportedFlags: string[];
  hasUnsupportedConstruct: boolean;
}

export interface TraverseTableCallbacks<TParagraph> {
  parseParagraph: (
    node: OrderedXmlNode,
    pPath: string,
    pIndex: number
  ) => {
    paragraph: TParagraph;
    unsupportedFlags: string[];
    hasUnsupportedConstruct: boolean;
  };
  onIssue?: (
    sourcePath: string,
    construct: string,
    disposition: 'review-required' | 'unsupported',
    evidenceText: string | null
  ) => void;
}

/**
 * Shared recursive OOXML table traversal (`w:tbl` -> `w:tr` -> `w:tc` -> `w:p` | nested `w:tbl` | `w:tcPr`).
 * Propagates nested tables, cell metadata, and unsupported cell children/merges consistently.
 */
export function traverseTableNode<TParagraph>(
  tblNode: OrderedXmlNode,
  prefix: string,
  callbacks: TraverseTableCallbacks<TParagraph>,
  depth = 0,
  maxDepth = DEFAULT_MAX_XML_DEPTH
): TraversedTable<TParagraph> {
  assertXmlTraversalDepth(depth, maxDepth, 'OOXML table traversal');
  const rows: TraversedTable<TParagraph>['rows'] = [];
  const localUnsupported: string[] = [];
  let hasUnsupportedConstruct = false;
  let rowIndex = 0;
  let maxCols = 0;

  for (const row of getChildren(tblNode).filter((item) => isTag(item, 'tr'))) {
    const cells: TraversedTableCell<TParagraph>[] = [];
    let cellIndex = 0;

    for (const cell of getChildren(row).filter((item) => isTag(item, 'tc'))) {
      const paragraphs: TParagraph[] = [];
      const nestedTables: TraversedTable<TParagraph>[] = [];
      const contents: TraversedTableCell<TParagraph>['contents'] = [];
      const cellPath = `${prefix}/tr[${rowIndex}]/tc[${cellIndex}]`;

      for (const item of getChildren(cell)) {
        if ('#text' in item) {
          const directText = String(item['#text'] ?? '');
          if (directText.trim()) {
            const construct = 'table-cell-child-unsupported:#text';
            localUnsupported.push(construct);
            hasUnsupportedConstruct = true;
            callbacks.onIssue?.(cellPath, construct, 'unsupported', directText);
          }
        } else if (isTag(item, 'p')) {
          const pIndex = paragraphs.length;
          const pPath = `${cellPath}/p[${pIndex}]`;
          const parsed = callbacks.parseParagraph(item, pPath, pIndex);
          paragraphs.push(parsed.paragraph);
          contents.push({ kind: 'paragraph', sourceOrder: contents.length, paragraph: parsed.paragraph });
          localUnsupported.push(...parsed.unsupportedFlags);
          if (parsed.hasUnsupportedConstruct) {
            hasUnsupportedConstruct = true;
          }
        } else if (isTag(item, 'tbl')) {
          const nested = traverseTableNode(
            item,
            `${cellPath}/tbl[${nestedTables.length}]`,
            callbacks,
            depth + 1,
            maxDepth
          );
          nestedTables.push(nested);
          contents.push({ kind: 'table', sourceOrder: contents.length, table: nested });
          localUnsupported.push(...nested.unsupportedFlags);
          if (nested.hasUnsupportedConstruct) {
            hasUnsupportedConstruct = true;
          }
        } else if (isTag(item, 'tcPr')) {
          for (const property of getChildren(item)) {
            if (isTag(property, 'gridSpan') || isTag(property, 'vMerge') || isTag(property, 'hMerge')) {
              const construct = `merged-or-spanned-table-cell:${getTagName(property)}`;
              localUnsupported.push(construct);
              hasUnsupportedConstruct = true;
              callbacks.onIssue?.(cellPath, construct, 'unsupported', null);
            } else if (!('#text' in property) && getTagName(property)) {
              const construct = `table-cell-property-review:${getTagName(property)}`;
              localUnsupported.push(construct);
              callbacks.onIssue?.(cellPath, construct, 'review-required', null);
            }
          }
        } else {
          const childTag = getTagName(item) ?? 'unknown';
          const construct = `table-cell-child-unsupported:${childTag}`;
          localUnsupported.push(construct);
          hasUnsupportedConstruct = true;
          callbacks.onIssue?.(
            cellPath,
            construct,
            'unsupported',
            collectAllText(getChildren(item)) || null
          );
        }
      }

      cells.push({
        sourceOrder: cellIndex++,
        paragraphs,
        nestedTables,
        contents,
      });
    }

    if (cells.length > maxCols) maxCols = cells.length;
    rows.push({ sourceOrder: rowIndex++, cells });
  }

  const uniqueUnsupported = [...new Set(localUnsupported)];
  if (!hasUnsupportedConstruct && uniqueUnsupported.some(isUnsupportedConstructFlag)) {
    hasUnsupportedConstruct = true;
  }

  return {
    rows,
    rowCount: rows.length,
    maxCols,
    unsupportedFlags: uniqueUnsupported,
    hasUnsupportedConstruct,
  };
}
