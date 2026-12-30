import { XMLBuilder, XMLValidator } from 'fast-xml-parser';
import {
  assertXmlSafeNoEntities,
  createSafeXmlParser,
} from '../../xml-security-gate.ts';
import type { ComposeIdmlParagraph } from '../index.ts';
import { normalizeIdmlStyleId } from '../r10/story-xml-guards.ts';
import {
  buildNativeFrameGeometry,
  formatBounds,
} from './geometry.ts';
import type {
  GeometricBoundsTuple,
  MultiFrameSlotSpec,
  NativeFrameGeometry,
  OrderedXmlNode,
  SpreadFrameUpdate,
} from './types.ts';
import {
  assertRoundTripParagraphMatches,
  extractParagraphStyleRange,
  findDesignMapSpreadInsertIndex,
  findElementByTag,
  finishExtractedParagraph,
  normalizeSingleParagraph,
  patchSpreadTextFrames,
  type ExtractedStoryParagraph,
} from './neon106/xml-emission-helpers.ts';

const orderedParser = createSafeXmlParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  preserveOrder: true,
  trimValues: false,
  parseTagValue: false,
  cdataPropName: '__cdata',
  commentPropName: '__comment',
  ignorePiTags: false,
});

const orderedBuilder = new XMLBuilder({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  preserveOrder: true,
  processEntities: false,
  cdataPropName: '__cdata',
  commentPropName: '__comment',
  suppressEmptyNode: true,
});

const NAMED_XML_ENTITIES: Record<string, string> = {
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  amp: '&',
};

const NON_ELEMENT_NODE_KEYS = new Set([':@', '#text', '__cdata', '__comment']);

interface PendingExtractedParagraph {
  text: string;
  paragraphStyleId: string;
  characterStyleId?: string;
  characterRuns: NonNullable<ComposeIdmlParagraph['characterRuns']>;
}

interface ParagraphExtractionCursor {
  pending: PendingExtractedParagraph | null;
  previousRangeEndedWithBreak: boolean;
  paragraphs: ExtractedStoryParagraph[];
}

function validateXmlOrThrow(xml: string, errorPrefix: string): void {
  const validation = XMLValidator.validate(xml, { allowBooleanAttributes: false });
  if (validation !== true) {
    throw new Error(`${errorPrefix}: ${validation.err.msg}`);
  }
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function unescapeXmlEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|quot|apos|amp);/g,
    (match, entity: string) => {
      const named = NAMED_XML_ENTITIES[entity];
      if (named !== undefined) return named;
      if (entity.startsWith('#x')) {
        const cp = Number.parseInt(entity.slice(2), 16);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
      }
      if (entity.startsWith('#')) {
        const cp = Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
      }
      return match;
    },
  );
}

export function getOrderedTagName(node: OrderedXmlNode): string | null {
  for (const key of Object.keys(node)) {
    if (!NON_ELEMENT_NODE_KEYS.has(key)) {
      return key;
    }
  }
  return null;
}

export function getLocalName(tagName: string): string {
  const colonIdx = tagName.indexOf(':');
  return colonIdx >= 0 ? tagName.slice(colonIdx + 1) : tagName;
}

export function getOrderedChildren(node: OrderedXmlNode, tagName: string): OrderedXmlNode[] {
  const value = node[tagName];
  return Array.isArray(value) ? (value as OrderedXmlNode[]) : [];
}

export function buildPathGeometry(bounds: GeometricBoundsTuple): OrderedXmlNode {
  const [top, left, bottom, right] = bounds;
  const points = [[left, top], [left, bottom], [right, bottom], [right, top]].map(([x, y]) => {
    const point = `${Number(x!.toFixed(6))} ${Number(y!.toFixed(6))}`;
    return {
      PathPointType: [],
      ':@': { '@_Anchor': point, '@_LeftDirection': point, '@_RightDirection': point },
    };
  });
  return {
    PathGeometry: [
      {
        GeometryPathType: [{ PathPointArray: points }],
        ':@': { '@_PathOpen': 'false' },
      },
    ],
  };
}

function upsertPathGeometryInProperties(
  propertyNode: OrderedXmlNode,
  pathBounds: GeometricBoundsTuple,
): void {
  const propertyTag = getOrderedTagName(propertyNode)!;
  const propertyChildren = getOrderedChildren(propertyNode, propertyTag);
  const geometryIndexes = propertyChildren.flatMap((child, index) => {
    const tag = getOrderedTagName(child);
    return tag !== null && getLocalName(tag) === 'PathGeometry' ? [index] : [];
  });
  if (geometryIndexes.length > 1) throw new Error('TextFrame has ambiguous PathGeometry nodes.');
  const geometryNode = buildPathGeometry(pathBounds);
  if (geometryIndexes.length === 1) propertyChildren[geometryIndexes[0]!] = geometryNode;
  else propertyChildren.push(geometryNode);
  propertyNode[propertyTag] = propertyChildren;
}

export function replacePathGeometry(frameNode: OrderedXmlNode, geometry: NativeFrameGeometry): void {
  const frameTag = getOrderedTagName(frameNode);
  if (!frameTag) throw new Error('TextFrame XML node has no element tag.');
  frameNode[':@'] = {
    ...(frameNode[':@'] ?? {}),
    '@_GeometricBounds': formatBounds(geometry.geometricBounds),
    '@_ItemTransform': geometry.itemTransform,
  };
  const frameChildren = getOrderedChildren(frameNode, frameTag);
  const properties = frameChildren.filter((child) => {
    const tag = getOrderedTagName(child);
    return tag !== null && getLocalName(tag) === 'Properties';
  });
  if (properties.length > 1) throw new Error('TextFrame has ambiguous Properties nodes.');
  if (properties.length === 0) {
    frameChildren.push({ Properties: [buildPathGeometry(geometry.pathBounds)] });
  } else {
    upsertPathGeometryInProperties(properties[0]!, geometry.pathBounds);
  }
  frameNode[frameTag] = frameChildren;
}

export function normalizeParagraphs(
  paragraphs: Array<string | ComposeIdmlParagraph>,
  paragraphStyleId?: string,
  characterStyleId?: string,
): ComposeIdmlParagraph[] {
  if (!Array.isArray(paragraphs) || paragraphs.length === 0) {
    throw new Error('Paragraphs must be a non-empty ordered array.');
  }
  const normalized = paragraphs.map((item) =>
    normalizeSingleParagraph(item, paragraphStyleId, characterStyleId),
  );
  if (normalized.some(({ text }) => /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text))) {
    throw new Error('Text contains XML-invalid control characters.');
  }
  return normalized;
}

function collectParagraphStyleRanges(storyNode: OrderedXmlNode): OrderedXmlNode[] {
  const storyTag = getOrderedTagName(storyNode)!;
  return getOrderedChildren(storyNode, storyTag).filter((child) => {
    const tag = getOrderedTagName(child);
    return tag !== null && getLocalName(tag) === 'ParagraphStyleRange';
  });
}

function preparePendingParagraphForRange(
  cursor: ParagraphExtractionCursor,
  pStyle: string,
  rangeIndex: number,
): PendingExtractedParagraph {
  if (!cursor.pending || cursor.previousRangeEndedWithBreak) {
    return { text: '', paragraphStyleId: pStyle, characterRuns: [] };
  }
  if (rangeIndex > 0) {
    throw new Error('ParagraphStyleRange boundary is missing the preceding IDML paragraph <Br/> terminator.');
  }
  if (cursor.pending.paragraphStyleId !== pStyle) {
    throw new Error('ParagraphStyleRange style changed before an IDML paragraph <Br/> terminator.');
  }
  return cursor.pending;
}

function processParagraphStyleRangeNode(
  cursor: ParagraphExtractionCursor,
  child: OrderedXmlNode,
  rangeIndex: number,
): void {
  const childTag = getOrderedTagName(child);
  if (!childTag) return;
  const pStyle = normalizeIdmlStyleId(child[':@']?.['@_AppliedParagraphStyle'] ?? '');
  const pending = preparePendingParagraphForRange(cursor, pStyle, rangeIndex);
  const step = extractParagraphStyleRange({
    child,
    childTag,
    pStyle,
    pending,
    paragraphs: cursor.paragraphs,
  });
  cursor.pending = step.pending;
  cursor.previousRangeEndedWithBreak = step.endedWithBreak;
  if (!step.endedWithBreak) cursor.pending.paragraphStyleId = pStyle;
}

/**
 * Extract ordered paragraph text and applied styles from an IDML Story XML
 * string without normalizing Unicode codepoints (no NFC/NFD rewriting) and
 * without trimming whitespace.
 */
export function extractStoryParagraphsFromXml(storyXml: string): ExtractedStoryParagraph[] {
  assertXmlSafeNoEntities(storyXml, 'Story.xml');
  const ast = orderedParser.parse<OrderedXmlNode[]>(storyXml, 'Story.xml');
  const storyNode = findElementByTag(ast, 'Story');
  if (!storyNode) {
    throw new Error('Story node missing from Story XML.');
  }
  const styleRanges = collectParagraphStyleRanges(storyNode);
  const cursor: ParagraphExtractionCursor = {
    pending: null,
    previousRangeEndedWithBreak: true,
    paragraphs: [],
  };

  for (let rangeIndex = 0; rangeIndex < styleRanges.length; rangeIndex++) {
    processParagraphStyleRangeNode(cursor, styleRanges[rangeIndex]!, rangeIndex);
  }
  if (cursor.pending && styleRanges.length > 0) {
    finishExtractedParagraph(cursor.pending, cursor.paragraphs);
  }
  return cursor.paragraphs;
}

export function verifyStoryRoundTrip(
  updatedStoryXml: string,
  paragraphs: ComposeIdmlParagraph[],
): ReturnType<typeof extractStoryParagraphsFromXml> {
  const extractedParagraphs = extractStoryParagraphsFromXml(updatedStoryXml);
  if (extractedParagraphs.length !== paragraphs.length) {
    throw new Error(
      `Story round-trip paragraph count mismatch: expected ${paragraphs.length}, got ${extractedParagraphs.length}.`,
    );
  }
  for (let i = 0; i < paragraphs.length; i++) {
    assertRoundTripParagraphMatches(paragraphs[i]!, extractedParagraphs[i]!, i);
  }
  return extractedParagraphs;
}

export function buildTextFrameNode(
  slot: MultiFrameSlotSpec,
  storyId: string,
  prevFrameId: string,
  nextFrameId: string,
  pageTransformRaw: unknown,
): OrderedXmlNode {
  const geometry = buildNativeFrameGeometry(slot, pageTransformRaw);
  const columnCount = slot.columnCount ?? 1;
  if (!Number.isInteger(columnCount) || columnCount < 1) {
    throw new Error(`Invalid columnCount for frame ${slot.frameId}: ${columnCount}`);
  }
  const node: OrderedXmlNode = {
    TextFrame: [
      {
        TextFramePreference: [],
        ':@': { '@_TextColumnCount': String(columnCount) },
      },
    ],
    ':@': {
      '@_Self': escapeXml(slot.frameId),
      '@_ParentStory': escapeXml(storyId),
      '@_PreviousTextFrame': escapeXml(prevFrameId),
      '@_NextTextFrame': escapeXml(nextFrameId),
      '@_Name': escapeXml(slot.name ?? slot.frameId),
      '@_Visible': 'true',
      '@_GeometricBounds': formatBounds(geometry.geometricBounds),
      '@_ItemTransform': geometry.itemTransform,
    },
  };
  replacePathGeometry(node, geometry);
  return node;
}

export function buildPageNode(slot: MultiFrameSlotSpec): OrderedXmlNode {
  const bounds = formatBounds(slot.pageBounds!);
  return {
    Page: [],
    ':@': {
      '@_Self': escapeXml(slot.pageId),
      '@_Name': escapeXml(slot.pageName ?? slot.pageId),
      '@_AppliedMaster': 'n',
      '@_GeometricBounds': bounds,
      '@_ItemTransform': '1 0 0 1 0 0',
    },
  };
}

export function buildNewSpreadXml(
  spreadId: string,
  domVersion: string,
  pageNodes: OrderedXmlNode[],
  frameNodes: OrderedXmlNode[],
): string {
  const spreadAst: OrderedXmlNode[] = [
    {
      '?xml': [],
      ':@': { '@_version': '1.0', '@_encoding': 'UTF-8', '@_standalone': 'yes' },
    },
    {
      'idPkg:Spread': [
        {
          Spread: [...pageNodes, ...frameNodes],
          ':@': { '@_Self': escapeXml(spreadId) },
        },
      ],
      ':@': {
        '@_xmlns:idPkg': 'http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging',
        '@_DOMVersion': escapeXml(domVersion),
      },
    },
  ];
  const xml = orderedBuilder.build(spreadAst);
  validateXmlOrThrow(xml, 'Generated Spread XML failed validation');
  return xml;
}

function assertAllFrameUpdatesApplied(
  updateMap: ReadonlyMap<string, SpreadFrameUpdate>,
  appliedIds: ReadonlySet<string>,
): void {
  for (const frameId of updateMap.keys()) {
    if (!appliedIds.has(frameId)) {
      throw new Error(`Failed to locate existing TextFrame "${frameId}" in Spread XML.`);
    }
  }
}

function appendSpreadChildren(
  spreadNode: OrderedXmlNode,
  newPages: OrderedXmlNode[],
  newFrames: OrderedXmlNode[],
): void {
  if (newPages.length === 0 && newFrames.length === 0) return;
  const spreadTag = getOrderedTagName(spreadNode)!;
  spreadNode[spreadTag] = [...getOrderedChildren(spreadNode, spreadTag), ...newPages, ...newFrames];
}

export function updateSpreadXml(
  sourceXml: string,
  updates: SpreadFrameUpdate[],
  newPages: OrderedXmlNode[],
  newFrames: OrderedXmlNode[],
): string {
  assertXmlSafeNoEntities(sourceXml, 'Spread.xml');
  validateXmlOrThrow(sourceXml, 'Source Spread XML is malformed');
  const ast = orderedParser.parse<OrderedXmlNode[]>(sourceXml, 'Spread.xml');
  const updateMap = new Map(updates.map((u) => [u.frameId, u]));
  const appliedIds = new Set<string>();

  const spreadNode = findElementByTag(ast, 'Spread');
  if (!spreadNode) {
    throw new Error('Spread element missing from Spread XML.');
  }
  patchSpreadTextFrames(ast, updateMap, appliedIds);
  assertAllFrameUpdatesApplied(updateMap, appliedIds);
  appendSpreadChildren(spreadNode, newPages, newFrames);

  const built = orderedBuilder.build(ast);
  validateXmlOrThrow(built, 'Updated Spread XML failed validation');
  return built;
}

function extractRegisteredSpreadPaths(children: OrderedXmlNode[]): Set<string> {
  const registered = new Set<string>();
  for (const child of children) {
    if (getOrderedTagName(child) !== 'idPkg:Spread') continue;
    const src = child[':@']?.['@_src'];
    if (typeof src === 'string' && src.length > 0) {
      registered.add(unescapeXmlEntities(src));
    }
  }
  return registered;
}

function assertSpreadsRegistered(
  registered: ReadonlySet<string>,
  requiredPaths: readonly string[],
  errorBuilder: (spreadPath: string) => string,
): void {
  for (const requiredPath of requiredPaths) {
    if (!registered.has(requiredPath)) {
      throw new Error(errorBuilder(requiredPath));
    }
  }
}

function findDocumentRootOrThrow(ast: OrderedXmlNode[]): OrderedXmlNode {
  const docNode = ast.find((n) => getOrderedTagName(n) === 'Document');
  if (!docNode) {
    throw new Error('Document root element missing from designmap.xml.');
  }
  return docNode;
}

function verifyOutputDesignMapRegistrations(
  builtXml: string,
  expectedPaths: readonly string[],
): void {
  const outAst = orderedParser.parse<OrderedXmlNode[]>(builtXml, 'designmap.xml');
  const outDocNode = outAst.find((n) => getOrderedTagName(n) === 'Document');
  const outRegistered = outDocNode
    ? extractRegisteredSpreadPaths(getOrderedChildren(outDocNode, 'Document'))
    : new Set<string>();
  assertSpreadsRegistered(
    outRegistered,
    expectedPaths,
    (p) => `Output designmap.xml is missing <idPkg:Spread src="${p}"/> registration.`,
  );
}

export function registerSpreadsInDesignMap(
  designMapXml: string,
  addedSpreadPaths: string[],
  existingTargetSpreadPaths: string[],
): { xml: string; domVersion: string } {
  assertXmlSafeNoEntities(designMapXml, 'designmap.xml');
  validateXmlOrThrow(designMapXml, 'designmap.xml is malformed');
  const ast = orderedParser.parse<OrderedXmlNode[]>(designMapXml, 'designmap.xml');
  const docNode = findDocumentRootOrThrow(ast);
  const domVersion = docNode[':@']?.['@_DOMVersion'] ?? '19.0';
  const children = getOrderedChildren(docNode, 'Document');
  assertSpreadsRegistered(
    extractRegisteredSpreadPaths(children),
    existingTargetSpreadPaths,
    (p) => `Target spread "${p}" is not registered via <idPkg:Spread src="..."/> in designmap.xml.`,
  );

  if (addedSpreadPaths.length === 0) {
    return { xml: designMapXml, domVersion };
  }

  const insertAt = findDesignMapSpreadInsertIndex(children);
  const newSpreadRefs: OrderedXmlNode[] = addedSpreadPaths.map((spreadPath) => ({
    'idPkg:Spread': [],
    ':@': { '@_src': escapeXml(spreadPath) },
  }));
  docNode['Document'] = [
    ...children.slice(0, insertAt),
    ...newSpreadRefs,
    ...children.slice(insertAt),
  ];

  const built = orderedBuilder.build(ast);
  validateXmlOrThrow(built, 'Updated designmap.xml failed validation');
  verifyOutputDesignMapRegistrations(built, [...existingTargetSpreadPaths, ...addedSpreadPaths]);
  return { xml: built, domVersion };
}
