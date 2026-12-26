import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { XMLParser } from 'fast-xml-parser';
import {
  assertXmlSafeNoEntities,
  parseRawZipArchive,
  readRawZipEntryDecompressed,
  STORY_METADATA_LOCAL_TAGS,
  ZipSecurityLimits,
} from '../../packages/idml-core/src/index.ts';
import { serverParsedArchiveCache } from './parsed-archive-cache.ts';

export interface ExpectedStoryParagraph {
  text: string;
  paragraphStyleId: string;
  characterStyleId?: string;
  characterRuns?: Array<{ text: string; characterStyleId?: string }>;
}

export interface ExpectedStoryReplacement {
  storyId: string;
  paragraphs: ExpectedStoryParagraph[];
}

export interface IssueCompositionQcReport {
  status: 'passed';
  sourceSha256: string;
  outputSha256: string;
  sourceBytesPreserved: true;
  verifiedStories: string[];
  unchangedEntryCount: number;
  nativeLayoutVerified: false;
}

const LIMITS: ZipSecurityLimits = {
  archiveLabel: 'IDML', maxCompressedBytes: 25 * 1024 * 1024,
  maxUncompressedBytes: 80 * 1024 * 1024, maxSingleEntryUncompressedBytes: 25 * 1024 * 1024,
  maxEntries: 1500, maxCompressionRatio: 120,
};
const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', textNodeName: '#text', parseTagValue: false, trimValues: false });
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
type OrderedXmlNode = Record<string, unknown> & { ':@'?: Record<string, string> };
const PARAGRAPH_BLOCK_SENTINEL = Symbol('PARAGRAPH_BLOCK');
const list = <T>(value: T | T[] | undefined): T[] => value === undefined ? [] : Array.isArray(value) ? value : [value];
const sha = (value: Buffer) => crypto.createHash('sha256').update(value).digest('hex');
const attr = (node: any, name: string) => node?.[`@_${name}`] ?? node?.[`@_idPkg:${name}`];
const getLocalName = (tagName: string): string => {
  const colonIdx = tagName.indexOf(':');
  return colonIdx >= 0 ? tagName.slice(colonIdx + 1) : tagName;
};
function getOrderedTagName(node: OrderedXmlNode): string | null {
  for (const key of Object.keys(node)) {
    if (key !== ':@' && key !== '#text' && key !== '__cdata' && key !== '__comment') {
      return key;
    }
  }
  return null;
}
function getOrderedChildren(node: OrderedXmlNode, tagName: string): OrderedXmlNode[] {
  const value = node[tagName];
  return Array.isArray(value) ? (value as OrderedXmlNode[]) : [];
}
function isOrderedTriviaNode(node: OrderedXmlNode): boolean {
  if ('#text' in node && typeof node['#text'] === 'string' && node['#text'].trim() === '') return true;
  if ('__comment' in node) return true;
  const tagName = getOrderedTagName(node);
  return tagName !== null && tagName.startsWith('?');
}
function extractStoryMetadataSkeleton(xmlText: string, storyId: string): Array<OrderedXmlNode | typeof PARAGRAPH_BLOCK_SENTINEL> {
  const ast = orderedParser.parse(xmlText) as OrderedXmlNode[];
  const rootElements = ast.filter((node) => !isOrderedTriviaNode(node));
  if (rootElements.length !== 1) throw new Error(`QC_STORY_METADATA_CHANGED:${storyId}`);
  const rootNode = rootElements[0]!;
  const rootTag = getOrderedTagName(rootNode);
  if (!rootTag) throw new Error(`QC_STORY_METADATA_CHANGED:${storyId}`);

  let storyNode: OrderedXmlNode;
  let storyTag: string;
  if (rootTag === 'idPkg:Story') {
    const pkgElements = getOrderedChildren(rootNode, rootTag).filter((child) => !isOrderedTriviaNode(child));
    if (pkgElements.length !== 1) throw new Error(`QC_STORY_METADATA_CHANGED:${storyId}`);
    storyNode = pkgElements[0]!;
    const foundStoryTag = getOrderedTagName(storyNode);
    if (foundStoryTag !== 'Story') throw new Error(`QC_STORY_METADATA_CHANGED:${storyId}`);
    storyTag = foundStoryTag;
  } else if (rootTag === 'Story') {
    storyNode = rootNode;
    storyTag = rootTag;
  } else {
    throw new Error(`QC_STORY_METADATA_CHANGED:${storyId}`);
  }

  const skeleton: Array<OrderedXmlNode | typeof PARAGRAPH_BLOCK_SENTINEL> = [];
  for (const child of getOrderedChildren(storyNode, storyTag)) {
    if (isOrderedTriviaNode(child)) continue;
    const childTag = getOrderedTagName(child);
    if (!childTag) throw new Error(`QC_STORY_METADATA_CHANGED:${storyId}`);
    if (getLocalName(childTag) === 'ParagraphStyleRange') {
      if (skeleton[skeleton.length - 1] !== PARAGRAPH_BLOCK_SENTINEL) {
        skeleton.push(PARAGRAPH_BLOCK_SENTINEL);
      }
    } else {
      skeleton.push(child);
    }
  }
  return skeleton;
}
// Match the writer's supported Story/paragraph/run subset. Unaccounted child
// elements or direct text must not disappear behind an otherwise matching ledger.
function assertSupportedChildren(
  node: unknown,
  allowed: readonly string[],
  storyId: string,
  allowText = false,
  allowedAttributes?: readonly string[],
  matchLocalNames = false
): void {
  if (typeof node !== 'object' || node === null) return;
  for (const [key, value] of Object.entries(node)) {
    if (key.startsWith('@_')) {
      if (allowedAttributes && !allowedAttributes.includes(key.slice(2))) {
        throw new Error(`QC_UNSUPPORTED_STORY_ATTRIBUTE:${storyId}:${key.slice(2)}`);
      }
      continue;
    }
    if (allowed.includes(key) || (matchLocalNames && allowed.includes(getLocalName(key)))) continue;
    if (key === '#text' && typeof value === 'string' && (allowText || value.trim() === '')) continue;
    throw new Error(`QC_UNSUPPORTED_STORY_STRUCTURE:${storyId}:${key}`);
  }
}
const decodeContents = (value: unknown): string => {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(decodeContents).join('');
  if (typeof value === 'object') return decodeContents((value as any)['#text']);
  return '';
};

/** Independently checks a writer result against the original IDML package and approved paragraph ledger. */
export async function validateIssueCompositionOutput(
  sourceBytes: Buffer,
  outputBytes: Buffer,
  replacements: ExpectedStoryReplacement[]
): Promise<IssueCompositionQcReport> {
  if (!replacements.length || new Set(replacements.map((item) => item.storyId)).size !== replacements.length) {
    throw new Error('QC_TARGET_STORY_IDS_INVALID');
  }

  // Look up or validate+cache source IDML snapshot by full SHA-256 + security limits.
  // All source .xml and .rels entries are XXE-validated before cache insertion.
  const sourceSnapshot = await serverParsedArchiveCache.getOrInspectIdml(sourceBytes, {
    fileId: 'qc-source',
    fileName: 'source.idml',
    maxCompressedBytes: LIMITS.maxCompressedBytes,
    maxUncompressedBytes: LIMITS.maxUncompressedBytes,
    maxSingleEntryUncompressedBytes: LIMITS.maxSingleEntryUncompressedBytes,
    maxEntries: LIMITS.maxEntries,
    maxCompressionRatio: LIMITS.maxCompressionRatio,
  });

  // Validate output ZIP central directory bounds up front without decompressing untouched entries.
  const outputRawZip = parseRawZipArchive(outputBytes, LIMITS);

  // Resolve target stories in O(1) via indexed source snapshot maps.
  const mapTargets = new Map<string, ExpectedStoryReplacement>();
  for (const item of replacements) {
    const matchCount = sourceSnapshot.storyCountsById.get(item.storyId) ?? 0;
    const sourceStory = sourceSnapshot.storiesById.get(item.storyId);
    if (!sourceStory) throw new Error(`QC_TARGET_STORY_MISSING:${item.storyId}`);
    if (matchCount !== 1 || !sourceStory.isActive || sourceStory.editSafety !== 'safe-editable') {
      throw new Error(`QC_TARGET_STORY_NOT_ACTIVE_OR_SAFE:${item.storyId}`);
    }
    mapTargets.set(sourceStory.filePath, item);
  }

  // Verify package entry set equality and untouched entries first.
  // Because untouched entries (designmap.xml, Spreads/*, Resources/Styles.xml, etc.)
  // are proven byte-identical to the validated source, active story frame bindings and
  // style definitions remain identical without re-parsing untouched entries.
  let totalOutputDecompressed = 0;
  for (const [path, srcMeta] of sourceSnapshot.rawEntryMeta) {
    const outRaw = outputRawZip.entries.get(path);
    if (!outRaw) throw new Error(`QC_PACKAGE_ENTRY_REMOVED:${path}`);
    if (mapTargets.has(path)) continue;

    // Fast path: raw compressed bytes + CRC32 + compression method match identically
    const srcCompressedSlice = sourceBytes.subarray(
      srcMeta.dataOffset,
      srcMeta.dataOffset + srcMeta.compressedSize
    );
    const compressedIdentical =
      outRaw.compressionMethod === srcMeta.compressionMethod &&
      outRaw.crc32 === srcMeta.crc32 &&
      outRaw.compressedSize === srcMeta.compressedSize &&
      outRaw.uncompressedSize === srcMeta.uncompressedSize &&
      outRaw.compressedData.equals(srcCompressedSlice);

    if (!compressedIdentical) {
      // Fallback when output was repacked with different compression settings:
      // decompress, verify XML/RELS entity safety, and verify exact uncompressed digest.
      const outBuf = await readRawZipEntryDecompressed(outRaw, LIMITS, totalOutputDecompressed);
      totalOutputDecompressed += outBuf.byteLength;
      const lowerPath = path.toLowerCase();
      if (lowerPath.endsWith('.xml') || lowerPath.endsWith('.rels')) {
        assertXmlSafeNoEntities(outBuf.toString('utf8'), path);
      }
      if (
        outRaw.crc32 !== srcMeta.crc32 ||
        outBuf.byteLength !== srcMeta.uncompressedSize ||
        sha(outBuf) !== srcMeta.uncompressedSha256
      ) {
        throw new Error(`QC_UNEXPECTED_ENTRY_CHANGE:${path}`);
      }
    }
  }
  for (const path of outputRawZip.entries.keys()) {
    if (!sourceSnapshot.rawEntryMeta.has(path)) throw new Error(`QC_PACKAGE_ENTRY_ADDED:${path}`);
  }

  // Inspect only the replaced Stories/*.xml entries using indexed style Sets.
  for (const [path, expected] of mapTargets) {
    const outRaw = outputRawZip.entries.get(path);
    if (!outRaw) throw new Error(`QC_OUTPUT_STORY_MISSING:${expected.storyId}`);
    const outBuf = await readRawZipEntryDecompressed(outRaw, LIMITS, totalOutputDecompressed);
    totalOutputDecompressed += outBuf.byteLength;
    const outputXml = outBuf.toString('utf8');
    assertXmlSafeNoEntities(outputXml, path);

    const srcMeta = sourceSnapshot.rawEntryMeta.get(path);
    if (!srcMeta) throw new Error(`QC_TARGET_STORY_MISSING:${expected.storyId}`);
    const srcBuf = await readRawZipEntryDecompressed(
      {
        path: srcMeta.path,
        compressionMethod: srcMeta.compressionMethod,
        generalPurposeBitFlag: 0,
        crc32: srcMeta.crc32,
        compressedSize: srcMeta.compressedSize,
        uncompressedSize: srcMeta.uncompressedSize,
        localHeaderOffset: srcMeta.localHeaderOffset,
        dataOffset: srcMeta.dataOffset,
        compressedData: sourceBytes.subarray(
          srcMeta.dataOffset,
          srcMeta.dataOffset + srcMeta.compressedSize
        ),
      },
      LIMITS
    );
    const sourceXml = srcBuf.toString('utf8');

    const root = parser.parse(outputXml);
    const story = root.Story ?? root['idPkg:Story']?.Story;
    if (attr(story, 'Self') !== expected.storyId) throw new Error(`QC_OUTPUT_STORY_ID_MISMATCH:${expected.storyId}`);
    assertSupportedChildren(story, ['ParagraphStyleRange', ...STORY_METADATA_LOCAL_TAGS], expected.storyId, false, undefined, true);
    const sourceMetadataSkeleton = extractStoryMetadataSkeleton(sourceXml, expected.storyId);
    const outputMetadataSkeleton = extractStoryMetadataSkeleton(outputXml, expected.storyId);
    if (!isDeepStrictEqual(sourceMetadataSkeleton, outputMetadataSkeleton)) {
      throw new Error(`QC_STORY_METADATA_CHANGED:${expected.storyId}`);
    }
    const ranges = list(story?.ParagraphStyleRange);
    if (ranges.length !== expected.paragraphs.length) throw new Error(`QC_PARAGRAPH_BOUNDARY_MISMATCH:${expected.storyId}`);
    const paragraphMarkCount = ranges.reduce((count: number, range: any) =>
      count + list(range.CharacterStyleRange).reduce((runCount: number, run: any) => runCount + list(run.Br).length, 0), 0);
    if (paragraphMarkCount !== Math.max(0, expected.paragraphs.length - 1)) {
      throw new Error(`QC_PARAGRAPH_MARK_COUNT_MISMATCH:${expected.storyId}`);
    }
    for (let i = 0; i < ranges.length; i++) {
      assertSupportedChildren(ranges[i], ['CharacterStyleRange'], expected.storyId, false, ['AppliedParagraphStyle']);
      if (attr(ranges[i], 'AppliedParagraphStyle') !== expected.paragraphs[i].paragraphStyleId) {
        throw new Error(`QC_STYLE_MISMATCH:${expected.storyId}:${i}`);
      }
      if (!sourceSnapshot.paragraphStyleIds.has(expected.paragraphs[i].paragraphStyleId)) {
        throw new Error(`QC_STYLE_REFERENCE_MISSING:${expected.storyId}:${i}`);
      }
      const characterRanges = list(ranges[i].CharacterStyleRange);
      for (const range of characterRanges) {
        assertSupportedChildren(range, ['Content', 'Br'], expected.storyId, false, ['AppliedCharacterStyle']);
        for (const content of list(range.Content)) assertSupportedChildren(content, [], expected.storyId, true, []);
      }
      const text = characterRanges.map((range: any) => list(range.Content).map(decodeContents).join('')).join('');
      const expectedText = expected.paragraphs[i].text.replace(/\r\n?|\n/g, '\u2028');
      if (text !== expectedText) throw new Error(`QC_TEXT_MISMATCH:${expected.storyId}:${i}`);
      const expectedRuns = expected.paragraphs[i].characterRuns?.map((run) => ({
        text: run.text.replace(/\r\n?|\n/g, '\u2028'),
        characterStyleId: run.characterStyleId ?? expected.paragraphs[i].characterStyleId,
      }));
      const actualRuns = characterRanges.map((range: any) => ({
        text: list(range.Content).map(decodeContents).join(''),
        characterStyleId: attr(range, 'AppliedCharacterStyle') as string | undefined,
      }));
      const allMapped = expectedRuns
        ? JSON.stringify(actualRuns) === JSON.stringify(expectedRuns)
        : characterRanges.length > 0 && characterRanges.every((range: any) => attr(range, 'AppliedCharacterStyle') === expected.paragraphs[i].characterStyleId);
      const expectedCharacterStyles = new Set<string>();
      if (expected.paragraphs[i].characterStyleId) expectedCharacterStyles.add(expected.paragraphs[i].characterStyleId!);
      for (const run of expectedRuns ?? []) {
        if (run.characterStyleId) expectedCharacterStyles.add(run.characterStyleId);
      }
      const characterStyleExists = [...expectedCharacterStyles].every((styleId) =>
        sourceSnapshot.characterStyleIds.has(styleId));
      if (!allMapped || !characterStyleExists) throw new Error(`QC_CHARACTER_STYLE_MISMATCH:${expected.storyId}:${i}`);
    }
  }

  return {
    status: 'passed', sourceSha256: sourceSnapshot.sha256, outputSha256: sha(outputBytes),
    sourceBytesPreserved: true, verifiedStories: replacements.map((item) => item.storyId),
    unchangedEntryCount: sourceSnapshot.rawEntryMeta.size - mapTargets.size, nativeLayoutVerified: false,
  };
}

export interface StructuralQcLintCheck {
  checkId: string;
  status: 'PASS' | 'NOT_TESTED';
  detail: string;
}

export interface StructuralQcLintSummary {
  proofKind: 'approximate-structural-idml';
  sourceSha256: string;
  outputSha256: string;
  sourceBytesPreserved: true;
  nativeLayoutVerified: false;
  verifiedStoryCount: number;
  unchangedEntryCount: number;
  checks: StructuralQcLintCheck[];
}

/**
 * Produces an honest structural QC lint summary from a verified composition QC report.
 * Always keeps nativeLayoutVerified=false and marks visual/print checks NOT_TESTED.
 */
export function buildStructuralQcLintSummary(report: IssueCompositionQcReport): StructuralQcLintSummary {
  return {
    proofKind: 'approximate-structural-idml',
    sourceSha256: report.sourceSha256,
    outputSha256: report.outputSha256,
    sourceBytesPreserved: true,
    nativeLayoutVerified: false,
    verifiedStoryCount: report.verifiedStories.length,
    unchangedEntryCount: report.unchangedEntryCount,
    checks: [
      {
        checkId: 'structural-source-immutability',
        status: 'PASS',
        detail: `Source SHA-256 preserved (${report.sourceSha256}); derivative SHA-256 (${report.outputSha256}).`,
      },
      {
        checkId: 'structural-story-binding',
        status: 'PASS',
        detail: `Verified ${report.verifiedStories.length} active safe-editable story target(s) with unchanged frame identities.`,
      },
      {
        checkId: 'structural-package-diff',
        status: 'PASS',
        detail: `${report.unchangedEntryCount} non-target archive entries remained byte-identical.`,
      },
      {
        checkId: 'native-indesign-layout-and-overset',
        status: 'NOT_TESTED',
        detail: 'Native Adobe InDesign pagination, typography, and overset rendering were not performed.',
      },
    ],
  };
}
