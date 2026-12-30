import type { ComposeIdmlParagraph } from '../../index.ts';
import { extractTableRowsFromXmlNode } from '../../multi-article-overflow.ts';
import type { OrderedXmlNode, SpreadFrameUpdate } from '../types.ts';
import {
  escapeXml,
  getLocalName,
  getOrderedChildren,
  getOrderedTagName,
  replacePathGeometry,
  unescapeXmlEntities,
} from '../xml-emission.ts';

export type ExtractedStoryParagraph = {
  text: string;
  paragraphStyleId: string;
  characterStyleId?: string;
  characterRuns?: ComposeIdmlParagraph['characterRuns'];
  tableRows?: string[][];
};

type PendingParagraph = {
  text: string;
  paragraphStyleId: string;
  characterStyleId?: string;
  characterRuns: NonNullable<ComposeIdmlParagraph['characterRuns']>;
  tableRows?: string[][];
};

interface ParagraphRangeExtractionState {
  pStyle: string;
  pending: PendingParagraph;
  paragraphs: ExtractedStoryParagraph[];
  endedWithBreak: boolean;
}

export function findElementByTag(nodes: OrderedXmlNode[], targetTag: string): OrderedXmlNode | null {
  for (const node of nodes) {
    const tag = getOrderedTagName(node);
    if (!tag || tag.startsWith('?')) continue;
    if (tag === targetTag) return node;
    const nested = findElementByTag(getOrderedChildren(node, tag), targetTag);
    if (nested) return nested;
  }
  return null;
}

function isValidCharacterRun(run: { text: unknown; characterStyleId?: unknown }): boolean {
  if (typeof run.text !== 'string') return false;
  if (run.characterStyleId === undefined) return true;
  return typeof run.characterStyleId === 'string' && run.characterStyleId.trim().length > 0;
}

function normalizeStringParagraph(
  text: string,
  defaultParagraphStyleId?: string,
  defaultCharacterStyleId?: string,
): ComposeIdmlParagraph {
  if (!defaultParagraphStyleId) {
    throw new Error('paragraphStyleId is required when paragraphs are strings.');
  }
  return { text, paragraphStyleId: defaultParagraphStyleId, characterStyleId: defaultCharacterStyleId };
}

function isValidParagraphObject(item: ComposeIdmlParagraph): boolean {
  if (!item || typeof item !== 'object') return false;
  return typeof item.text === 'string' && Boolean(item.paragraphStyleId);
}

function normalizeCharacterRuns(
  item: ComposeIdmlParagraph,
): ComposeIdmlParagraph['characterRuns'] {
  if (!item.characterRuns) return undefined;
  const characterRuns = item.characterRuns.map((run) => ({
    text: run.text,
    ...(run.characterStyleId !== undefined ? { characterStyleId: run.characterStyleId } : {}),
  }));
  const isPartition =
    characterRuns.length > 0 &&
    characterRuns.every(isValidCharacterRun) &&
    characterRuns.map((run) => run.text).join('') === item.text;
  if (!isPartition) {
    throw new Error('Character-style runs must be a non-empty ordered partition of paragraph text.');
  }
  return characterRuns;
}

export function normalizeSingleParagraph(
  item: string | ComposeIdmlParagraph,
  defaultParagraphStyleId?: string,
  defaultCharacterStyleId?: string,
): ComposeIdmlParagraph {
  if (typeof item === 'string') {
    return normalizeStringParagraph(item, defaultParagraphStyleId, defaultCharacterStyleId);
  }
  if (!isValidParagraphObject(item)) {
    throw new Error('Mapped paragraphs require text and paragraphStyleId.');
  }
  const characterRuns = normalizeCharacterRuns(item);
  return {
    text: item.text,
    paragraphStyleId: item.paragraphStyleId,
    characterStyleId: item.characterStyleId ?? defaultCharacterStyleId,
    ...(characterRuns ? { characterRuns } : {}),
  };
}

function appendOrMergeRun(
  runs: PendingParagraph['characterRuns'],
  decodedText: string,
  decodedStyle: string | undefined,
): void {
  const lastRun = runs[runs.length - 1];
  if (lastRun && lastRun.characterStyleId === decodedStyle) {
    lastRun.text += decodedText;
    return;
  }
  runs.push({
    text: decodedText,
    ...(decodedStyle ? { characterStyleId: decodedStyle } : {}),
  });
}

function syncSingleRunDefaultStyle(
  pending: PendingParagraph,
  decodedStyle: string | undefined,
): void {
  if (pending.characterRuns.length !== 1 || decodedStyle) return;
  if (pending.characterStyleId) {
    pending.characterRuns[0]!.characterStyleId = pending.characterStyleId;
  }
}

function appendDecodedTextRun(
  pending: PendingParagraph,
  rawText: string,
  rawCharStyle: string | undefined,
): void {
  const decodedText = unescapeXmlEntities(rawText);
  pending.text += decodedText;
  const decodedStyle = rawCharStyle ? unescapeXmlEntities(rawCharStyle) : undefined;
  if (pending.characterStyleId === undefined && decodedStyle) {
    pending.characterStyleId = decodedStyle;
  }
  appendOrMergeRun(pending.characterRuns, decodedText, decodedStyle);
  syncSingleRunDefaultStyle(pending, decodedStyle);
}

export function finishExtractedParagraph(
  paragraph: PendingParagraph,
  paragraphs: ExtractedStoryParagraph[],
): void {
  const { characterRuns, ...base } = paragraph;
  paragraphs.push({
    ...base,
    ...(characterRuns.length > 1 ? { characterRuns } : {}),
  });
}

function consumeContentNode(
  contentNode: OrderedXmlNode,
  contentTag: string,
  cStyle: string | undefined,
  pending: PendingParagraph,
): boolean {
  let consumedText = false;
  for (const inner of getOrderedChildren(contentNode, contentTag)) {
    if ('#text' in inner && typeof inner['#text'] === 'string') {
      appendDecodedTextRun(pending, inner['#text'], cStyle);
      consumedText = true;
    }
  }
  return consumedText;
}

function processCharacterRangeContentNode(
  contentNode: OrderedXmlNode,
  cStyle: string | undefined,
  state: ParagraphRangeExtractionState,
): void {
  const contentTag = getOrderedTagName(contentNode);
  if (!contentTag) return;
  const local = getLocalName(contentTag);
  if (local === 'Content') {
    if (consumeContentNode(contentNode, contentTag, cStyle, state.pending)) {
      state.endedWithBreak = false;
    }
    return;
  }
  if (local === 'Table') {
    const decodedStyle = cStyle ? unescapeXmlEntities(cStyle) : undefined;
    if (state.pending.characterStyleId === undefined && decodedStyle) {
      state.pending.characterStyleId = decodedStyle;
    }
    const { tableRows, tableFlattened } = extractTableRowsFromXmlNode({
      contentNode,
      contentTag,
      getOrderedChildren,
      getOrderedTagName,
      getLocalName,
      unescapeXmlEntities,
    });
    state.pending.text += tableFlattened;
    state.pending.tableRows = tableRows;
    state.endedWithBreak = false;
    return;
  }
  if (local === 'Br') {
    finishExtractedParagraph(state.pending, state.paragraphs);
    state.pending = { text: '', paragraphStyleId: state.pStyle, characterRuns: [] };
    state.endedWithBreak = true;
  }
}

function processCharacterStyleRange(
  cr: OrderedXmlNode,
  state: ParagraphRangeExtractionState,
): void {
  const crTag = getOrderedTagName(cr);
  if (!crTag || getLocalName(crTag) !== 'CharacterStyleRange') return;
  const cStyle = cr[':@']?.['@_AppliedCharacterStyle'];
  for (const contentNode of getOrderedChildren(cr, crTag)) {
    processCharacterRangeContentNode(contentNode, cStyle, state);
  }
}

export function extractParagraphStyleRange(params: {
  child: OrderedXmlNode;
  childTag: string;
  pStyle: string;
  pending: PendingParagraph;
  paragraphs: ExtractedStoryParagraph[];
}): { pending: PendingParagraph; endedWithBreak: boolean } {
  const state: ParagraphRangeExtractionState = {
    pStyle: params.pStyle,
    pending: params.pending,
    paragraphs: params.paragraphs,
    endedWithBreak: false,
  };
  for (const cr of getOrderedChildren(params.child, params.childTag)) {
    processCharacterStyleRange(cr, state);
  }
  return { pending: state.pending, endedWithBreak: state.endedWithBreak };
}

function compactCharacterRuns(runs: Array<{ text: string; characterStyleId?: string }>) {
  return runs.reduce<Array<{ text: string; characterStyleId?: string }>>((out, run) => {
    const last = out[out.length - 1];
    if (last && last.characterStyleId === run.characterStyleId) last.text += run.text;
    else out.push({ ...run });
    return out;
  }, []);
}

function assertRoundTripRunsMatch(
  expected: ComposeIdmlParagraph,
  actual: ExtractedStoryParagraph,
  index: number,
): void {
  if (!expected.characterRuns) return;
  const expectedRuns = expected.characterRuns.map((run) => ({
    text: run.text.replace(/\r\n?|\n/g, '\u2028'),
    characterStyleId: run.characterStyleId ?? expected.characterStyleId,
  }));
  const actualRuns = actual.characterRuns ?? [{
    text: actual.text,
    characterStyleId: actual.characterStyleId,
  }];
  if (JSON.stringify(compactCharacterRuns(expectedRuns)) !== JSON.stringify(compactCharacterRuns(actualRuns))) {
    throw new Error(`Character-style run substitution detected at paragraph ${index}.`);
  }
}

export function assertRoundTripParagraphMatches(
  expected: ComposeIdmlParagraph,
  actual: ExtractedStoryParagraph,
  index: number,
): void {
  const expectedText = expected.text.replace(/\r\n?|\n/g, '\u2028');
  if (actual.text !== expectedText) {
    throw new Error(`Story round-trip text mismatch at paragraph ${index}.`);
  }
  if (actual.paragraphStyleId !== expected.paragraphStyleId) {
    throw new Error(
      `Paragraph style substitution detected at paragraph ${index}: expected "${expected.paragraphStyleId}", got "${actual.paragraphStyleId}".`,
    );
  }
  if (expected.characterStyleId !== undefined && actual.characterStyleId !== expected.characterStyleId) {
    throw new Error(
      `Character style substitution detected at paragraph ${index}: expected "${expected.characterStyleId}", got "${actual.characterStyleId}".`,
    );
  }
  assertRoundTripRunsMatch(expected, actual, index);
}

function applyTextFramePatch(
  node: OrderedXmlNode,
  updateMap: ReadonlyMap<string, SpreadFrameUpdate>,
  appliedIds: Set<string>,
): void {
  const selfId = node[':@']?.['@_Self'];
  if (!selfId) return;
  const upd = updateMap.get(selfId);
  if (!upd) return;
  node[':@'] = {
    ...(node[':@'] ?? {}),
    '@_PreviousTextFrame': escapeXml(upd.prevFrameId),
    '@_NextTextFrame': escapeXml(upd.nextFrameId),
  };
  if (upd.geometry) replacePathGeometry(node, upd.geometry);
  appliedIds.add(selfId);
}

export function patchSpreadTextFrames(
  nodes: OrderedXmlNode[],
  updateMap: ReadonlyMap<string, SpreadFrameUpdate>,
  appliedIds: Set<string>,
): void {
  for (const node of nodes) {
    const tag = getOrderedTagName(node);
    if (!tag || tag.startsWith('?')) continue;
    if (getLocalName(tag) === 'TextFrame') {
      applyTextFramePatch(node, updateMap, appliedIds);
    }
    patchSpreadTextFrames(getOrderedChildren(node, tag), updateMap, appliedIds);
  }
}

export function findDesignMapSpreadInsertIndex(children: OrderedXmlNode[]): number {
  let lastSpreadIdx = -1;
  let firstStoryIdx = -1;
  for (let i = 0; i < children.length; i++) {
    const tag = getOrderedTagName(children[i]!);
    if (tag === 'idPkg:Spread') lastSpreadIdx = i;
    if (tag === 'idPkg:Story' && firstStoryIdx === -1) firstStoryIdx = i;
  }
  if (lastSpreadIdx >= 0) return lastSpreadIdx + 1;
  if (firstStoryIdx >= 0) return firstStoryIdx;
  return children.length;
}
