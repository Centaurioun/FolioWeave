import type { ValidatedXmlDocument } from '../../idml-core/src/index.ts';
import { getAttr, getChildren, getTagName, type OrderedXmlNode } from './ooxml-traversal.ts';
import { parseSafeDocxXml } from './safe-xml-parser.ts';
import { decodeXmlEntities } from './xml-entities.ts';

const DOCUMENT_PATH = 'word/document.xml';
const WORD_NAMESPACE = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

type DocumentPartSource = string | ValidatedXmlDocument;

function partXmlText(part: DocumentPartSource): string {
  return typeof part === 'string' ? part : part.text;
}

function findDocumentBody(roots: readonly OrderedXmlNode[]) {
  const documents = roots.filter(node => getTagName(node) === 'w:document');
  if (documents.length !== 1 || getAttr(documents[0]!, 'xmlns:w') !== WORD_NAMESPACE) return undefined;
  const bodies = getChildren(documents[0]!).filter(node => getTagName(node) === 'w:body');
  return bodies.length === 1 ? bodies[0] : undefined;
}

function countBookmarkMarkers(root: OrderedXmlNode): number {
  let count = 0;
  const pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    const tag = getTagName(node);
    if (tag === 'w:bookmarkStart' || tag === 'w:bookmarkEnd') count += 1;
    for (const child of getChildren(node)) pending.push(child);
  }
  return count;
}

function cursorPairMatches(start: OrderedXmlNode, end: OrderedXmlNode) {
  const id = getAttr(start, 'w:id');
  return id !== null && /^\d+$/.test(id) && id === getAttr(end, 'w:id') &&
    getAttr(start, 'w:name') === '_GoBack' && Object.keys(start[':@'] ?? {}).length === 2 &&
    Object.keys(end[':@'] ?? {}).length === 1 && !getChildren(start).length && !getChildren(end).length;
}

function removeBodyCursor(body: OrderedXmlNode, parts: ReadonlyMap<string, DocumentPartSource>): void {
  const children = getChildren(body);
  const endIndex = children.findIndex(node => getTagName(node) === 'w:bookmarkEnd');
  if (endIndex < 0 || countBookmarkMarkers(body) !== 2) return;

  for (const node of children.slice(0, endIndex)) {
    if (getTagName(node) !== 'w:p') continue;
    const runs = getChildren(node);
    const startIndex = runs.findIndex(node => getTagName(node) === 'w:bookmarkStart');
    if (startIndex === -1) continue;
    if (!cursorPairMatches(runs[startIndex]!, children[endIndex]!)) return;
    const mentions = [...parts.values()].reduce((count, part) =>
      count + (decodeXmlEntities(partXmlText(part)).match(/_GoBack/gi)?.length ?? 0), 0);
    if (mentions !== 1) return;

    // This is an editor cursor, not a story block. Only change the parsed view.
    runs.splice(startIndex, 1);
    children.splice(endIndex, 1);
    return;
  }
}

export function parseDocxDocumentBody(parts: ReadonlyMap<string, DocumentPartSource>): OrderedXmlNode[] {
  const document = parts.get(DOCUMENT_PATH);
  if (document === undefined) throw new Error('WORD_DOCUMENT_MISSING');
  const roots = parseSafeDocxXml<OrderedXmlNode[]>(document, DOCUMENT_PATH);
  const body = findDocumentBody(roots);
  if (body && partXmlText(document).includes('_GoBack')) removeBodyCursor(body, parts);
  return roots;
}
