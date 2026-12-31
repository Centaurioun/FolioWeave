import { createHash } from 'node:crypto';
import { parseDocxDocumentBody } from './document-body.ts';
import { collectAcceptedText, extractDirectText, getAttr, getChildren, getTagName, type OrderedXmlNode } from './ooxml-traversal.ts';
import { parseSafeDocxXml } from './safe-xml-parser.ts';

const MAIN = 'word/document.xml';
const MAX_BOXES = 512;

function digest(value: string) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function emu(value: string | null): number | null {
  if (value === null || !/^-?\d{1,10}$/.test(value)) return null;
  return Number(value);
}

function elementText(node: OrderedXmlNode | undefined) {
  return node ? extractDirectText(getChildren(node)).trim() : '';
}

function positionInfo(anchor: OrderedXmlNode, axis: 'H' | 'V') {
  const item = getChildren(anchor).find(node => getTagName(node) === 'wp:position' + axis);
  if (!item) return null;
  const align = getChildren(item).find(node => getTagName(node) === 'wp:align');
  const offset = getChildren(item).find(node => getTagName(node) === 'wp:posOffset');
  const relativeTo = getAttr(item, 'relativeFrom');
  const acceptedReferences = ['character', 'column', 'insideMargin', 'leftMargin', 'line', 'margin',
    'outsideMargin', 'page', 'paragraph', 'rightMargin', 'topMargin', 'bottomMargin'];
  const alignment = elementText(align);
  return {
    relativeTo: relativeTo && acceptedReferences.includes(relativeTo) ? relativeTo : null,
    alignment: /^(left|right|top|bottom|center|inside|outside)$/.test(alignment) ? alignment : null,
    offsetEmu: emu(elementText(offset)),
  };
}

function describeNativeAnchor(node: OrderedXmlNode | null) {
  if (!node) return null;
  const extent = getChildren(node).find(child => getTagName(child) === 'wp:extent');
  return {
    kind: getTagName(node) === 'wp:inline' ? 'inline' as const : 'floating' as const,
    widthEmu: extent ? emu(getAttr(extent, 'cx')) : null,
    heightEmu: extent ? emu(getAttr(extent, 'cy')) : null,
    horizontal: positionInfo(node, 'H'),
    vertical: positionInfo(node, 'V'),
  };
}

type Variant = 'choice' | 'fallback' | 'direct';
type BoxScope = {
  part: string;
  bodyPosition: number | null;
  alternative: number | null;
  variant: Variant;
  anchor: OrderedXmlNode | null;
};
type InventoryRow = ReturnType<typeof describeBox>;

function describeBox(node: OrderedXmlNode, scope: BoxScope, ordinal: number) {
  const paragraphs = getChildren(node).filter(child => getTagName(child) === 'w:p');
  const texts = paragraphs.map(paragraph => collectAcceptedText(getChildren(paragraph)));
  return {
    ordinal,
    part: scope.part,
    bodyPosition: scope.bodyPosition,
    alternativeGroup: scope.alternative,
    variant: scope.variant,
    anchor: describeNativeAnchor(scope.anchor),
    paragraphCount: paragraphs.length,
    contentSha256: digest(JSON.stringify(texts)),
    structureSha256: digest(JSON.stringify(node)),
  };
}

function descendScope(node: OrderedXmlNode, scope: BoxScope, state: InventoryState): BoxScope {
  switch (getTagName(node)) {
    case 'wp:anchor':
    case 'wp:inline': return { ...scope, anchor: node };
    case 'mc:AlternateContent': return { ...scope, alternative: ++state.alternatives };
    case 'mc:Choice': return { ...scope, variant: 'choice' };
    case 'mc:Fallback': return { ...scope, variant: 'fallback' };
    default: return scope;
  }
}

type InventoryState = { rows: InventoryRow[]; alternatives: number; omitted: number };

function scanBoxes(root: OrderedXmlNode, scope: BoxScope, state: InventoryState): void {
  const stack = [{ node: root, scope }];
  while (stack.length) {
    const frame = stack.pop()!;
    if (getTagName(frame.node) === 'w:txbxContent') {
      if (state.rows.length < MAX_BOXES) state.rows.push(describeBox(frame.node, frame.scope, state.rows.length + 1));
      else state.omitted += 1;
    }
    const childScope = descendScope(frame.node, frame.scope, state);
    const children = getChildren(frame.node);
    for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i]!, scope: childScope });
  }
}

function scanMainBody(parts: ReadonlyMap<string, string>, state: InventoryState, scope: BoxScope) {
  const document = parseDocxDocumentBody(parts).find(node => getTagName(node) === 'w:document');
  const body = document && getChildren(document).find(node => getTagName(node) === 'w:body');
  if (!body) return;
  let bodyPosition = 0;
  for (const block of getChildren(body)) {
    const tag = getTagName(block);
    if (tag && tag !== 'w:sectPr') scanBoxes(block, { ...scope, bodyPosition: ++bodyPosition }, state);
  }
}

function scanAuxiliaryBoxes(part: string, xml: string, scope: BoxScope, state: InventoryState) {
  if (!/^word\/(?:header|footer|footnotes|endnotes)\d*\.xml$/i.test(part)) return;
  for (const node of parseSafeDocxXml<OrderedXmlNode[]>(xml, part)) scanBoxes(node, scope, state);
}

export function inventoryWordTextBoxes(parts: ReadonlyMap<string, string>) {
  const state: InventoryState = { rows: [], alternatives: 0, omitted: 0 };
  for (const [part, xml] of parts) {
    if (!/txbxContent/.test(xml)) continue;
    const scope: BoxScope = { part, bodyPosition: null, alternative: null, variant: 'direct', anchor: null };
    if (part === MAIN) scanMainBody(parts, state, scope);
    else scanAuxiliaryBoxes(part, xml, scope, state);
  }
  return { rows: state.rows, omitted: state.omitted };
}
