import crypto from 'node:crypto';
import JSZip from 'jszip';
import { XMLBuilder, XMLValidator } from 'fast-xml-parser';
import {
  assertXmlSafeNoEntities,
  createSafeXmlParser,
} from '../xml-security-gate.ts';
import {
  inspectIdmlArchiveSession,
} from '../index.ts';
import type { IdmlInspectionReport } from '../../../contracts/src/index.ts';
import {
  OverflowLayoutResultSchema,
  computeOverflowFrameAssignmentsHash,
  computeOverflowSourceTextHash,
  computeOverflowTypographyHash,
  type OverflowLayoutBinding,
  type OverflowLayoutResult,
} from '../../../story-flow/src/overflow-layout.ts';
import {
  rewriteStoryXml,
  type ComposeIdmlCharacterRun,
  type ComposeIdmlParagraph,
} from './index.ts';
import {
  composeTransforms,
  parseAffineTransform,
  translation,
} from '../geometry.ts';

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

interface NativeFrameGeometry {
  geometricBounds: GeometricBoundsTuple;
  itemTransform: string;
  pathBounds: GeometricBoundsTuple;
  width: number;
  height: number;
}

function buildNativeFrameGeometry(slot: MultiFrameSlotSpec, pageTransformRaw: unknown): NativeFrameGeometry {
  if (!slot.geometricBounds) throw new Error(`Frame "${slot.frameId}" requires page-local geometricBounds.`);
  const [top, left, bottom, right] = slot.geometricBounds;
  formatBounds(slot.geometricBounds);
  const pageResolution = parseAffineTransform(pageTransformRaw);
  if (pageResolution.status !== 'resolved') {
    throw new Error(`Page "${slot.pageId}" has no supported ItemTransform (${pageResolution.status}).`);
  }
  const frameResolution = slot.itemTransform === undefined
    ? { status: 'resolved' as const, transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 } }
    : parseAffineTransform(slot.itemTransform);
  if (frameResolution.status !== 'resolved') {
    throw new Error(`Frame "${slot.frameId}" has no supported ItemTransform (${frameResolution.status}).`);
  }
  // Path anchors are frame-local. Place that local rectangle at the solver's
  // page-local origin, then apply the page transform into spread coordinates.
  const placedInPage = composeTransforms(translation(left, top), frameResolution.transform);
  const itemTransform = composeTransforms(pageResolution.transform, placedInPage);
  return {
    geometricBounds: [0, 0, bottom - top, right - left],
    itemTransform: [itemTransform.a, itemTransform.b, itemTransform.c, itemTransform.d, itemTransform.e, itemTransform.f]
      .map((value) => Number(value.toFixed(8)).toString()).join(' '),
    pathBounds: [0, 0, bottom - top, right - left],
    width: right - left,
    height: bottom - top,
  };
}

function buildPathGeometry(bounds: GeometricBoundsTuple): OrderedXmlNode {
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

function replacePathGeometry(frameNode: OrderedXmlNode, geometry: NativeFrameGeometry): void {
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
      ...(item.table ? { table: item.table } : {}),
      ...(item.endnote ? { endnote: item.endnote } : {}),
    };
  });
  const invalidControlChar = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;
  if (
    normalized.some(
      ({ text, table }) =>
        invalidControlChar.test(text) ||
        Boolean(table?.rows.some((row) => row.cells.some((cell) => invalidControlChar.test(cell.text))))
    )
  ) {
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
  tableRows?: string[][];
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
    tableRows?: string[][];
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
    tableRows?: string[][];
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
              pending.text += unescapeXmlEntities(inner['#text']);
              const decodedStyle = cStyle ? unescapeXmlEntities(cStyle) : undefined;
              if (pending.characterStyleId === undefined && decodedStyle) pending.characterStyleId = decodedStyle;
              const lastRun = pending.characterRuns[pending.characterRuns.length - 1];
              if (lastRun && lastRun.characterStyleId === decodedStyle) lastRun.text += unescapeXmlEntities(inner['#text']);
              else pending.characterRuns.push({
                text: unescapeXmlEntities(inner['#text']),
                ...(decodedStyle ? { characterStyleId: decodedStyle } : {}),
              });
              if (pending.characterRuns.length === 1 && !decodedStyle && pending.characterStyleId) {
                pending.characterRuns[0]!.characterStyleId = pending.characterStyleId;
              }
              rangeEndedWithBreak = false;
            }
          }
        } else if (local === 'Table') {
          const decodedStyle = cStyle ? unescapeXmlEntities(cStyle) : undefined;
          if (pending.characterStyleId === undefined && decodedStyle) pending.characterStyleId = decodedStyle;
          const rowsByIndex = new Map<number, Array<{ col: number; text: string }>>();
          for (const tblChild of getOrderedChildren(contentNode, contentTag)) {
            const tblChildTag = getOrderedTagName(tblChild);
            if (!tblChildTag || getLocalName(tblChildTag) !== 'Cell') continue;
            const cellName = tblChild[':@']?.['@_Name'] ?? '0:0';
            const [colRaw, rowRaw] = cellName.split(':');
            const colIdx = Number.parseInt(colRaw ?? '0', 10) || 0;
            const rowIdx = Number.parseInt(rowRaw ?? '0', 10) || 0;
            const cellTexts: string[] = [];
            for (const cellPsr of getOrderedChildren(tblChild, tblChildTag)) {
              const cellPsrTag = getOrderedTagName(cellPsr);
              if (!cellPsrTag || getLocalName(cellPsrTag) !== 'ParagraphStyleRange') continue;
              let cellParaText = '';
              for (const cellCsr of getOrderedChildren(cellPsr, cellPsrTag)) {
                const cellCsrTag = getOrderedTagName(cellCsr);
                if (!cellCsrTag || getLocalName(cellCsrTag) !== 'CharacterStyleRange') continue;
                for (const cellContent of getOrderedChildren(cellCsr, cellCsrTag)) {
                  const cellContentTag = getOrderedTagName(cellContent);
                  if (!cellContentTag || getLocalName(cellContentTag) !== 'Content') continue;
                  for (const inner of getOrderedChildren(cellContent, cellContentTag)) {
                    if ('#text' in inner && typeof inner['#text'] === 'string') {
                      cellParaText += unescapeXmlEntities(inner['#text']);
                    }
                  }
                }
              }
              cellTexts.push(cellParaText);
            }
            const bucket = rowsByIndex.get(rowIdx) ?? [];
            bucket.push({ col: colIdx, text: cellTexts.join(' / ') });
            rowsByIndex.set(rowIdx, bucket);
          }
          const sortedRowIndices = [...rowsByIndex.keys()].sort((a, b) => a - b);
          const tableRows = sortedRowIndices.map((rIdx) =>
            (rowsByIndex.get(rIdx) ?? [])
              .sort((a, b) => a.col - b.col)
              .map((entry) => entry.text)
          );
          const tableFlattened = tableRows.map((row) => row.join(' | ')).join('\u2028');
          pending.text += tableFlattened;
          pending.tableRows = tableRows;
          rangeEndedWithBreak = false;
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
  updates: Array<{ frameId: string; prevFrameId: string; nextFrameId: string; geometry: NativeFrameGeometry | null }>,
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

  const sourceSession = await inspectIdmlArchiveSession(request.source, {
    fileId: 'multiframe-source',
    fileName: 'source.idml',
  });
  const sourceEntries = sourceSession.entries;

  const storyMatches = sourceSession.storiesById.get(request.storyId) ?? [];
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
    if (!sourceSession.paragraphStyleIds.has(paragraph.paragraphStyleId)) {
      throw new Error(`Paragraph style ID does not resolve to a document paragraph style: ${paragraph.paragraphStyleId}`);
    }
    if (
      paragraph.characterStyleId &&
      !sourceSession.characterStyleIds.has(paragraph.characterStyleId)
    ) {
      throw new Error(`Character style ID does not resolve to a document character style: ${paragraph.characterStyleId}`);
    }
    for (const run of paragraph.characterRuns ?? []) {
      if (run.characterStyleId && !sourceSession.characterStyleIds.has(run.characterStyleId)) {
        throw new Error(`Character style ID does not resolve to a document character style: ${run.characterStyleId}`);
      }
    }
  }

  const existingFramesById = sourceSession.textFramesById;
  const existingSpreadsById = sourceSession.spreadsById;
  const existingPagesById = sourceSession.pagesById;
  if (sourceSession.duplicateSpreadPageIds.size > 0) {
    const duplicatePageId = sourceSession.duplicateSpreadPageIds.values().next().value!;
    throw new Error(`Duplicate Page ID in source IDML: ${duplicatePageId}`);
  }
  const pageTransformsById = sourceSession.spreadPageTransforms;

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
    updates: Array<{ frameId: string; prevFrameId: string; nextFrameId: string; geometry: NativeFrameGeometry | null }>;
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
      if (existingFrame.nestingDepth > 0) {
        throw new Error(`TextFrame "${slot.frameId}" is nested; page-local geometry rewrite is unsupported for grouped frames.`);
      }
      const pageTransform = pageTransformsById.get(slot.pageId);
      if (slot.geometricBounds && !pageTransform) {
        throw new Error(`Existing Page "${slot.pageId}" is missing a source ItemTransform.`);
      }
      mut.updates.push({
        frameId: slot.frameId,
        prevFrameId,
        nextFrameId,
        geometry: slot.geometricBounds ? buildNativeFrameGeometry(slot, pageTransform) : null,
      });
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
      const pageTransform = pageTransformsById.get(slot.pageId) ?? '1 0 0 1 0 0';
      mut.newFrames.push(buildTextFrameNode(slot, request.storyId, prevFrameId, nextFrameId, pageTransform));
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
    if (paragraphs[i]!.characterRuns) {
      const expectedRuns = paragraphs[i]!.characterRuns!.map((run) => ({
        text: run.text.replace(/\r\n?|\n/g, '\u2028'),
        characterStyleId: run.characterStyleId ?? paragraphs[i]!.characterStyleId,
      }));
      const actualRuns = extractedParagraphs[i]!.characterRuns ?? [{
        text: extractedParagraphs[i]!.text,
        characterStyleId: extractedParagraphs[i]!.characterStyleId,
      }];
      const compact = (runs: Array<{ text: string; characterStyleId?: string }>) => runs.reduce<Array<{ text: string; characterStyleId?: string }>>((out, run) => {
        const last = out[out.length - 1];
        if (last && last.characterStyleId === run.characterStyleId) last.text += run.text;
        else out.push({ ...run });
        return out;
      }, []);
      if (JSON.stringify(compact(expectedRuns)) !== JSON.stringify(compact(actualRuns))) {
        throw new Error(`Character-style run substitution detected at paragraph ${i}.`);
      }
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

  // Strict allowlist verification + independent structural re-inspection in a single decompression pass.
  const outputSession = await inspectIdmlArchiveSession(output, {
    fileId: 'multiframe-output',
    fileName: 'composed-multiframe.idml',
  });
  const addedSpreadSet = new Set(addedSpreadPaths);
  const modifiedPaths: string[] = [];

  for (const [entryPath, entry] of sourceEntries) {
    const outEntry = outputSession.entries.get(entryPath);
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
  for (const entryPath of outputSession.entries.keys()) {
    if (!sourceEntries.has(entryPath)) {
      if (!addedSpreadSet.has(entryPath)) {
        throw new Error(`Disallowed output package entry was added: ${entryPath}`);
      }
      if (!outputSession.entries.get(entryPath)!.buffer.equals(replacementEntries.get(entryPath)!)) {
        throw new Error(`Added spread entry failed byte-level verification: ${entryPath}`);
      }
    }
  }
  if (sourceEntries.has('Resources/Styles.xml')) {
    const beforeStyles = sourceEntries.get('Resources/Styles.xml')!.buffer;
    const afterStyles = outputSession.entries.get('Resources/Styles.xml')!.buffer;
    if (!beforeStyles.equals(afterStyles)) {
      throw new Error('TYPOGRAPHY_MUTATION_FORBIDDEN: Resources/Styles.xml was modified.');
    }
  }

  const afterStoryMatches = outputSession.storiesById.get(request.storyId) ?? [];
  if (
    afterStoryMatches.length !== 1 ||
    !afterStoryMatches[0]!.isActive ||
    afterStoryMatches[0]!.storyContext !== 'document-active' ||
    afterStoryMatches[0]!.editSafety !== 'safe-editable'
  ) {
    throw new Error(`Output Story failed independent structural reinspection: ${request.storyId}`);
  }

  const expectedOrderedIds = request.frames.map((f) => f.frameId);
  const outFrameById = outputSession.textFramesById;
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
    sourceSha256: sourceSession.sha256,
    outputSha256: outputSession.sha256,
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

export interface OverflowLayoutExpectedBinding {
  expectedStoryId?: string;
  expectedSourceTextHash?: string;
  expectedPlanRevision?: number;
  expectedSourceDocumentSha256?: string;
  expectedFrameAssignmentsHash?: string;
}

export interface ReconstructedOverflowBlock {
  sourceBlockId: string;
  orderIndex: number;
  role: string;
  text: string;
}

export interface ComposeFromOverflowLayoutOptions extends OverflowLayoutExpectedBinding {
  /** Default paragraph style ID applied to reconstructed blocks when `paragraphs` / `resolveBlockStyle` omit it. */
  paragraphStyleId?: string;
  /** Optional default character style ID. */
  characterStyleId?: string;
  /** Optional explicit paragraph style mappings; text MUST match solver output identically or fail closed. */
  paragraphs?: Array<string | ComposeIdmlParagraph>;
  /** Optional caller assertions — any conflict with the solver result fails closed. */
  storyId?: string;
  orderedFrameIds?: string[];
  targetFrameSpecs?: MultiFrameSlotSpec[];
  /** Optional per-block style selector when `paragraphs` is omitted. */
  resolveBlockStyle?: (block: ReconstructedOverflowBlock) => {
    paragraphStyleId: string;
    characterStyleId?: string;
    characterRuns?: ComposeIdmlCharacterRun[];
  };
}

export interface ComposeMultiFrameFromOverflowLayoutResult extends ComposeMultiFrameIdmlResult {
  binding: OverflowLayoutBinding;
}

/**
 * Deterministically reconstruct ordered editorial blocks from `frameAssignments`
 * without trimming, whitespace collapsing, or Unicode NFC/NFD normalization.
 * Fails closed on duplicate, missing, or out-of-order segments.
 */
function reconstructOrderedBlocksFromAssignments(
  layout: OverflowLayoutResult
): ReconstructedOverflowBlock[] {
  const byOrderIndex = new Map<
    number,
    {
      sourceBlockId: string;
      role: string;
      totalSegments: number;
      segments: Map<number, string>;
    }
  >();

  for (const frame of layout.frameAssignments) {
    for (const seg of frame.segments) {
      let entry = byOrderIndex.get(seg.orderIndex);
      if (!entry) {
        entry = {
          sourceBlockId: seg.sourceBlockId,
          role: seg.role,
          totalSegments: seg.totalSegments,
          segments: new Map(),
        };
        byOrderIndex.set(seg.orderIndex, entry);
      } else {
        if (entry.sourceBlockId !== seg.sourceBlockId || entry.role !== seg.role) {
          throw new Error(
            `OVERFLOW_BINDING_INVALID: Conflicting block identity at orderIndex ${seg.orderIndex} (${entry.sourceBlockId} vs ${seg.sourceBlockId}).`
          );
        }
        if (entry.totalSegments !== seg.totalSegments) {
          throw new Error(
            `OVERFLOW_BINDING_INVALID: Conflicting totalSegments for block "${seg.sourceBlockId}".`
          );
        }
      }
      if (entry.segments.has(seg.segmentIndex)) {
        throw new Error(
          `OVERFLOW_BINDING_INVALID: Duplicate segmentIndex ${seg.segmentIndex} for block "${seg.sourceBlockId}".`
        );
      }
      entry.segments.set(seg.segmentIndex, seg.text);
    }
  }

  const orderedIndices = [...byOrderIndex.keys()].sort((a, b) => a - b);
  const blocks: ReconstructedOverflowBlock[] = [];
  for (const orderIndex of orderedIndices) {
    const entry = byOrderIndex.get(orderIndex)!;
    const chunks: string[] = [];
    for (let i = 0; i < entry.totalSegments; i++) {
      const part = entry.segments.get(i);
      if (part === undefined) {
        throw new Error(
          `OVERFLOW_BINDING_INVALID: Missing segment ${i}/${entry.totalSegments} for block "${entry.sourceBlockId}".`
        );
      }
      chunks.push(part);
    }
    if (entry.segments.size !== entry.totalSegments) {
      throw new Error(
        `OVERFLOW_BINDING_INVALID: Unexpected extra segments for block "${entry.sourceBlockId}".`
      );
    }
    blocks.push({
      sourceBlockId: entry.sourceBlockId,
      orderIndex,
      role: entry.role,
      text: chunks.join(''),
    });
  }
  return blocks;
}

/**
 * Validate an `OverflowLayoutResult` and recompute all binding digests before
 * any IDML XML or ZIP mutation. Fails closed on any schema, invariant, or
 * hash mismatch.
 */
export function validateOverflowLayoutBinding(
  overflowLayout: unknown,
  expected?: OverflowLayoutExpectedBinding
): {
  layout: OverflowLayoutResult;
  blocks: ReconstructedOverflowBlock[];
  binding: OverflowLayoutBinding;
} {
  const parsedResult = OverflowLayoutResultSchema.safeParse(overflowLayout);
  if (!parsedResult.success) {
    throw new Error(
      `OVERFLOW_BINDING_INVALID: Supplied overflowLayout failed schema validation: ${parsedResult.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`
    );
  }
  const layout = parsedResult.data;

  if (layout.status !== 'fit') {
    throw new Error(
      `OVERFLOW_BINDING_INVALID: Cannot compose IDML from overflowLayout with status "${layout.status}".`
    );
  }
  if (layout.hasOverset !== false) {
    throw new Error(
      'OVERFLOW_BINDING_INVALID: Cannot compose IDML from overflowLayout with hasOverset !== false.'
    );
  }
  if (layout.nativeLayoutVerified !== false) {
    throw new Error(
      'OVERFLOW_BINDING_INVALID: Offline overflowLayout must carry nativeLayoutVerified: false.'
    );
  }
  if (layout.typographyCheck.unchanged !== true) {
    throw new Error(
      `TYPOGRAPHY_MUTATION_FORBIDDEN: overflowLayout reports typography mutations (${layout.typographyCheck.mutations.join(', ')}).`
    );
  }
  if (layout.threadCheck.status !== 'verified-structural-chain') {
    throw new Error(
      `OVERFLOW_BINDING_INVALID: overflowLayout threadCheck status is "${layout.threadCheck.status}", expected "verified-structural-chain".`
    );
  }
  if (layout.fidelityCheck.exactMatch !== true || layout.fidelityCheck.silentDrops !== 0) {
    throw new Error(
      `OVERFLOW_BINDING_INVALID: overflowLayout fidelityCheck failed (exactMatch=${layout.fidelityCheck.exactMatch}, silentDrops=${layout.fidelityCheck.silentDrops}).`
    );
  }
  if (layout.remainingBlocks.length > 0 || layout.remainingText !== '') {
    throw new Error(
      'OVERFLOW_BINDING_INVALID: overflowLayout still contains unplaced remainingBlocks/remainingText.'
    );
  }
  if (layout.frameAssignments.length === 0) {
    throw new Error('OVERFLOW_BINDING_INVALID: overflowLayout contains zero frameAssignments.');
  }

  const { binding } = layout;
  if (binding.storyId !== layout.storyId) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: binding.storyId "${binding.storyId}" !== layout.storyId "${layout.storyId}".`
    );
  }
  if (binding.nativeLayoutVerified !== false) {
    throw new Error('OVERFLOW_BINDING_INVALID: binding.nativeLayoutVerified must be false.');
  }

  const assignmentFrameIds = layout.frameAssignments.map((f) => f.frameId);
  if (
    binding.orderedFrameIds.length !== assignmentFrameIds.length ||
    binding.orderedFrameIds.some((id, idx) => id !== assignmentFrameIds[idx])
  ) {
    throw new Error(
      'OVERFLOW_BINDING_MISMATCH: binding.orderedFrameIds does not match frameAssignments order.'
    );
  }
  if (
    layout.threadCheck.orderedFrameIds.length !== assignmentFrameIds.length ||
    layout.threadCheck.orderedFrameIds.some((id, idx) => id !== assignmentFrameIds[idx])
  ) {
    throw new Error(
      'OVERFLOW_BINDING_MISMATCH: threadCheck.orderedFrameIds does not match frameAssignments order.'
    );
  }

  const blocks = reconstructOrderedBlocksFromAssignments(layout);
  if (blocks.length !== binding.blockCount) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Reconstructed block count (${blocks.length}) !== binding.blockCount (${binding.blockCount}).`
    );
  }
  if (blocks.length === 0) {
    throw new Error('OVERFLOW_BINDING_INVALID: Reconstructed block list is empty.');
  }

  const computedSourceTextHash = computeOverflowSourceTextHash(blocks);
  if (computedSourceTextHash !== binding.sourceTextHash) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Recomputed sourceTextHash (${computedSourceTextHash}) !== binding.sourceTextHash (${binding.sourceTextHash}).`
    );
  }

  const computedTypographyHash = computeOverflowTypographyHash(layout.typographySnapshot);
  if (computedTypographyHash !== binding.typographyHash) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Recomputed typographyHash (${computedTypographyHash}) !== binding.typographyHash (${binding.typographyHash}).`
    );
  }

  const computedFrameAssignmentsHash = computeOverflowFrameAssignmentsHash(
    layout.frameAssignments,
    layout.typographySnapshot,
    layout.storyId
  );
  if (computedFrameAssignmentsHash !== binding.frameAssignmentsHash) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Recomputed frameAssignmentsHash (${computedFrameAssignmentsHash}) !== binding.frameAssignmentsHash (${binding.frameAssignmentsHash}).`
    );
  }

  if (expected?.expectedStoryId !== undefined && expected.expectedStoryId !== binding.storyId) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Expected storyId "${expected.expectedStoryId}", got "${binding.storyId}".`
    );
  }
  if (
    expected?.expectedSourceTextHash !== undefined &&
    expected.expectedSourceTextHash !== binding.sourceTextHash
  ) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Expected sourceTextHash "${expected.expectedSourceTextHash}", got "${binding.sourceTextHash}".`
    );
  }
  if (
    expected?.expectedPlanRevision !== undefined &&
    expected.expectedPlanRevision !== binding.planRevision
  ) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Expected planRevision ${expected.expectedPlanRevision}, got ${String(binding.planRevision)}.`
    );
  }
  if (
    expected?.expectedSourceDocumentSha256 !== undefined &&
    expected.expectedSourceDocumentSha256 !== binding.sourceDocumentSha256
  ) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Expected sourceDocumentSha256 "${expected.expectedSourceDocumentSha256}", got "${String(binding.sourceDocumentSha256)}".`
    );
  }
  if (
    expected?.expectedFrameAssignmentsHash !== undefined &&
    expected.expectedFrameAssignmentsHash !== binding.frameAssignmentsHash
  ) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Expected frameAssignmentsHash "${expected.expectedFrameAssignmentsHash}", got "${binding.frameAssignmentsHash}".`
    );
  }

  return { layout, blocks, binding };
}

/**
 * Compose a multi-frame / multi-page IDML package directly from a verified
 * `OverflowLayoutResult`, binding `storyId`, `orderedFrameIds`, `pageIndex`,
 * `boundsPt` (`GeometricBounds`), `typographyHash`, and exact source block text
 * without allowing silent caller drift or override.
 */
export async function composeMultiFrameIdmlFromOverflowLayout(
  sourceIdmlBuffer: Buffer,
  overflowLayout: OverflowLayoutResult,
  options: ComposeFromOverflowLayoutOptions
): Promise<ComposeMultiFrameFromOverflowLayoutResult> {
  if (!Buffer.isBuffer(sourceIdmlBuffer)) {
    throw new Error('A source IDML Buffer is required.');
  }
  if (!options || typeof options !== 'object') {
    throw new Error('ComposeFromOverflowLayoutOptions is required.');
  }

  // R11-01: Always hash the actual sourceIdmlBuffer bytes before any XML/ZIP mutation.
  // Never trust caller-supplied expectedSourceDocumentSha256 as proof of buffer identity.
  const actualSourceSha256 = sha256(sourceIdmlBuffer);
  if (
    options.expectedSourceDocumentSha256 !== undefined &&
    options.expectedSourceDocumentSha256 !== actualSourceSha256
  ) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Caller expectedSourceDocumentSha256 "${options.expectedSourceDocumentSha256}" does not match actual sourceIdmlBuffer SHA-256 "${actualSourceSha256}".`
    );
  }

  const candidateSourceSha = overflowLayout?.binding?.sourceDocumentSha256;
  if (typeof candidateSourceSha !== 'string' || !/^[a-f0-9]{64}$/.test(candidateSourceSha)) {
    throw new Error(
      'OVERFLOW_BINDING_MISMATCH: overflowLayout.binding.sourceDocumentSha256 is required (64-character lowercase hex SHA-256) for protected IDML composition.'
    );
  }
  if (candidateSourceSha !== actualSourceSha256) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: overflowLayout.binding.sourceDocumentSha256 "${candidateSourceSha}" does not match actual sourceIdmlBuffer SHA-256 "${actualSourceSha256}".`
    );
  }

  const { layout, blocks, binding } = validateOverflowLayoutBinding(overflowLayout, {
    ...options,
    expectedSourceDocumentSha256: actualSourceSha256,
  });

  // Reject any caller-supplied conflict with the verified solver result.
  if (options.storyId !== undefined && options.storyId !== layout.storyId) {
    throw new Error(
      `OVERFLOW_BINDING_MISMATCH: Caller storyId "${options.storyId}" conflicts with solver storyId "${layout.storyId}".`
    );
  }
  if (options.orderedFrameIds !== undefined) {
    if (
      options.orderedFrameIds.length !== binding.orderedFrameIds.length ||
      options.orderedFrameIds.some((id, idx) => id !== binding.orderedFrameIds[idx])
    ) {
      throw new Error(
        `OVERFLOW_BINDING_MISMATCH: Caller orderedFrameIds [${options.orderedFrameIds.join(', ')}] conflicts with solver orderedFrameIds [${binding.orderedFrameIds.join(', ')}].`
      );
    }
  }

  const generatedPagesById = new Map(layout.generatedPages.map((p) => [p.pageId, p]));
  const frameSpecs: MultiFrameSlotSpec[] = layout.frameAssignments.map((assignment, idx) => {
    const geomBounds: GeometricBoundsTuple | undefined = assignment.boundsPt
      ? [
          assignment.boundsPt.top,
          assignment.boundsPt.left,
          assignment.boundsPt.bottom,
          assignment.boundsPt.right,
        ]
      : undefined;

    if (assignment.isGenerated && !geomBounds) {
      throw new Error(
        `OVERFLOW_BINDING_INVALID: Generated frame "${assignment.frameId}" is missing boundsPt.`
      );
    }

    const genPage = generatedPagesById.get(assignment.pageId);
    const pageBounds: GeometricBoundsTuple | undefined = genPage
      ? [0, 0, genPage.heightPt, genPage.widthPt]
      : undefined;

    if (options.targetFrameSpecs !== undefined) {
      if (options.targetFrameSpecs.length !== layout.frameAssignments.length) {
        throw new Error(
          `OVERFLOW_BINDING_MISMATCH: Caller targetFrameSpecs length (${options.targetFrameSpecs.length}) conflicts with solver frameAssignments (${layout.frameAssignments.length}).`
        );
      }
      const callerSpec = options.targetFrameSpecs[idx]!;
      if (
        callerSpec.frameId !== assignment.frameId ||
        callerSpec.pageId !== assignment.pageId ||
        callerSpec.spreadId !== assignment.spreadId
      ) {
        throw new Error(
          `OVERFLOW_BINDING_MISMATCH: Caller targetFrameSpecs[${idx}] (${callerSpec.frameId}/${callerSpec.spreadId}/${callerSpec.pageId}) conflicts with solver assignment (${assignment.frameId}/${assignment.spreadId}/${assignment.pageId}).`
        );
      }
      if (geomBounds && callerSpec.geometricBounds) {
        const same = geomBounds.every((v, i) => v === callerSpec.geometricBounds![i]);
        if (!same) {
          throw new Error(
            `OVERFLOW_BINDING_MISMATCH: Caller targetFrameSpecs[${idx}].geometricBounds [${callerSpec.geometricBounds.join(', ')}] conflicts with solver boundsPt [${geomBounds.join(', ')}].`
          );
        }
      }
    }

    return {
      frameId: assignment.frameId,
      spreadId: assignment.spreadId,
      pageId: assignment.pageId,
      pageName: String(assignment.pageIndex + 1),
      ...(geomBounds ? { geometricBounds: geomBounds } : {}),
      ...(pageBounds ? { pageBounds } : {}),
      itemTransform: '1 0 0 1 0 0',
      columnCount: assignment.capacity.columnCount,
      name: assignment.isGenerated ? `FW Continuation Frame ${idx + 1}` : assignment.frameId,
    };
  });

  // Resolve exact paragraphs and verify zero text drift if caller supplied explicit paragraphs.
  let paragraphs: ComposeIdmlParagraph[];
  if (options.paragraphs !== undefined) {
    if (options.paragraphs.length !== blocks.length) {
      throw new Error(
        `OVERFLOW_BINDING_MISMATCH: Caller paragraphs count (${options.paragraphs.length}) conflicts with solver block count (${blocks.length}).`
      );
    }
    paragraphs = options.paragraphs.map((item, idx) => {
      const expectedBlock = blocks[idx]!;
      if (typeof item === 'string') {
        if (item !== expectedBlock.text) {
          throw new Error(
            `OVERFLOW_BINDING_MISMATCH: Caller paragraph[${idx}] text conflicts with solver block "${expectedBlock.sourceBlockId}".`
          );
        }
        if (!options.paragraphStyleId) {
          throw new Error('paragraphStyleId is required when paragraphs are strings.');
        }
        return {
          text: expectedBlock.text,
          paragraphStyleId: options.paragraphStyleId,
          characterStyleId: options.characterStyleId,
        };
      }
      if (item.text !== expectedBlock.text) {
        throw new Error(
          `OVERFLOW_BINDING_MISMATCH: Caller paragraph[${idx}] text conflicts with solver block "${expectedBlock.sourceBlockId}".`
        );
      }
      return {
        text: expectedBlock.text,
        paragraphStyleId: item.paragraphStyleId,
        characterStyleId: item.characterStyleId ?? options.characterStyleId,
        ...(item.characterRuns ? { characterRuns: item.characterRuns } : {}),
      };
    });
  } else {
    paragraphs = blocks.map((block) => {
      const resolved = options.resolveBlockStyle?.(block);
      const paragraphStyleId = resolved?.paragraphStyleId ?? options.paragraphStyleId;
      if (!paragraphStyleId) {
        throw new Error(
          `paragraphStyleId is required for block "${block.sourceBlockId}" (provide options.paragraphStyleId or options.resolveBlockStyle).`
        );
      }
      return {
        text: block.text,
        paragraphStyleId,
        characterStyleId: resolved?.characterStyleId ?? options.characterStyleId,
        ...(resolved?.characterRuns ? { characterRuns: resolved.characterRuns } : {}),
      };
    });
  }

  const composed = await composeMultiFrameIdmlPackage({
    source: sourceIdmlBuffer,
    storyId: layout.storyId,
    paragraphs,
    paragraphStyleId: options.paragraphStyleId,
    characterStyleId: options.characterStyleId,
    frames: frameSpecs,
  });

  return {
    ...composed,
    binding,
  };
}

export interface ComposeMultiArticleStoryInput {
  storyId: string;
  layout: OverflowLayoutResult;
  paragraphs: Array<string | ComposeIdmlParagraph>;
  paragraphStyleId?: string;
  characterStyleId?: string;
  expectedPlanRevision?: number;
}

export interface ComposeMultiArticleOverflowIdmlRequest {
  source: Buffer;
  stories: ComposeMultiArticleStoryInput[];
  allowStructuredTablesAndEndnotes?: boolean;
}

export interface ComposeMultiArticleStoryResult {
  storyId: string;
  orderedFrameIds: string[];
  pageIds: string[];
  spreadIds: string[];
  extractedParagraphs: Array<{
    text: string;
    paragraphStyleId: string;
    characterStyleId?: string;
    characterRuns?: ComposeIdmlParagraph['characterRuns'];
    tableRows?: string[][];
  }>;
  extractedText: string;
  extractedTextSha256: string;
  binding: OverflowLayoutBinding;
}

export interface ComposeMultiArticleOverflowIdmlResult {
  buffer: Buffer;
  sourceSha256: string;
  outputSha256: string;
  changedStoryIds: string[];
  stories: ComposeMultiArticleStoryResult[];
  addedSpreadPaths: string[];
  modifiedPaths: string[];
  warnings: string[];
  overset: 'not-measured';
  nativeLayoutVerified: false;
  proofLabel: 'approximate-structural-idml';
}

/**
 * Compose multiple disjoint stories in a single pass with shared spread/page
 * allocation, collision-free Self IDs, preserved table/endnote Story XML,
 * byte-identical `Resources/Styles.xml`, and independent structural QC.
 */
export async function composeMultiArticleOverflowIdmlPackage(
  request: ComposeMultiArticleOverflowIdmlRequest
): Promise<ComposeMultiArticleOverflowIdmlResult> {
  if (!Buffer.isBuffer(request.source)) {
    throw new Error('A source IDML Buffer is required.');
  }
  if (!Array.isArray(request.stories) || request.stories.length === 0) {
    throw new Error('stories must be a non-empty ordered array.');
  }

  const actualSourceSha256 = sha256(request.source);
  const seenStoryIds = new Set<string>();
  for (const item of request.stories) {
    assertSafeId(item.storyId, 'Story');
    if (seenStoryIds.has(item.storyId)) {
      throw new Error(`Duplicate target Story ID in multi-article composition: ${item.storyId}`);
    }
    seenStoryIds.add(item.storyId);
  }

  const sourceSession = await inspectIdmlArchiveSession(request.source, {
    fileId: 'multiarticle-source',
    fileName: 'source.idml',
  });
  const sourceEntries = sourceSession.entries;
  if (sourceSession.duplicateSpreadPageIds.size > 0) {
    const duplicatePageId = sourceSession.duplicateSpreadPageIds.values().next().value!;
    throw new Error(`Duplicate Page ID in source IDML: ${duplicatePageId}`);
  }

  const existingFramesById = sourceSession.textFramesById;
  const existingSpreadsById = sourceSession.spreadsById;
  const existingPagesById = sourceSession.pagesById;
  const pageTransformsById = sourceSession.spreadPageTransforms;

  interface SpreadMutation {
    spreadId: string;
    existingPath: string | null;
    updates: Array<{ frameId: string; prevFrameId: string; nextFrameId: string; geometry: NativeFrameGeometry | null }>;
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

  const globalSeenFrameIds = new Set<string>();
  const addedPageIds = new Set<string>();
  const replacementEntries = new Map<string, Buffer>();
  const allowedModifiedPaths = new Set<string>();

  const perStoryPrepared: Array<{
    storyId: string;
    storyFilePath: string;
    binding: OverflowLayoutBinding;
    frameSpecs: MultiFrameSlotSpec[];
    paragraphs: ComposeIdmlParagraph[];
    extractedParagraphs: ReturnType<typeof extractStoryParagraphsFromXml>;
    hasStructuredTable: boolean;
  }> = [];

  for (const item of request.stories) {
    const candidateSourceSha = item.layout?.binding?.sourceDocumentSha256;
    if (candidateSourceSha !== actualSourceSha256) {
      throw new Error(
        `OVERFLOW_BINDING_MISMATCH: Story "${item.storyId}" sourceDocumentSha256 mismatch.`
      );
    }
    const { layout, blocks, binding } = validateOverflowLayoutBinding(item.layout, {
      expectedStoryId: item.storyId,
      expectedSourceDocumentSha256: actualSourceSha256,
      ...(item.expectedPlanRevision !== undefined ? { expectedPlanRevision: item.expectedPlanRevision } : {}),
    });

    const normalizedParagraphs = normalizeParagraphs(
      item.paragraphs,
      item.paragraphStyleId,
      item.characterStyleId
    );
    if (normalizedParagraphs.length !== blocks.length) {
      throw new Error(
        `OVERFLOW_BINDING_MISMATCH: Story "${item.storyId}" paragraph count (${normalizedParagraphs.length}) !== solver block count (${blocks.length}).`
      );
    }
    for (let i = 0; i < normalizedParagraphs.length; i++) {
      if (normalizedParagraphs[i]!.text !== blocks[i]!.text) {
        throw new Error(
          `OVERFLOW_BINDING_MISMATCH: Story "${item.storyId}" paragraph[${i}] text conflicts with solver block "${blocks[i]!.sourceBlockId}".`
        );
      }
    }

    const matchingStories = sourceSession.storiesById.get(item.storyId) ?? [];
    if (matchingStories.length !== 1) {
      throw new Error(`Target Story ID not found or ambiguous in source IDML: ${item.storyId}`);
    }
    const targetStory = matchingStories[0]!;
    if (!targetStory.isActive || targetStory.storyContext !== 'document-active' || targetStory.editSafety !== 'safe-editable') {
      throw new Error(`Target Story "${item.storyId}" is not active and safe-editable.`);
    }

    for (const paragraph of normalizedParagraphs) {
      if (!sourceSession.paragraphStyleIds.has(paragraph.paragraphStyleId)) {
        throw new Error(`Paragraph style ID does not resolve to a document paragraph style: ${paragraph.paragraphStyleId}`);
      }
      if (paragraph.characterStyleId && !sourceSession.characterStyleIds.has(paragraph.characterStyleId)) {
        throw new Error(`Character style ID does not resolve to a document character style: ${paragraph.characterStyleId}`);
      }
      for (const run of paragraph.characterRuns ?? []) {
        if (run.characterStyleId && !sourceSession.characterStyleIds.has(run.characterStyleId)) {
          throw new Error(`Character style ID does not resolve to a document character style: ${run.characterStyleId}`);
        }
      }
    }

    const generatedPagesById = new Map(layout.generatedPages.map((p) => [p.pageId, p]));
    const frameSpecs: MultiFrameSlotSpec[] = layout.frameAssignments.map((assignment, idx) => {
      const geomBounds: GeometricBoundsTuple | undefined =
        assignment.isGenerated && assignment.boundsPt
          ? [assignment.boundsPt.top, assignment.boundsPt.left, assignment.boundsPt.bottom, assignment.boundsPt.right]
          : undefined;
      if (assignment.isGenerated && !geomBounds) {
        throw new Error(`OVERFLOW_BINDING_INVALID: Generated frame "${assignment.frameId}" is missing boundsPt.`);
      }
      const genPage = generatedPagesById.get(assignment.pageId);
      const pageBounds: GeometricBoundsTuple | undefined = genPage
        ? [0, 0, genPage.heightPt, genPage.widthPt]
        : undefined;
      return {
        frameId: assignment.frameId,
        spreadId: assignment.spreadId,
        pageId: assignment.pageId,
        pageName: String(assignment.pageIndex + 1),
        ...(geomBounds ? { geometricBounds: geomBounds } : {}),
        ...(pageBounds ? { pageBounds } : {}),
        itemTransform: '1 0 0 1 0 0',
        columnCount: assignment.capacity.columnCount,
        name: assignment.isGenerated ? `FW Continuation Frame ${idx + 1}` : assignment.frameId,
      };
    });

    const storyFrameIdSet = new Set<string>();
    for (const slot of frameSpecs) {
      assertSafeId(slot.frameId, 'TextFrame');
      assertSafeId(slot.spreadId, 'Spread');
      assertSafeId(slot.pageId, 'Page');
      if (globalSeenFrameIds.has(slot.frameId)) {
        throw new Error(`Duplicate or colliding TextFrame ID across multi-article issue: ${slot.frameId}`);
      }
      globalSeenFrameIds.add(slot.frameId);
      storyFrameIdSet.add(slot.frameId);
    }

    for (const existingRefId of targetStory.referencedByFrameIds) {
      if (!storyFrameIdSet.has(existingRefId)) {
        throw new Error(
          `Existing frame "${existingRefId}" owned by Story "${item.storyId}" is missing from the requested frame chain.`
        );
      }
    }

    for (let i = 0; i < frameSpecs.length; i++) {
      const slot = frameSpecs[i]!;
      const prevFrameId = i === 0 ? 'n' : frameSpecs[i - 1]!.frameId;
      const nextFrameId = i === frameSpecs.length - 1 ? 'n' : frameSpecs[i + 1]!.frameId;
      const existingFrame = existingFramesById.get(slot.frameId);
      const mut = getOrCreateSpreadMutation(slot.spreadId);

      if (existingFrame) {
        if (existingFrame.parentStoryId !== item.storyId) {
          throw new Error(
            `TextFrame "${slot.frameId}" belongs to a different Story ("${existingFrame.parentStoryId ?? 'none'}").`
          );
        }
        if (existingFrame.spreadId !== slot.spreadId) {
          throw new Error(
            `Existing TextFrame "${slot.frameId}" belongs to spread "${existingFrame.spreadId}", not "${slot.spreadId}".`
          );
        }
        if (existingFrame.nestingDepth > 0) {
          throw new Error(`TextFrame "${slot.frameId}" is nested; geometry rewrite is unsupported for grouped frames.`);
        }
        const pageTransform = pageTransformsById.get(slot.pageId);
        if (slot.geometricBounds && !pageTransform) {
          throw new Error(`Existing Page "${slot.pageId}" is missing a source ItemTransform.`);
        }
        mut.updates.push({
          frameId: slot.frameId,
          prevFrameId,
          nextFrameId,
          geometry: slot.geometricBounds ? buildNativeFrameGeometry(slot, pageTransform) : null,
        });
      } else {
        if (!slot.geometricBounds) {
          throw new Error(`New TextFrame "${slot.frameId}" requires geometricBounds.`);
        }
        const existingPage = existingPagesById.get(slot.pageId);
        if (existingPage) {
          if (existingPage.spreadId !== slot.spreadId) {
            throw new Error(`Page "${slot.pageId}" already exists on spread "${existingPage.spreadId}", not "${slot.spreadId}".`);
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
        const pageTransform = pageTransformsById.get(slot.pageId) ?? '1 0 0 1 0 0';
        mut.newFrames.push(buildTextFrameNode(slot, item.storyId, prevFrameId, nextFrameId, pageTransform));
      }
    }

    const storyEntry = sourceEntries.get(targetStory.filePath);
    if (!storyEntry) {
      throw new Error(`Target Story package entry is missing: ${targetStory.filePath}`);
    }
    const updatedStoryXml = rewriteStoryXml(storyEntry.buffer.toString('utf8'), normalizedParagraphs);
    assertXmlSafeNoEntities(updatedStoryXml, targetStory.filePath);
    const extractedParagraphs = extractStoryParagraphsFromXml(updatedStoryXml);
    if (extractedParagraphs.length !== normalizedParagraphs.length) {
      throw new Error(
        `Story "${item.storyId}" round-trip paragraph count mismatch: expected ${normalizedParagraphs.length}, got ${extractedParagraphs.length}.`
      );
    }
    for (let i = 0; i < normalizedParagraphs.length; i++) {
      const expectedText = normalizedParagraphs[i]!.text.replace(/\r\n?|\n/g, '\u2028');
      if (extractedParagraphs[i]!.text !== expectedText) {
        throw new Error(`Story "${item.storyId}" round-trip text mismatch at paragraph ${i}.`);
      }
      if (extractedParagraphs[i]!.paragraphStyleId !== normalizedParagraphs[i]!.paragraphStyleId) {
        throw new Error(`Story "${item.storyId}" paragraph style mismatch at paragraph ${i}.`);
      }
    }

    replacementEntries.set(targetStory.filePath, Buffer.from(updatedStoryXml, 'utf8'));
    allowedModifiedPaths.add(targetStory.filePath);

    perStoryPrepared.push({
      storyId: item.storyId,
      storyFilePath: targetStory.filePath,
      binding,
      frameSpecs,
      paragraphs: normalizedParagraphs,
      extractedParagraphs,
      hasStructuredTable: normalizedParagraphs.some((p) => Boolean(p.table && p.table.rows.length > 0)),
    });
  }

  // Register newly added spreads in designmap.xml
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

  // Independent structural re-inspection & byte-identical Resources/Styles.xml verification
  const outputSession = await inspectIdmlArchiveSession(output, {
    fileId: 'multiarticle-output',
    fileName: 'composed-multiarticle.idml',
  });
  const addedSpreadSet = new Set(addedSpreadPaths);
  const modifiedPaths: string[] = [];

  for (const [entryPath, entry] of sourceEntries) {
    const outEntry = outputSession.entries.get(entryPath);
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
  for (const entryPath of outputSession.entries.keys()) {
    if (!sourceEntries.has(entryPath)) {
      if (!addedSpreadSet.has(entryPath)) {
        throw new Error(`Disallowed output package entry was added: ${entryPath}`);
      }
      if (!outputSession.entries.get(entryPath)!.buffer.equals(replacementEntries.get(entryPath)!)) {
        throw new Error(`Added spread entry failed byte-level verification: ${entryPath}`);
      }
    }
  }
  if (sourceEntries.has('Resources/Styles.xml')) {
    const beforeStyles = sourceEntries.get('Resources/Styles.xml')!.buffer;
    const afterStyles = outputSession.entries.get('Resources/Styles.xml')!.buffer;
    if (!beforeStyles.equals(afterStyles)) {
      throw new Error('TYPOGRAPHY_MUTATION_FORBIDDEN: Resources/Styles.xml was modified.');
    }
  }

  const outFrameById = outputSession.textFramesById;
  const storyResults: ComposeMultiArticleStoryResult[] = [];

  for (const prepared of perStoryPrepared) {
    const afterStoryMatches = outputSession.storiesById.get(prepared.storyId) ?? [];
    const outStory = afterStoryMatches[0];
    const allowedTableOnly =
      Boolean(request.allowStructuredTablesAndEndnotes) &&
      prepared.hasStructuredTable &&
      outStory !== undefined &&
      outStory.unsupportedConstructs.every((c) => c === 'Table');
    if (
      afterStoryMatches.length !== 1 ||
      !outStory ||
      !outStory.isActive ||
      outStory.storyContext !== 'document-active' ||
      (outStory.editSafety !== 'safe-editable' && !allowedTableOnly)
    ) {
      throw new Error(`Output Story failed independent structural reinspection: ${prepared.storyId}`);
    }

    const expectedOrderedIds = prepared.frameSpecs.map((f) => f.frameId);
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
      if (tf.parentStoryId !== prepared.storyId || !tf.isVisible) {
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

    const extractedText = prepared.extractedParagraphs.map((p) => p.text).join('\n');
    storyResults.push({
      storyId: prepared.storyId,
      orderedFrameIds: expectedOrderedIds,
      pageIds: [...pageIdSet],
      spreadIds: [...spreadIdSet],
      extractedParagraphs: prepared.extractedParagraphs,
      extractedText,
      extractedTextSha256: sha256(extractedText),
      binding: prepared.binding,
    });
  }

  modifiedPaths.sort((a, b) => a.localeCompare(b, 'en'));

  return {
    buffer: output,
    sourceSha256: sourceSession.sha256,
    outputSha256: outputSession.sha256,
    changedStoryIds: perStoryPrepared.map((p) => p.storyId),
    stories: storyResults,
    addedSpreadPaths,
    modifiedPaths,
    warnings: [
      'Structural validation only; native InDesign layout and overset were not measured.',
    ],
    overset: 'not-measured',
    nativeLayoutVerified: false,
    proofLabel: 'approximate-structural-idml',
  };
}
