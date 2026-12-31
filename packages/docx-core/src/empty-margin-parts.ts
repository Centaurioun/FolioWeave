import { getAttr, getChildren, getTagName, type OrderedXmlNode } from './ooxml-traversal.ts';
import { parseSafeDocxXml } from './safe-xml-parser.ts';

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const PRESENTATION = new Set([
  'w:pStyle', 'w:rPr', 'w:rFonts', 'w:lang', 'w:sz', 'w:szCs',
  'w:b', 'w:i', 'w:bCs', 'w:iCs', 'w:spacing', 'w:jc', 'w:tabs', 'w:tab', 'w:ind',
]);

function emptyPresentationTree(root: OrderedXmlNode): boolean {
  return getChildren(root).every(node => {
    if ('#text' in node) return !String(node['#text']).trim();
    const tag = getTagName(node);
    if (!tag || !PRESENTATION.has(tag)) return false;
    return emptyPresentationTree(node);
  });
}

function isEmptyParagraph(node: OrderedXmlNode) {
  if ('#text' in node) return !String(node['#text']).trim();
  if (getTagName(node) !== 'w:p') return false;
  return getChildren(node).every(child => '#text' in child
    ? !String(child['#text']).trim()
    : getTagName(child) === 'w:pPr' && emptyPresentationTree(child));
}

function isEmptyMarginPart(parts: ReadonlyMap<string, string>, target: string, kind: 'header' | 'footer') {
  const path = 'word/' + target;
  if (parts.has('word/_rels/' + target + '.rels')) return false;
  const xml = parts.get(path);
  if (xml === undefined) return false;
  const nodes = parseSafeDocxXml<OrderedXmlNode[]>(xml, path).filter(node =>
    !['?xml', null].includes(getTagName(node)));
  const root = nodes[0];
  return nodes.length === 1 && root !== undefined && getAttr(root, 'xmlns:w') === WORD &&
    getTagName(root) === (kind === 'header' ? 'w:hdr' : 'w:ftr') && getChildren(root).every(isEmptyParagraph);
}

function readMarginRelationship(node: OrderedXmlNode) {
  if (getTagName(node) !== 'Relationship' || getAttr(node, 'TargetMode') !== null) return null;
  const id = getAttr(node, 'Id'), target = getAttr(node, 'Target'), type = getAttr(node, 'Type');
  if (!id || !target) return null;
  if (type === REL + '/header' && /^header\d+\.xml$/.test(target)) return { id, target, kind: 'header' as const };
  if (type === REL + '/footer' && /^footer\d+\.xml$/.test(target)) return { id, target, kind: 'footer' as const };
  return null;
}

export function findEmptyMarginParts(parts: ReadonlyMap<string, string>) {
  const name = 'word/_rels/document.xml.rels';
  const xml = parts.get(name);
  const empty = new Map<string, { path: string; kind: 'header' | 'footer' }>();
  if (!xml) return empty;
  const roots = parseSafeDocxXml<OrderedXmlNode[]>(xml, name).filter(node => getTagName(node) === 'Relationships');
  if (roots.length !== 1 || getAttr(roots[0]!, 'xmlns') !== PACKAGE_REL) return empty;
  const links = getChildren(roots[0]!);
  const ids = links.map(node => getAttr(node, 'Id')).filter(Boolean);
  if (new Set(ids).size !== ids.length) return empty;

  for (const link of links) {
    const row = readMarginRelationship(link);
    if (row && isEmptyMarginPart(parts, row.target, row.kind)) {
      empty.set(row.id, { path: 'word/' + row.target, kind: row.kind });
    }
  }
  return empty;
}

function omitSectionMarginRefs(
  children: OrderedXmlNode[],
  empty: ReturnType<typeof findEmptyMarginParts>,
  used: Set<string>,
) {
  for (let index = children.length - 1; index >= 0; index--) {
    const child = children[index]!;
    const row = empty.get(getAttr(child, 'r:id') ?? '');
    if (!row || getTagName(child) !== 'w:' + row.kind + 'Reference' || getChildren(child).length) continue;
    used.add(row.path);
    children.splice(index, 1);
  }
}

export function omitEmptyMarginReferences(document: OrderedXmlNode, empty: ReturnType<typeof findEmptyMarginParts>) {
  if (getAttr(document, 'xmlns:r') !== REL) return [];
  const used = new Set<string>();
  const pending = [document];
  while (pending.length) {
    const node = pending.pop()!;
    const children = getChildren(node);
    if (getTagName(node) === 'w:sectPr') omitSectionMarginRefs(children, empty, used);
    for (const child of children) pending.push(child);
  }
  return [...used];
}
