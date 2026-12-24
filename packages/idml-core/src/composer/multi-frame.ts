import crypto from 'node:crypto';
import JSZip from 'jszip';
import { XMLBuilder, XMLParser, XMLValidator } from 'fast-xml-parser';
import {
  assertXmlSafeNoEntities,
  inspectIdmlBuffer,
  loadAndValidateZipArchive,
  type ZipSecurityLimits,
} from '../index.ts';
import type { IdmlInspectionReport } from '../../../contracts/src/index.ts';
import {
  rewriteStoryXml,
  type ComposeIdmlParagraph,
} from './index.ts';

/**
 * Deterministic multi-frame / multi-page IDML thread composer (Phase A, Ruling 09).
 *
 * Unlike `composeIdmlStories` (which strictly forbids adding entries or changing
 * `referencedByFrameIds`), `composeMultiFrameIdmlPackage` can:
 * - link existing and newly generated `TextFrame` elements into a single
 *   reciprocal `PreviousTextFrame` / `NextTextFrame` chain,
 * - append new `Spreads/Spread_*.xml` files with `Page` + `TextFrame` elements,
 * - register every new spread in `designmap.xml` via `<idPkg:Spread src="..."/>`,
 * - verify allowlisted package diffs, byte-identical `Resources/Styles.xml`,
 *   style-ID preservation, collision-free `Self` IDs, unambiguous page resolution,
 *   and exact Unicode codepoint round-trip extraction.
 *
 * All outputs remain honestly classified as `approximate-structural-idml`
 * (`nativeLayoutVerified: false`, `overset: 'not-measured'`).
 */

const zipLimits: ZipSecurityLimits = {
  archiveLabel: 'IDML',
  maxCompressedBytes: 25 * 1024 * 1024,
  maxUncompressedBytes: 80 * 1024 * 1024,
  maxSingleEntryUncompressedBytes: 25 * 1024 * 1024,
  maxEntries: 1500,
  maxCompressionRatio: 120,
};

const deterministicZipDate = new Date('2000-01-01T00:00:00.000Z');

const SAFE_ID_REGEX = /^[A-Za-z0-9._-]+$/;
const NEW_SPREAD_PATH_REGEX = /^Spreads\/Spread_[A-Za-z0-9._-]+\.xml$/;

export type GeometricBoundsTuple = readonly [top: number, left: number, bottom: number, right: number];

export interface MultiFrameSlotSpec {
  /** Unique `Self` ID for the TextFrame element. */
  frameId: string;
  /** Owning Spread `Self` ID (existing or new). */
  spreadId: string;
  /** Owning Page `Self` ID (existing or new). */
  pageId: string;
  /** Page label/number (required for newly created Page elements). */
  pageName?: string;
  /** IDML bounds `[top, left, bottom, right]` in points (required for new frames). */
  geometricBounds?: GeometricBoundsTuple;
  /** Optional Page bounds `[top, left, bottom, right]` (required for new pages). */
  pageBounds?: GeometricBoundsTuple;
  /** Optional IDML ItemTransform string (defaults to `"1 0 0 1 0 0"`). */
  itemTransform?: string;
  /** Optional human-readable Name attribute for new TextFrame elements. */
  name?: string;
  /** Optional column count for TextFramePreference (default 1). */
  columnCount?: number;
}

export interface AllocateMultiFrameSlotsInput {
  report: IdmlInspectionReport;
  /** Existing ordered frame IDs to keep at the head of the chain (optional). */
  existingFrameIds?: readonly string[];
  /** Number of new continuation frames to allocate. */
  newFrameCount: number;
  /** Spread ID prefix for newly created spreads (default `'fw_spread'`). */
  spreadIdPrefix?: string;
  /** Page ID prefix for newly created pages (default `'fw_page'`). */
  pageIdPrefix?: string;
  /** Frame ID prefix for newly created frames (default `'fw_frame'`). */
  frameIdPrefix?: string;
  /** Template page size & frame bounds used for each generated continuation page/frame. */
  templatePageBounds: GeometricBoundsTuple;
  templateFrameBounds: GeometricBoundsTuple;
  /** Starting page number label for generated pages (default: max numeric page name + 1). */
  startPageNumber?: number;
  /** Number of columns per generated frame (default 1). */
  columnCount?: number;
  /** Whether each generated frame lives on its own new spread/page (default true). */
  oneFramePerNewSpread?: boolean;
}

export interface ComposeMultiFrameIdmlRequest {
  source: Buffer;
  storyId: string;
  paragraphs: Array<string | ComposeIdmlParagraph>;
  paragraphStyleId?: string;
  characterStyleId?: string;
  /** Ordered chain of frames (existing and/or new) for `storyId`. */
  frames: MultiFrameSlotSpec[];
}

export interface ComposeMultiFrameIdmlResult {
  buffer: Buffer;
  sourceSha256: string;
  outputSha256: string;
  changedStoryId: string;
  orderedFrameIds: string[];
  pageIds: string[];
  spreadIds: string[];
  addedSpreadPaths: string[];
  modifiedPaths: string[];
  extractedParagraphs: Array<{
    text: string;
    paragraphStyleId: string;
    characterStyleId?: string;
  }>;
  extractedText: string;
  extractedTextSha256: string;
  storyFlowStatus: 'verified-structural-chain';
  warnings: string[];
  overset: 'not-measured';
  nativeLayoutVerified: false;
  proofLabel: 'approximate-structural-idml';
}

type OrderedXmlNode = Record<string, unknown> & { ':@'?: Record<string, string> };

const orderedParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  preserveOrder: true,
  processEntities: false,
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

function sha256(value: Buffer | string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXmlEntities(value: string): string {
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

function getOrderedTagName(node: OrderedXmlNode): string | null {
  for (const key of Object.keys(node)) {
    if (key !== ':@' && key !== '#text' && key !== '__cdata' && key !== '__comment') {
      return key;
    }
  }
  return null;
}

function getLocalName(tagName: string): string {
  const colonIdx = tagName.indexOf(':');
  return colonIdx >= 0 ? tagName.slice(colonIdx + 1) : tagName;
}

function getOrderedChildren(node: OrderedXmlNode, tagName: string): OrderedXmlNode[] {
  const value = node[tagName];
  return Array.isArray(value) ? (value as OrderedXmlNode[]) : [];
}

function formatBounds(bounds: GeometricBoundsTuple): string {
  const [top, left, bottom, right] = bounds;
  if (
    !bounds.every(Number.isFinite) ||
    bottom <= top ||
    right <= left
  ) {
    throw new Error(`Invalid GeometricBounds: [${bounds.join(', ')}]. Expected finite [top, left, bottom, right] with bottom > top and right > left.`);
  }
  return `${top} ${left} ${bottom} ${right}`;
}

function assertSafeId(id: string, label: string): void {
  if (!id || !SAFE_ID_REGEX.test(id)) {
    throw new Error(`Invalid or unsafe ${label} Self ID: "${id}".`);
  }
}

function normalizeParagraphs(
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
    return {
      text: item.text,
      paragraphStyleId: item.paragraphStyleId,
      characterStyleId: item.characterStyleId ?? characterStyleId,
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
}> {
  assertXmlSafeNoEntities(storyXml, 'Story.xml');
  const ast = orderedParser.parse(storyXml) as OrderedXmlNode[];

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
  const paragraphs: Array<{ text: string; paragraphStyleId: string; characterStyleId?: string }> = [];

  for (const child of getOrderedChildren(storyNode, storyTag)) {
    const childTag = getOrderedTagName(child);
    if (!childTag || getLocalName(childTag) !== 'ParagraphStyleRange') continue;
    const pStyle = unescapeXmlEntities(child[':@']?.['@_AppliedParagraphStyle'] ?? '');
    const chunks: string[] = [];
    let cStyle: string | undefined;

    for (const cr of getOrderedChildren(child, childTag)) {
      const crTag = getOrderedTagName(cr);
      if (!crTag || getLocalName(crTag) !== 'CharacterStyleRange') continue;
      if (cStyle === undefined && cr[':@']?.['@_AppliedCharacterStyle']) {
        cStyle = unescapeXmlEntities(cr[':@']['@_AppliedCharacterStyle']);
      }
      for (const contentNode of getOrderedChildren(cr, crTag)) {
        const contentTag = getOrderedTagName(contentNode);
        if (!contentTag) continue;
        const local = getLocalName(contentTag);
        if (local === 'Content') {
          for (const inner of getOrderedChildren(contentNode, contentTag)) {
            if ('#text' in inner && typeof inner['#text'] === 'string') {
              chunks.push(unescapeXmlEntities(inner['#text']));
            }
          }
        } else if (local === 'Br') {
          chunks.push('\n');
        }
      }
    }

    paragraphs.push({
      text: chunks.join(''),
      paragraphStyleId: pStyle,
      ...(cStyle !== undefined ? { characterStyleId: cStyle } : {}),
    });
  }

  return paragraphs;
}

/**
 * Deterministically allocate collision-free `Spread`, `Page`, and `TextFrame`
 * IDs for a multi-frame / multi-page continuation layout.
 */
export function allocateMultiFrameSlots(input: AllocateMultiFrameSlotsInput): MultiFrameSlotSpec[] {
  if (!Number.isInteger(input.newFrameCount) || input.newFrameCount < 0) {
    throw new Error('newFrameCount must be a non-negative integer.');
  }
  const existingFrameIds = input.existingFrameIds ?? [];
  const usedSpreadIds = new Set(input.report.spreads.map((s) => s.spreadId));
  const usedPageIds = new Set(
    input.report.spreads.flatMap((s) => s.pages.map((p) => p.pageId))
  );
  const usedFrameIds = new Set(input.report.textFrames.map((f) => f.frameId));

  const allocateUnique = (used: Set<string>, prefix: string, start: number): string => {
    let idx = start;
    while (used.has(`${prefix}_${idx}`)) {
      idx++;
    }
    const id = `${prefix}_${idx}`;
    used.add(id);
    return id;
  };

  const slots: MultiFrameSlotSpec[] = [];
  for (const existingId of existingFrameIds) {
    const tf = input.report.textFrames.find((f) => f.frameId === existingId);
    if (!tf) {
      throw new Error(`Existing frame ID not found in IDML report: ${existingId}`);
    }
    if (!tf.pageId) {
      throw new Error(`Existing frame ID has no resolved pageId: ${existingId}`);
    }
    slots.push({
      frameId: tf.frameId,
      spreadId: tf.spreadId,
      pageId: tf.pageId,
      pageName: tf.pageName,
    });
  }

  const spreadPrefix = input.spreadIdPrefix ?? 'fw_spread';
  const pagePrefix = input.pageIdPrefix ?? 'fw_page';
  const framePrefix = input.frameIdPrefix ?? 'fw_frame';
  const onePerSpread = input.oneFramePerNewSpread ?? true;
  const columnCount = input.columnCount ?? 1;

  const existingNumericPages = input.report.spreads
    .flatMap((s) => s.pages.map((p) => Number.parseInt(p.name, 10)))
    .filter((n) => Number.isFinite(n));
  let nextPageNumber =
    input.startPageNumber ??
    (existingNumericPages.length > 0 ? Math.max(...existingNumericPages) + 1 : 1);

  let sharedSpreadId: string | null = null;
  let sharedPageId: string | null = null;
  let sharedPageName: string | null = null;

  for (let i = 0; i < input.newFrameCount; i++) {
    let spreadId: string;
    let pageId: string;
    let pageName: string;
    if (onePerSpread || !sharedSpreadId || !sharedPageId || !sharedPageName) {
      spreadId = allocateUnique(usedSpreadIds, spreadPrefix, i + 1);
      pageId = allocateUnique(usedPageIds, pagePrefix, nextPageNumber);
      pageName = String(nextPageNumber++);
      if (!onePerSpread) {
        sharedSpreadId = spreadId;
        sharedPageId = pageId;
        sharedPageName = pageName;
      }
    } else {
      spreadId = sharedSpreadId;
      pageId = sharedPageId;
      pageName = sharedPageName;
    }

    const frameId = allocateUnique(usedFrameIds, framePrefix, i + 1);
    slots.push({
      frameId,
      spreadId,
      pageId,
      pageName,
      geometricBounds: input.templateFrameBounds,
      pageBounds: input.templatePageBounds,
      itemTransform: '1 0 0 1 0 0',
      name: `FW Continuation Frame ${i + 1}`,
      columnCount,
    });
  }

  return slots;
}

function buildTextFrameNode(
  slot: MultiFrameSlotSpec,
  storyId: string,
  prevFrameId: string,
  nextFrameId: string
): OrderedXmlNode {
  const bounds = formatBounds(slot.geometricBounds!);
  const itemTransform = slot.itemTransform ?? '1 0 0 1 0 0';
  const columnCount = slot.columnCount ?? 1;
  if (!Number.isInteger(columnCount) || columnCount < 1) {
    throw new Error(`Invalid columnCount for frame ${slot.frameId}: ${columnCount}`);
  }
  return {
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
      '@_GeometricBounds': bounds,
      '@_ItemTransform': itemTransform,
    },
  };
}

function buildPageNode(slot: MultiFrameSlotSpec): OrderedXmlNode {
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

function buildNewSpreadXml(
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

function updateSpreadXml(
  sourceXml: string,
  updates: Array<{ frameId: string; prevFrameId: string; nextFrameId: string }>,
  newPages: OrderedXmlNode[],
  newFrames: OrderedXmlNode[]
): string {
  assertXmlSafeNoEntities(sourceXml, 'Spread.xml');
  const validation = XMLValidator.validate(sourceXml, { allowBooleanAttributes: false });
  if (validation !== true) {
    throw new Error(`Source Spread XML is malformed: ${validation.err.msg}`);
  }
  const ast = orderedParser.parse(sourceXml) as OrderedXmlNode[];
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

function registerSpreadsInDesignMap(
  designMapXml: string,
  addedSpreadPaths: string[],
  existingTargetSpreadPaths: string[]
): { xml: string; domVersion: string } {
  assertXmlSafeNoEntities(designMapXml, 'designmap.xml');
  const validation = XMLValidator.validate(designMapXml, { allowBooleanAttributes: false });
  if (validation !== true) {
    throw new Error(`designmap.xml is malformed: ${validation.err.msg}`);
  }
  const ast = orderedParser.parse(designMapXml) as OrderedXmlNode[];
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

  const outAst = orderedParser.parse(built) as OrderedXmlNode[];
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

/**
 * Compose a multi-frame / multi-page IDML package with reciprocal
 * `PreviousTextFrame` / `NextTextFrame` links across 1..N spreads/pages.
 *
 * Strictly verifies:
 * - collision-free `Self` IDs for generated `Spread`, `Page`, and `TextFrame` elements,
 * - `designmap.xml` registers every new `Spreads/Spread_*.xml`,
 * - allowlisted package entry diff (no unexpected additions, removals, or modifications),
 * - `Resources/Styles.xml` byte-identical,
 * - zero silent `AppliedParagraphStyle` / `AppliedCharacterStyle` substitution,
 * - exact Unicode codepoint preservation across Story XML round-trip,
 * - deterministic ZIP output (sorted entries, pinned DOS date, `createFolders: false`),
 * - independent re-inspection via `inspectIdmlBuffer` confirming unique page resolution
 *   and a cycle-free reciprocal thread chain.
 */
export async function composeMultiFrameIdmlPackage(
  request: ComposeMultiFrameIdmlRequest
): Promise<ComposeMultiFrameIdmlResult> {
  if (!request || !Buffer.isBuffer(request.source)) {
    throw new Error('A source IDML Buffer is required.');
  }
  assertSafeId(request.storyId, 'Story');
  if (!Array.isArray(request.frames) || request.frames.length === 0) {
    throw new Error('At least one frame slot is required.');
  }

  const seenFrameIds = new Set<string>();
  for (const frame of request.frames) {
    assertSafeId(frame.frameId, 'TextFrame');
    assertSafeId(frame.spreadId, 'Spread');
    assertSafeId(frame.pageId, 'Page');
    if (seenFrameIds.has(frame.frameId)) {
      throw new Error(`Duplicate TextFrame ID in thread chain: ${frame.frameId}`);
    }
    seenFrameIds.add(frame.frameId);
  }

  const report = await inspectIdmlBuffer(request.source, {
    fileId: 'multiframe-source',
    fileName: 'source.idml',
  });
  const sourceEntries = (await loadAndValidateZipArchive(request.source, zipLimits)).entries;

  const storyMatches = report.stories.filter((s) => s.storyId === request.storyId);
  if (storyMatches.length !== 1) {
    throw new Error(`Target Story is missing or ambiguous: ${request.storyId}`);
  }
  const targetStory = storyMatches[0]!;
  if (
    !targetStory.isActive ||
    targetStory.storyContext !== 'document-active' ||
    targetStory.editSafety !== 'safe-editable'
  ) {
    throw new Error(
      `Target Story is not an active editable document Story (${targetStory.storyId}/${targetStory.storyContext}/${targetStory.editSafety}).`
    );
  }

  const paragraphs = normalizeParagraphs(
    request.paragraphs,
    request.paragraphStyleId,
    request.characterStyleId
  );
  for (const paragraph of paragraphs) {
    if (!report.styles.some((s) => s.styleId === paragraph.paragraphStyleId && s.kind === 'paragraph')) {
      throw new Error(`Paragraph style ID does not resolve to a document paragraph style: ${paragraph.paragraphStyleId}`);
    }
    if (
      paragraph.characterStyleId &&
      !report.styles.some((s) => s.styleId === paragraph.characterStyleId && s.kind === 'character')
    ) {
      throw new Error(`Character style ID does not resolve to a document character style: ${paragraph.characterStyleId}`);
    }
  }

  const existingFramesById = new Map(report.textFrames.map((f) => [f.frameId, f]));
  const existingSpreadsById = new Map(report.spreads.map((s) => [s.spreadId, s]));
  const existingPagesById = new Map(
    report.spreads.flatMap((s) => s.pages.map((p) => [p.pageId, { page: p, spreadId: s.spreadId }]))
  );

  // Every currently linked frame for targetStory must remain explicitly accounted for.
  for (const existingRefId of targetStory.referencedByFrameIds) {
    if (!seenFrameIds.has(existingRefId)) {
      throw new Error(
        `Existing frame "${existingRefId}" owned by Story "${request.storyId}" is missing from the requested frame chain.`
      );
    }
  }

  // Group frame updates, new pages, and new frames per spread.
  interface SpreadMutation {
    spreadId: string;
    existingPath: string | null;
    updates: Array<{ frameId: string; prevFrameId: string; nextFrameId: string }>;
    newPages: Map<string, OrderedXmlNode>;
    newFrames: OrderedXmlNode[];
  }
  const spreadMutations = new Map<string, SpreadMutation>();
  const getOrCreateSpreadMutation = (spreadId: string): SpreadMutation => {
    let mut = spreadMutations.get(spreadId);
    if (!mut) {
      const existingSpread = existingSpreadsById.get(spreadId);
      if (existingSpread && existingSpread.spreadType !== 'document-spread') {
        throw new Error(`Cannot place document frames on non-document spread: ${spreadId}`);
      }
      mut = {
        spreadId,
        existingPath: existingSpread?.filePath ?? null,
        updates: [],
        newPages: new Map(),
        newFrames: [],
      };
      spreadMutations.set(spreadId, mut);
    }
    return mut;
  };

  const addedPageIds = new Set<string>();
  for (let i = 0; i < request.frames.length; i++) {
    const slot = request.frames[i]!;
    const prevFrameId = i === 0 ? 'n' : request.frames[i - 1]!.frameId;
    const nextFrameId = i === request.frames.length - 1 ? 'n' : request.frames[i + 1]!.frameId;
    const existingFrame = existingFramesById.get(slot.frameId);
    const mut = getOrCreateSpreadMutation(slot.spreadId);

    if (existingFrame) {
      if (existingFrame.parentStoryId !== request.storyId) {
        throw new Error(
          `TextFrame "${slot.frameId}" already exists and belongs to a different Story ("${existingFrame.parentStoryId ?? 'none'}").`
        );
      }
      if (existingFrame.spreadId !== slot.spreadId) {
        throw new Error(
          `Existing TextFrame "${slot.frameId}" belongs to spread "${existingFrame.spreadId}", not "${slot.spreadId}".`
        );
      }
      mut.updates.push({ frameId: slot.frameId, prevFrameId, nextFrameId });
    } else {
      if (!slot.geometricBounds) {
        throw new Error(`New TextFrame "${slot.frameId}" requires geometricBounds.`);
      }
      const existingPage = existingPagesById.get(slot.pageId);
      if (existingPage) {
        if (existingPage.spreadId !== slot.spreadId) {
          throw new Error(
            `Page "${slot.pageId}" already exists on spread "${existingPage.spreadId}", not "${slot.spreadId}".`
          );
        }
      } else if (!addedPageIds.has(slot.pageId)) {
        if (!slot.pageBounds) {
          throw new Error(`New Page "${slot.pageId}" requires pageBounds.`);
        }
        mut.newPages.set(slot.pageId, buildPageNode(slot));
        addedPageIds.add(slot.pageId);
      } else if (!mut.newPages.has(slot.pageId)) {
        throw new Error(`New Page "${slot.pageId}" collided across multiple spreads.`);
      }
      mut.newFrames.push(buildTextFrameNode(slot, request.storyId, prevFrameId, nextFrameId));
    }
  }

  // Build updated Story XML using the existing AST-safe rewriter.
  const storyEntry = sourceEntries.get(targetStory.filePath);
  if (!storyEntry) {
    throw new Error(`Target Story package entry is missing: ${targetStory.filePath}`);
  }
  const updatedStoryXml = rewriteStoryXml(storyEntry.buffer.toString('utf8'), paragraphs);
  const updatedStoryBuf = Buffer.from(updatedStoryXml, 'utf8');

  // Verify Story XML round-trip preserves exact paragraph count, text, and style IDs.
  const extractedParagraphs = extractStoryParagraphsFromXml(updatedStoryXml);
  if (extractedParagraphs.length !== paragraphs.length) {
    throw new Error(
      `Story round-trip paragraph count mismatch: expected ${paragraphs.length}, got ${extractedParagraphs.length}.`
    );
  }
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
  }

  // Prepare designmap.xml update for newly added spreads and verify existing target spreads are registered.
  const addedSpreadPaths: string[] = [];
  const existingTargetSpreadPaths: string[] = [];
  for (const mut of spreadMutations.values()) {
    if (mut.existingPath === null) {
      const spreadPath = `Spreads/Spread_${mut.spreadId}.xml`;
      if (!NEW_SPREAD_PATH_REGEX.test(spreadPath)) {
        throw new Error(`Unsafe generated spread path: ${spreadPath}`);
      }
      if (sourceEntries.has(spreadPath)) {
        throw new Error(`Generated spread path collides with existing archive entry: ${spreadPath}`);
      }
      addedSpreadPaths.push(spreadPath);
    } else {
      existingTargetSpreadPaths.push(mut.existingPath);
    }
  }
  addedSpreadPaths.sort((a, b) => a.localeCompare(b, 'en'));
  existingTargetSpreadPaths.sort((a, b) => a.localeCompare(b, 'en'));

  const designMapEntry = sourceEntries.get('designmap.xml');
  if (!designMapEntry) {
    throw new Error('designmap.xml entry is missing from source IDML archive.');
  }
  const { xml: updatedDesignMapXml, domVersion } = registerSpreadsInDesignMap(
    designMapEntry.buffer.toString('utf8'),
    addedSpreadPaths,
    existingTargetSpreadPaths
  );

  // Build replacements map (modified + added entries).
  const replacementEntries = new Map<string, Buffer>();
  const allowedModifiedPaths = new Set<string>([targetStory.filePath]);
  replacementEntries.set(targetStory.filePath, updatedStoryBuf);

  if (addedSpreadPaths.length > 0) {
    allowedModifiedPaths.add('designmap.xml');
    replacementEntries.set('designmap.xml', Buffer.from(updatedDesignMapXml, 'utf8'));
  }

  for (const mut of spreadMutations.values()) {
    if (mut.existingPath !== null) {
      const srcSpread = sourceEntries.get(mut.existingPath);
      if (!srcSpread) {
        throw new Error(`Existing spread entry missing from archive: ${mut.existingPath}`);
      }
      const xml = updateSpreadXml(
        srcSpread.buffer.toString('utf8'),
        mut.updates,
        [...mut.newPages.values()],
        mut.newFrames
      );
      replacementEntries.set(mut.existingPath, Buffer.from(xml, 'utf8'));
      allowedModifiedPaths.add(mut.existingPath);
    } else {
      const spreadPath = `Spreads/Spread_${mut.spreadId}.xml`;
      const xml = buildNewSpreadXml(
        mut.spreadId,
        domVersion,
        [...mut.newPages.values()],
        mut.newFrames
      );
      replacementEntries.set(spreadPath, Buffer.from(xml, 'utf8'));
    }
  }

  // Assemble final deterministic ZIP archive.
  const allEntries = new Map<string, Buffer>();
  for (const [entryPath, entry] of sourceEntries) {
    allEntries.set(entryPath, replacementEntries.get(entryPath) ?? entry.buffer);
  }
  for (const addedPath of addedSpreadPaths) {
    allEntries.set(addedPath, replacementEntries.get(addedPath)!);
  }

  const ordered = [...allEntries.entries()].sort(([a], [b]) =>
    a === 'mimetype' ? -1 : b === 'mimetype' ? 1 : a.localeCompare(b, 'en')
  );
  if (ordered[0]?.[0] !== 'mimetype') {
    throw new Error('IDML mimetype entry is missing.');
  }

  const zip = new JSZip();
  for (const [entryPath, data] of ordered) {
    zip.file(entryPath, data, {
      compression: entryPath === 'mimetype' ? 'STORE' : 'DEFLATE',
      date: deterministicZipDate,
      createFolders: false,
    });
  }
  const output = await zip.generateAsync({
    type: 'nodebuffer',
    mimeType: 'application/vnd.adobe.indesign-idml-package',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });

  // Strict allowlist verification on rebuilt package.
  const afterArchive = await loadAndValidateZipArchive(output, zipLimits);
  const addedSpreadSet = new Set(addedSpreadPaths);
  const modifiedPaths: string[] = [];

  for (const [entryPath, entry] of sourceEntries) {
    const outEntry = afterArchive.entries.get(entryPath);
    if (!outEntry) {
      throw new Error(`Output package entry was removed: ${entryPath}`);
    }
    if (!outEntry.buffer.equals(entry.buffer)) {
      if (!allowedModifiedPaths.has(entryPath)) {
        throw new Error(`Untouched IDML package entry changed: ${entryPath}`);
      }
      if (!outEntry.buffer.equals(replacementEntries.get(entryPath)!)) {
        throw new Error(`Modified entry failed byte-level verification: ${entryPath}`);
      }
      modifiedPaths.push(entryPath);
    }
  }
  for (const entryPath of afterArchive.entries.keys()) {
    if (!sourceEntries.has(entryPath)) {
      if (!addedSpreadSet.has(entryPath)) {
        throw new Error(`Disallowed output package entry was added: ${entryPath}`);
      }
      if (!afterArchive.entries.get(entryPath)!.buffer.equals(replacementEntries.get(entryPath)!)) {
        throw new Error(`Added spread entry failed byte-level verification: ${entryPath}`);
      }
    }
  }
  if (sourceEntries.has('Resources/Styles.xml')) {
    const beforeStyles = sourceEntries.get('Resources/Styles.xml')!.buffer;
    const afterStyles = afterArchive.entries.get('Resources/Styles.xml')!.buffer;
    if (!beforeStyles.equals(afterStyles)) {
      throw new Error('TYPOGRAPHY_MUTATION_FORBIDDEN: Resources/Styles.xml was modified.');
    }
  }

  // Independent structural re-inspection of the emitted IDML archive.
  const outReport = await inspectIdmlBuffer(output, {
    fileId: 'multiframe-output',
    fileName: 'composed-multiframe.idml',
  });
  const afterStoryMatches = outReport.stories.filter((s) => s.storyId === request.storyId);
  if (
    afterStoryMatches.length !== 1 ||
    !afterStoryMatches[0]!.isActive ||
    afterStoryMatches[0]!.storyContext !== 'document-active' ||
    afterStoryMatches[0]!.editSafety !== 'safe-editable'
  ) {
    throw new Error(`Output Story failed independent structural reinspection: ${request.storyId}`);
  }

  const expectedOrderedIds = request.frames.map((f) => f.frameId);
  const outFrameById = new Map(outReport.textFrames.map((f) => [f.frameId, f]));
  const pageIdSet = new Set<string>();
  const spreadIdSet = new Set<string>();

  for (let i = 0; i < expectedOrderedIds.length; i++) {
    const frameId = expectedOrderedIds[i]!;
    const expectedPrev = i === 0 ? null : expectedOrderedIds[i - 1]!;
    const expectedNext = i === expectedOrderedIds.length - 1 ? null : expectedOrderedIds[i + 1]!;
    const tf = outFrameById.get(frameId);
    if (!tf) {
      throw new Error(`Output frame missing from reinspection: ${frameId}`);
    }
    if (tf.parentStoryId !== request.storyId || !tf.isVisible) {
      throw new Error(`Output frame "${frameId}" failed ownership or visibility check.`);
    }
    if (tf.previousFrameId !== expectedPrev || tf.nextFrameId !== expectedNext) {
      throw new Error(
        `Output frame "${frameId}" link mismatch: expected (${expectedPrev}, ${expectedNext}), got (${tf.previousFrameId}, ${tf.nextFrameId}).`
      );
    }
    if (!tf.pageId || tf.geometry?.pageAssignment?.status === 'ambiguous') {
      throw new Error(`Output frame "${frameId}" failed unambiguous page resolution.`);
    }
    pageIdSet.add(tf.pageId);
    spreadIdSet.add(tf.spreadId);
  }

  const extractedText = extractedParagraphs.map((p) => p.text).join('\n');
  modifiedPaths.sort((a, b) => a.localeCompare(b, 'en'));

  return {
    buffer: output,
    sourceSha256: sha256(request.source),
    outputSha256: sha256(output),
    changedStoryId: request.storyId,
    orderedFrameIds: expectedOrderedIds,
    pageIds: [...pageIdSet],
    spreadIds: [...spreadIdSet],
    addedSpreadPaths,
    modifiedPaths,
    extractedParagraphs,
    extractedText,
    extractedTextSha256: sha256(extractedText),
    storyFlowStatus: 'verified-structural-chain',
    warnings: [
      'Structural validation only; native InDesign layout and overset were not measured.',
    ],
    overset: 'not-measured',
    nativeLayoutVerified: false,
    proofLabel: 'approximate-structural-idml',
  };
}
