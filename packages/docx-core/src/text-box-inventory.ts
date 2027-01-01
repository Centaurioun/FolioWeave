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

// Formatting whitespace between elements is not part of the authored w:t text.
function fields(node: OrderedXmlNode): OrderedXmlNode[] {
  return getChildren(node).filter(child => !('#text' in child) || String(child['#text']).trim());
}

function hasOnlyAttributes(node: OrderedXmlNode, names: readonly string[]): boolean {
  return Object.keys(node[':@'] ?? {}).every(key => names.includes(key.slice(2)));
}

function uniqueFields(node: OrderedXmlNode, allowed: readonly string[]): boolean {
  const names = fields(node).map(getTagName);
  return new Set(names).size === names.length && names.every(name => name && allowed.includes(name));
}

function onlyChild(node: OrderedXmlNode, name: string) {
  const children = fields(node);
  return children.length === 1 && getTagName(children[0]!) === name ? children[0] : undefined;
}

function elementText(node: OrderedXmlNode | undefined) {
  return node ? extractDirectText(getChildren(node)).trim() : '';
}

function positionInfo(anchor: OrderedXmlNode, axis: 'H' | 'V') {
  const item = getChildren(anchor).find(node => getTagName(node) === 'wp:position' + axis);
  if (!item) return null;
  const align = getChildren(item).find(node => getTagName(node) === 'wp:align');
  const offset = onlyChild(item, 'wp:posOffset');
  const relativeTo = getAttr(item, 'relativeFrom');
  const acceptedReferences = ['character', 'column', 'insideMargin', 'leftMargin', 'line', 'margin',
    'outsideMargin', 'page', 'paragraph', 'rightMargin', 'topMargin', 'bottomMargin'];
  const alignment = elementText(align);
  return {
    relativeTo: relativeTo && acceptedReferences.includes(relativeTo) ? relativeTo : null,
    alignment: /^(left|right|top|bottom|center|inside|outside)$/.test(alignment) ? alignment : null,
    offsetEmu: offset && getChildren(offset).every(child => '#text' in child) ? emu(elementText(offset)) : null,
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
  const color = onlyChild(solid, 'a:srgbClr');
  if (!color || !hasOnlyAttributes(color, ['val'])) return null;
  if (fields(color).length) return null;
  const value = getAttr(color, 'val');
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

const BODY_PROPERTIES = ['rot', 'vert', 'wrap', 'lIns', 'tIns', 'rIns', 'bIns', 'anchor', 'anchorCtr', 'upright'];
const SHAPE_CHILDREN = ['wps:cNvSpPr', 'wps:spPr', 'wps:txbx', 'wps:bodyPr'];
const SHAPE_PAINT_CHILDREN = ['a:xfrm', 'a:prstGeom', 'a:solidFill', 'a:ln'];
const DRAWING_FIELDS = ['wp:extent', 'wp:effectExtent', 'wp:docPr', 'wp:cNvGraphicFramePr', 'a:graphic', 'wps:wsp'];
const FLOATING_FIELDS = [...DRAWING_FIELDS, 'wp:simplePos', 'wp:positionH', 'wp:positionV', 'wp:wrapNone'];
const WORD_SHAPE_URI = 'http://schemas.microsoft.com/office/word/2010/wordprocessingShape';

function disabled(node: OrderedXmlNode, name: string) {
  return ['0', 'false'].includes(getAttr(node, name) ?? '0');
}

function supportedBoxBody(body: OrderedXmlNode) {
  if (!hasOnlyAttributes(body, BODY_PROPERTIES) || fields(body).length) return false;
  return (getAttr(body, 'vert') ?? 'horz') === 'horz' && (getAttr(body, 'anchor') ?? 't') === 't' &&
    (getAttr(body, 'wrap') ?? 'square') === 'square' && disabled(body, 'anchorCtr') && disabled(body, 'upright');
}

function supportedBoxTransform(transform: OrderedXmlNode, anchor: OrderedXmlNode) {
  if (!hasOnlyAttributes(transform, []) || !uniqueFields(transform, ['a:off', 'a:ext'])) return false;
  const size = fields(anchor).find(child => getTagName(child) === 'wp:extent');
  if (!size) return false;
  return fields(transform).every(child => {
    if (fields(child).length) return false;
    if (getTagName(child) === 'a:off') return getAttr(child, 'x') === '0' && getAttr(child, 'y') === '0';
    return getAttr(child, 'cx') === getAttr(size, 'cx') && getAttr(child, 'cy') === getAttr(size, 'cy');
  });
}

function supportedRectangle(geometry: OrderedXmlNode) {
  if (getAttr(geometry, 'prst') !== 'rect' || !hasOnlyAttributes(geometry, ['prst'])) return false;
  const adjustments = onlyChild(geometry, 'a:avLst');
  return fields(geometry).length === 0 || Boolean(adjustments && !fields(adjustments).length);
}

function supportedBoxPaint(props: OrderedXmlNode, anchor: OrderedXmlNode) {
  if (!uniqueFields(props, SHAPE_PAINT_CHILDREN) || !hasOnlyAttributes(props, [])) return false;
  return fields(props).every(child => {
    switch (getTagName(child)) {
      case 'a:xfrm': return supportedBoxTransform(child, anchor);
      case 'a:prstGeom': return supportedRectangle(child);
      case 'a:ln': return hasOnlyAttributes(child, ['w']) && Boolean(onlyChild(child, 'a:solidFill'));
      default: return true;
    }
  });
}

function hasSingleShape(anchor: OrderedXmlNode, shape: OrderedXmlNode) {
  const graphic = fields(anchor).find(child => getTagName(child) === 'a:graphic');
  const direct = fields(anchor).includes(shape);
  if (!graphic) return direct;
  const data = onlyChild(graphic, 'a:graphicData');
  return !direct && data && getAttr(data, 'uri') === WORD_SHAPE_URI && onlyChild(data, 'wps:wsp') === shape;
}

function supportedAnchor(anchor: OrderedXmlNode, shape: OrderedXmlNode) {
  const floating = getTagName(anchor) === 'wp:anchor';
  if (!uniqueFields(anchor, floating ? FLOATING_FIELDS : DRAWING_FIELDS) || !hasSingleShape(anchor, shape)) return false;
  if (!['simplePos', 'behindDoc', 'hidden'].every(name => disabled(anchor, name))) return false;
  return fields(anchor).every(child => {
    if (getTagName(child) === 'wp:docPr') return disabled(child, 'hidden') && !fields(child).length;
    if (getTagName(child) === 'wp:effectExtent') return ['l', 't', 'r', 'b'].every(key => getAttr(child, key) === '0');
    return true;
  });
}

function supportedShapeIdentity(shape: OrderedXmlNode) {
  if (!uniqueFields(shape, SHAPE_CHILDREN)) return false;
  const identity = fields(shape).find(child => getTagName(child) === 'wps:cNvSpPr');
  if (!identity) return true;
  return ['1', 'true'].includes(getAttr(identity, 'txBox') ?? '') && !fields(identity).length;
}

function supportedShape(shape: OrderedXmlNode, anchor: OrderedXmlNode, content: OrderedXmlNode) {
  if (!supportedShapeIdentity(shape)) return false;
  const children = fields(shape);
  const textBox = children.find(child => getTagName(child) === 'wps:txbx');
  if (!textBox || onlyChild(textBox, 'w:txbxContent') !== content) return false;
  const body = children.find(child => getTagName(child) === 'wps:bodyPr');
  const paint = children.find(child => getTagName(child) === 'wps:spPr');
  if (!body || !paint) return false;
  return supportedBoxBody(body) && supportedBoxPaint(paint, anchor);
}

function supportedNativeLayout(scope: BoxScope, content: OrderedXmlNode): boolean {
  const { shape, anchor, drawing } = scope;
  if (!shape || !anchor) return false;
  if (!drawing || onlyChild(drawing, getTagName(anchor)!) !== anchor) return false;
  return supportedAnchor(anchor, shape) && supportedShape(shape, anchor, content);
}

type Variant = 'choice' | 'fallback' | 'direct';
type BoxScope = {
  part: string;
  bodyPosition: number | null;
  bodyAnchorUtf16: number | null;
  shape: OrderedXmlNode | null;
  drawing: OrderedXmlNode | null;
  alternative: number | null;
  variant: Variant;
  anchor: OrderedXmlNode | null;
};
type BoxEmphasis = {
  startUtf16: number;
  endUtf16: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  position?: 'superscript' | 'subscript';
};

type BoxContent = { paragraphs: string[]; emphasis: BoxEmphasis[] };

type RunStyle = Omit<BoxEmphasis, 'startUtf16' | 'endUtf16'>;
const RUN_PROPERTIES = ['w:b', 'w:i', 'w:u', 'w:vertAlign', 'w:noProof', 'w:lang'];

function readToggle(value: string | null, enabled: RunStyle): RunStyle | null {
  if (['1', 'true', 'on'].includes(value ?? '1')) return enabled;
  return ['0', 'false', 'off'].includes(value ?? '') ? {} : null;
}

function readVerticalPosition(value: string | null): RunStyle | null {
  if (value === 'baseline') return {};
  return value === 'superscript' || value === 'subscript' ? { position: value } : null;
}

function readRunProperty(node: OrderedXmlNode): RunStyle | null {
  if (fields(node).length) return null;
  const tag = getTagName(node);
  if (tag === 'w:noProof' || tag === 'w:lang') return {};
  if (!hasOnlyAttributes(node, ['w:val'])) return null;
  return readStyleValue(tag, getAttr(node, 'w:val'));
}

function readStyleValue(tag: string | null, value: string | null): RunStyle | null {
  switch (tag) {
    case 'w:b': return readToggle(value, { bold: true });
    case 'w:i': return readToggle(value, { italic: true });
    case 'w:u': return value === 'none' ? {} : (value ?? 'single') === 'single' ? { underline: true } : null;
    case 'w:vertAlign': return readVerticalPosition(value);
    default: return null;
  }
}

function readRunEmphasis(properties: OrderedXmlNode): RunStyle | null {
  if (!uniqueFields(properties, RUN_PROPERTIES)) return null;
  const style: RunStyle = {};
  for (const child of fields(properties)) {
    const property = readRunProperty(child);
    if (!property) return null;
    Object.assign(style, property);
  }
  return style;
}

function supportedTextPart(node: OrderedXmlNode) {
  const tag = getTagName(node);
  if (tag === 'w:t') return getChildren(node).every(child => '#text' in child && !String(child['#text']).includes('\r'));
  if (fields(node).length) return false;
  if (tag === 'w:br' && getAttr(node, 'w:type') === 'textWrapping') return hasOnlyAttributes(node, ['w:type']);
  return ['w:tab', 'w:br', 'w:cr', 'w:softHyphen', 'w:noBreakHyphen'].includes(tag ?? '') &&
    hasOnlyAttributes(node, []);
}

function readBoxRun(run: OrderedXmlNode) {
  const children = fields(run);
  const properties = children[0] && getTagName(children[0]) === 'w:rPr' ? children.shift() : undefined;
  const style = properties ? readRunEmphasis(properties) : {};
  if (!style || !children.every(supportedTextPart)) return null;
  const text = collectAcceptedText(children);
  if (!text && Object.keys(style).length) return null;
  return { text, style };
}

function readBoxParagraph(paragraph: OrderedXmlNode, start: number, emphasis: BoxEmphasis[]): string | null {
  let text = '';
  for (const child of fields(paragraph)) {
    const tag = getTagName(child);
    if (['w:proofErr', 'w:pPr'].includes(tag ?? '') && !fields(child).length) continue;
    if (tag !== 'w:r') return null;
    const run = readBoxRun(child);
    if (!run) return null;
    const offset = start + text.length;
    if (Object.keys(run.style).length) {
      emphasis.push({ startUtf16: offset, endUtf16: offset + run.text.length, ...run.style });
    }
    text += run.text;
  }
  return text;
}

function getBoxContent(node: OrderedXmlNode): BoxContent | null {
  const children = fields(node);
  if (!children.length || children.length > 512) return null;
  const paragraphs: string[] = [];
  const emphasis: BoxEmphasis[] = [];
  let start = 0;
  for (const child of children) {
    if (getTagName(child) !== 'w:p') return null;
    const text = readBoxParagraph(child, start, emphasis);
    if (text === null) return null;
    paragraphs.push(text);
    start += text.length + 1;
  }
  return { paragraphs, emphasis };
}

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
    nativeLayoutRepresentable: supportedNativeLayout(scope, node),
    paragraphCount: paragraphs.length,
    contentSha256: digest(JSON.stringify(texts)),
    structureSha256: digest(JSON.stringify(node)),
  };
}

function descendScope(node: OrderedXmlNode, scope: BoxScope, state: InventoryState): BoxScope {
  switch (getTagName(node)) {
    case 'w:drawing': return { ...scope, drawing: node };
    case 'wp:anchor':
    case 'wp:inline': return { ...scope, anchor: node };
    case 'wps:wsp': return { ...scope, shape: node };
    case 'mc:AlternateContent': return { ...scope, alternative: ++state.alternatives };
    case 'mc:Choice': return { ...scope, variant: 'choice' };
    case 'mc:Fallback': return { ...scope, variant: 'fallback' };
    default: return scope;
  }
}

type InventoryState = {
  rows: InventoryRow[];
  contents: Array<BoxContent | null>;
  alternatives: number;
  omitted: number;
};

function recordBox(node: OrderedXmlNode, scope: BoxScope, state: InventoryState) {
  if (state.rows.length >= MAX_BOXES) {
    state.omitted++;
    return;
  }
  state.rows.push(describeBox(node, scope, state.rows.length + 1));
  state.contents.push(getBoxContent(node));
}

function scanBoxes(root: OrderedXmlNode, scope: BoxScope, state: InventoryState): void {
  const stack = [{ node: root, scope }];
  while (stack.length) {
    const frame = stack.pop()!;
    if (getTagName(frame.node) === 'w:txbxContent') recordBox(frame.node, frame.scope, state);
    const childScope = descendScope(frame.node, frame.scope, state);
    const children = getChildren(frame.node);
    for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i]!, scope: childScope });
  }
}

const RUN_LAYOUT_METADATA = new Set(['w:rPr', 'w:lastRenderedPageBreak', 'w:footnoteReference', 'w:endnoteReference']);
const PARAGRAPH_LAYOUT_METADATA = new Set(['w:pPr', 'w:bookmarkStart', 'w:bookmarkEnd', 'w:proofErr']);
const BODY_TEXT_PARTS = new Set(['w:t', 'w:tab', 'w:ptab', 'w:br', 'w:cr', 'w:softHyphen', 'w:noBreakHyphen']);
const DRAWING_PARTS = new Set(['w:drawing', 'w:pict']);

function isTextBoxFallback(branch: OrderedXmlNode) {
  const pict = onlyChild(branch, 'w:pict');
  if (!pict) return false;
  if (onlyChild(pict, 'w:txbxContent')) return true;
  // The legacy branch is a duplicate, not a place to discard sibling shapes or extra prose.
  const shape = onlyChild(pict, 'v:shape') ?? onlyChild(pict, 'v:rect');
  const textBox = shape && onlyChild(shape, 'v:textbox');
  return Boolean(textBox && onlyChild(textBox, 'w:txbxContent'));
}

function isDrawingOnly(node: OrderedXmlNode, tag: string) {
  if (DRAWING_PARTS.has(tag)) return true;
  if (tag !== 'mc:AlternateContent') return false;
  const branches = fields(node);
  if (branches.length !== 2) return false;
  const [choice, fallback] = branches;
  if (getTagName(choice) !== 'mc:Choice' || getTagName(fallback) !== 'mc:Fallback') return false;
  return Boolean(onlyChild(choice, 'w:drawing')) && isTextBoxFallback(fallback);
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
      anchor = anchor === null ? null : anchor + collectAcceptedText([part]).length;
      continue;
    }
    if (!isDrawingOnly(part, name)) anchor = null;
    scanBoxes(part, { ...scope, bodyAnchorUtf16: anchor }, state);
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

export function readWordTextBoxSources(parts: ReadonlyMap<string, string>) {
  const state: InventoryState = { rows: [], contents: [], alternatives: 0, omitted: 0 };
  for (const [part, xml] of parts) {
    if (!/txbxContent/.test(xml)) continue;
    const scope: BoxScope = {
      part, bodyPosition: null, bodyAnchorUtf16: null, alternative: null,
      variant: 'direct', anchor: null, shape: null, drawing: null,
    };
    if (part === MAIN) scanMainBody(parts, state, scope);
    else scanAuxiliaryBoxes(part, xml, scope, state);
  }
  return { rows: state.rows, contents: state.contents, omitted: state.omitted };
}

export function inventoryWordTextBoxes(parts: ReadonlyMap<string, string>) {
  const { rows, omitted } = readWordTextBoxSources(parts);
  return { rows, omitted };
}
