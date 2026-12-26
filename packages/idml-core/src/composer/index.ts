import crypto from 'node:crypto';
import { XMLBuilder, XMLParser, XMLValidator } from 'fast-xml-parser';
import {
  assertXmlSafeNoEntities,
  getOrInspectIdmlSnapshot,
  parseRawZipArchive,
  readRawZipEntryDecompressed,
  writeDeterministicZip,
  type ZipSecurityLimits,
  type ZipWriteEntry,
} from '../index.ts';

/** Supported offline operation: replace all text in one simple active Story with plain text. */
export interface ComposeIdmlCharacterRun {
  text: string;
  characterStyleId?: string;
}

export interface ComposeIdmlParagraph {
  text: string;
  paragraphStyleId: string;
  characterStyleId?: string;
  /** Optional ordered, plain-text character-style runs; inline objects remain unsupported. */
  characterRuns?: ComposeIdmlCharacterRun[];
}

export interface ComposeIdmlStoryRequest {
  source: Buffer;
  storyId: string;
  /** Legacy single-paragraph form; use paragraphs to retain explicit boundaries. */
  text?: string;
  paragraphs?: Array<string | ComposeIdmlParagraph>;
  /** Default mapping used by `text` and `paragraphs: string[]`; mapped paragraph objects carry their own style. */
  paragraphStyleId?: string;
  characterStyleId?: string;
}

export interface ComposeIdmlStoryResult {
  buffer: Buffer;
  sourceSha256: string;
  outputSha256: string;
  changedStoryId: string;
  warnings: string[];
  overset: 'not-measured';
  nativeLayoutVerified: false;
  proofLabel: 'approximate-structural-idml';
}

export interface ComposeIdmlStoriesRequest {
  source: Buffer;
  replacements: Array<{ storyId: string; paragraphs: Array<string | ComposeIdmlParagraph>; paragraphStyleId?: string; characterStyleId?: string }>;
}

export interface ComposeIdmlStoriesResult extends Omit<ComposeIdmlStoryResult, 'changedStoryId'> {
  changedStoryIds: string[];
}

const zipLimits: ZipSecurityLimits = {
  archiveLabel: 'IDML', maxCompressedBytes: 25 * 1024 * 1024,
  maxUncompressedBytes: 80 * 1024 * 1024, maxSingleEntryUncompressedBytes: 25 * 1024 * 1024,
  maxEntries: 1500, maxCompressionRatio: 120,
};
// ZIP timestamps have a two-second DOS resolution. Pin every entry to a stable,
// ZIP-valid epoch so retries of the same approved composition produce identical
// package bytes even when they run in a later process.
const deterministicZipDate = new Date('2000-01-01T00:00:00.000Z');

function sha256(value: Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function toIdmlText(value: string): string {
  // OOXML forced line breaks are extracted as LF; IDML represents an in-paragraph
  // line break as U+2028 and a tab as U+0009 inside Content.
  return value.replace(/\r\n?|\n/g, '\u2028');
}

const storyXmlParser = new XMLParser({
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

const storyXmlBuilder = new XMLBuilder({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  preserveOrder: true,
  processEntities: false,
  cdataPropName: '__cdata',
  commentPropName: '__comment',
  suppressEmptyNode: true,
});

type OrderedXmlNode = Record<string, unknown> & { ':@'?: Record<string, string> };

const UNSUPPORTED_STORY_LOCAL_TAGS = new Set([
  'Table',
  'Footnote',
  'Note',
  'HyperlinkTextSource',
  'TextFrame',
  'Rectangle',
  'AnchoredObjectSetting',
  'ContentType',
  'TextVariable',
  'XMLElement',
  'HiddenText',
  'Change',
  'Story',
]);

export type ComposerGuardReasonCode =
  | 'FW-05-006:UNSUPPORTED_TABLE'
  | 'FW-05-006:UNSUPPORTED_FOOTNOTE'
  | 'FW-05-006:UNSUPPORTED_NOTE'
  | 'FW-05-006:UNSUPPORTED_HYPERLINK'
  | 'FW-05-006:UNSUPPORTED_NESTED_FRAME'
  | 'FW-05-006:UNSUPPORTED_ANCHORED_OBJECT'
  | 'FW-05-006:UNSUPPORTED_TEXT_VARIABLE'
  | 'FW-05-006:UNSUPPORTED_XML_ELEMENT'
  | 'FW-05-006:UNSUPPORTED_HIDDEN_TEXT'
  | 'FW-05-006:UNSUPPORTED_CHANGE_TRACKING'
  | 'FW-05-006:UNSUPPORTED_NESTED_STORY'
  | 'FW-05-006:UNSUPPORTED_RICH_CONSTRUCT';

export interface IdmlRichObjectGuardEntry {
  elementName: string;
  localName: string;
  reasonCode: ComposerGuardReasonCode;
  disposition: 'unsupported';
  nativePlacement: 'blocked-goal-a';
}

export interface IdmlRichObjectGuardReport {
  contractId: 'FW-05-006';
  safeToCompose: boolean;
  unsupportedEntries: IdmlRichObjectGuardEntry[];
  lossAccounting: {
    unsupportedConstructCount: number;
    silentDrops: 0;
  };
}

const UNSUPPORTED_TAG_REASON_MAP: Record<string, ComposerGuardReasonCode> = {
  Table: 'FW-05-006:UNSUPPORTED_TABLE',
  Footnote: 'FW-05-006:UNSUPPORTED_FOOTNOTE',
  Note: 'FW-05-006:UNSUPPORTED_NOTE',
  HyperlinkTextSource: 'FW-05-006:UNSUPPORTED_HYPERLINK',
  TextFrame: 'FW-05-006:UNSUPPORTED_NESTED_FRAME',
  Rectangle: 'FW-05-006:UNSUPPORTED_ANCHORED_OBJECT',
  AnchoredObjectSetting: 'FW-05-006:UNSUPPORTED_ANCHORED_OBJECT',
  TextVariable: 'FW-05-006:UNSUPPORTED_TEXT_VARIABLE',
  XMLElement: 'FW-05-006:UNSUPPORTED_XML_ELEMENT',
  HiddenText: 'FW-05-006:UNSUPPORTED_HIDDEN_TEXT',
  Change: 'FW-05-006:UNSUPPORTED_CHANGE_TRACKING',
  Story: 'FW-05-006:UNSUPPORTED_NESTED_STORY',
};

export function classifyUnsupportedStoryTag(localName: string): ComposerGuardReasonCode {
  return UNSUPPORTED_TAG_REASON_MAP[localName] ?? 'FW-05-006:UNSUPPORTED_RICH_CONSTRUCT';
}

export class ComposerRichObjectGuardError extends Error {
  public readonly contractId = 'FW-05-006' as const;
  public readonly reasonCode: ComposerGuardReasonCode;
  public readonly elementName: string;
  public readonly lossAccounting: IdmlRichObjectGuardEntry[];

  constructor(tagName: string, localName: string) {
    const reasonCode = classifyUnsupportedStoryTag(localName);
    super(`Target Story uses unsupported or ambiguous XML structure (${tagName}); no edit was made.`);
    this.name = 'ComposerRichObjectGuardError';
    this.reasonCode = reasonCode;
    this.elementName = tagName;
    this.lossAccounting = [
      {
        elementName: tagName,
        localName,
        reasonCode,
        disposition: 'unsupported',
        nativePlacement: 'blocked-goal-a',
      },
    ];
  }
}

export const STORY_METADATA_LOCAL_TAGS: ReadonlySet<string> = new Set([
  'Properties',
  'StoryPreference',
  'InCopyExportOption',
]);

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

function isWhitespaceTextNode(node: OrderedXmlNode): boolean {
  return '#text' in node && typeof node['#text'] === 'string' && node['#text'].trim() === '';
}

function isTriviaNode(node: OrderedXmlNode): boolean {
  if (isWhitespaceTextNode(node)) return true;
  if ('__comment' in node) return true;
  const tagName = getOrderedTagName(node);
  return tagName !== null && tagName.startsWith('?');
}

function assertNoUnsupportedRichDescendants(nodes: OrderedXmlNode[], disallowStoryStructure = true): void {
  for (const node of nodes) {
    if ('#text' in node || '__cdata' in node || '__comment' in node) continue;
    const tagName = getOrderedTagName(node);
    if (!tagName || tagName.startsWith('?')) continue;
    const localName = getLocalName(tagName);
    if (
      UNSUPPORTED_STORY_LOCAL_TAGS.has(localName) ||
      (disallowStoryStructure && (localName === 'ParagraphStyleRange' || localName === 'CharacterStyleRange' || localName === 'Content'))
    ) {
      throw new ComposerRichObjectGuardError(tagName, localName);
    }
    assertNoUnsupportedRichDescendants(getOrderedChildren(node, tagName), disallowStoryStructure);
  }
}

function validateBrNode(node: OrderedXmlNode, tagName: string): void {
  const children = getOrderedChildren(node, tagName);
  for (const child of children) {
    if (!isTriviaNode(child)) {
      throw new Error('Target Story Br element contains unsupported child content.');
    }
  }
}

function validateContentNode(node: OrderedXmlNode, tagName: string): void {
  const children = getOrderedChildren(node, tagName);
  for (const child of children) {
    if ('#text' in child || '__cdata' in child || '__comment' in child) continue;
    const childTag = getOrderedTagName(child);
    if (childTag) {
      throw new Error(`Target Story character range contains unsupported content (${childTag}).`);
    }
  }
}

function validateCharacterStyleRangeNode(node: OrderedXmlNode, tagName: string): void {
  const children = getOrderedChildren(node, tagName);
  let hasContentOrBr = false;
  for (const child of children) {
    if (isTriviaNode(child)) continue;
    if ('#text' in child || '__cdata' in child) {
      throw new Error('Target Story character range contains uncontained text outside Content.');
    }
    const childTag = getOrderedTagName(child);
    if (!childTag) throw new Error('Target Story character range is malformed.');
    const localName = getLocalName(childTag);
    if (UNSUPPORTED_STORY_LOCAL_TAGS.has(localName)) {
      throw new ComposerRichObjectGuardError(childTag, localName);
    }
    if (localName === 'Content') {
      validateContentNode(child, childTag);
      hasContentOrBr = true;
    } else if (localName === 'Br') {
      validateBrNode(child, childTag);
      hasContentOrBr = true;
    } else if (localName === 'Properties') {
      assertNoUnsupportedRichDescendants(getOrderedChildren(child, childTag), true);
    } else {
      throw new Error(`Target Story character range contains unsupported content (${childTag}).`);
    }
  }
  if (!hasContentOrBr) {
    throw new Error('Target Story character range contains no Content or Br nodes.');
  }
}

function validateParagraphStyleRangeNode(node: OrderedXmlNode, tagName: string): void {
  const children = getOrderedChildren(node, tagName);
  let charRangeCount = 0;
  for (const child of children) {
    if (isTriviaNode(child)) continue;
    if ('#text' in child || '__cdata' in child) {
      throw new Error('Target Story paragraph has unsupported direct text.');
    }
    const childTag = getOrderedTagName(child);
    if (!childTag) throw new Error('Target Story paragraph structure is unsupported.');
    const localName = getLocalName(childTag);
    if (UNSUPPORTED_STORY_LOCAL_TAGS.has(localName)) {
      throw new ComposerRichObjectGuardError(childTag, localName);
    }
    if (localName === 'CharacterStyleRange') {
      validateCharacterStyleRangeNode(child, childTag);
      charRangeCount++;
    } else if (localName === 'Properties') {
      assertNoUnsupportedRichDescendants(getOrderedChildren(child, childTag), true);
    } else if (localName === 'Br') {
      validateBrNode(child, childTag);
    } else {
      throw new Error(`Target Story paragraph has unsupported child markup (${childTag}).`);
    }
  }
  if (charRangeCount === 0) {
    throw new Error('Target Story paragraph has no character runs.');
  }
}

/**
 * Replace an active simple Story's paragraphs using an order-preserving XML AST.
 * Preserves XML declarations, processing instructions, root/Story attributes,
 * and Story metadata siblings (Properties, StoryPreference, InCopyExportOption),
 * while strictly failing closed on DOCTYPE/ENTITY or unsupported rich markup.
 */
function normalizeParagraphs(request: Pick<ComposeIdmlStoryRequest, 'text' | 'paragraphs' | 'paragraphStyleId' | 'characterStyleId'>): ComposeIdmlParagraph[] {
  if (request.text !== undefined && request.paragraphs !== undefined) throw new Error('Provide either text or paragraphs, not both.');
  if (request.text === undefined && request.paragraphs === undefined) throw new Error('Missing required Story composition input.');
  const inputParagraphs = request.paragraphs ?? [request.text!];
  if (!Array.isArray(inputParagraphs) || inputParagraphs.length === 0) throw new Error('Paragraphs must be a non-empty ordered array.');
  const paragraphs = inputParagraphs.map((item): ComposeIdmlParagraph => {
    if (typeof item === 'string') {
      if (!request.paragraphStyleId) throw new Error('paragraphStyleId is required when paragraphs are strings.');
      return { text: item, paragraphStyleId: request.paragraphStyleId, characterStyleId: request.characterStyleId };
    }
    if (!item || typeof item !== 'object' || typeof item.text !== 'string' || !item.paragraphStyleId) throw new Error('Mapped paragraphs require text and paragraphStyleId.');
    if ('runs' in item && (item as { runs?: unknown }).runs !== undefined) {
      throw new Error('Partial multi-run formatting is not supported by the offline Story composer.');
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
      characterStyleId: item.characterStyleId ?? request.characterStyleId,
      ...(characterRuns ? { characterRuns } : {}),
    };
  });
  if (paragraphs.some(({ text }) => /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text))) throw new Error('Text contains XML-invalid control characters.');
  return paragraphs;
}

function locateSingleStoryNode(ast: OrderedXmlNode[]): { storyNode: OrderedXmlNode; storyTagName: string } {
  const rootElements: Array<{ node: OrderedXmlNode; tagName: string }> = [];
  for (const node of ast) {
    if (isTriviaNode(node)) continue;
    if ('#text' in node || '__cdata' in node) {
      throw new Error('Target Story XML boundaries are ambiguous.');
    }
    const tagName = getOrderedTagName(node);
    if (!tagName) throw new Error('Target Story XML boundaries are ambiguous.');
    rootElements.push({ node, tagName });
  }
  if (rootElements.length !== 1) {
    throw new Error('Target Story XML boundaries are ambiguous.');
  }

  const root = rootElements[0]!;
  if (root.tagName === 'idPkg:Story') {
    const pkgChildren = getOrderedChildren(root.node, root.tagName);
    const storyElements: Array<{ node: OrderedXmlNode; tagName: string }> = [];
    for (const child of pkgChildren) {
      if (isTriviaNode(child)) continue;
      if ('#text' in child || '__cdata' in child) {
        throw new Error('Target Story XML boundaries are ambiguous.');
      }
      const childTag = getOrderedTagName(child);
      if (!childTag || childTag !== 'Story') {
        throw new Error('Target Story XML boundaries are ambiguous.');
      }
      storyElements.push({ node: child, tagName: childTag });
    }
    if (storyElements.length !== 1) {
      throw new Error('Target Story XML boundaries are ambiguous.');
    }
    return { storyNode: storyElements[0]!.node, storyTagName: storyElements[0]!.tagName };
  }

  if (root.tagName === 'Story') {
    return { storyNode: root.node, storyTagName: root.tagName };
  }

  throw new Error('Target Story XML boundaries are ambiguous.');
}

export function rewriteStoryXml(sourceXml: string, paragraphs: ComposeIdmlParagraph[]): string {
  assertXmlSafeNoEntities(sourceXml, 'Story.xml');
  const validation = XMLValidator.validate(sourceXml, { allowBooleanAttributes: false });
  if (validation !== true) {
    throw new Error(`Target Story XML is malformed: ${validation.err.msg}`);
  }

  const ast = storyXmlParser.parse(sourceXml) as OrderedXmlNode[];
  const { storyNode, storyTagName } = locateSingleStoryNode(ast);
  const storyChildren = getOrderedChildren(storyNode, storyTagName);

  let firstParagraphIdx = -1;
  let lastParagraphIdx = -1;
  let seenNonParagraphAfterParagraph = false;

  for (let i = 0; i < storyChildren.length; i++) {
    const child = storyChildren[i]!;
    if (isTriviaNode(child)) continue;
    if ('#text' in child || '__cdata' in child) {
      throw new Error('Target Story has non-paragraph direct text.');
    }
    const childTag = getOrderedTagName(child);
    if (!childTag) throw new Error('Target Story XML boundaries are ambiguous.');
    const localName = getLocalName(childTag);

    if (localName === 'ParagraphStyleRange') {
      if (seenNonParagraphAfterParagraph) {
        throw new Error('Target Story has interleaved non-paragraph elements between paragraphs.');
      }
      validateParagraphStyleRangeNode(child, childTag);
      if (firstParagraphIdx === -1) firstParagraphIdx = i;
      lastParagraphIdx = i;
    } else if (STORY_METADATA_LOCAL_TAGS.has(localName)) {
      if (firstParagraphIdx !== -1) {
        seenNonParagraphAfterParagraph = true;
      }
      assertNoUnsupportedRichDescendants(getOrderedChildren(child, childTag), true);
    } else if (UNSUPPORTED_STORY_LOCAL_TAGS.has(localName)) {
      throw new ComposerRichObjectGuardError(childTag, localName);
    } else {
      throw new Error(`Target Story has non-paragraph direct children (${childTag}).`);
    }
  }

  if (firstParagraphIdx === -1) {
    throw new Error('Target Story contains no supported paragraph runs.');
  }

  const replacementNodes: OrderedXmlNode[] = paragraphs.map((paragraph, index) => {
    const runs = paragraph.characterRuns?.length
      ? paragraph.characterRuns
      : [{ text: paragraph.text, characterStyleId: paragraph.characterStyleId }];
    const charNodes: OrderedXmlNode[] = runs.map((run) => {
      const charAttrs: Record<string, string> = {};
      const styleId = run.characterStyleId ?? paragraph.characterStyleId;
      if (styleId) charAttrs['@_AppliedCharacterStyle'] = escapeXml(styleId);
      return {
        CharacterStyleRange: [{ Content: [{ '#text': escapeXml(toIdmlText(run.text)) }] }],
        ...(Object.keys(charAttrs).length > 0 ? { ':@': charAttrs } : {}),
      };
    });
    const lastRun = charNodes[charNodes.length - 1]!;
    const lastRunTag = getOrderedTagName(lastRun)!;
    if (index < paragraphs.length - 1) {
      lastRun[lastRunTag] = [...getOrderedChildren(lastRun, lastRunTag), { Br: [] }];
    }
    return {
      ParagraphStyleRange: charNodes,
      ':@': {
        '@_AppliedParagraphStyle': escapeXml(paragraph.paragraphStyleId),
      },
    };
  });

  const updatedChildren: OrderedXmlNode[] = [
    ...storyChildren.slice(0, firstParagraphIdx),
    ...replacementNodes,
    ...storyChildren.slice(lastParagraphIdx + 1),
  ];
  storyNode[storyTagName] = updatedChildren;

  const built = storyXmlBuilder.build(ast);
  const builtValidation = XMLValidator.validate(built, { allowBooleanAttributes: false });
  if (builtValidation !== true) {
    throw new Error(`Composed Story XML failed validation: ${builtValidation.err.msg}`);
  }
  return built;
}

/** Validate and compose a set of active Stories from the same immutable source archive. */
export async function composeIdmlStories(request: ComposeIdmlStoriesRequest): Promise<ComposeIdmlStoriesResult> {
  if (!request || !Buffer.isBuffer(request.source) || !Array.isArray(request.replacements) || request.replacements.length === 0) throw new Error('At least one Story replacement is required.');
  const ids = request.replacements.map((item) => item?.storyId);
  if (ids.some((id) => typeof id !== 'string' || !id || id.includes('/') || id.includes('\\') || id.includes('\0')) || new Set(ids).size !== ids.length) throw new Error('Duplicate or unsafe Story target.');

  // Use content-addressed cached inspection snapshot + zero-copy raw ZIP central directory.
  // Untouched entries are never decompressed or re-deflated during composition.
  const snapshot = await getOrInspectIdmlSnapshot(request.source, { fileId: 'batch-source', fileName: 'source.idml' });
  const sourceRawZip = parseRawZipArchive(request.source, zipLimits);
  const targetXml = new Map<string, Buffer>();
  const targetStoryIdByPath = new Map<string, string>();
  let decompressedBytes = 0;

  for (const replacement of request.replacements) {
    const matchCount = snapshot.storyCountsById.get(replacement.storyId) ?? 0;
    const target = snapshot.storiesById.get(replacement.storyId);
    if (matchCount !== 1 || !target) throw new Error(`Target Story is missing or ambiguous: ${replacement.storyId}`);
    if (!target.isActive || target.storyContext !== 'document-active' || target.editSafety !== 'safe-editable') {
      throw new Error(`Target Story is not an active editable document Story (${target.storyId}/${target.storyContext}/${target.editSafety}).`);
    }
    const paragraphs = normalizeParagraphs({ paragraphs: replacement.paragraphs, paragraphStyleId: replacement.paragraphStyleId, characterStyleId: replacement.characterStyleId });
    for (const paragraph of paragraphs) {
      if (!snapshot.paragraphStyleIds.has(paragraph.paragraphStyleId)) throw new Error(`Paragraph style ID does not resolve to a document paragraph style: ${paragraph.paragraphStyleId}`);
      if (paragraph.characterStyleId && !snapshot.characterStyleIds.has(paragraph.characterStyleId)) throw new Error(`Character style ID does not resolve to a document character style: ${paragraph.characterStyleId}`);
      for (const run of paragraph.characterRuns ?? []) {
        if (run.characterStyleId && !snapshot.characterStyleIds.has(run.characterStyleId)) {
          throw new Error(`Character style ID does not resolve to a document character style: ${run.characterStyleId}`);
        }
      }
    }
    const rawEntry = sourceRawZip.entries.get(target.filePath);
    if (!rawEntry) throw new Error(`Target Story package entry is missing: ${replacement.storyId}`);
    if (targetXml.has(target.filePath)) throw new Error(`Multiple target identities resolve to one Story entry: ${target.filePath}`);
    const entryBuf = await readRawZipEntryDecompressed(rawEntry, zipLimits, decompressedBytes);
    decompressedBytes += entryBuf.byteLength;
    targetXml.set(target.filePath, Buffer.from(rewriteStoryXml(entryBuf.toString('utf8'), paragraphs), 'utf8'));
    targetStoryIdByPath.set(target.filePath, replacement.storyId);
  }

  const orderedPaths = [...sourceRawZip.entries.keys()].sort((a, b) =>
    a === 'mimetype' ? -1 : b === 'mimetype' ? 1 : a.localeCompare(b)
  );
  if (orderedPaths[0] !== 'mimetype') throw new Error('IDML mimetype entry is missing.');

  const writeEntries: ZipWriteEntry[] = [];
  for (const path of orderedPaths) {
    const replacementBuf = targetXml.get(path);
    if (replacementBuf) {
      writeEntries.push({
        kind: 'uncompressed',
        path,
        data: replacementBuf,
        compression: 'DEFLATE',
        compressionLevel: 6,
      });
      continue;
    }
    const srcRaw = sourceRawZip.entries.get(path)!;
    if (path === 'mimetype' && srcRaw.compressionMethod !== 0) {
      const mimeBytes = await readRawZipEntryDecompressed(srcRaw, zipLimits, 0);
      writeEntries.push({
        kind: 'uncompressed',
        path,
        data: mimeBytes,
        compression: 'STORE',
      });
    } else {
      writeEntries.push({
        kind: 'raw-passthrough',
        path,
        compressionMethod: srcRaw.compressionMethod as 0 | 8,
        crc32: srcRaw.crc32,
        uncompressedSize: srcRaw.uncompressedSize,
        compressedData: srcRaw.compressedData,
      });
    }
  }

  const output = writeDeterministicZip(writeEntries);
  const afterRawZip = parseRawZipArchive(output, zipLimits);

  // Verify package integrity: untouched entries by raw compressed stream + CRC32,
  // replaced Story entries by decompressed byte equality + structural guard check.
  for (const [path, srcRaw] of sourceRawZip.entries) {
    const outRaw = afterRawZip.entries.get(path);
    if (!outRaw) throw new Error(`Output package entry was removed: ${path}`);
    const expectedBuf = targetXml.get(path);
    if (expectedBuf) {
      const outBuf = await readRawZipEntryDecompressed(outRaw, zipLimits, 0);
      if (!outBuf.equals(expectedBuf)) throw new Error(`Output Story failed byte-level replacement verification: ${path}`);
      const guard = inspectStoryRichObjectGuards(outBuf.toString('utf8'));
      if (!guard.safeToCompose) {
        throw new Error(`Output Story failed independent structural reinspection: ${targetStoryIdByPath.get(path)}`);
      }
    } else if (path === 'mimetype' && srcRaw.compressionMethod !== 0) {
      const [srcMime, outMime] = await Promise.all([
        readRawZipEntryDecompressed(srcRaw, zipLimits, 0),
        readRawZipEntryDecompressed(outRaw, zipLimits, 0),
      ]);
      if (!outMime.equals(srcMime)) throw new Error(`Untouched IDML package entry changed: ${path}`);
    } else if (
      outRaw.compressionMethod !== srcRaw.compressionMethod ||
      outRaw.crc32 !== srcRaw.crc32 ||
      outRaw.uncompressedSize !== srcRaw.uncompressedSize ||
      !outRaw.compressedData.equals(srcRaw.compressedData)
    ) {
      throw new Error(`Untouched IDML package entry changed: ${path}`);
    }
  }
  for (const path of afterRawZip.entries.keys()) {
    if (!sourceRawZip.entries.has(path)) throw new Error(`Output package entry was added: ${path}`);
  }

  return {
    buffer: output, sourceSha256: snapshot.sha256, outputSha256: sha256(output), changedStoryIds: [...ids],
    warnings: ['Structural validation only; native InDesign layout and overset were not measured.'],
    overset: 'not-measured', nativeLayoutVerified: false, proofLabel: 'approximate-structural-idml',
  };
}

export async function composeIdmlStory(request: ComposeIdmlStoryRequest): Promise<ComposeIdmlStoryResult> {
  if (request.text !== undefined && request.paragraphs !== undefined) throw new Error('Provide either text or paragraphs, not both.');
  if (request.text === undefined && request.paragraphs === undefined) throw new Error('Missing required Story composition input.');
  const result = await composeIdmlStories({ source: request.source, replacements: [{
    storyId: request.storyId, paragraphs: normalizeParagraphs(request),
  }] });
  return { ...result, changedStoryId: request.storyId };
}

/**
 * Inspects an IDML Story XML document for unsupported rich-object constructs
 * (`FW-05-006`) without mutating the source XML. Always accounts for every
 * detected construct with a structured reason code and zero silent drops.
 */
export function inspectStoryRichObjectGuards(sourceXml: string): IdmlRichObjectGuardReport {
  assertXmlSafeNoEntities(sourceXml, 'Story.xml');
  const validation = XMLValidator.validate(sourceXml, { allowBooleanAttributes: false });
  if (validation !== true) {
    throw new Error(`Target Story XML is malformed: ${validation.err.msg}`);
  }

  const ast = storyXmlParser.parse(sourceXml) as OrderedXmlNode[];
  const { storyNode, storyTagName } = locateSingleStoryNode(ast);
  const unsupportedEntries: IdmlRichObjectGuardEntry[] = [];

  const scan = (nodes: OrderedXmlNode[]): void => {
    for (const node of nodes) {
      if ('#text' in node || '__cdata' in node || '__comment' in node) continue;
      const tagName = getOrderedTagName(node);
      if (!tagName || tagName.startsWith('?')) continue;
      const localName = getLocalName(tagName);
      if (UNSUPPORTED_STORY_LOCAL_TAGS.has(localName)) {
        unsupportedEntries.push({
          elementName: tagName,
          localName,
          reasonCode: classifyUnsupportedStoryTag(localName),
          disposition: 'unsupported',
          nativePlacement: 'blocked-goal-a',
        });
      }
      scan(getOrderedChildren(node, tagName));
    }
  };

  scan(getOrderedChildren(storyNode, storyTagName));

  return {
    contractId: 'FW-05-006',
    safeToCompose: unsupportedEntries.length === 0,
    unsupportedEntries,
    lossAccounting: {
      unsupportedConstructCount: unsupportedEntries.length,
      silentDrops: 0,
    },
  };
}

export {
  allocateMultiFrameSlots,
  composeMultiFrameIdmlFromOverflowLayout,
  composeMultiFrameIdmlPackage,
  extractStoryParagraphsFromXml,
  validateOverflowLayoutBinding,
  type AllocateMultiFrameSlotsInput,
  type ComposeFromOverflowLayoutOptions,
  type ComposeMultiFrameFromOverflowLayoutResult,
  type ComposeMultiFrameIdmlRequest,
  type ComposeMultiFrameIdmlResult,
  type GeometricBoundsTuple,
  type MultiFrameSlotSpec,
  type OverflowLayoutExpectedBinding,
  type ReconstructedOverflowBlock,
} from './multi-frame.ts';
