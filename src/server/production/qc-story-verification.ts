import { isDeepStrictEqual } from 'node:util';
import {
  createSafeXmlParser,
  decodeAndValidateXmlBuffer,
  STORY_METADATA_LOCAL_TAGS,
  type ValidatedArchiveSession,
} from '../../../packages/idml-core/src/index.ts';
import {
  createBoundedXmlEntityDecoder,
  SAFE_DOCX_XML_ENTITY_LIMITS,
} from '../../../packages/docx-core/src/index.ts';

export interface ExpectedStoryParagraph {
  text: string;
  paragraphStyleId: string;
  characterStyleId?: string;
  characterRuns?: Array<{ text: string; characterStyleId?: string }>;
  table?: {
    rows: Array<{ cells: Array<{ text: string; colSpan?: number; rowSpan?: number }> }>;
  };
  endnote?: {
    endnoteId: string;
  };
}

export interface ExpectedStoryReplacement {
  storyId: string;
  paragraphs: ExpectedStoryParagraph[];
}

const parser = createSafeXmlParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseTagValue: false,
  trimValues: false,
  entityDecoding: {
    enabled: true,
    maxTotalExpansions: SAFE_DOCX_XML_ENTITY_LIMITS.maxTotalExpansions,
    maxExpandedLength: SAFE_DOCX_XML_ENTITY_LIMITS.maxExpandedLength,
    entityDecoder: createBoundedXmlEntityDecoder(),
  },
});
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

type OrderedXmlNode = Record<string, unknown> & { ':@'?: Record<string, string> };
const PARAGRAPH_BLOCK_SENTINEL = Symbol('PARAGRAPH_BLOCK');
const list = <T>(value: T | T[] | undefined): T[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);
const attr = (node: any, name: string) => node?.[`@_${name}`] ?? node?.[`@_idPkg:${name}`];
const getLocalName = (tagName: string): string => {
  const colonIdx = tagName.indexOf(':');
  return colonIdx >= 0 ? tagName.slice(colonIdx + 1) : tagName;
};

function getOrderedTagName(node: OrderedXmlNode): string | null {
  for (const key of Object.keys(node)) {
    if (key !== ':@' && key !== '#text' && key !== '__cdata' && key !== '__comment') return key;
  }
  return null;
}

function getOrderedChildren(node: OrderedXmlNode, tagName: string): OrderedXmlNode[] {
  const value = node[tagName];
  return Array.isArray(value) ? (value as OrderedXmlNode[]) : [];
}

function isOrderedTriviaNode(node: OrderedXmlNode): boolean {
  if ('#text' in node) return typeof node['#text'] === 'string' && node['#text'].trim() === '';
  if ('__comment' in node) return true;
  const tagName = getOrderedTagName(node);
  return tagName !== null && tagName.startsWith('?');
}

function unwrapSingleStoryElement(nodes: readonly OrderedXmlNode[], storyId: string): { node: OrderedXmlNode; tag: string } {
  const elements = nodes.filter((node) => !isOrderedTriviaNode(node));
  const first = elements.length === 1 ? elements[0] : undefined;
  const tag = first ? getOrderedTagName(first) : null;
  if (!first || !tag) throw new Error(`QC_STORY_METADATA_CHANGED:${storyId}`);
  return { node: first, tag };
}

function locateStoryAstNode(xmlText: string, storyId: string): { storyNode: OrderedXmlNode; storyTag: string } {
  const ast = orderedParser.parse<OrderedXmlNode[]>(xmlText, `Story:${storyId}`);
  const root = unwrapSingleStoryElement(ast, storyId);
  if (root.tag === 'Story') return { storyNode: root.node, storyTag: root.tag };
  if (root.tag !== 'idPkg:Story') throw new Error(`QC_STORY_METADATA_CHANGED:${storyId}`);
  const inner = unwrapSingleStoryElement(getOrderedChildren(root.node, root.tag), storyId);
  if (inner.tag !== 'Story') throw new Error(`QC_STORY_METADATA_CHANGED:${storyId}`);
  return { storyNode: inner.node, storyTag: inner.tag };
}

function appendSkeletonChild(
  skeleton: Array<OrderedXmlNode | typeof PARAGRAPH_BLOCK_SENTINEL>,
  child: OrderedXmlNode,
  storyId: string,
): void {
  const childTag = getOrderedTagName(child);
  if (!childTag) throw new Error(`QC_STORY_METADATA_CHANGED:${storyId}`);
  if (getLocalName(childTag) !== 'ParagraphStyleRange') {
    skeleton.push(child);
  } else if (skeleton[skeleton.length - 1] !== PARAGRAPH_BLOCK_SENTINEL) {
    skeleton.push(PARAGRAPH_BLOCK_SENTINEL);
  }
}

function extractStoryMetadataSkeleton(xmlText: string, storyId: string): Array<OrderedXmlNode | typeof PARAGRAPH_BLOCK_SENTINEL> {
  const { storyNode, storyTag } = locateStoryAstNode(xmlText, storyId);
  const skeleton: Array<OrderedXmlNode | typeof PARAGRAPH_BLOCK_SENTINEL> = [];
  for (const child of getOrderedChildren(storyNode, storyTag)) {
    if (!isOrderedTriviaNode(child)) appendSkeletonChild(skeleton, child, storyId);
  }
  return skeleton;
}

function isAllowedChildEntry(opts: {
  key: string;
  value: unknown;
  allowed: readonly string[];
  storyId: string;
  allowText: boolean;
  allowedAttributes?: readonly string[];
  matchLocalNames: boolean;
}): void {
  const { key, value, allowed, storyId, allowText, allowedAttributes, matchLocalNames } = opts;
  if (key.startsWith('@_')) {
    const attrName = key.slice(2);
    if (allowedAttributes && !allowedAttributes.includes(attrName)) {
      throw new Error(`QC_UNSUPPORTED_STORY_ATTRIBUTE:${storyId}:${attrName}`);
    }
    return;
  }
  const tagAllowed = allowed.includes(key) || (matchLocalNames && allowed.includes(getLocalName(key)));
  const textAllowed = key === '#text' && typeof value === 'string' && (allowText || value.trim() === '');
  if (!tagAllowed && !textAllowed) throw new Error(`QC_UNSUPPORTED_STORY_STRUCTURE:${storyId}:${key}`);
}

function assertSupportedChildren(opts: {
  node: unknown;
  allowed: readonly string[];
  storyId: string;
  allowText?: boolean;
  allowedAttributes?: readonly string[];
  matchLocalNames?: boolean;
}): void {
  const { node, allowed, storyId, allowText = false, allowedAttributes, matchLocalNames = false } = opts;
  if (typeof node !== 'object' || node === null) return;
  for (const [key, value] of Object.entries(node)) {
    isAllowedChildEntry({ key, value, allowed, storyId, allowText, allowedAttributes, matchLocalNames });
  }
}

const decodeContents = (value: unknown): string => {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(decodeContents).join('');
  if (typeof value === 'object') return decodeContents((value as any)['#text']);
  return '';
};

function hasUniformCharacterStyle(characterRanges: any[], expectedStyleId: string | undefined): boolean {
  return characterRanges.length > 0 && characterRanges.every((r: any) => attr(r, 'AppliedCharacterStyle') === expectedStyleId);
}

function collectExpectedStyles(
  expectedParagraph: ExpectedStoryParagraph,
  expectedRuns: ReadonlyArray<{ characterStyleId: string | undefined }> | undefined,
): string[] {
  const styles = new Set<string>();
  if (expectedParagraph.characterStyleId) styles.add(expectedParagraph.characterStyleId);
  for (const run of expectedRuns ?? []) if (run.characterStyleId) styles.add(run.characterStyleId);
  return [...styles];
}

function verifyParagraphCharacterRuns(ctx: {
  expectedParagraph: ExpectedStoryParagraph;
  characterRanges: any[];
  outputSession: ValidatedArchiveSession;
  storyId: string;
  index: number;
  isExpectedTable?: boolean;
}): void {
  const { expectedParagraph, characterRanges, outputSession, storyId, index, isExpectedTable = false } = ctx;
  const expectedRuns = isExpectedTable
    ? undefined
    : expectedParagraph.characterRuns?.map((run) => ({
        text: run.text.replace(/\r\n?|\n/g, '\u2028'),
        characterStyleId: run.characterStyleId ?? expectedParagraph.characterStyleId,
      }));
  const actualRuns = characterRanges.map((range: any) => ({
    text: list(range.Content).map(decodeContents).join(''),
    characterStyleId: attr(range, 'AppliedCharacterStyle') as string | undefined,
  }));
  const allMapped = expectedRuns
    ? JSON.stringify(actualRuns) === JSON.stringify(expectedRuns)
    : hasUniformCharacterStyle(characterRanges, expectedParagraph.characterStyleId);
  const characterStyleExists = collectExpectedStyles(expectedParagraph, expectedRuns)
    .every((styleId) => outputSession.characterStyleIds.has(styleId));
  if (!allMapped || !characterStyleExists) throw new Error(`QC_CHARACTER_STYLE_MISMATCH:${storyId}:${index}`);
}

function validateCharRangeChildren(charRange: any, storyId: string): void {
  assertSupportedChildren({ node: charRange, allowed: ['Content', 'Br'], storyId, allowedAttributes: ['AppliedCharacterStyle'] });
  for (const content of list(charRange.Content)) {
    assertSupportedChildren({ node: content, allowed: [], storyId, allowText: true, allowedAttributes: [] });
  }
}

function extractTableCellText(characterRanges: any[], storyId: string, index: number): string {
  for (const charRange of characterRanges) {
    assertSupportedChildren({ node: charRange, allowed: ['Table', 'Br'], storyId, allowedAttributes: ['AppliedCharacterStyle'] });
  }
  const tables = characterRanges.flatMap((range: any) => list(range.Table));
  if (tables.length !== 1) throw new Error(`QC_TABLE_STRUCTURE_MISMATCH:${storyId}:${index}`);
  const rowsByIdx = new Map<number, Array<{ col: number; text: string }>>();
  for (const cell of list(tables[0].Cell)) {
    const [colRaw, rowRaw] = String(attr(cell, 'Name') ?? '0:0').split(':');
    const colIdx = Number.parseInt(colRaw ?? '0', 10) || 0;
    const rowIdx = Number.parseInt(rowRaw ?? '0', 10) || 0;
    const cellText = list(cell.ParagraphStyleRange)
      .map((psr: any) =>
        list(psr.CharacterStyleRange)
          .map((csr: any) => list(csr.Content).map(decodeContents).join(''))
          .join(''),
      )
      .join(' / ');
    const bucket = rowsByIdx.get(rowIdx) ?? [];
    bucket.push({ col: colIdx, text: cellText });
    rowsByIdx.set(rowIdx, bucket);
  }
  return [...rowsByIdx.keys()]
    .sort((a, b) => a - b)
    .map((rIdx) =>
      (rowsByIdx.get(rIdx) ?? [])
        .sort((a, b) => a.col - b.col)
        .map((entry) => entry.text)
        .join(' | '),
    )
    .join('\u2028');
}

function verifySingleParagraphRange(ctx: {
  range: any;
  expectedParagraph: ExpectedStoryParagraph;
  outputSession: ValidatedArchiveSession;
  storyId: string;
  index: number;
  allowStructuredTablesAndEndnotes?: boolean;
}): void {
  const { range, expectedParagraph, outputSession, storyId, index, allowStructuredTablesAndEndnotes = false } = ctx;
  assertSupportedChildren({ node: range, allowed: ['CharacterStyleRange'], storyId, allowedAttributes: ['AppliedParagraphStyle'] });
  if (attr(range, 'AppliedParagraphStyle') !== expectedParagraph.paragraphStyleId) {
    throw new Error(`QC_STYLE_MISMATCH:${storyId}:${index}`);
  }
  if (!outputSession.paragraphStyleIds.has(expectedParagraph.paragraphStyleId)) {
    throw new Error(`QC_STYLE_REFERENCE_MISSING:${storyId}:${index}`);
  }
  const characterRanges = list(range.CharacterStyleRange);
  const isExpectedTable = Boolean(allowStructuredTablesAndEndnotes && expectedParagraph.table);
  let text: string;
  if (isExpectedTable) {
    text = extractTableCellText(characterRanges, storyId, index);
  } else {
    for (const charRange of characterRanges) validateCharRangeChildren(charRange, storyId);
    text = characterRanges.map((cr: any) => list(cr.Content).map(decodeContents).join('')).join('');
  }
  if (text !== expectedParagraph.text.replace(/\r\n?|\n/g, '\u2028')) {
    throw new Error(`QC_TEXT_MISMATCH:${storyId}:${index}`);
  }
  verifyParagraphCharacterRuns({ expectedParagraph, characterRanges, outputSession, storyId, index, isExpectedTable });
}

function countParagraphMarks(ranges: readonly any[]): number {
  return ranges.reduce((n: number, r: any) =>
    n + list(r.CharacterStyleRange).reduce((c: number, run: any) => c + list(run.Br).length, 0), 0);
}

function assertStoryWrapperMatches(
  story: any,
  sourceXml: string,
  outputXml: string,
  storyId: string,
): any[] {
  if (attr(story, 'Self') !== storyId) throw new Error(`QC_OUTPUT_STORY_ID_MISMATCH:${storyId}`);
  assertSupportedChildren({ node: story, allowed: ['ParagraphStyleRange', ...STORY_METADATA_LOCAL_TAGS], storyId, matchLocalNames: true });
  if (!isDeepStrictEqual(extractStoryMetadataSkeleton(sourceXml, storyId), extractStoryMetadataSkeleton(outputXml, storyId))) {
    throw new Error(`QC_STORY_METADATA_CHANGED:${storyId}`);
  }
  return list(story?.ParagraphStyleRange);
}

export function verifySingleStoryXml(params: {
  entryPath: string;
  expected: ExpectedStoryReplacement;
  sourceSession: ValidatedArchiveSession;
  outputSession: ValidatedArchiveSession;
  allowStructuredTablesAndEndnotes?: boolean;
}): void {
  const { entryPath, expected, sourceSession, outputSession, allowStructuredTablesAndEndnotes = false } = params;
  const entry = outputSession.entries.get(entryPath);
  if (!entry) throw new Error(`QC_OUTPUT_STORY_MISSING:${expected.storyId}`);
  const sourceXml = decodeAndValidateXmlBuffer(sourceSession.entries.get(entryPath)!.buffer, entryPath);
  const outputXml = decodeAndValidateXmlBuffer(entry.buffer, entryPath);
  const root = parser.parse<any>(outputXml, entryPath);
  const story = root.Story ?? root['idPkg:Story']?.Story;
  const ranges = assertStoryWrapperMatches(story, sourceXml, outputXml, expected.storyId);

  if (ranges.length !== expected.paragraphs.length) throw new Error(`QC_PARAGRAPH_BOUNDARY_MISMATCH:${expected.storyId}`);
  if (countParagraphMarks(ranges) !== Math.max(0, expected.paragraphs.length - 1)) {
    throw new Error(`QC_PARAGRAPH_MARK_COUNT_MISMATCH:${expected.storyId}`);
  }
  for (let i = 0; i < ranges.length; i += 1) {
    verifySingleParagraphRange({
      range: ranges[i],
      expectedParagraph: expected.paragraphs[i]!,
      outputSession,
      storyId: expected.storyId,
      index: i,
      allowStructuredTablesAndEndnotes,
    });
  }
  assertOutputStorySafe(outputSession, expected, allowStructuredTablesAndEndnotes);
}

function assertOutputStorySafe(
  outputSession: ValidatedArchiveSession,
  expected: ExpectedStoryReplacement,
  allowStructuredTablesAndEndnotes: boolean,
): void {
  const outputStory = outputSession.storiesById.get(expected.storyId)?.[0];
  const hasExpectedTable = Boolean(
    allowStructuredTablesAndEndnotes && expected.paragraphs.some((paragraph) => Boolean(paragraph.table)),
  );
  const allowedTableConstructOnly =
    hasExpectedTable &&
    outputStory !== undefined &&
    outputStory.unsupportedConstructs.every((construct) => construct === 'Table');
  if (!outputStory || (outputStory.unsupportedConstructs.length > 0 && !allowedTableConstructOnly)) {
    throw new Error(`QC_UNSUPPORTED_STORY_STRUCTURE:${expected.storyId}`);
  }
  if (outputStory.editSafety !== 'safe-editable' && !allowedTableConstructOnly) {
    throw new Error(`QC_OUTPUT_STORY_NOT_ACTIVE_OR_SAFE:${expected.storyId}`);
  }
}
