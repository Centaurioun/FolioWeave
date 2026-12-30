import { XMLBuilder, XMLValidator } from 'fast-xml-parser';
import {
  assertXmlSafeNoEntities,
  createSafeXmlParser,
} from '../../xml-security-gate.ts';
import type { ComposeIdmlParagraph } from '../index.ts';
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
      if (entity === 'lt') return '<';
      if (entity === 'gt') return '>';
      if (entity === 'quot') return '"';
      if (entity === 'apos') return "'";
      if (entity === 'amp') return '&';
      if (entity.startsWith('#x')) {
        const cp = Number.parseInt(entity.slice(2), 16);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
      }
      if (entity.startsWith('#')) {
        const cp = Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
      }
      return match;
    }
  );
}

export function getOrderedTagName(node: OrderedXmlNode): string | null {
  for (const key of Object.keys(node)) {
    if (key !== ':@' && key !== '#text' && key !== '__cdata' && key !== '__comment') {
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
    const propertyNode = properties[0]!;
    const propertyTag = getOrderedTagName(propertyNode)!;
    const propertyChildren = getOrderedChildren(propertyNode, propertyTag);
    const geometryIndexes = propertyChildren.flatMap((child, index) => {
      const tag = getOrderedTagName(child);
      return tag !== null && getLocalName(tag) === 'PathGeometry' ? [index] : [];
    });
    if (geometryIndexes.length > 1) throw new Error('TextFrame has ambiguous PathGeometry nodes.');
    if (geometryIndexes.length === 1) propertyChildren[geometryIndexes[0]!] = buildPathGeometry(geometry.pathBounds);
    else propertyChildren.push(buildPathGeometry(geometry.pathBounds));
    propertyNode[propertyTag] = propertyChildren;
  }
  frameNode[frameTag] = frameChildren;
}

export function normalizeParagraphs(
  paragraphs: Array<string | ComposeIdmlParagraph>,
  paragraphStyleId?: string,
  characterStyleId?: string
): ComposeIdmlParagraph[] {
  if (!Array.isArray(paragraphs) || paragraphs.length === 0) {
    throw new Error('Paragraphs must be a non-empty ordered array.');
  }
  const normalized = paragraphs.map((item): ComposeIdmlParagraph => {
    if (typeof item === 'string') {
      if (!paragraphStyleId) {
        throw new Error('paragraphStyleId is required when paragraphs are strings.');
      }
      return { text: item, paragraphStyleId, characterStyleId };
    }
    if (!item || typeof item !== 'object' || typeof item.text !== 'string' || !item.paragraphStyleId) {
      throw new Error('Mapped paragraphs require text and paragraphStyleId.');
    }
    const characterRuns = item.characterRuns?.map((run) => ({
      text: run.text,
      ...(run.characterStyleId !== undefined ? { characterStyleId: run.characterStyleId } : {}),
    }));
    if (characterRuns && (
      characterRuns.length === 0 || characterRuns.some((run) =>
        typeof run.text !== 'string' ||
        (run.characterStyleId !== undefined && (typeof run.characterStyleId !== 'string' || run.characterStyleId.trim().length === 0))
      ) ||
      characterRuns.map((run) => run.text).join('') !== item.text
    )) {
      throw new Error('Character-style runs must be a non-empty ordered partition of paragraph text.');
    }
    return {
      text: item.text,
      paragraphStyleId: item.paragraphStyleId,
      characterStyleId: item.characterStyleId ?? characterStyleId,
      ...(characterRuns ? { characterRuns } : {}),
    };
  });
  if (normalized.some(({ text }) => /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text))) {
    throw new Error('Text contains XML-invalid control characters.');
  }
  return normalized;
}

/**
 * Extract ordered paragraph text and applied styles from an IDML Story XML
 * string without normalizing Unicode codepoints (no NFC/NFD rewriting) and
 * without trimming whitespace.
 */
export function extractStoryParagraphsFromXml(storyXml: string): Array<{
  text: string;
  paragraphStyleId: string;
  characterStyleId?: string;
  characterRuns?: ComposeIdmlParagraph['characterRuns'];
}> {
  assertXmlSafeNoEntities(storyXml, 'Story.xml');
  const ast = orderedParser.parse<OrderedXmlNode[]>(storyXml, 'Story.xml');

  const findStory = (nodes: OrderedXmlNode[]): OrderedXmlNode | null => {
    for (const node of nodes) {
      const tag = getOrderedTagName(node);
      if (!tag || tag.startsWith('?')) continue;
      if (tag === 'Story') return node;
      const nested = findStory(getOrderedChildren(node, tag));
      if (nested) return nested;
    }
    return null;
  };

  const storyNode = findStory(ast);
  if (!storyNode) {
    throw new Error('Story node missing from Story XML.');
  }
  const storyTag = getOrderedTagName(storyNode)!;
  const paragraphs: Array<{
    text: string;
    paragraphStyleId: string;
    characterStyleId?: string;
    characterRuns?: ComposeIdmlParagraph['characterRuns'];
  }> = [];
  const styleRanges = getOrderedChildren(storyNode, storyTag).filter((child) => {
    const tag = getOrderedTagName(child);
    return tag !== null && getLocalName(tag) === 'ParagraphStyleRange';
  });
  let pending: {
    text: string;
    paragraphStyleId: string;
    characterStyleId?: string;
    characterRuns: NonNullable<ComposeIdmlParagraph['characterRuns']>;
  } | null = null;
  const finishParagraph = (paragraph: NonNullable<typeof pending>) => {
    const { characterRuns, ...base } = paragraph;
    paragraphs.push({
      ...base,
      ...(characterRuns.length > 1 ? { characterRuns } : {}),
    });
  };
  let previousRangeEndedWithBreak = true;

  for (let rangeIndex = 0; rangeIndex < styleRanges.length; rangeIndex++) {
    const child = styleRanges[rangeIndex]!;
    const childTag = getOrderedTagName(child);
    if (!childTag) continue;
    const pStyle = unescapeXmlEntities(child[':@']?.['@_AppliedParagraphStyle'] ?? '');
    if (!previousRangeEndedWithBreak && pending && rangeIndex > 0) {
      throw new Error('ParagraphStyleRange boundary is missing the preceding IDML paragraph <Br/> terminator.');
    }
    if (!pending || previousRangeEndedWithBreak) {
      pending = { text: '', paragraphStyleId: pStyle, characterRuns: [] };
    } else if (pending.paragraphStyleId !== pStyle) {
      throw new Error('ParagraphStyleRange style changed before an IDML paragraph <Br/> terminator.');
    }
    let rangeEndedWithBreak = false;

    for (const cr of getOrderedChildren(child, childTag)) {
      const crTag = getOrderedTagName(cr);
      if (!crTag || getLocalName(crTag) !== 'CharacterStyleRange') continue;
      const cStyle = cr[':@']?.['@_AppliedCharacterStyle'];
      for (const contentNode of getOrderedChildren(cr, crTag)) {
        const contentTag = getOrderedTagName(contentNode);
        if (!contentTag) continue;
        const local = getLocalName(contentTag);
        if (local === 'Content') {
          for (const inner of getOrderedChildren(contentNode, contentTag)) {
            if ('#text' in inner && typeof inner['#text'] === 'string') {
              const decodedText = unescapeXmlEntities(inner['#text']);
              pending.text += decodedText;
              const decodedStyle = cStyle ? unescapeXmlEntities(cStyle) : undefined;
              if (pending.characterStyleId === undefined && decodedStyle) pending.characterStyleId = decodedStyle;
              const lastRun = pending.characterRuns[pending.characterRuns.length - 1];
              if (lastRun && lastRun.characterStyleId === decodedStyle) lastRun.text += decodedText;
              else pending.characterRuns.push({
                text: decodedText,
                ...(decodedStyle ? { characterStyleId: decodedStyle } : {}),
              });
              if (pending.characterRuns.length === 1 && !decodedStyle && pending.characterStyleId) {
                pending.characterRuns[0]!.characterStyleId = pending.characterStyleId;
              }
              rangeEndedWithBreak = false;
            }
          }
        } else if (local === 'Br') {
          finishParagraph(pending);
          pending = { text: '', paragraphStyleId: pStyle, characterRuns: [] };
          rangeEndedWithBreak = true;
        }
      }
    }
    previousRangeEndedWithBreak = rangeEndedWithBreak;
    if (!rangeEndedWithBreak) pending.paragraphStyleId = pStyle;
  }

  if (pending && styleRanges.length > 0) finishParagraph(pending);

  return paragraphs;
}

export function verifyStoryRoundTrip(
  updatedStoryXml: string,
  paragraphs: ComposeIdmlParagraph[]
): ReturnType<typeof extractStoryParagraphsFromXml> {
  const extractedParagraphs = extractStoryParagraphsFromXml(updatedStoryXml);
  if (extractedParagraphs.length !== paragraphs.length) {
    throw new Error(
      `Story round-trip paragraph count mismatch: expected ${paragraphs.length}, got ${extractedParagraphs.length}.`
    );
  }
  const compact = (runs: Array<{ text: string; characterStyleId?: string }>) =>
    runs.reduce<Array<{ text: string; characterStyleId?: string }>>((out, run) => {
      const last = out[out.length - 1];
      if (last && last.characterStyleId === run.characterStyleId) last.text += run.text;
      else out.push({ ...run });
      return out;
    }, []);

  for (let i = 0; i < paragraphs.length; i++) {
    const expectedText = paragraphs[i]!.text.replace(/\r\n?|\n/g, '\u2028');
    if (extractedParagraphs[i]!.text !== expectedText) {
      throw new Error(`Story round-trip text mismatch at paragraph ${i}.`);
    }
    if (extractedParagraphs[i]!.paragraphStyleId !== paragraphs[i]!.paragraphStyleId) {
      throw new Error(
        `Paragraph style substitution detected at paragraph ${i}: expected "${paragraphs[i]!.paragraphStyleId}", got "${extractedParagraphs[i]!.paragraphStyleId}".`
      );
    }
    if (
      paragraphs[i]!.characterStyleId !== undefined &&
      extractedParagraphs[i]!.characterStyleId !== paragraphs[i]!.characterStyleId
    ) {
      throw new Error(
        `Character style substitution detected at paragraph ${i}: expected "${paragraphs[i]!.characterStyleId}", got "${extractedParagraphs[i]!.characterStyleId}".`
      );
    }
    if (paragraphs[i]!.characterRuns) {
      const expectedRuns = paragraphs[i]!.characterRuns!.map((run) => ({
        text: run.text.replace(/\r\n?|\n/g, '\u2028'),
        characterStyleId: run.characterStyleId ?? paragraphs[i]!.characterStyleId,
      }));
      const actualRuns = extractedParagraphs[i]!.characterRuns ?? [{
        text: extractedParagraphs[i]!.text,
        characterStyleId: extractedParagraphs[i]!.characterStyleId,
      }];
      if (JSON.stringify(compact(expectedRuns)) !== JSON.stringify(compact(actualRuns))) {
        throw new Error(`Character-style run substitution detected at paragraph ${i}.`);
      }
    }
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
        ':@': {
          '@_TextColumnCount': String(columnCount),
        },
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
  frameNodes: OrderedXmlNode[]
): string {
  const spreadAst: OrderedXmlNode[] = [
    {
      '?xml': [],
      ':@': {
        '@_version': '1.0',
        '@_encoding': 'UTF-8',
        '@_standalone': 'yes',
      },
    },
    {
      'idPkg:Spread': [
        {
          Spread: [...pageNodes, ...frameNodes],
          ':@': {
            '@_Self': escapeXml(spreadId),
          },
        },
      ],
      ':@': {
        '@_xmlns:idPkg': 'http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging',
        '@_DOMVersion': escapeXml(domVersion),
      },
    },
  ];
  const xml = orderedBuilder.build(spreadAst);
  const validation = XMLValidator.validate(xml, { allowBooleanAttributes: false });
  if (validation !== true) {
    throw new Error(`Generated Spread XML failed validation: ${validation.err.msg}`);
  }
  return xml;
}

export function updateSpreadXml(
  sourceXml: string,
  updates: SpreadFrameUpdate[],
  newPages: OrderedXmlNode[],
  newFrames: OrderedXmlNode[]
): string {
  assertXmlSafeNoEntities(sourceXml, 'Spread.xml');
  const validation = XMLValidator.validate(sourceXml, { allowBooleanAttributes: false });
  if (validation !== true) {
    throw new Error(`Source Spread XML is malformed: ${validation.err.msg}`);
  }
  const ast = orderedParser.parse<OrderedXmlNode[]>(sourceXml, 'Spread.xml');
  const updateMap = new Map(updates.map((u) => [u.frameId, u]));
  const appliedIds = new Set<string>();

  const findSpreadNode = (nodes: OrderedXmlNode[]): OrderedXmlNode | null => {
    for (const node of nodes) {
      const tag = getOrderedTagName(node);
      if (!tag || tag.startsWith('?')) continue;
      if (tag === 'Spread') return node;
      const nested = findSpreadNode(getOrderedChildren(node, tag));
      if (nested) return nested;
    }
    return null;
  };

  const patchFrames = (nodes: OrderedXmlNode[]): void => {
    for (const node of nodes) {
      const tag = getOrderedTagName(node);
      if (!tag || tag.startsWith('?')) continue;
      if (getLocalName(tag) === 'TextFrame') {
        const selfId = node[':@']?.['@_Self'];
        if (selfId && updateMap.has(selfId)) {
          const upd = updateMap.get(selfId)!;
          node[':@'] = {
            ...(node[':@'] ?? {}),
            '@_PreviousTextFrame': escapeXml(upd.prevFrameId),
            '@_NextTextFrame': escapeXml(upd.nextFrameId),
          };
          if (upd.geometry) replacePathGeometry(node, upd.geometry);
          appliedIds.add(selfId);
        }
      }
      patchFrames(getOrderedChildren(node, tag));
    }
  };

  const spreadNode = findSpreadNode(ast);
  if (!spreadNode) {
    throw new Error('Spread element missing from Spread XML.');
  }
  patchFrames(ast);

  for (const frameId of updateMap.keys()) {
    if (!appliedIds.has(frameId)) {
      throw new Error(`Failed to locate existing TextFrame "${frameId}" in Spread XML.`);
    }
  }

  if (newPages.length > 0 || newFrames.length > 0) {
    const spreadTag = getOrderedTagName(spreadNode)!;
    const children = getOrderedChildren(spreadNode, spreadTag);
    spreadNode[spreadTag] = [...children, ...newPages, ...newFrames];
  }

  const built = orderedBuilder.build(ast);
  const builtValidation = XMLValidator.validate(built, { allowBooleanAttributes: false });
  if (builtValidation !== true) {
    throw new Error(`Updated Spread XML failed validation: ${builtValidation.err.msg}`);
  }
  return built;
}

function extractRegisteredSpreadPaths(children: OrderedXmlNode[]): Set<string> {
  const registered = new Set<string>();
  for (const child of children) {
    if (getOrderedTagName(child) === 'idPkg:Spread') {
      const src = child[':@']?.['@_src'];
      if (typeof src === 'string' && src.length > 0) {
        registered.add(unescapeXmlEntities(src));
      }
    }
  }
  return registered;
}

export function registerSpreadsInDesignMap(
  designMapXml: string,
  addedSpreadPaths: string[],
  existingTargetSpreadPaths: string[]
): { xml: string; domVersion: string } {
  assertXmlSafeNoEntities(designMapXml, 'designmap.xml');
  const validation = XMLValidator.validate(designMapXml, { allowBooleanAttributes: false });
  if (validation !== true) {
    throw new Error(`designmap.xml is malformed: ${validation.err.msg}`);
  }
  const ast = orderedParser.parse<OrderedXmlNode[]>(designMapXml, 'designmap.xml');
  const docNode = ast.find((n) => getOrderedTagName(n) === 'Document');
  if (!docNode) {
    throw new Error('Document root element missing from designmap.xml.');
  }
  const domVersion = docNode[':@']?.['@_DOMVersion'] ?? '19.0';
  const children = getOrderedChildren(docNode, 'Document');
  const registeredSpreads = extractRegisteredSpreadPaths(children);

  for (const existingPath of existingTargetSpreadPaths) {
    if (!registeredSpreads.has(existingPath)) {
      throw new Error(
        `Target spread "${existingPath}" is not registered via <idPkg:Spread src="..."/> in designmap.xml.`
      );
    }
  }

  if (addedSpreadPaths.length === 0) {
    return { xml: designMapXml, domVersion };
  }

  let lastSpreadIdx = -1;
  let firstStoryIdx = -1;
  for (let i = 0; i < children.length; i++) {
    const tag = getOrderedTagName(children[i]!);
    if (tag === 'idPkg:Spread') lastSpreadIdx = i;
    if (tag === 'idPkg:Story' && firstStoryIdx === -1) firstStoryIdx = i;
  }

  const insertAt =
    lastSpreadIdx >= 0
      ? lastSpreadIdx + 1
      : firstStoryIdx >= 0
      ? firstStoryIdx
      : children.length;

  const newSpreadRefs: OrderedXmlNode[] = addedSpreadPaths.map((spreadPath) => ({
    'idPkg:Spread': [],
    ':@': {
      '@_src': escapeXml(spreadPath),
    },
  }));

  docNode['Document'] = [
    ...children.slice(0, insertAt),
    ...newSpreadRefs,
    ...children.slice(insertAt),
  ];

  const built = orderedBuilder.build(ast);
  const builtValidation = XMLValidator.validate(built, { allowBooleanAttributes: false });
  if (builtValidation !== true) {
    throw new Error(`Updated designmap.xml failed validation: ${builtValidation.err.msg}`);
  }

  const outAst = orderedParser.parse<OrderedXmlNode[]>(built, 'designmap.xml');
  const outDocNode = outAst.find((n) => getOrderedTagName(n) === 'Document');
  const outRegistered = outDocNode
    ? extractRegisteredSpreadPaths(getOrderedChildren(outDocNode, 'Document'))
    : new Set<string>();
  for (const requiredPath of [...existingTargetSpreadPaths, ...addedSpreadPaths]) {
    if (!outRegistered.has(requiredPath)) {
      throw new Error(
        `Output designmap.xml is missing <idPkg:Spread src="${requiredPath}"/> registration.`
      );
    }
  }

  return { xml: built, domVersion };
}
