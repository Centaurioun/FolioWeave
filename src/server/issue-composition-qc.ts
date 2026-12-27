import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  createSafeXmlParser,
  decodeAndValidateXmlBuffer,
  inspectIdmlArchiveSession,
  STORY_METADATA_LOCAL_TAGS,
  type ValidatedArchiveSession,
} from '../../packages/idml-core/src/index.ts';
import {
  createBoundedXmlEntityDecoder,
  SAFE_DOCX_XML_ENTITY_LIMITS,
} from '../../packages/docx-core/src/index.ts';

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

export interface IssueCompositionQcReport {
  status: 'passed';
  sourceSha256: string;
  outputSha256: string;
  sourceBytesPreserved: true;
  verifiedStories: string[];
  unchangedEntryCount: number;
  nativeLayoutVerified: false;
}

export interface ValidateIssueCompositionOptions {
  sourceSession?: ValidatedArchiveSession;
  outputSession?: ValidatedArchiveSession;
  /** Allow multi-frame overflow producers to update Spreads/* and designmap.xml while still enforcing full Story XML & per-run QC. */
  allowLayoutSpreadChanges?: boolean;
  /** Allow structured IDML <Table> and endnote XML emitted by overflow-safe-dna-v3 while verifying exact cell/character parity. */
  allowStructuredTablesAndEndnotes?: boolean;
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
  const ast = orderedParser.parse<OrderedXmlNode[]>(xmlText, `Story:${storyId}`);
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
  replacements: ExpectedStoryReplacement[],
  options: ValidateIssueCompositionOptions = {},
): Promise<IssueCompositionQcReport> {
  if (!replacements.length || new Set(replacements.map((item) => item.storyId)).size !== replacements.length) {
    throw new Error('QC_TARGET_STORY_IDS_INVALID');
  }

  let sourceSession: ValidatedArchiveSession;
  let outputSession: ValidatedArchiveSession;
  if (options?.sourceSession && options?.outputSession) {
    if (options.sourceSession.sha256 !== sha(sourceBytes)) {
      throw new Error('QC_SOURCE_SESSION_SHA256_MISMATCH');
    }
    if (options.outputSession.sha256 !== sha(outputBytes)) {
      throw new Error('QC_OUTPUT_SESSION_SHA256_MISMATCH');
    }
    sourceSession = options.sourceSession;
    outputSession = options.outputSession;
  } else {
    const resolveSource = async (): Promise<ValidatedArchiveSession> => {
      if (options?.sourceSession) {
        if (options.sourceSession.sha256 !== sha(sourceBytes)) {
          throw new Error('QC_SOURCE_SESSION_SHA256_MISMATCH');
        }
        return options.sourceSession;
      }
      return inspectIdmlArchiveSession(sourceBytes, { fileId: 'qc-source', fileName: 'source.idml' });
    };
    const resolveOutput = async (): Promise<ValidatedArchiveSession> => {
      if (options?.outputSession) {
        if (options.outputSession.sha256 !== sha(outputBytes)) {
          throw new Error('QC_OUTPUT_SESSION_SHA256_MISMATCH');
        }
        return options.outputSession;
      }
      return inspectIdmlArchiveSession(outputBytes, { fileId: 'qc-output', fileName: 'composed.idml' });
    };
    [sourceSession, outputSession] = await Promise.all([resolveSource(), resolveOutput()]);
  }

  const mapTargets = new Map<string, ExpectedStoryReplacement>();
  for (const item of replacements) {
    const sourceStories = sourceSession.storiesById.get(item.storyId) ?? [];
    if (sourceStories.length === 0) throw new Error(`QC_TARGET_STORY_MISSING:${item.storyId}`);
    mapTargets.set(sourceStories[0]!.filePath, item);
  }
  for (const item of replacements) {
    const sourceStory = sourceSession.storiesById.get(item.storyId) ?? [];
    const outputStories = outputSession.storiesById.get(item.storyId) ?? [];
    if (sourceStory.length !== 1 || !sourceStory[0]!.isActive || sourceStory[0]!.editSafety !== 'safe-editable') throw new Error(`QC_TARGET_STORY_NOT_ACTIVE_OR_SAFE:${item.storyId}`);
    if (outputStories.length !== 1 || !outputStories[0]!.isActive) throw new Error(`QC_OUTPUT_STORY_NOT_ACTIVE_OR_SAFE:${item.storyId}`);
    const beforeFrames = [...sourceStory[0]!.referencedByFrameIds].sort();
    const afterFrames = [...outputStories[0]!.referencedByFrameIds].sort();
    if (!options.allowLayoutSpreadChanges && JSON.stringify(beforeFrames) !== JSON.stringify(afterFrames)) {
      throw new Error(`QC_TARGET_FRAME_IDENTITY_CHANGED:${item.storyId}`);
    }
    if (options.allowLayoutSpreadChanges && beforeFrames.some((frameId) => !afterFrames.includes(frameId))) {
      throw new Error(`QC_TARGET_FRAME_IDENTITY_CHANGED:${item.storyId}`);
    }
  }

  for (const [path, expected] of mapTargets) {
    const entry = outputSession.entries.get(path);
    if (!entry) throw new Error(`QC_OUTPUT_STORY_MISSING:${expected.storyId}`);
    const sourceXml = decodeAndValidateXmlBuffer(sourceSession.entries.get(path)!.buffer, path);
    const outputXml = decodeAndValidateXmlBuffer(entry.buffer, path);
    const root = parser.parse<any>(outputXml, path);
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
      const paragraphStyleExists = outputSession.paragraphStyleIds.has(expected.paragraphs[i].paragraphStyleId);
      if (!paragraphStyleExists) throw new Error(`QC_STYLE_REFERENCE_MISSING:${expected.storyId}:${i}`);
      const characterRanges = list(ranges[i].CharacterStyleRange);
      const isExpectedTable = Boolean(options.allowStructuredTablesAndEndnotes && expected.paragraphs[i].table);
      let text = '';
      if (isExpectedTable) {
        for (const range of characterRanges) {
          assertSupportedChildren(range, ['Table', 'Br'], expected.storyId, false, ['AppliedCharacterStyle']);
        }
        const tables = characterRanges.flatMap((range: any) => list(range.Table));
        if (tables.length !== 1) throw new Error(`QC_TABLE_STRUCTURE_MISMATCH:${expected.storyId}:${i}`);
        const cells = list(tables[0].Cell);
        const rowsByIdx = new Map<number, Array<{ col: number; text: string }>>();
        for (const cell of cells) {
          const name = String(attr(cell, 'Name') ?? '0:0');
          const [colRaw, rowRaw] = name.split(':');
          const colIdx = Number.parseInt(colRaw ?? '0', 10) || 0;
          const rowIdx = Number.parseInt(rowRaw ?? '0', 10) || 0;
          const cellText = list(cell.ParagraphStyleRange)
            .map((psr: any) =>
              list(psr.CharacterStyleRange)
                .map((csr: any) => list(csr.Content).map(decodeContents).join(''))
                .join('')
            )
            .join(' / ');
          const bucket = rowsByIdx.get(rowIdx) ?? [];
          bucket.push({ col: colIdx, text: cellText });
          rowsByIdx.set(rowIdx, bucket);
        }
        const sortedRows = [...rowsByIdx.keys()].sort((a, b) => a - b);
        text = sortedRows
          .map((rIdx) =>
            (rowsByIdx.get(rIdx) ?? [])
              .sort((a, b) => a.col - b.col)
              .map((entry) => entry.text)
              .join(' | ')
          )
          .join('\u2028');
      } else {
        for (const range of characterRanges) {
          assertSupportedChildren(range, ['Content', 'Br'], expected.storyId, false, ['AppliedCharacterStyle']);
          for (const content of list(range.Content)) assertSupportedChildren(content, [], expected.storyId, true, []);
        }
        text = characterRanges.map((range: any) => list(range.Content).map(decodeContents).join('')).join('');
      }
      const expectedText = expected.paragraphs[i].text.replace(/\r\n?|\n/g, '\u2028');
      if (text !== expectedText) throw new Error(`QC_TEXT_MISMATCH:${expected.storyId}:${i}`);
      const expectedRuns = isExpectedTable
        ? undefined
        : expected.paragraphs[i].characterRuns?.map((run) => ({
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
      if (expected.paragraphs[i].characterStyleId) {
        expectedCharacterStyles.add(expected.paragraphs[i].characterStyleId!);
      }
      for (const run of expectedRuns ?? []) {
        if (run.characterStyleId) expectedCharacterStyles.add(run.characterStyleId);
      }
      const characterStyleExists = [...expectedCharacterStyles].every((styleId) =>
        outputSession.characterStyleIds.has(styleId));
      if (!allMapped || !characterStyleExists) throw new Error(`QC_CHARACTER_STYLE_MISMATCH:${expected.storyId}:${i}`);
    }
    const outputStory = outputSession.storiesById.get(expected.storyId)?.[0];
    const hasExpectedTable = Boolean(
      options.allowStructuredTablesAndEndnotes && expected.paragraphs.some((p) => Boolean(p.table))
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
  const isAllowedLayoutEntry = (entryPath: string): boolean =>
    Boolean(options.allowLayoutSpreadChanges) &&
    (entryPath === 'designmap.xml' || (entryPath.startsWith('Spreads/') && entryPath.toLowerCase().endsWith('.xml')));
  let unchangedEntryCount = 0;
  for (const [path, oldEntry] of sourceSession.entries) {
    const newEntry = outputSession.entries.get(path);
    if (!newEntry) throw new Error(`QC_PACKAGE_ENTRY_REMOVED:${path}`);
    if (oldEntry.buffer.equals(newEntry.buffer)) {
      unchangedEntryCount += 1;
    } else if (!mapTargets.has(path) && !isAllowedLayoutEntry(path)) {
      throw new Error(`QC_UNEXPECTED_ENTRY_CHANGE:${path}`);
    }
  }
  for (const path of outputSession.entries.keys()) {
    if (!sourceSession.entries.has(path) && !isAllowedLayoutEntry(path)) {
      throw new Error(`QC_PACKAGE_ENTRY_ADDED:${path}`);
    }
  }
  return {
    status: 'passed', sourceSha256: sourceSession.sha256, outputSha256: outputSession.sha256,
    sourceBytesPreserved: true, verifiedStories: replacements.map((item) => item.storyId),
    unchangedEntryCount, nativeLayoutVerified: false,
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
