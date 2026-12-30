import { parseSafeDocxXml } from './safe-xml-parser.ts';

const MAX_XML_WALK_NODES = 500_000;
const MAX_XML_WALK_DEPTH = 64;

const IGNORED_PARAGRAPH_TAGS = new Set(['pPr', 'rPr', 'del', 'moveFrom', 'delText']);
const UNSUPPORTED_PARAGRAPH_TAGS = new Set(['AlternateContent', 'drawing', 'pict', 'instrText']);
const NOTE_REFERENCE_TAGS = new Set(['footnoteReference', 'endnoteReference']);
const INLINE_TEXT_BY_TAG: Readonly<Record<string, string>> = {
  tab: '\t',
  ptab: '\t',
  br: '\n',
  cr: '\n',
  softHyphen: '\u00ad',
  noBreakHyphen: '\u2011',
};

export type XmlNode = Record<string, unknown> & { ':@'?: Record<string, string> };

export interface ResourceBudget {
  nodesVisited: number;
  exceeded: boolean;
  totalRows: number;
  totalCells: number;
  seenNoteKeys: Set<string>;
}

export interface RawParagraphNoteRef {
  kind: 'footnote' | 'endnote';
  noteId: string | null;
  anchorUtf16: number;
}

export interface ExtractedParagraphInfo {
  text: string;
  noteRefs: RawParagraphNoteRef[];
  issues: string[];
}

export interface RootTableInspection {
  tables: XmlNode[];
  hasUnexpectedSiblings: boolean;
}

interface ParagraphWalkState {
  path: string;
  budget: ResourceBudget;
  text: string;
  noteRefs: RawParagraphNoteRef[];
  issues: string[];
}

export function nodeTag(node: XmlNode): string | null {
  return Object.keys(node).find((key) => key !== ':@' && key !== '#text') ?? null;
}

export function localTagName(node: XmlNode): string | null {
  const name = nodeTag(node);
  if (!name) return null;
  const separatorIndex = name.lastIndexOf(':');
  return separatorIndex === -1 ? name : name.slice(separatorIndex + 1);
}

export function children(node: XmlNode): XmlNode[] {
  const name = nodeTag(node);
  if (!name) return [];
  const value = node[name];
  return Array.isArray(value) ? (value as XmlNode[]) : [];
}

export function is(node: XmlNode, localName: string): boolean {
  return localTagName(node) === localName;
}

export function attr(node: XmlNode, localName: string): string | null {
  for (const [name, value] of Object.entries(node[':@'] ?? {})) {
    if (name === `@_${localName}` || name.endsWith(`:${localName}`)) return String(value);
  }
  return null;
}

export function unique(values: string[]): string[] {
  return [...new Set(values)];
}

export function hasNonEmptyText(node: XmlNode): boolean {
  return '#text' in node && String(node['#text'] ?? '').trim().length > 0;
}

export function consumeNode(budget: ResourceBudget, path: string, unsupported: string[]): boolean {
  if (budget.exceeded) return false;
  budget.nodesVisited += 1;
  if (budget.nodesVisited > MAX_XML_WALK_NODES) {
    budget.exceeded = true;
    unsupported.push(`table-xml-node-limit-exceeded:${path}`);
    return false;
  }
  return true;
}

export function parseStrictNonNegativeInt(raw: string | null): number | null {
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

function isSeparatorNoteType(typeAttr: string | null): boolean {
  if (typeAttr === null) return false;
  return typeAttr === 'separator' || typeAttr.includes('Separator');
}

function isInvalidNoteIdValue(rawId: string | null): boolean {
  if (rawId === null || rawId.length === 0) return true;
  if (rawId !== rawId.trim()) return true;
  return rawId === '0' || rawId === '-1';
}

function isReservedOrInvalidNoteId(rawId: string | null, typeAttr: string | null): boolean {
  return isInvalidNoteIdValue(rawId) || isSeparatorNoteType(typeAttr);
}

function extractDirectText(nodes: XmlNode[]): string {
  let out = '';
  for (const node of nodes) {
    if ('#text' in node && node['#text'] !== undefined) {
      out += String(node['#text']);
    }
  }
  return out;
}

function isValidSymbolCodePoint(codePoint: number): boolean {
  if (!Number.isInteger(codePoint)) return false;
  if (codePoint <= 0 || codePoint > 0x10ffff) return false;
  return codePoint < 0xd800 || codePoint > 0xdfff;
}

function appendSymbolCharacter(node: XmlNode, state: ParagraphWalkState): void {
  const rawChar = attr(node, 'char');
  const isHex = rawChar !== null && /^[0-9a-fA-F]+$/.test(rawChar);
  const codePoint = isHex ? Number.parseInt(rawChar, 16) : NaN;
  if (isValidSymbolCodePoint(codePoint)) {
    state.text += String.fromCodePoint(codePoint);
    return;
  }
  state.issues.push(`table-cell-symbol-invalid:${state.path}`);
}

function appendNoteReference(node: XmlNode, local: string, state: ParagraphWalkState): void {
  const kind = local === 'endnoteReference' ? 'endnote' : 'footnote';
  const rawId = attr(node, 'id');
  const typeAttr = attr(node, 'type');
  state.noteRefs.push({
    kind,
    noteId: isReservedOrInvalidNoteId(rawId, typeAttr) ? null : rawId,
    anchorUtf16: state.text.length,
  });
}

function visitParagraphNode(node: XmlNode, depth: number, state: ParagraphWalkState): void {
  const local = localTagName(node);
  if (local === null || IGNORED_PARAGRAPH_TAGS.has(local)) return;
  if (UNSUPPORTED_PARAGRAPH_TAGS.has(local)) {
    state.issues.push(`table-cell-paragraph-unsupported:${nodeTag(node) ?? 'unknown'}:${state.path}`);
    return;
  }
  if (local === 't') {
    state.text += extractDirectText(children(node));
    return;
  }
  if (local in INLINE_TEXT_BY_TAG) {
    state.text += INLINE_TEXT_BY_TAG[local];
    return;
  }
  if (local === 'sym') {
    appendSymbolCharacter(node, state);
    return;
  }
  if (NOTE_REFERENCE_TAGS.has(local)) {
    appendNoteReference(node, local, state);
    return;
  }
  walkParagraphNodes(children(node), depth + 1, state);
}

function walkParagraphNodes(nodes: XmlNode[], depth: number, state: ParagraphWalkState): void {
  if (state.budget.exceeded) return;
  if (depth > MAX_XML_WALK_DEPTH) {
    state.issues.push(`table-paragraph-xml-depth-exceeded:${state.path}`);
    return;
  }
  for (const node of nodes) {
    if (!consumeNode(state.budget, state.path, state.issues)) return;
    if ('#text' in node) continue;
    visitParagraphNode(node, depth, state);
  }
}

export function extractAcceptedParagraphInfo(
  paragraphNode: XmlNode,
  path: string,
  budget: ResourceBudget,
): ExtractedParagraphInfo {
  const state: ParagraphWalkState = { path, budget, text: '', noteRefs: [], issues: [] };
  walkParagraphNodes(children(paragraphNode), 0, state);
  return { text: state.text, noteRefs: state.noteRefs, issues: state.issues };
}

function inspectWrapperChildren(wrapper: XmlNode, result: RootTableInspection): void {
  for (const child of children(wrapper)) {
    if ('#text' in child) {
      if (hasNonEmptyText(child)) result.hasUnexpectedSiblings = true;
      continue;
    }
    if (is(child, 'tbl')) {
      result.tables.push(child);
    } else if (!is(child, 'sectPr')) {
      result.hasUnexpectedSiblings = true;
    }
  }
}

export function getRootTableInspection(xml: string): RootTableInspection {
  const roots = parseSafeDocxXml<XmlNode[]>(xml, 'word/document.xml#table');
  const result: RootTableInspection = { tables: [], hasUnexpectedSiblings: false };
  for (const root of roots) {
    if ('#text' in root) {
      if (hasNonEmptyText(root)) result.hasUnexpectedSiblings = true;
      continue;
    }
    if (is(root, 'tbl')) {
      result.tables.push(root);
      continue;
    }
    inspectWrapperChildren(root, result);
  }
  return result;
}
