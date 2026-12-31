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

function readSolidRgb(element: OrderedXmlNode | undefined) {
  const solid = element && getChildren(element).find(node => getTagName(node) === 'a:solidFill');
  if (!solid) return null;
  const children = getChildren(solid);
  if (children.length !== 1 || getTagName(children[0]!) !== 'a:srgbClr' || getChildren(children[0]!).length) return null;
  const value = getAttr(children[0]!, 'val');
  return value && /^[a-f0-9]{6}$/i.test(value) ? value.toUpperCase() : null;
}

function readBoxPaint(shape: OrderedXmlNode) {
  const props = getChildren(shape).find(node => getTagName(node) === 'wps:spPr');
  if (!props) return null;
  const line = getChildren(props).find(node => getTagName(node) === 'a:ln');
  const geometry = getChildren(props).find(node => getTagName(node) === 'a:prstGeom');
  return {
    rectangular: geometry ? getAttr(geometry, 'prst') === 'rect' : null,
    fillRgb: readSolidRgb(props),
    strokeRgb: readSolidRgb(line),
    strokeWidthEmu: line ? emu(getAttr(line, 'w')) : null,
  };
}

function readBoxSourceGeometry(shape: OrderedXmlNode | undefined) {
  if (!shape) return null;
  const body = getChildren(shape).find(node => getTagName(node) === 'wps:bodyPr');
  return {
    insetsEmu: body ? ['tIns', 'lIns', 'bIns', 'rIns'].map(side => emu(getAttr(body, side))) : null,
    rotationUnits: body ? emu(getAttr(body, 'rot')) : null,
    paint: readBoxPaint(shape),
  };
}

type Variant = 'choice' | 'fallback' | 'direct';
type BoxScope = {
  part: string;
  bodyPosition: number | null;
  bodyAnchorUtf16: number | null;
  shape: OrderedXmlNode | null;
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
    bodyAnchorUtf16: scope.bodyAnchorUtf16,
    alternativeGroup: scope.alternative,
    variant: scope.variant,
    anchor: describeNativeAnchor(scope.anchor),
    wrapMode: scope.anchor && getChildren(scope.anchor).some(child => getTagName(child) === 'wp:wrapNone')
      ? 'none' as const : null,
    geometry: readBoxSourceGeometry(scope.shape ?? undefined),
    paragraphCount: paragraphs.length,
    contentSha256: digest(JSON.stringify(texts)),
    structureSha256: digest(JSON.stringify(node)),
  };
}

function descendScope(node: OrderedXmlNode, scope: BoxScope, state: InventoryState): BoxScope {
  switch (getTagName(node)) {
    case 'wp:anchor':
    case 'wp:inline': return { ...scope, anchor: node };
    case 'wps:wsp': return { ...scope, shape: node };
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

const RUN_LAYOUT_METADATA = new Set(['w:rPr', 'w:lastRenderedPageBreak', 'w:footnoteReference', 'w:endnoteReference']);
const PARAGRAPH_LAYOUT_METADATA = new Set(['w:pPr', 'w:bookmarkStart', 'w:bookmarkEnd', 'w:proofErr']);
const BODY_TEXT_PARTS = new Set(['w:t', 'w:tab', 'w:ptab', 'w:br', 'w:cr', 'w:softHyphen', 'w:noBreakHyphen']);
const DRAWING_PARTS = new Set(['w:drawing', 'w:pict']);
const ALTERNATIVE_BRANCHES = new Set(['mc:Choice', 'mc:Fallback']);

function isDrawingOnly(node: OrderedXmlNode, tag: string) {
  if (DRAWING_PARTS.has(tag)) return true;
  if (tag !== 'mc:AlternateContent') return false;
  const branches = getChildren(node);
  return branches.length > 0 && branches.every(branch =>
    ALTERNATIVE_BRANCHES.has(getTagName(branch) ?? '') &&
    getChildren(branch).every(child => DRAWING_PARTS.has(getTagName(child) ?? '')));
}

function scanParagraphRun(
  run: OrderedXmlNode,
  scope: BoxScope,
  state: InventoryState,
  start: number | null,
) {
  let anchor = start;
  for (const part of getChildren(run)) {
    const name = getTagName(part);
    if (!name || RUN_LAYOUT_METADATA.has(name)) continue;
    if (BODY_TEXT_PARTS.has(name)) {
      if (anchor !== null) anchor += collectAcceptedText([part]).length;
    } else if (isDrawingOnly(part, name)) {
      scanBoxes(part, { ...scope, bodyAnchorUtf16: anchor }, state);
    } else {
      scanBoxes(part, { ...scope, bodyAnchorUtf16: null }, state);
      anchor = null;
    }
  }
  return anchor;
}

function scanBodyParagraph(block: OrderedXmlNode, scope: BoxScope, state: InventoryState) {
  let anchor: number | null = 0;
  for (const child of getChildren(block)) {
    const name = getTagName(child);
    if (!name || PARAGRAPH_LAYOUT_METADATA.has(name)) continue;
    if (name === 'w:r') {
      anchor = scanParagraphRun(child, scope, state, anchor);
    } else {
      scanBoxes(child, { ...scope, bodyAnchorUtf16: null }, state);
      anchor = null;
    }
  }
}

function scanMainBody(parts: ReadonlyMap<string, string>, state: InventoryState, scope: BoxScope) {
  const document = parseDocxDocumentBody(parts).find(node => getTagName(node) === 'w:document');
  const body = document && getChildren(document).find(node => getTagName(node) === 'w:body');
  if (!body) return;
  let bodyPosition = 0;
  for (const block of getChildren(body)) {
    const tag = getTagName(block);
    if (!tag || tag === 'w:sectPr') continue;
    const blockScope = { ...scope, bodyPosition: ++bodyPosition };
    if (tag === 'w:p') scanBodyParagraph(block, blockScope, state);
    else scanBoxes(block, blockScope, state);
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
    const scope: BoxScope = { part, bodyPosition: null, bodyAnchorUtf16: null, alternative: null, variant: 'direct', anchor: null, shape: null };
    if (part === MAIN) scanMainBody(parts, state, scope);
    else scanAuxiliaryBoxes(part, xml, scope, state);
  }
  return { rows: state.rows, omitted: state.omitted };
}
