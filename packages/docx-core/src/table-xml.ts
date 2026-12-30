import { parseSafeDocxXml } from './safe-xml-parser.ts';
const MAX_XML_WALK_NODES = 500_000;
const MAX_XML_WALK_DEPTH = 64;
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

interface ExtractedParagraphInfo {
  text: string;
  noteRefs: RawParagraphNoteRef[];
  issues: string[];
}

export function nodeTag(node: XmlNode): string | null {
  return Object.keys(node).find((key) => key !== ':@' && key !== '#text') ?? null;
}

export function children(node: XmlNode): XmlNode[] {
  const name = nodeTag(node);
  if (!name) return [];
  const value = node[name];
  return Array.isArray(value) ? (value as XmlNode[]) : [];
}

export function is(node: XmlNode, localName: string): boolean {
  const name = nodeTag(node);
  return name === localName || name?.endsWith(`:${localName}`) === true;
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

function isReservedOrInvalidNoteId(rawId: string | null, typeAttr: string | null): boolean {
  if (rawId === null) return true;
  if (rawId.length === 0 || rawId !== rawId.trim()) return true;
  if (rawId === '0' || rawId === '-1') return true;
  if (typeAttr === 'separator' || typeAttr === 'continuationSeparator' || Boolean(typeAttr?.includes('Separator'))) {
    return true;
  }
  return false;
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
  return (
    Number.isInteger(codePoint) &&
    codePoint > 0 &&
    codePoint <= 0x10ffff &&
    !(codePoint >= 0xd800 && codePoint <= 0xdfff)
  );
}

export function extractAcceptedParagraphInfo(
  paragraphNode: XmlNode,
  path: string,
  budget: ResourceBudget,
): ExtractedParagraphInfo {
  let text = '';
  const noteRefs: RawParagraphNoteRef[] = [];
  const issues: string[] = [];

  const walk = (nodes: XmlNode[], depth: number): void => {
    if (budget.exceeded) return;
    if (depth > MAX_XML_WALK_DEPTH) {
      issues.push(`table-paragraph-xml-depth-exceeded:${path}`);
      return;
    }
    for (const node of nodes) {
      if (!consumeNode(budget, path, issues)) return;
      if ('#text' in node) continue;
      if (is(node, 'pPr') || is(node, 'rPr') || is(node, 'del') || is(node, 'moveFrom') || is(node, 'delText')) {
        continue;
      }
      if (is(node, 'AlternateContent') || is(node, 'drawing') || is(node, 'pict') || is(node, 'instrText')) {
        issues.push(`table-cell-paragraph-unsupported:${nodeTag(node) ?? 'unknown'}:${path}`);
        continue;
      }
      if (is(node, 't')) {
        text += extractDirectText(children(node));
      } else if (is(node, 'tab') || is(node, 'ptab')) {
        text += '\t';
      } else if (is(node, 'br') || is(node, 'cr')) {
        text += '\n';
      } else if (is(node, 'softHyphen')) {
        text += '\u00ad';
      } else if (is(node, 'noBreakHyphen')) {
        text += '\u2011';
      } else if (is(node, 'sym')) {
        const rawChar = attr(node, 'char');
        const codePoint = rawChar && /^[0-9a-fA-F]+$/.test(rawChar) ? Number.parseInt(rawChar, 16) : NaN;
        if (isValidSymbolCodePoint(codePoint)) {
          text += String.fromCodePoint(codePoint);
        } else {
          issues.push(`table-cell-symbol-invalid:${path}`);
        }
      } else if (is(node, 'footnoteReference') || is(node, 'endnoteReference')) {
        const kind = is(node, 'endnoteReference') ? 'endnote' : 'footnote';
        const rawId = attr(node, 'id');
        const typeAttr = attr(node, 'type');
        noteRefs.push({
          kind,
          noteId: isReservedOrInvalidNoteId(rawId, typeAttr) ? null : rawId,
          anchorUtf16: text.length,
        });
      } else {
        walk(children(node), depth + 1);
      }
    }
  };

  walk(children(paragraphNode), 0);
  return { text, noteRefs, issues };
}

export function getRootTableInspection(xml: string): { tables: XmlNode[]; hasUnexpectedSiblings: boolean } {
  const roots = parseSafeDocxXml<XmlNode[]>(xml, 'word/document.xml#table');
  const tables: XmlNode[] = [];
  let hasUnexpectedSiblings = false;
  for (const root of roots) {
    if ('#text' in root) {
      if (String(root['#text'] ?? '').trim().length > 0) hasUnexpectedSiblings = true;
      continue;
    }
    if (is(root, 'tbl')) {
      tables.push(root);
      continue;
    }
    for (const child of children(root)) {
      if ('#text' in child) {
        if (String(child['#text'] ?? '').trim().length > 0) hasUnexpectedSiblings = true;
        continue;
      }
      if (is(child, 'tbl')) {
        tables.push(child);
      } else if (!is(child, 'sectPr')) {
        hasUnexpectedSiblings = true;
      }
    }
  }
  return { tables, hasUnexpectedSiblings };
}
